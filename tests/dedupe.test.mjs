import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClipDeduper } from '../src/dedupe.mjs';

const T = 1_700_000_000_000;
// Same shape as both detectors emit: onset = peak - 3.5s, 14s pre, 16s post.
const clip = (peakAt, id = `c_${peakAt}`) => {
  const onsetAt = peakAt - 3500;
  return { id, clipStartAt: onsetAt - 14000, clipEndAt: onsetAt + 16000 };
};

test('a second peak 10s after the first is the same clip', () => {
  // The heuristic's 25s refractory runs from spike close, so this gets through
  // the detector. 20 of 30 seconds shared.
  const d = new ClipDeduper();
  assert.equal(d.offer(clip(T)).keep, true);
  const r = d.offer(clip(T + 10_000));
  assert.equal(r.keep, false);
  assert.equal(r.duplicateOf.id, `c_${T}`);
  assert.ok(r.overlapFrac > 0.5);
  assert.equal(d.dropped, 1);
});

test('two moments with only a shared edge are both kept', () => {
  // Peaks 25s apart share 5s of 30: each has footage the other lacks.
  const d = new ClipDeduper();
  assert.equal(d.offer(clip(T)).keep, true);
  assert.equal(d.offer(clip(T + 25_000)).keep, true);
});

test('the boundary is strict: exactly half shared is kept', () => {
  const d = new ClipDeduper();
  d.offer(clip(T));
  assert.equal(d.offer(clip(T + 15_000)).keep, true);
});

test('disjoint clips never collide, and a dropped clip is not remembered', () => {
  const d = new ClipDeduper();
  d.offer(clip(T));
  assert.equal(d.offer(clip(T + 5_000)).keep, false);
  // Overlaps the DROPPED clip's window but not the kept one's by enough:
  // the dropped one cut nothing, so it must not extend what counts as covered.
  assert.equal(d.offer(clip(T + 20_000)).keep, true);
});

test('old windows are forgotten so memory stays bounded', () => {
  const d = new ClipDeduper({ keepMs: 60_000 });
  d.offer(clip(T));
  for (let i = 1; i <= 20; i++) d.offer(clip(T + i * 40_000));
  assert.ok(d.kept.length <= 3, `kept ${d.kept.length}`);
});

test('works for out-of-order arrival', () => {
  const d = new ClipDeduper();
  d.offer(clip(T + 10_000));
  assert.equal(d.offer(clip(T)).keep, false);
});
