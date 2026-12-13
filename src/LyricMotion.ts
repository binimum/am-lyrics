export interface MotionMetrics {
  rise: number;
  lift: number;
  fontSize: number;
}

type MotionFrame = {
  offset: number;
  easing?: string;
  transform: string;
};

// Remove redundant samples without changing timing or the spring parameters.
// Each coordinate stays within the sub-pixel tolerance (0.04px default, ~1/8th
// of a physical pixel on 3x Retina) of the original piecewise-linear curve.
export function simplifyMotionSamples<T extends { offset: number }>(
  samples: T[],
  coordinates: (sample: T) => number[],
  tolerance = 0.04,
): T[] {
  const values = samples.map(coordinates);
  const retained = new Set([0, samples.length - 1]);
  const visit = (first: number, last: number): void => {
    let largestError = tolerance;
    let split = -1;
    for (let index = first + 1; index < last; index += 1) {
      const progress =
        (samples[index].offset - samples[first].offset) /
        (samples[last].offset - samples[first].offset);
      for (let axis = 0; axis < values[index].length; axis += 1) {
        const interpolated =
          values[first][axis] +
          (values[last][axis] - values[first][axis]) * progress;
        const error = Math.abs(values[index][axis] - interpolated);
        if (error > largestError) {
          largestError = error;
          split = index;
        }
      }
    }
    if (split !== -1) {
      retained.add(split);
      visit(first, split);
      visit(split, last);
    }
  };
  visit(0, samples.length - 1);
  return samples.filter((_, index) => retained.has(index));
}

export const NORMAL_WORD_SPRING_DURATION_MS = 2000;

export function sampleSpring(
  position: number,
  velocity: number,
  time: number,
  frequency: number,
  damping = 0.9 * frequency,
): { position: number; velocity: number } {
  if (time <= 0) return { position, velocity };
  const diff = frequency * frequency - damping * damping;
  if (Math.abs(diff) < 1e-6) {
    const decay = Math.exp(-damping * time);
    const c2 = velocity + damping * position;
    return {
      position: decay * (position + c2 * time),
      velocity: decay * (c2 - damping * (position + c2 * time)),
    };
  }
  if (diff < 0) {
    const root = Math.sqrt(-diff);
    const r1 = -damping + root;
    const r2 = -damping - root;
    const denom = r2 - r1;
    const a = (r2 * position - velocity) / denom;
    const b = (velocity - r1 * position) / denom;
    const e1 = Math.exp(r1 * time);
    const e2 = Math.exp(r2 * time);
    return {
      position: a * e1 + b * e2,
      velocity: a * r1 * e1 + b * r2 * e2,
    };
  }
  const omega = Math.sqrt(diff);
  const decay = Math.exp(-damping * time);
  const cos = Math.cos(omega * time);
  const sin = Math.sin(omega * time);
  return {
    position:
      decay *
      (position * cos + ((velocity + damping * position) / omega) * sin),
    velocity:
      decay *
      (velocity * cos -
        ((damping * velocity + frequency * frequency * position) / omega) *
          sin),
  };
}

export function getSbsLineSpringParams(gapSec: number): {
  frequency: number;
  damping: number;
} {
  const clamped = Math.min(0.75, Math.max(0.2, gapSec));
  const norm = (clamped - 0.2) / 0.55;
  const dampingRatio = 0.82 + (1 - norm) * 0.1;
  const response = 0.58 + norm * 0.17;
  const frequency = (2 * Math.PI) / response;
  return { frequency, damping: dampingRatio * frequency };
}

export function getSpringSettlingDurationMs(
  frequency: number,
  damping: number,
): number {
  const zeta = damping / frequency;
  if (zeta < 1) {
    const settlingSec =
      Math.log(1000 / Math.sqrt(1 - zeta * zeta)) / Math.max(1e-6, damping);
    return Math.round(settlingSec * 1000);
  }
  for (let t = 0.01; t <= 3.0; t += 0.01) {
    const { position, velocity } = sampleSpring(1, 0, t, frequency, damping);
    if (Math.abs(position) < 0.001 && Math.abs(velocity / frequency) < 0.001) {
      return Math.round(t * 1000);
    }
  }
  return 3000;
}

export function getLineChangeSettlingDurationMs(
  gapSec: number,
  isWordSynced: boolean,
): number {
  if (!isWordSynced) {
    return getSpringSettlingDurationMs(10, 9);
  }
  const { frequency, damping } = getSbsLineSpringParams(gapSec);
  return getSpringSettlingDurationMs(frequency, damping);
}

// Scale full 0.1% settling duration to the visible (~95-98%) spring travel
// so pre-scroll arrives right as the next line begins rather than ~1s early.
export function getLineChangeLookAheadMs(
  gapSec: number,
  isWordSynced: boolean,
): number {
  return Math.round(
    getLineChangeSettlingDurationMs(gapSec, isWordSynced) * 0.58,
  );
}

const lineSpringFrames = new Map<
  string,
  Array<{
    transform?: string;
    translate?: string;
  }>
>();

export function createLineSpringFrames(
  position: number,
  velocity: number,
  frequency = 10,
  propertyName: 'transform' | 'translate' = 'transform',
  delay = 0,
  damping = 0.9 * frequency,
  springDurationSec = Math.max(
    0.6,
    Math.min(2.0, getSpringSettlingDurationMs(frequency, damping) / 1000),
  ),
): Array<{
  transform?: string;
  translate?: string;
}> {
  const springDuration = springDurationSec;
  const safeDelay = Math.max(0, delay);
  const totalDuration = springDuration + safeDelay;
  const frameKey = `${position}:${velocity}:${frequency.toFixed(4)}:${damping.toFixed(4)}:${springDuration.toFixed(3)}:${propertyName}:${safeDelay}`;
  const cachedFrames = lineSpringFrames.get(frameKey);
  if (cachedFrames) return cachedFrames;
  const stepCount = Math.max(36, Math.round(totalDuration / 0.025));
  const makeFrame = (y: number) => {
    const cleanY = Math.abs(y) < 1e-4 ? 0 : Number(y.toFixed(3));
    return propertyName === 'translate'
      ? { translate: `0 ${cleanY}px` }
      : { transform: `translate3d(0, ${cleanY}px, 0)` };
  };
  // Emit strictly uniform keyframes without explicit offsets or per-keyframe
  // easing so WebKit Core Animation relies on global linear easing cleanly.
  const frames = Array.from({ length: stepCount + 1 }, (_, index) => {
    if (index === stepCount) return makeFrame(0);
    const time = (totalDuration * index) / stepCount;
    const y =
      time <= safeDelay
        ? position
        : sampleSpring(position, velocity, time - safeDelay, frequency, damping)
            .position;
    return makeFrame(y);
  });
  if (lineSpringFrames.size >= 128)
    lineSpringFrames.delete(lineSpringFrames.keys().next().value!);
  lineSpringFrames.set(frameKey, frames);
  return frames;
}

export function getMotionMetrics(element: HTMLElement): MotionMetrics {
  const style = getComputedStyle(element);
  const fontSize = Number.parseFloat(style.fontSize);
  const riseText = style.getPropertyValue('--char-rise-y').trim() || '-2px';
  const liftText = style.getPropertyValue('--am-lyrics-lift').trim() || '1';
  if (/^-?[\d.]+px$/.test(riseText) && /^-?[\d.]+$/.test(liftText)) {
    const lift = Number(liftText);
    return { rise: Number.parseFloat(riseText) * lift, lift, fontSize };
  }
  // Resolve custom lengths/calc() once, outside the native animation frames.
  const probe = document.createElement('span');
  probe.style.cssText =
    'position:absolute;width:0;height:0;visibility:hidden;pointer-events:none;' +
    'transform:translate(calc(1px * var(--am-lyrics-lift)),calc(var(--char-rise-y) * var(--am-lyrics-lift)))';
  element.append(probe);
  const matrix = getComputedStyle(probe)
    .transform.slice(7, -1)
    .split(',')
    .map(Number);
  probe.remove();
  return { rise: matrix[5], lift: matrix[4], fontSize };
}

// Gecko/WebRender snaps 2D axis-aligned and scale-only text transforms to
// integer device pixels, making small word/character rises visibly stair-step.
// Adding perspective + tiny translateZ keeps rises subpixel-interpolated.
const USE_GECKO_SUBPIXEL_TRANSFORM =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('-moz-orient', 'inline');

function formatRiseTransform(
  xCss: string,
  yCss: string,
  scale?: number,
): string {
  const base = USE_GECKO_SUBPIXEL_TRANSFORM
    ? `perspective(1000px) translate3d(${xCss}, ${yCss}, 0.01px)`
    : `translate3d(${xCss}, ${yCss}, 0)`;
  return scale === undefined ? base : `${base} scale(${scale})`;
}

const normalWordFrames = new Map<number, MotionFrame[]>();

export function getNormalWordFrames(rise: number): MotionFrame[] {
  let frames = normalWordFrames.get(rise);
  if (!frames) {
    // Native whole-word spring: RVA 0x2f4efd, mass 1, stiffness 14, damping 7.
    const samples = Array.from({ length: 65 }, (_, frame) => {
      const progress =
        frame === 64
          ? 1
          : 1 -
            sampleSpring(
              1,
              0,
              ((NORMAL_WORD_SPRING_DURATION_MS / 1000) * frame) / 64,
              Math.sqrt(14),
              3.5,
            ).position;
      return {
        offset: frame / 64,
        y: rise * progress,
      };
    });
    frames = simplifyMotionSamples(samples, sample => [sample.y]).map(
      ({ offset, y }) => ({
        offset,
        transform: formatRiseTransform('0', `${y}px`),
      }),
    );
    if (normalWordFrames.size >= 32)
      normalWordFrames.delete(normalWordFrames.keys().next().value!);
    normalWordFrames.set(rise, frames);
  }
  return frames;
}

function springProgress(time: number, response: number): number {
  if (time <= 0) return 0;
  // Unit-mass critically damped spring, omega = 2 pi / response.
  // Native constructor: RVA 0x1559b0. Exact step response, no frame integration.
  const phase = (2 * Math.PI * time) / Math.max(0.001, response);
  return 1 - (1 + phase) * Math.exp(-phase);
}

// Repeated durations share sampled curves; bound memory across songs.
const characterFrames = new Map<string, MotionFrame[]>();

function formatPxValue(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-4) return 0;
  return Number(value.toFixed(4));
}

function formatScaleValue(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-5) return 0;
  return Number(value.toFixed(5));
}

export function getCharacterFrames(
  duration: number,
  count: number,
  index: number,
  cjk: boolean,
  metrics: MotionMetrics,
  glyphRelX?: number,
): MotionFrame[] {
  const hold = (2 * duration) / count;
  const response = Math.min(3, duration);
  const emphasis = cjk ? 0 : Math.max(0, Math.min(duration - 1, 1));
  const spanDuration = Math.max(hold + response * 2, cjk ? 3 : 0);
  let glyphKey: number | string = 0;
  if (emphasis) {
    glyphKey =
      glyphRelX !== undefined ? Math.round(glyphRelX * 2) / 2 : `i${index}`;
  }
  const frameKey = `${duration}:${count}:${glyphKey}:${cjk}:${metrics.rise}:${metrics.lift}:${metrics.fontSize}`;
  let frames = characterFrames.get(frameKey);
  if (!frames) {
    const sampleCount = 120;
    const baseRelX =
      glyphRelX !== undefined
        ? glyphRelX
        : (index - (count - 1) / 2) * 0.5 * metrics.fontSize;
    const samples = Array.from({ length: sampleCount + 1 }, (_, frame) => {
      const time = (spanDuration * frame) / sampleCount;
      const finished = frame === sampleCount;
      let rise = cjk
        ? 1 - sampleSpring(1, 0, time, Math.sqrt(14), 3.5).position
        : springProgress(time, response);
      if (finished) rise = 1;
      const envelope = finished
        ? 0
        : springProgress(time, response) *
          (1 - springProgress(time - hold, response));
      const x = baseRelX * 0.14 * emphasis * envelope * metrics.lift;
      const lift = 2.0 * emphasis * envelope;
      return {
        offset: frame / sampleCount,
        x,
        y: 0.92 * metrics.rise * rise - lift * metrics.lift,
        scale: 1 + 0.14 * emphasis * envelope,
      };
    });
    // Bound scale error in pixels too, allowing for a glyph's full ink height.
    frames = simplifyMotionSamples(
      samples,
      sample => [sample.x, sample.y, sample.scale * metrics.fontSize * 2],
      0.02,
    ).map(({ offset, x, y, scale }) => ({
      offset,
      easing: 'linear',
      transform: formatRiseTransform(
        `${formatPxValue(x)}px`,
        `${formatPxValue(y)}px`,
        formatScaleValue(scale),
      ),
    }));
    if (characterFrames.size >= 128) {
      characterFrames.delete(characterFrames.keys().next().value!);
    }
    characterFrames.set(frameKey, frames);
  }
  return frames;
}

export function createBackgroundVocalFrames(
  fromOpacity: number,
  toOpacity: number,
  fromY: number,
  toY: number,
  fromScale: number,
  toScale: number,
  expanding: boolean,
  durationMs: number,
): Array<{ opacity: number; transform: string }> {
  const safeDurationMs = Math.max(16, durationMs);
  const durationSec = safeDurationMs / 1000;
  const stepCount = Math.max(20, Math.round(safeDurationMs / 25));
  const enterFreq = Math.sqrt(30);
  const enterDamping = 4.5;
  return Array.from({ length: stepCount + 1 }, (_, index) => {
    let progress = 1;
    if (index < stepCount) {
      const timeSec = (durationSec * index) / stepCount;
      progress = expanding
        ? 1 - sampleSpring(1, 0, timeSec, enterFreq, enterDamping).position
        : springProgress(timeSec, 0.2);
    }
    const opacity = Math.min(
      1,
      Math.max(0, fromOpacity + (toOpacity - fromOpacity) * progress),
    );
    const y = fromY + (toY - fromY) * progress;
    const scale = fromScale + (toScale - fromScale) * progress;
    return {
      opacity: Number(opacity.toFixed(4)),
      transform: `translate3d(0, ${formatPxValue(y)}px, 0) scale(${formatScaleValue(scale)})`,
    };
  });
}

const wordGlowFrames = new Map<
  string,
  Array<{ offset: number; opacity: number; easing: string }>
>();

export function createWordGlowFrames(
  durationSec: number,
  holdSec: number,
  peakOpacity: number,
): Array<{ offset: number; opacity: number; easing: string }> {
  if (peakOpacity <= 0) {
    return [
      { offset: 0, opacity: 0, easing: 'linear' },
      { offset: 1, opacity: 0, easing: 'linear' },
    ];
  }
  const response = Math.min(3, Math.max(0.05, durationSec));
  const deglowResponse = 1.5;
  const spanDuration = Math.max(
    holdSec + response * 2,
    holdSec + deglowResponse * 1.5,
  );
  const key = `${response.toFixed(3)}:${holdSec.toFixed(3)}:${peakOpacity.toFixed(3)}:${spanDuration.toFixed(3)}`;
  let frames = wordGlowFrames.get(key);
  if (!frames) {
    const sampleCount = 72;
    const peakAtRelease = peakOpacity * springProgress(holdSec, response);
    const samples = Array.from({ length: sampleCount + 1 }, (_, frame) => {
      const time = (spanDuration * frame) / sampleCount;
      let opacity = 0;
      if (frame < sampleCount) {
        opacity =
          time <= holdSec
            ? peakOpacity * springProgress(time, response)
            : peakAtRelease *
              (1 - springProgress(time - holdSec, deglowResponse));
      }
      return {
        offset: frame / sampleCount,
        opacity: Number(Math.max(0, opacity).toFixed(4)),
      };
    });
    frames = simplifyMotionSamples(samples, s => [s.opacity * 255], 0.5).map(
      ({ offset, opacity }) => ({
        offset,
        opacity,
        easing: 'linear',
      }),
    );
    if (wordGlowFrames.size >= 128)
      wordGlowFrames.delete(wordGlowFrames.keys().next().value!);
    wordGlowFrames.set(key, frames);
  }
  return frames;
}

const touchSpringFramesCache = new Map<string, Array<{ transform: string }>>();

export function createTouchSpringFrames(
  fromScale: number,
  toScale: number,
  pressing: boolean,
): Array<{ transform: string }> {
  const key = `${fromScale.toFixed(3)}:${toScale.toFixed(3)}:${pressing ? 1 : 0}`;
  const cached = touchSpringFramesCache.get(key);
  if (cached) return cached;
  // iOS 27.2.1: press (mass 1, stiffness 322, damping 24),
  // release (mass 2, stiffness 300, damping 50).
  const durationSec = pressing ? 0.28 : 0.36;
  const freq = Math.sqrt(pressing ? 322 : 150);
  const damping = pressing ? 12 : 12.5;
  const stepCount = Math.max(18, Math.round(durationSec / 0.016));
  const delta = fromScale - toScale;
  const frames = Array.from({ length: stepCount + 1 }, (_, index) => {
    const scale =
      index === stepCount
        ? toScale
        : toScale +
          sampleSpring(
            delta,
            0,
            (durationSec * index) / stepCount,
            freq,
            damping,
          ).position;
    return {
      transform: `scale(${formatScaleValue(scale)})`,
    };
  });
  if (touchSpringFramesCache.size >= 64) {
    touchSpringFramesCache.delete(touchSpringFramesCache.keys().next().value!);
  }
  touchSpringFramesCache.set(key, frames);
  return frames;
}

const secondaryTrackRevealCache: Partial<
  Record<'show' | 'hide', Array<{ transform: string }>>
> = {};

export function createSecondaryTrackRevealFrames(
  showing: boolean,
): Array<{ transform: string }> {
  const cacheKey = showing ? 'show' : 'hide';
  const cached = secondaryTrackRevealCache[cacheKey];
  if (cached) return cached;
  const durationSec = 0.45;
  const stepCount = 28;
  const freq = Math.sqrt(showing ? 150 : 130);
  const damping = 15;
  const fromY = showing ? -6 : 0;
  const toY = showing ? 0 : -6;
  const frames = Array.from({ length: stepCount + 1 }, (_, index) => {
    const progress =
      index === stepCount
        ? 1
        : 1 -
          sampleSpring(1, 0, (durationSec * index) / stepCount, freq, damping)
            .position;
    const y = fromY + (toY - fromY) * progress;
    return {
      transform: `translate3d(0, ${formatPxValue(y)}px, 0)`,
    };
  });
  secondaryTrackRevealCache[cacheKey] = frames;
  return frames;
}

const wordReflowSpringCache: Partial<
  Record<'show' | 'hide', Array<{ offset: number; progress: number }>>
> = {};

export function createWordReflowFrames(
  dx: number,
  dy: number,
  showing: boolean,
): Array<{ offset: number; easing: string; translate: string }> {
  const cacheKey = showing ? 'show' : 'hide';
  let curve = wordReflowSpringCache[cacheKey];
  if (!curve) {
    const durationSec = 0.45;
    const stepCount = 30;
    const freq = Math.sqrt(showing ? 150 : 120);
    const damping = 15;
    const samples = Array.from({ length: stepCount + 1 }, (_, index) => ({
      offset: index / stepCount,
      progress:
        index === stepCount
          ? 0
          : sampleSpring(1, 0, (durationSec * index) / stepCount, freq, damping)
              .position,
    }));
    curve = simplifyMotionSamples(
      samples,
      sample => [sample.progress * 100],
      0.04,
    );
    wordReflowSpringCache[cacheKey] = curve;
  }
  return curve.map(({ offset, progress }) => ({
    offset,
    easing: 'linear',
    translate: `${formatPxValue(dx * progress)}px ${formatPxValue(dy * progress)}px`,
  }));
}
