import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO, SILENCE_DB, LoudnessBaseline, loudnessFeatures, measureLevels,
  parseLevels, pendingSegment,
} from '../src/audio.mjs';

const line = (i, t, v) => `frame:${i}    pts:${i * 24000}  pts_time:${t}\n`
  + `lavfi.astats.Overall.RMS_level=${v}`;
const series = (vals, from = 0) =>
  vals.map((v, i) => line(i, (from + i * 0.5).toFixed(4), v)).join('\n');

// ---- parsing -----------------------------------------------------------------

test('a level series parses to timed readings', () => {
  assert.deepEqual(parseLevels(series([-30, -24.5])), [
    { t: 0, db: -30 }, { t: 0.5, db: -24.5 },
  ]);
});

test('silence becomes the floor, not NaN', () => {
  // Number('-inf') is NaN, which would poison every mean downstream.
  const got = parseLevels(series(['-inf', -20]));
  assert.deepEqual(got, [{ t: 0, db: SILENCE_DB }, { t: 0.5, db: -20 }]);
  assert.ok(got.every((g) => Number.isFinite(g.db)));
});

test('a level below the floor is clamped to it', () => {
  assert.deepEqual(parseLevels(series([-200])), [{ t: 0, db: SILENCE_DB }]);
});

test('nan is dropped, because it is a failed measurement not a quiet one', () => {
  assert.deepEqual(parseLevels(series(['nan', -20])), [{ t: 0.5, db: -20 }]);
});

test('a header with no level does not borrow the next chunk time', () => {
  // frame 0 has no level line; its reading must vanish rather than pair with
  // frame 1's value and report the wrong timestamp.
  const s = 'frame:0    pts:0  pts_time:0\n'
    + 'frame:1    pts:24000  pts_time:0.5\nlavfi.astats.Overall.RMS_level=-20';
  assert.deepEqual(parseLevels(s), [{ t: 0.5, db: -20 }]);
});

test('a level with no header before it is ignored', () => {
  assert.deepEqual(parseLevels('lavfi.astats.Overall.RMS_level=-20'), []);
});

test('a second level after a completed pair is ignored, not re-timed', () => {
  // The header must be consumed, not left set. Keeping it would pair a stray
  // level line with the previous chunk's timestamp and invent a reading at a
  // time that already has one.
  const s = 'frame:0    pts:0  pts_time:0\nlavfi.astats.Overall.RMS_level=-20\n'
    + 'lavfi.astats.Overall.RMS_level=-44';
  assert.deepEqual(parseLevels(s), [{ t: 0, db: -20 }]);
});

test('empty and junk input give no readings, not a throw', () => {
  assert.deepEqual(parseLevels(''), []);
  assert.deepEqual(parseLevels(undefined), []);
  assert.deepEqual(parseLevels('ffmpeg version 7.1\nsome other line'), []);
});

// ---- the baseline ------------------------------------------------------------

const chunks = (n, db) => Array.from({ length: n }, (_, i) => ({ t: i * 0.5, db }));

test('a baseline is not ready before 30 seconds of audio', () => {
  const b = new LoudnessBaseline();
  b.push(chunks(59, -30));            // 29.5s
  assert.equal(b.ready, false);
  assert.equal(b.db, null);
  b.push(chunks(1, -30));
  assert.equal(b.ready, true);
});

test('the baseline is a median, so one scream does not move it', () => {
  const b = new LoudnessBaseline();
  b.push(chunks(60, -30));
  b.push(chunks(20, -5));             // ten seconds of shouting
  assert.equal(b.db, -30, 'a mean would have been dragged up by about 6 dB');
});

test('the baseline forgets, so it tracks a channel that gets louder', () => {
  const b = new LoudnessBaseline({ windowSec: 30 });   // capacity 60
  b.push(chunks(60, -40));
  assert.equal(b.db, -40);
  b.push(chunks(60, -20));
  assert.equal(b.db, -20, 'the old readings must have been evicted');
});

test('silence is excluded from the baseline when there is voiced audio', () => {
  // A muted five minutes would otherwise make ordinary speech look like a scream.
  const b = new LoudnessBaseline();
  b.push(chunks(40, SILENCE_DB));
  b.push(chunks(20, -25));
  assert.equal(b.db, -25);
});

test('an all-but-silent channel still reports a baseline rather than null', () => {
  const b = new LoudnessBaseline();
  b.push(chunks(60, SILENCE_DB));
  b.push(chunks(4, -25));             // under the 10-reading voiced minimum
  assert.equal(b.db, SILENCE_DB, 'falls back to all readings rather than 4 of them');
});

// ---- the features ------------------------------------------------------------

test('rmsDelta is a dB difference, so +6 means about twice as loud', () => {
  const f = loudnessFeatures(chunks(8, -24), -30);
  assert.equal(f.rmsDelta, 6);
  assert.equal(f.measured, true);
  assert.equal(f.chunks, 8);
});

test('quiet audio gives a negative delta', () => {
  assert.equal(loudnessFeatures(chunks(8, -42), -30).rmsDelta, -12);
});

test('the median does not depend on the order the readings arrived in', () => {
  // Readings come in time order, which is not value order. Taking the middle
  // ELEMENT instead of the middle VALUE would read this window as 20 dB below
  // baseline when it is exactly at it.
  const unordered = [-10, -50, -30].map((db, i) => ({ t: i * 0.5, db }));
  assert.equal(loudnessFeatures(unordered, -30).rmsDelta, 0);
  const shuffled = [-50, -30, -10].map((db, i) => ({ t: i * 0.5, db }));
  assert.equal(loudnessFeatures(shuffled, -30).rmsDelta, 0);
});

test('onset is the largest rise, and ignores falls', () => {
  const rising = [-40, -40, -18, -20].map((db, i) => ({ t: i * 0.5, db }));
  assert.equal(loudnessFeatures(rising, -30).onset, 22);
  const falling = [-18, -40, -41].map((db, i) => ({ t: i * 0.5, db }));
  assert.equal(loudnessFeatures(falling, -30).onset, 0, 'a fall is not an onset');
});

test('loudShare and quietShare count their thresholds inclusively', () => {
  const at = [-24, -24, -42, -42].map((db, i) => ({ t: i * 0.5, db }));
  const f = loudnessFeatures(at, -30);   // exactly +6 and exactly -12
  assert.equal(f.loudShare, 0.5);
  assert.equal(f.quietShare, 0.5);
});

test('dead air reads as a full quietShare, which is the ad-break signature', () => {
  const f = loudnessFeatures(chunks(8, SILENCE_DB), -30);
  assert.equal(f.quietShare, 1);
  assert.equal(f.loudShare, 0);
});

test('no baseline yet means nothing is claimed', () => {
  for (const b of [null, undefined, NaN]) {
    const f = loudnessFeatures(chunks(8, -10), b);
    assert.equal(f.measured, false, `baseline ${b} must not produce features`);
    assert.equal(f.rmsDelta, 0);
  }
});

test('no readings means nothing is claimed either', () => {
  assert.equal(loudnessFeatures([], -30).measured, false);
  assert.equal(loudnessFeatures(null, -30).measured, false);
});

// ---- the ffmpeg call ---------------------------------------------------------

test('seeking happens before the input and the bound after it', async () => {
  let seen;
  await measureLevels('/tmp/a.ts', {
    startSec: 12, durationSec: 4,
    runFn: async (bin, args) => { seen = args; return { stdout: '' }; },
    bin: 'ffmpeg',
  });
  const i = seen.indexOf('-i');
  assert.ok(seen.indexOf('-ss') < i, '-ss before -i, or the seek decodes the whole file');
  assert.ok(seen.indexOf('-t') > i, '-t after -i, or it bounds the seek instead of the span');
  assert.equal(seen[seen.indexOf('-ss') + 1], '12');
});

test('a zero start is still passed, not dropped as falsy', async () => {
  let seen;
  await measureLevels('/tmp/a.ts', {
    startSec: 0, runFn: async (b, a) => { seen = a; return { stdout: '' }; }, bin: 'ffmpeg',
  });
  assert.ok(seen.includes('-ss'));
  assert.equal(seen[seen.indexOf('-ss') + 1], '0');
});

test('the chunk size becomes a sample count ffmpeg can batch on', async () => {
  let seen;
  await measureLevels('/tmp/a.ts', {
    chunkSec: 0.5, sampleRate: 48000,
    runFn: async (b, a) => { seen = a; return { stdout: '' }; }, bin: 'ffmpeg',
  });
  assert.match(seen.join(' '), /asetnsamples=n=24000/);
  assert.match(seen.join(' '), /astats=metadata=1:reset=1/);
});

test('a failure is flagged unmeasurable, not reported as silence', async () => {
  // "no audio stream" and "measured, and it was silent" must stay distinct, or
  // a veto cannot tell a broken segment from an ad break.
  await assert.rejects(
    measureLevels('/tmp/a.ts', {
      runFn: async () => { throw new Error('Stream map 0:a:0 matches no streams'); },
      bin: 'ffmpeg',
    }),
    (e) => e.unmeasurable === true && /could not measure audio/.test(e.message),
  );
});

test('the configured thresholds are the ones documented', () => {
  assert.equal(AUDIO.chunkSec, 0.5);
  assert.equal(AUDIO.loudDb, 6);
  assert.equal(AUDIO.quietDb, 12);
});

// ---- picking a segment to sample ---------------------------------------------

const segs = (...starts) => starts.map((startMs) => ({ path: `seg-${startMs}.ts`, startMs }));

test('the segment still being written is never measured', () => {
  // ffmpeg is appending to the last one; its loudness would be a fraction of
  // a window masquerading as a full sample.
  assert.equal(pendingSegment(segs(1000, 2000)).startMs, 1000);
  assert.equal(pendingSegment(segs(1000)), null, 'one segment means none complete');
  assert.equal(pendingSegment([]), null);
  assert.equal(pendingSegment(), null);
});

test('the newest unmeasured segment wins, not the oldest', () => {
  // After a stall, working through the backlog would spend CPU making the
  // baseline more stale rather than less.
  assert.equal(pendingSegment(segs(1000, 2000, 3000, 4000), 1000).startMs, 3000);
});

test('nothing new means nothing to do', () => {
  assert.equal(pendingSegment(segs(1000, 2000), 1000), null);
  assert.equal(pendingSegment(segs(1000, 2000), 9999), null);
});

test('the cursor is exclusive, so a segment is never measured twice', () => {
  const s = segs(1000, 2000, 3000);
  const first = pendingSegment(s, 0);
  assert.equal(first.startMs, 2000);
  assert.equal(pendingSegment(s, first.startMs), null);
});
