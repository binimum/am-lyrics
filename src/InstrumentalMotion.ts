import { simplifyMotionSamples } from './LyricMotion.js';
import type { LyricsLine } from './LyricsSources.js';

export const INSTRUMENTAL_THRESHOLD_MS = 7000;

const GAP_ENTRY_FADE_MS = 800;
const GAP_DOT_STAGGER_MS = 60;
const GAP_COUNTDOWN_START_MS = 1000;
const GAP_BREATH_SETTLE_PAD_MS = 200;
export const GAP_COLLAPSE_LEAD_MS = 500;
export const GAP_EXIT_LEAD_MS = 1300;
export const GAP_EXIT_TRAIL_MS = 250;
const GAP_EXIT_STAGE1_MS = 1000;
const GAP_EXIT_SCALE_STAGE2_MS = 300;
const GAP_EXIT_OPACITY_STAGE2_MS = 500;
const GAP_BREATH_MIN_SCALE = 0.9;
const GAP_BREATH_MAX_SCALE = 1.2;
const GAP_EXIT_MIN_SCALE = 0.2;

export interface InstrumentalGap {
  insertBeforeIndex: number;
  gapStart: number;
  gapEnd: number;
}

export function findInstrumentalGaps(lines: LyricsLine[]): InstrumentalGap[] {
  if (!lines.length) return [];
  const gaps: InstrumentalGap[] = [];
  // Start-of-song gap
  const first = lines[0];
  if (first.timestamp >= INSTRUMENTAL_THRESHOLD_MS) {
    gaps.push({ insertBeforeIndex: 0, gapStart: 0, gapEnd: first.timestamp });
  }

  // Track all vocal tails, including backing lines that overlap a later lead.
  let vocalEnd = 0;
  lines.forEach((line, index) => {
    if (index > 0 && line.timestamp - vocalEnd >= INSTRUMENTAL_THRESHOLD_MS) {
      gaps.push({
        insertBeforeIndex: index,
        gapStart: vocalEnd,
        gapEnd: line.timestamp,
      });
    }
    vocalEnd = Math.max(line.endtime, vocalEnd);
    line.text.forEach(syllable => {
      vocalEnd = Math.max(vocalEnd, syllable.endtime);
    });
    line.backgroundText.forEach(syllable => {
      vocalEnd = Math.max(vocalEnd, syllable.endtime);
    });
  });

  return gaps;
}

export interface InstrumentalMotion {
  animations: Animation[];
  exitStart: number;
  end: number;
}

function cubicBezierY(
  progress: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const tClamp = Math.min(1, Math.max(0, progress));
  // Solve x(u) = tClamp via Newton/bisection then evaluate y(u).
  let low = 0;
  let high = 1;
  let u = tClamp;
  for (let i = 0; i < 10; i += 1) {
    const inv = 1 - u;
    const x =
      3 * inv * inv * u * x1 + 3 * inv * u * u * x2 + u * u * u - tClamp;
    if (Math.abs(x) < 1e-4) break;
    if (x < 0) low = u;
    else high = u;
    u = (low + high) * 0.5;
  }
  const inv = 1 - u;
  return 3 * inv * inv * u * y1 + 3 * inv * u * u * y2 + u * u * u;
}

function createQuantizedBreathScaleAt(time: number, exitStart: number): number {
  const usableDurSec = Math.max(0.8, exitStart / 1000);
  const breathCount = Math.max(1, Math.floor(usableDurSec * 0.25));
  const halfBreathMs = (usableDurSec / breathCount) * 0.5 * 1000;
  const cycleMs = halfBreathMs * 2;
  const clamped = Math.min(Math.max(0, time), exitStart);
  const rawIndex = Math.floor(clamped / cycleMs);
  const cycleIndex =
    clamped >= cycleMs * breathCount && rawIndex > 0 ? rawIndex - 1 : rawIndex;
  const local = clamped - cycleIndex * cycleMs;
  const goingUp = local < halfBreathMs;
  const segTime = goingUp ? local : local - halfBreathMs;
  const animDur = Math.max(100, halfBreathMs - GAP_BREATH_SETTLE_PAD_MS * 2);
  let t = 0;
  if (segTime <= GAP_BREATH_SETTLE_PAD_MS) {
    t = 0;
  } else if (segTime >= GAP_BREATH_SETTLE_PAD_MS + animDur) {
    t = 1;
  } else {
    const p = (segTime - GAP_BREATH_SETTLE_PAD_MS) / animDur;
    t = 0.5 * (1 - Math.cos(Math.PI * p));
  }
  return goingUp
    ? GAP_BREATH_MIN_SCALE + (GAP_BREATH_MAX_SCALE - GAP_BREATH_MIN_SCALE) * t
    : GAP_BREATH_MAX_SCALE + (GAP_BREATH_MIN_SCALE - GAP_BREATH_MAX_SCALE) * t;
}

function createDotScaleFrames(exitStart: number, end: number) {
  const stage1End = Math.min(end, exitStart + GAP_EXIT_STAGE1_MS);
  const stage2End = Math.min(end, stage1End + GAP_EXIT_SCALE_STAGE2_MS);
  const times = new Set<number>([0, exitStart, stage1End, stage2End, end]);
  for (let t = 0; t < exitStart; t += 300) times.add(t);
  for (let t = exitStart; t <= stage2End; t += 30) times.add(t);

  const breathAtExit = createQuantizedBreathScaleAt(exitStart, exitStart);
  const rawFrames = [...times]
    .filter(t => t >= 0 && t <= end)
    .sort((a, b) => a - b)
    .map(time => {
      let scale = createQuantizedBreathScaleAt(time, exitStart);
      if (time >= exitStart) {
        if (time <= stage1End) {
          const s1 = cubicBezierY(
            (time - exitStart) / Math.max(1, stage1End - exitStart),
            0.25,
            0.1,
            0.25,
            1,
          );
          scale = breathAtExit + (GAP_BREATH_MAX_SCALE - breathAtExit) * s1;
        } else if (time <= stage2End) {
          const s2 = cubicBezierY(
            (time - stage1End) / Math.max(1, stage2End - stage1End),
            0.42,
            0,
            1,
            1,
          );
          scale =
            GAP_BREATH_MAX_SCALE +
            (GAP_EXIT_MIN_SCALE - GAP_BREATH_MAX_SCALE) * s2;
        } else {
          scale = GAP_EXIT_MIN_SCALE;
        }
      }
      return {
        offset: end > 0 ? time / end : 0,
        scale,
        transform: `scale(${Number(scale.toFixed(4))})`,
      };
    });

  const simplified =
    rawFrames.length > 2
      ? simplifyMotionSamples(rawFrames, sample => [sample.scale], 0.002)
      : rawFrames;

  return simplified.map(({ offset, transform }) => ({ offset, transform }));
}

export function createInstrumentalMotion(
  layer: HTMLElement,
  dots: HTMLElement[],
  duration: number,
  collapseLeadMs: number,
  exitLeadMs: number,
  reduceMotion: boolean,
): InstrumentalMotion {
  const safeExitLead = Math.max(GAP_EXIT_STAGE1_MS, exitLeadMs);
  const exitStart = Math.max(
    GAP_ENTRY_FADE_MS,
    duration - collapseLeadMs - safeExitLead,
  );
  const fadeOutStart = exitStart + GAP_EXIT_STAGE1_MS;
  const end = Math.min(duration, fadeOutStart + GAP_EXIT_OPACITY_STAGE2_MS);
  const fadeInEnd = Math.min(exitStart, GAP_ENTRY_FADE_MS);

  const safeEnd = Math.max(1, end);
  const fadeOutOffset = Math.min(1, fadeOutStart / safeEnd);
  const layerFrames: Array<{
    offset: number;
    opacity: number;
    easing?: string;
  }> = reduceMotion
    ? [
        { offset: 0, opacity: 0, easing: 'linear' },
        {
          offset: Math.min(fadeOutOffset, fadeInEnd / safeEnd),
          opacity: 1,
          easing: 'linear',
        },
        { offset: fadeOutOffset, opacity: 1, easing: 'ease-in' },
        { offset: 1, opacity: 0 },
      ]
    : [
        { offset: 0, opacity: 1, easing: 'linear' },
        { offset: fadeOutOffset, opacity: 1, easing: 'ease-in' },
        { offset: 1, opacity: 0 },
      ];

  const animations: Animation[] = [
    layer.animate(layerFrames, {
      duration: safeEnd,
      fill: 'both',
      easing: 'linear',
    }),
  ];

  // Countdown fill starts at +1.0s across (exitStart - 1.0s), filling each dot
  // linearly 0.25 -> 1.0 over (dotSlotDuration - 0.1s), following a staggered
  // 0.8s linear fade-in (0 -> 0.25).
  const dotScaleFrames = reduceMotion
    ? null
    : createDotScaleFrames(exitStart, safeEnd);
  const countdownStart = Math.min(exitStart, GAP_COUNTDOWN_START_MS);
  const usableFill = Math.max(300, exitStart - countdownStart);
  const slotDuration = usableFill / Math.max(1, dots.length);
  dots.forEach((dot, index) => {
    if (dotScaleFrames) {
      animations.push(
        dot.animate(dotScaleFrames, {
          duration: safeEnd,
          fill: 'both',
        }),
      );
    }
    const dotDelay = Math.min(exitStart * 0.5, index * GAP_DOT_STAGGER_MS);
    const dotFadeInEnd = Math.min(safeEnd, dotDelay + GAP_ENTRY_FADE_MS);
    const slotDelay = Math.max(
      dotFadeInEnd,
      countdownStart + index * slotDuration,
    );
    const fillEnd = Math.min(
      safeEnd,
      slotDelay + Math.max(50, slotDuration - 100),
    );
    const toOffset = (t: number) => Math.min(1, Math.max(0, t / safeEnd));
    const entryStartOff = toOffset(dotDelay);
    const entryEndOff = Math.max(entryStartOff, toOffset(dotFadeInEnd));
    const fillStartOff = Math.max(entryEndOff, toOffset(slotDelay));
    const fillEndOff = Math.max(fillStartOff, toOffset(fillEnd));
    const opacityFrames: Array<{
      offset: number;
      opacity: number;
      easing?: string;
    }> = [];
    if (entryStartOff > 0) {
      opacityFrames.push({ offset: 0, opacity: 0, easing: 'linear' });
    }
    opacityFrames.push(
      { offset: entryStartOff, opacity: 0, easing: 'linear' },
      { offset: entryEndOff, opacity: 0.25, easing: 'linear' },
    );
    if (fillStartOff > entryEndOff) {
      opacityFrames.push({
        offset: fillStartOff,
        opacity: 0.25,
        easing: 'linear',
      });
    }
    opacityFrames.push({ offset: fillEndOff, opacity: 1, easing: 'linear' });
    if (fillEndOff < 1) {
      opacityFrames.push({ offset: 1, opacity: 1 });
    }
    animations.push(
      dot.animate(opacityFrames, {
        duration: safeEnd,
        fill: 'both',
        easing: 'linear',
      }),
    );
  });

  return { animations, exitStart, end };
}
