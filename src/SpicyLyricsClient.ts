import { createClient, isSpicyLyricsError } from '@spicylyrics/client-sdk';
import type {
  Client,
  ErrorCode,
  SearchQuery,
  TrackResult,
} from '@spicylyrics/client-sdk';
import { parseSpicyLyrics } from './LyricsSources.js';
import type { LyricsSourceResult } from './LyricsSources.js';

export const SPICY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const SPICY_CACHE_STORAGE_KEY = 'am-lyrics:spicy-cache:v1';
const SPICY_CACHE_MAX_ENTRIES = 50;
const SPICY_TEMP_BACKOFF_MS = 5 * 60 * 1000;
const SPICY_SDK_LOAD_BACKOFF_MS = 60 * 1000;

interface CachedSpicyEntry {
  storedAt: number;
  result: LyricsSourceResult;
}

const PERMANENT_ERROR_CODES = new Set<ErrorCode>([
  'not_browser',
  'frame_blocked',
  'key_refused',
  'not_approved',
  'wrong_app_type',
  'origin_not_allowed',
  'sdk_outdated',
  'endpoint_disabled',
  'missing_scope',
]);

const TEMP_BACKOFF_ERROR_CODES = new Set<ErrorCode>([
  'timeout',
  'challenge_failed',
  'challenge_unavailable',
  'verification_failed',
  'check_unavailable',
  'verification_unavailable',
  'rate_limited',
]);

const memoryCache = new Map<string, CachedSpicyEntry>();
let storageHydrated = false;

let clientInstance: Client | null = null;
let clientKey = '';
let sessionVerified = false;
let challengeActive = false;
let disabledUntil = 0;
const challengeYieldListeners = new Set<() => void>();

function normalizeMetaPart(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function buildSpicyCacheKeys(params: {
  spotifyId?: string;
  isrc?: string;
  appleMusicId?: string;
  title?: string;
  artist?: string;
  durationMs?: number;
}): string[] {
  const keys: string[] = [];
  if (params.spotifyId && /^[A-Za-z0-9]{22}$/.test(params.spotifyId.trim())) {
    keys.push(`spotify:${params.spotifyId.trim()}`);
  }
  if (params.isrc && params.isrc.trim()) {
    keys.push(`isrc:${params.isrc.trim().toUpperCase()}`);
  }
  if (params.appleMusicId && params.appleMusicId.trim()) {
    keys.push(`apple:${params.appleMusicId.trim()}`);
  }
  if (params.title?.trim() && params.artist?.trim()) {
    const durationBucket =
      params.durationMs && Number.isFinite(params.durationMs)
        ? `|${Math.round(params.durationMs / 2000) * 2}`
        : '';
    keys.push(
      `meta:${normalizeMetaPart(params.title)}|${normalizeMetaPart(params.artist)}${durationBucket}`,
    );
  }
  return keys;
}

function safeReadStorage(): Record<string, CachedSpicyEntry> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(SPICY_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, CachedSpicyEntry>;
  } catch {
    return null;
  }
}

function persistMemoryCache(now = Date.now()): void {
  for (const [key, entry] of memoryCache.entries()) {
    if (
      !entry ||
      typeof entry.storedAt !== 'number' ||
      now - entry.storedAt >= SPICY_CACHE_TTL_MS ||
      !entry.result?.lines?.length
    ) {
      memoryCache.delete(key);
    }
  }
  while (memoryCache.size > SPICY_CACHE_MAX_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
  try {
    if (typeof localStorage === 'undefined') return;
    if (memoryCache.size === 0) {
      localStorage.removeItem(SPICY_CACHE_STORAGE_KEY);
      return;
    }
    const payload = Object.fromEntries(memoryCache.entries());
    try {
      localStorage.setItem(SPICY_CACHE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      const targetSize = Math.max(1, Math.floor(memoryCache.size / 2));
      while (memoryCache.size > targetSize) {
        const oldestKey = memoryCache.keys().next().value;
        if (oldestKey === undefined) break;
        memoryCache.delete(oldestKey);
      }
      localStorage.setItem(
        SPICY_CACHE_STORAGE_KEY,
        JSON.stringify(Object.fromEntries(memoryCache.entries())),
      );
    }
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

function ensureStorageHydrated(now = Date.now()): void {
  if (storageHydrated) return;
  storageHydrated = true;
  const stored = safeReadStorage();
  if (!stored) return;
  let pruned = false;
  for (const [key, entry] of Object.entries(stored)) {
    if (
      entry &&
      typeof entry.storedAt === 'number' &&
      now - entry.storedAt < SPICY_CACHE_TTL_MS &&
      Array.isArray(entry.result?.lines) &&
      entry.result.lines.length > 0
    ) {
      memoryCache.set(key, entry);
    } else {
      pruned = true;
    }
  }
  if (pruned || memoryCache.size > SPICY_CACHE_MAX_ENTRIES) {
    persistMemoryCache(now);
  }
}

export function getCachedSpicyLyrics(
  keys: string[],
): LyricsSourceResult | null {
  if (!keys.length) return null;
  const now = Date.now();
  ensureStorageHydrated(now);
  let expiredAny = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const entry = memoryCache.get(key);
    if (entry) {
      if (
        now - entry.storedAt < SPICY_CACHE_TTL_MS &&
        entry.result?.lines?.length
      ) {
        // Refresh LRU position cleanly
        memoryCache.delete(key);
        memoryCache.set(key, entry);
        return entry.result;
      }
      memoryCache.delete(key);
      expiredAny = true;
    }
  }
  if (expiredAny) {
    persistMemoryCache(now);
  }
  return null;
}

export function setCachedSpicyLyrics(
  keys: string[],
  result: LyricsSourceResult,
): void {
  if (!keys.length || !result?.lines?.length) return;
  const now = Date.now();
  ensureStorageHydrated(now);
  const entry: CachedSpicyEntry = { storedAt: now, result };
  const uniqueKeys = [...new Set(keys)];
  for (let i = 0; i < uniqueKeys.length; i += 1) {
    const key = uniqueKeys[i];
    memoryCache.delete(key);
    memoryCache.set(key, entry);
  }
  persistMemoryCache(now);
}

export function isSpicyVerified(): boolean {
  return sessionVerified && !challengeActive;
}

export function isSpicyDisabled(): boolean {
  return (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    Date.now() < disabledUntil
  );
}

function getOrCreateSpicyClient(key: string): Client {
  if (clientInstance && clientKey === key) {
    return clientInstance;
  }
  if (clientInstance && clientKey !== key) {
    clientInstance.destroy();
    clientInstance = null;
    sessionVerified = false;
  }
  clientKey = key;
  clientInstance = createClient({
    key,
    onChallenge: visible => {
      challengeActive = visible;
      if (visible) {
        sessionVerified = false;
        challengeYieldListeners.forEach(listener => listener());
      }
    },
  });
  return clientInstance;
}

function handleSpicyClientError(error: unknown): void {
  if (isSpicyLyricsError(error)) {
    if (error.code === 'destroyed') {
      clientInstance = null;
      sessionVerified = false;
      challengeActive = false;
      return;
    }
    if (PERMANENT_ERROR_CODES.has(error.code)) {
      disabledUntil = Infinity;
      sessionVerified = false;
      challengeActive = false;
      return;
    }
    if (TEMP_BACKOFF_ERROR_CODES.has(error.code)) {
      disabledUntil = Date.now() + SPICY_TEMP_BACKOFF_MS;
      sessionVerified = false;
      challengeActive = false;
    }
    return;
  }
  // CDN loader failure (e.g., strict CSP script-src block or offline)
  clientInstance = null;
  sessionVerified = false;
  challengeActive = false;
  disabledUntil = Date.now() + SPICY_SDK_LOAD_BACKOFF_MS;
}

function pickSearchMatchId(
  results: TrackResult[],
  title: string,
  artist: string,
  durationMs?: number,
): string | undefined {
  if (!results.length) return undefined;
  const normTitle = normalizeMetaPart(title);
  const normArtist = normalizeMetaPart(artist);
  const exact = results.find(
    track =>
      (track.tier === 'exact' || track.tier === 'likely') &&
      (!durationMs ||
        !track.duration ||
        Math.abs(track.duration * 1000 - durationMs) <= 4000),
  );
  if (exact?.id) return exact.id;
  const fallback = results.find(
    track =>
      normalizeMetaPart(track.title || '') === normTitle &&
      track.artists?.some(a => normalizeMetaPart(a) === normArtist) &&
      (!durationMs ||
        !track.duration ||
        Math.abs(track.duration * 1000 - durationMs) <= 4000),
  );
  return fallback?.id;
}

export async function waitForSpicyOrChallengeYield<T>(
  promise: Promise<T | null>,
  maxWaitMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return null;
  return new Promise<T | null>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onYield: () => void;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      challengeYieldListeners.delete(onYield);
      signal?.removeEventListener('abort', onYield);
      resolve(value);
    };
    onYield = () => finish(null);
    challengeYieldListeners.add(onYield);
    signal?.addEventListener('abort', onYield, { once: true });
    if (maxWaitMs > 0 && Number.isFinite(maxWaitMs)) {
      timer = setTimeout(onYield, maxWaitMs);
    }
    promise.then(finish, () => finish(null));
  });
}

export async function fetchSpicyLyricsViaSdk(params: {
  key: string;
  spotifyId?: string;
  isrc?: string;
  appleMusicId?: string;
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  signal?: AbortSignal;
  fallbackLookupSpotifyId?: () => Promise<string | undefined>;
}): Promise<LyricsSourceResult | null> {
  const keys = buildSpicyCacheKeys({
    spotifyId: params.spotifyId,
    isrc: params.isrc,
    appleMusicId: params.appleMusicId,
    title: params.title,
    artist: params.artist,
    durationMs: params.durationMs,
  });
  const cached = getCachedSpicyLyrics(keys);
  if (cached) return cached;
  if (params.signal?.aborted || isSpicyDisabled()) return null;

  try {
    const client = getOrCreateSpicyClient(params.key);
    let candidateId =
      params.spotifyId?.trim() ||
      params.isrc?.trim().toUpperCase() ||
      params.appleMusicId?.trim();

    if (!candidateId && params.title?.trim() && params.artist?.trim()) {
      const query: SearchQuery = {
        title: params.title.trim(),
        artist: params.artist.trim(),
        ...(params.album?.trim() ? { album: params.album.trim() } : {}),
        ...(params.durationMs && Number.isFinite(params.durationMs)
          ? { duration: Math.round(params.durationMs / 1000) }
          : {}),
        limit: 5,
      };
      const searchResult = await client.search(query);
      sessionVerified = true;
      challengeActive = false;
      disabledUntil = 0;
      candidateId = pickSearchMatchId(
        searchResult?.results || [],
        params.title,
        params.artist,
        params.durationMs,
      );
      if (params.signal?.aborted) return null;
    }

    if (!candidateId && params.fallbackLookupSpotifyId) {
      candidateId = await params.fallbackLookupSpotifyId();
      if (params.signal?.aborted) return null;
    }

    if (!candidateId) return null;

    const raw = await client.getLyrics(candidateId);
    sessionVerified = true;
    challengeActive = false;
    disabledUntil = 0;

    const parsed = parseSpicyLyrics(raw);
    if (parsed && parsed.lines.length > 0) {
      const extraKeys = buildSpicyCacheKeys({
        spotifyId: raw?.ids?.spotify || raw?.id,
        isrc: raw?.ids?.isrc,
        appleMusicId: raw?.ids?.apple_music,
      });
      setCachedSpicyLyrics([...keys, ...extraKeys], parsed);
    }

    if (params.signal?.aborted) return null;
    return parsed;
  } catch (error) {
    handleSpicyClientError(error);
    return null;
  }
}
