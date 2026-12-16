import { expect } from '@open-wc/testing';
import type { LyricsLine, LyricsSourceResult } from '../src/LyricsSources.js';
import {
  agreementRank,
  annotateModelAgreement,
  markModelTimingCopies,
  pickLrclibRecord,
  shiftLines,
  timingTier,
} from '../src/SourceTiming.js';
import type { LrclibRecord } from '../src/SourceTiming.js';

const TEXTS = [
  'first line here',
  'second line goes',
  'third one now',
  'fourth line again',
  'fifth line of it',
  'sixth line comes',
  'seventh line too',
  'eighth and last',
];
// Uneven gaps so a constant shift cannot pair a line with its neighbour.
const STARTS = [5000, 8100, 11900, 14200, 18800, 21300, 25700, 28400];

function lineTimed(t: number, text: string): LyricsLine {
  return {
    text: [{ text, part: false, timestamp: 0, endtime: 0, lineSynced: true }],
    background: false,
    backgroundText: [],
    oppositeTurn: false,
    timestamp: t,
    endtime: t + 2000,
    isWordSynced: false,
  };
}

function wordTimed(t: number, text: string): LyricsLine {
  const words = text.split(' ');
  return {
    text: words.map((w, i) => ({
      text: i < words.length - 1 ? `${w} ` : w,
      part: false,
      timestamp: t + i * 300,
      endtime: t + (i + 1) * 300,
    })),
    background: false,
    backgroundText: [],
    oppositeTurn: false,
    timestamp: t,
    endtime: t + words.length * 300,
    isWordSynced: true,
  };
}

function plain(text: string): LyricsLine {
  return { ...lineTimed(0, text), timestamp: 0, endtime: 0 };
}

const lines = (
  make: (t: number, text: string) => LyricsLine,
  shiftMs = 0,
  jitter: number[] = [],
) => STARTS.map((t, i) => make(t + shiftMs + (jitter[i] ?? 0), TEXTS[i]));

const lrc = (shiftMs: number) =>
  STARTS.map((t, i) => {
    const ms = t + shiftMs;
    const m = Math.floor(ms / 60000);
    const s = ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
    return `[${String(m).padStart(2, '0')}:${s}] ${TEXTS[i]}`;
  }).join('\n');

const rec = (id: number, duration: number, shiftMs: number): LrclibRecord => ({
  id,
  duration,
  syncedLyrics: lrc(shiftMs),
  plainLyrics: TEXTS.join('\n'),
  instrumental: false,
});

const byRank = (a: LyricsSourceResult, b: LyricsSourceResult) =>
  timingTier(a) - timingTier(b) || agreementRank(a) - agreementRank(b);

describe('pickLrclibRecord', () => {
  it('ignores uploads whose length does not match the track', () => {
    expect(pickLrclibRecord([rec(1, 181, 0), rec(2, 29, 0)], 158757)).to.equal(
      null,
    );
    expect(pickLrclibRecord([rec(1, 181, 0)], 0)).to.equal(null);
  });

  it('takes the closest length when fewer than three uploads match', () => {
    const picked = pickLrclibRecord([rec(1, 160.5, 0), rec(2, 159, 0)], 158757);
    expect(picked?.id).to.equal(2);
  });

  it('picks the timing most uploads agree on, not the exact-length outlier', () => {
    // Three copies of an upload that runs 270 ms early, one with the exact
    // length and the lowest id, against five uploads that agree.
    const records = [
      rec(6565876, 159.0, -270),
      rec(36758357, 159.0, -270),
      rec(26782341, 158.775, -270),
      rec(9302300, 159.0, 0),
      rec(20956870, 158.798, 0),
      rec(20831810, 158.757, 0),
      rec(21767509, 158.72, 0),
      rec(27185892, 158.757, 5),
    ];
    const picked = pickLrclibRecord(records, 159000);
    expect([9302300, 20956870, 20831810, 21767509, 27185892]).to.include(
      picked?.id,
    );
  });

  it('skips instrumental and unsynced uploads', () => {
    const records: LrclibRecord[] = [
      { ...rec(1, 159, 0), instrumental: true },
      { ...rec(2, 159, 0), syncedLyrics: null },
      rec(3, 159, 0),
    ];
    expect(pickLrclibRecord(records, 159000)?.id).to.equal(3);
  });
});

describe('markModelTimingCopies', () => {
  it('flags a source whose line starts copy a model-generated file', () => {
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 120),
    };
    const copy: LyricsSourceResult = {
      source: 'Apple',
      lines: lines(wordTimed, 120, [3, -4, 0, 10, -2, 0, 1, 0]),
    };
    const own: LyricsSourceResult = {
      source: 'Musixmatch',
      lines: lines(lineTimed, 0, [0, 40, -30, 0, 60, -10, 0, 20]),
    };
    markModelTimingCopies([model, copy, own]);
    expect(copy.byModel).to.equal(true);
    expect(copy.modelTimingCopy).to.equal(true);
    expect(own.byModel).to.equal(undefined);
  });

  it('leaves sources alone when there is no model-generated file', () => {
    const a: LyricsSourceResult = { source: 'Apple', lines: lines(wordTimed) };
    markModelTimingCopies([a]);
    expect(a.byModel).to.equal(undefined);
  });
});

describe('annotateModelAgreement and ranking', () => {
  it('aligns model word timing that agrees with the LRCLIB pick and ranks it above line timing', () => {
    const lrclib: LyricsSourceResult = {
      source: 'LRCLIB',
      lrclibId: 9302300,
      lines: lines(lineTimed),
    };
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 120, [0, 20, -15, 0, 10, -5, 0, 30]),
    };
    annotateModelAgreement([lrclib, model]);
    expect(model.timingAgreementMs).to.be.at.most(150);
    expect(model.timingAlignMs).to.equal(-120);
    expect(model.lines[0].timestamp).to.equal(STARTS[0]);
    expect(model.lines[0].text[1].timestamp).to.equal(STARTS[0] + 300);
    expect(timingTier(model)).to.equal(1);
    expect(timingTier(lrclib)).to.equal(2);
    expect([lrclib, model].sort(byRank)[0]).to.equal(model);
  });

  it('keeps model timing that disagrees below human line timing, unshifted', () => {
    const lrclib: LyricsSourceResult = {
      source: 'LRCLIB',
      lrclibId: 1,
      lines: lines(lineTimed),
    };
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 520),
    };
    annotateModelAgreement([lrclib, model]);
    expect(model.timingAgreementMs).to.equal(520);
    expect(model.timingAlignMs).to.equal(0);
    expect(model.lines[0].timestamp).to.equal(STARTS[0] + 520);
    expect(timingTier(model)).to.equal(3);
    expect([model, lrclib].sort(byRank)[0]).to.equal(lrclib);
  });

  it('ranks human word timing first', () => {
    const human: LyricsSourceResult = {
      source: 'lrc.red',
      lines: lines(wordTimed),
    };
    const lrclib: LyricsSourceResult = {
      source: 'LRCLIB',
      lrclibId: 1,
      lines: lines(lineTimed),
    };
    const model: LyricsSourceResult = {
      source: 'Apple',
      byModel: true,
      lines: lines(wordTimed, 100),
    };
    const sources = [model, lrclib, human];
    annotateModelAgreement(sources);
    expect(sources.sort(byRank)[0]).to.equal(human);
  });

  it('still prefers unverified model timing over plain text', () => {
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 100),
    };
    const text: LyricsSourceResult = {
      source: 'LRCLIB (unsynced)',
      lines: TEXTS.map(plain),
    };
    const sources = [text, model];
    annotateModelAgreement(sources);
    expect(model.timingAgreementMs).to.equal(Infinity);
    expect(timingTier(model)).to.equal(3);
    expect(timingTier(text)).to.equal(4);
    expect(sources.sort(byRank)[0]).to.equal(model);
  });

  it('does not shift twice when run again with the same reference', () => {
    const lrclib: LyricsSourceResult = {
      source: 'LRCLIB',
      lrclibId: 1,
      lines: lines(lineTimed),
    };
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 100),
    };
    annotateModelAgreement([lrclib, model]);
    const first = model.lines;
    annotateModelAgreement([lrclib, model]);
    expect(model.lines).to.equal(first);
    expect(model.lines[0].timestamp).to.equal(STARTS[0]);
  });

  it('treats a copy of model timing like the model itself', () => {
    const lrclib: LyricsSourceResult = {
      source: 'LRCLIB',
      lrclibId: 1,
      lines: lines(lineTimed),
    };
    const model: LyricsSourceResult = {
      source: 'lrc.red',
      byModel: true,
      lines: lines(wordTimed, 520),
    };
    const copy: LyricsSourceResult = {
      source: 'Apple',
      lines: lines(wordTimed, 520),
    };
    const sources = [copy, model, lrclib];
    markModelTimingCopies(sources);
    annotateModelAgreement(sources);
    expect(copy.byModel).to.equal(true);
    expect(sources.sort(byRank)[0]).to.equal(lrclib);
  });
});

describe('shiftLines', () => {
  it('moves line and word times and leaves zero (unset) times alone', () => {
    const [moved] = shiftLines([wordTimed(1000, 'a b')], -250);
    expect(moved.timestamp).to.equal(750);
    expect(moved.text.map(s => s.timestamp)).to.deep.equal([750, 1050]);
    const [still] = shiftLines([plain('x')], -250);
    expect(still.timestamp).to.equal(0);
  });
});
