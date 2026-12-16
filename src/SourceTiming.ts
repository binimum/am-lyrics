import type { LyricsLine, LyricsSourceResult } from './LyricsSources.js';

/**
 * Helpers for judging how far a lyrics source's timing can be trusted.
 *
 * Model-generated (forced-alignment) timing is close but not the same as a
 * human-timed file: it tends to run late and has outliers. A source whose
 * line starts are a copy of a model-generated file is model-timed too, even
 * if the provider does not say so. LRCLIB can hold several uploads for the
 * same length with different timing, so one upload is picked by agreement
 * with the others rather than by the first search hit.
 */

/** Two line starts closer than this are treated as the same timestamp. */
export const MODEL_COPY_TOLERANCE_MS = 15;
/** Share of line starts that must match before a source counts as a copy. */
export const MODEL_COPY_MIN_SHARE = 0.9;
/** LRCLIB uploads within this many seconds of the track length are usable. */
export const LRCLIB_DURATION_TOLERANCE_S = 2;
/** Max median |offset| for model timing to count as agreeing with a reference. */
export const MODEL_AGREEMENT_MAX_MS = 150;
/** Lines further apart than this are not paired when comparing two files. */
const PAIR_WINDOW_MS = 3000;
/**
 * Same-length LRCLIB uploads that take part in the consensus pick. Voting
 * over only the 8 closest lengths let a minority timing group win on one
 * track, so this covers every same-length upload a search returns.
 */
const LRCLIB_CONSENSUS_MAX = 20;

export interface TimedLine {
  t: number;
  key: string;
}

export interface LrclibRecord {
  id: number;
  duration: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  instrumental?: boolean;
}

export function median(values: number[]): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function normalizeLineText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** Line starts (ms) with normalized text, skipping empty lines. */
export function timedLines(lines: LyricsLine[]): TimedLine[] {
  return lines
    .map(line => ({
      t: Number(line.timestamp) || 0,
      key: normalizeLineText(line.text.map(s => s.text).join('')),
    }))
    .filter(line => line.key);
}

/** Line starts (ms) with normalized text from an LRC string. */
export function timedLinesFromLrc(lrc: string): TimedLine[] {
  return lrc
    .split('\n')
    .map(raw => raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map(match => ({
      t: Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000),
      key: normalizeLineText(match[3]),
    }))
    .filter(line => line.key);
}

/**
 * Signed offsets (a - b, ms) between lines with the same text, pairing each
 * line of `a` with the nearest line of `b` within PAIR_WINDOW_MS.
 */
export function pairedOffsets(a: TimedLine[], b: TimedLine[]): number[] {
  const offsets: number[] = [];
  for (const x of a) {
    let best: number | null = null;
    for (const y of b.filter(line => line.key === x.key)) {
      const d = x.t - y.t;
      if (
        Math.abs(d) < PAIR_WINDOW_MS &&
        (best === null || Math.abs(d) < Math.abs(best))
      ) {
        best = d;
      }
    }
    if (best !== null) offsets.push(best);
  }
  return offsets;
}

/**
 * Median |offset| between two files, or Infinity when too few lines pair up
 * to say anything (fewer than 5, or fewer than 30% of `a`'s lines).
 */
export function timingDistanceMs(a: TimedLine[], b: TimedLine[]): number {
  const offsets = pairedOffsets(a, b);
  if (offsets.length < Math.max(5, Math.ceil(0.3 * a.length))) return Infinity;
  return median(offsets.map(Math.abs));
}

function isWordTimed(lines: LyricsLine[]): boolean {
  return lines.some(
    line =>
      line.text.some(
        s => s.text.trim() && (s.timestamp > 0 || s.endtime > 0),
      ) &&
      (line.isWordSynced ??
        (line.text.length > 1 && !line.text.every(s => s.lineSynced))),
  );
}

function isTimed(lines: LyricsLine[]): boolean {
  return (
    isWordTimed(lines) ||
    lines.some(
      line =>
        line.text.some(s => s.text.trim()) &&
        (line.timestamp > 0 || line.endtime > 0),
    )
  );
}

/** Original (unshifted) lines of a source, see annotateModelAgreement. */
function rawLines(source: LyricsSourceResult): LyricsLine[] {
  return source.modelRawLines ?? source.lines;
}

function sortedStarts(lines: LyricsLine[]): number[] {
  return lines
    .filter(line => line.text.some(s => s.text.trim()))
    .map(line => Number(line.timestamp) || 0)
    .sort((a, b) => a - b);
}

/**
 * Flags sources whose line starts are a copy of a model-generated source
 * (>= 90% of starts within 15 ms). Those are model-timed as well, so they get
 * `byModel` and `modelTimingCopy`. Mutates and returns `sources`.
 */
export function markModelTimingCopies<T extends LyricsSourceResult>(
  sources: T[],
): T[] {
  const models = sources.filter(s => s.byModel && isTimed(rawLines(s)));
  if (!models.length) return sources;
  const modelStarts = models
    .map(m => sortedStarts(rawLines(m)))
    .filter(ref => ref.length >= 4);
  const isCopyOf = (starts: number[], ref: number[]): boolean => {
    const longer = Math.max(starts.length, ref.length);
    if (Math.abs(starts.length - ref.length) > Math.max(2, 0.1 * longer)) {
      return false;
    }
    let hits = 0;
    let j = 0;
    for (const t of starts) {
      while (j < ref.length && ref[j] < t - MODEL_COPY_TOLERANCE_MS) j += 1;
      if (j < ref.length && Math.abs(ref[j] - t) <= MODEL_COPY_TOLERANCE_MS) {
        hits += 1;
      }
    }
    return hits >= MODEL_COPY_MIN_SHARE * starts.length;
  };
  sources
    .filter(source => !source.byModel && isTimed(source.lines))
    .forEach(source => {
      const starts = sortedStarts(source.lines);
      if (
        starts.length >= 4 &&
        modelStarts.some(ref => isCopyOf(starts, ref))
      ) {
        Object.assign(source, { byModel: true, modelTimingCopy: true });
      }
    });
  return sources;
}

/** Shifts every line, word and background timestamp of `lines` by `ms`. */
export function shiftLines(lines: LyricsLine[], ms: number): LyricsLine[] {
  const shift = (v: number) =>
    Number.isFinite(v) && v > 0 ? Math.max(0, v + ms) : v;
  const syllable = <T extends { timestamp: number; endtime: number }>(
    x: T,
  ): T => ({
    ...x,
    timestamp: shift(x.timestamp),
    endtime: shift(x.endtime),
  });
  return lines.map(line => ({
    ...line,
    timestamp: shift(line.timestamp),
    endtime: shift(line.endtime),
    text: line.text.map(syllable),
    backgroundText: line.backgroundText.map(syllable),
    transliteration: line.transliteration?.map(syllable),
    backgroundTransliteration: line.backgroundTransliteration?.map(syllable),
  }));
}

/**
 * Checks every model-timed source against the best human-timed source in the
 * list: the LRCLIB pick first, then any human line-timed file, then any
 * human-timed file.
 *
 * `timingAgreementMs` is the median |line start offset|; Infinity means it
 * could not be checked (no reference, or too few lines pair up). When a
 * word-timed model source agrees (<= MODEL_AGREEMENT_MAX_MS), its timing is
 * moved by the median signed offset so it lines up with the human file
 * (`timingAlignMs`), and the original lines are kept in `modelRawLines`.
 * Recomputed from the original lines each call, so it is idempotent and
 * follows a change of reference. Mutates and returns `sources`.
 */
export function annotateModelAgreement<T extends LyricsSourceResult>(
  sources: T[],
): T[] {
  const human = sources.filter(s => !s.byModel && isTimed(s.lines));
  const reference =
    human.find(s => s.lrclibId !== undefined && !isWordTimed(s.lines)) ||
    human.find(s => !isWordTimed(s.lines)) ||
    human[0];
  const refLines = reference ? timedLines(reference.lines) : [];
  const refKey = reference
    ? `${reference.source}:${reference.lrclibId ?? ''}:${reference.lines.length}`
    : 'none';
  // Same reference as last time: keep the result (and the lines identity).
  const check = (source: T): void => {
    if (source.timingRefKey === refKey) return;
    const raw = rawLines(source);
    const result: Partial<LyricsSourceResult> = {
      timingRefKey: refKey,
      lines: raw,
      timingAlignMs: 0,
      timingAgreementMs: Infinity,
    };
    const mine = timedLines(raw);
    const offsets = refLines.length ? pairedOffsets(mine, refLines) : [];
    if (offsets.length >= Math.max(5, Math.ceil(0.3 * mine.length))) {
      const agreement = median(offsets.map(Math.abs));
      const shift = -Math.round(median(offsets));
      result.timingAgreementMs = agreement;
      if (
        agreement <= MODEL_AGREEMENT_MAX_MS &&
        isWordTimed(raw) &&
        Math.abs(shift) >= 1
      ) {
        result.modelRawLines = raw;
        result.lines = shiftLines(raw, shift);
        result.timingAlignMs = shift;
      }
    }
    Object.assign(source, result);
  };
  sources.filter(source => source.byModel).forEach(check);
  return sources;
}

/**
 * Within a model tier: agrees with a human-timed reference first, then could
 * not be checked, then disagrees.
 */
export function agreementRank(source: LyricsSourceResult): number {
  const ms = source.timingAgreementMs;
  if (ms === undefined || !Number.isFinite(ms)) return 1;
  return ms <= MODEL_AGREEMENT_MAX_MS ? 0 : 2;
}

/**
 * Timing tier, lower is better:
 * 0 human word-timed
 * 1 model word-timed that agrees with a human-timed reference (aligned to it)
 * 2 human line-timed
 * 3 other model timing (disagrees, or could not be checked)
 * 4 unsynced
 */
export function timingTier(source: LyricsSourceResult): number {
  const lines = rawLines(source);
  if (!isTimed(lines)) return 4;
  const word = isWordTimed(lines);
  if (!source.byModel) return word ? 0 : 2;
  return word && agreementRank(source) === 0 ? 1 : 3;
}

function usableLrclib(record: LrclibRecord, durationS: number): boolean {
  return (
    typeof record.syncedLyrics === 'string' &&
    record.syncedLyrics.trim() !== '' &&
    !record.instrumental &&
    Math.abs(Number(record.duration) - durationS) <= LRCLIB_DURATION_TOLERANCE_S
  );
}

/**
 * Picks one synced LRCLIB upload for a track of `durationMs`:
 * only uploads within LRCLIB_DURATION_TOLERANCE_S of the length are used;
 * with three or more, the one whose timing agrees best with the others wins
 * (smallest median of its median |offset| to each other upload), so one
 * upload that runs early or late is not picked just because it was first.
 * Returns null when no synced upload has a matching length.
 */
export function pickLrclibRecord<T extends LrclibRecord>(
  records: T[],
  durationMs: number,
): T | null {
  if (!(durationMs > 0)) return null;
  const durationS = durationMs / 1000;
  const candidates = records
    .filter(r => usableLrclib(r, durationS))
    .map(r => ({ r, lines: timedLinesFromLrc(r.syncedLyrics as string) }))
    .filter(c => c.lines.length > 0)
    .sort(
      (a, b) =>
        Math.abs(Number(a.r.duration) - durationS) -
          Math.abs(Number(b.r.duration) - durationS) ||
        b.lines.length - a.lines.length ||
        Number(a.r.id) - Number(b.r.id),
    )
    .slice(0, LRCLIB_CONSENSUS_MAX);
  if (!candidates.length) return null;
  if (candidates.length < 3) return candidates[0].r;
  let best = candidates[0];
  let bestScore = Infinity;
  for (const c of candidates) {
    const distances = candidates
      .filter(o => o !== c)
      .map(o => timingDistanceMs(c.lines, o.lines));
    const score = median(distances);
    // 1 ms hysteresis keeps the length/completeness order on ties.
    if (score < bestScore - 1) {
      bestScore = score;
      best = c;
    }
  }
  return best.r;
}
