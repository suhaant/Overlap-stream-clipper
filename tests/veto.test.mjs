import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VETO, meanScene, measureMotion, vetoVerdict } from '../src/veto.mjs';

const print = (...scores) => scores
  .map((v, i) => `frame:${i}  pts_time:${i / 30}\nlavfi.scene_score=${v}`).join('\n');

// ---- parsing -----------------------------------------------------------------

test('scene scores average, and the frame count comes along', () => {
  assert.deepEqual(meanScene(print(0.01, 0.03)), { score: 0.02, frames: 2 });
});

test('no scores at all is null, not a zero mean', () => {
  // A zero would read as "perfectly still" and drop a clip we never measured.
  assert.equal(meanScene(''), null);
  assert.equal(meanScene(undefined), null);
  assert.equal(meanScene('ffmpeg version 7.1\nframe:0  pts_time:0'), null);
});

test('an unparseable score is skipped rather than counted as zero', () => {
  const s = 'lavfi.scene_score=0.02\nlavfi.scene_score=notanumber\nlavfi.scene_score=0.04';
  assert.deepEqual(meanScene(s), { score: 0.03, frames: 2 });
});

test('a score that looks numeric but is not cannot poison the mean', () => {
  // '0.0.1' gets past the digits-and-dots pattern and Number()s to NaN. One of
  // these -- a truncated write is enough -- would make the whole mean NaN,
  // which fails the finite check downstream and silently keeps every clip.
  const s = 'lavfi.scene_score=0.02\nlavfi.scene_score=0.0.1\nlavfi.scene_score=0.04';
  const got = meanScene(s);
  assert.deepEqual(got, { score: 0.03, frames: 2 });
  assert.ok(Number.isFinite(got.score));
});

// ---- the verdict -------------------------------------------------------------

const moving = { score: 0.009, frames: 900 };
const still = { score: 0.001, frames: 900 };

test('ordinary footage is kept', () => {
  assert.equal(vetoVerdict({ motion: moving }).drop, false);
});

test('a still picture is dropped', () => {
  const v = vetoVerdict({ motion: still });
  assert.equal(v.drop, true);
  assert.match(v.reason, /still picture/);
});

test('measured junk is dropped and measured footage is not', () => {
  // Real numbers over the production window: a domingo champion-select screen
  // and an elajjaz abilities menu, against a ludwig clip.
  assert.equal(vetoVerdict({ motion: { score: 0.00134, frames: 900 } }).drop, true);
  assert.equal(vetoVerdict({ motion: { score: 0.00197, frames: 900 } }).drop, true);
  assert.equal(vetoVerdict({ motion: { score: 0.01264, frames: 900 } }).drop, false);
});

test('the ad break survives, and that is the chosen trade not an oversight', () => {
  // Over a 30s window the kr1stw commercial break scores 0.00217 and a live
  // League of Legends fight scores 0.00218. Nothing separates them. Raising
  // the threshold to catch the ad costs two more real gameplay clips, and
  // with recall at 0.103 a dropped clip is gone for good.
  assert.equal(vetoVerdict({ motion: { score: 0.00217, frames: 900 } }).drop, false);
  assert.equal(vetoVerdict({ motion: { score: 0.00218, frames: 900 } }).drop, false);
});

test('the threshold is exclusive, so a clip exactly at it survives', () => {
  assert.equal(vetoVerdict({ motion: { score: VETO.stillBelow, frames: 900 } }).drop, false);
});

test('an unmeasured clip is kept, because a veto must fail open', () => {
  // Recall is 0.103: a wrongly dropped clip is gone, a wrongly kept one can
  // still be filtered by a reviewer.
  for (const motion of [null, undefined, {}, { score: NaN, frames: 900 }]) {
    const v = vetoVerdict({ motion });
    assert.equal(v.drop, false, `motion ${JSON.stringify(motion)} must be kept`);
    assert.match(v.reason, /not measured/);
  }
  assert.equal(vetoVerdict().drop, false);
  assert.equal(vetoVerdict({}).drop, false);
});

test('too few frames to average is kept, however still they look', () => {
  const v = vetoVerdict({ motion: { score: 0.00001, frames: 10 } });
  assert.equal(v.drop, false);
  assert.match(v.reason, /too few/);
});

test('the frame floor is exclusive, so exactly minFrames is judged', () => {
  assert.equal(vetoVerdict({ motion: { score: 0.001, frames: VETO.minFrames } }).drop, true);
  assert.equal(vetoVerdict({ motion: { score: 0.001, frames: VETO.minFrames - 1 } }).drop, false);
});

test('audio cannot overrule the picture, because measuring said it must not', () => {
  // The first version spared a still clip with a loud onset. That rescued all
  // ten still clips including the ad break, so it was removed. If a rescue is
  // ever reintroduced it has to beat this case first.
  const adBreak = { motion: { score: 0.00182, frames: 900 } };
  const loud = { measured: true, onset: 60, rmsDelta: 9, quietShare: 0, loudShare: 0.5 };
  assert.equal(vetoVerdict({ ...adBreak, audio: loud }).drop, true);
});

test('thresholds can be overridden without touching the defaults', () => {
  assert.equal(vetoVerdict({ motion: still }, { stillBelow: 0.0001 }).drop, false);
  assert.equal(vetoVerdict({ motion: moving }, { stillBelow: 0.05 }).drop, true);
  assert.equal(VETO.stillBelow, 0.002, 'the default must not have been mutated');
});

// ---- the ffmpeg call ---------------------------------------------------------

test('every frame is scored, not a filtered subset', async () => {
  let seen;
  await measureMotion('/tmp/a.ts', {
    startSec: 3, durationSec: 30,
    runFn: async (b, a) => { seen = a; return { stdout: print(0.01) }; }, bin: 'ffmpeg',
  });
  const joined = seen.join(' ');
  assert.match(joined, /select='gte\(scene,0\)'/, 'gte(scene,0) keeps every frame');
  assert.match(joined, /metadata=print:key=lavfi\.scene_score/);
  assert.ok(seen.indexOf('-ss') < seen.indexOf('-i'), '-ss must precede -i');
  assert.ok(seen.indexOf('-t') > seen.indexOf('-i'), '-t must follow -i');
});

test('it reads the video stream, not whatever ffmpeg picks', async () => {
  let seen;
  await measureMotion('/tmp/a.ts', {
    runFn: async (b, a) => { seen = a; return { stdout: '' }; }, bin: 'ffmpeg',
  });
  assert.equal(seen[seen.indexOf('-map') + 1], '0:v:0');
});

test('a measurement with no frames returns null, which the verdict keeps', async () => {
  const m = await measureMotion('/tmp/a.ts', {
    runFn: async () => ({ stdout: '' }), bin: 'ffmpeg',
  });
  assert.equal(m, null);
  assert.equal(vetoVerdict({ motion: m }).drop, false);
});
