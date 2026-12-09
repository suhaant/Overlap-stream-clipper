import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPrune, listFrames, applyPrune, hash01 } from '../src/frameprune.mjs';

const T = 1_800_000_000_000;
const fr = (ch, offSec) => ({ ch, t: T + offSec * 1000, path: `/f/${ch}/${offSec}` });
const opts = { beforeMs: 10_000, afterMs: 5_000, negativeRate: 0, labelledThrough: T + 1e9 };

test('keeps frames in the window of a positive and drops the rest', () => {
  const frames = [fr('a', 0), fr('a', 95), fr('a', 100), fr('a', 104), fr('a', 106), fr('a', 300)];
  const { keep, drop } = planPrune(frames, [{ ch: 'a', t: T + 100_000 }], opts);
  assert.deepEqual(keep.map(f => f.t - T), [95_000, 100_000, 104_000]);
  assert.equal(drop.length, 3);
});

test('a positive on one channel never protects another channel', () => {
  const { keep } = planPrune([fr('b', 100)], [{ ch: 'a', t: T + 100_000 }], opts);
  assert.equal(keep.length, 0);
});

test('frames newer than labelledThrough are kept: no label yet is not a negative', () => {
  const { keep, drop, stats } = planPrune([fr('a', 10), fr('a', 5000)], [],
    { ...opts, labelledThrough: T + 100_000 });
  assert.equal(drop.length, 1);
  assert.equal(keep[0].why, 'unlabelled');
  assert.equal(stats.unlabelled, 1);
});

test('lagMs shifts the keep window the same way framesFor shifts its own', () => {
  const { keep } = planPrune([fr('a', 100), fr('a', 110)], [{ ch: 'a', t: T + 100_000 }],
    { ...opts, beforeMs: 2000, afterMs: 2000, lagMs: 10_000 });
  assert.deepEqual(keep.map(f => f.t - T), [110_000]);
});

test('an early wide window still protects after a later narrow one starts', () => {
  // The second positive starts inside the first; a naive "last window before t"
  // search would test only the second and drop frame 118 that the first covers.
  const pos = [{ ch: 'a', t: T + 100_000 }, { ch: 'a', t: T + 101_000 }];
  const { keep } = planPrune([fr('a', 105)], pos, { ...opts, afterMs: 20_000 });
  assert.equal(keep.length, 1);
});

test('negative sampling is deterministic and near the requested rate', () => {
  const frames = Array.from({ length: 4000 }, (_, i) => fr('a', i));
  const run = () => planPrune(frames, [], { ...opts, negativeRate: 0.1 });
  const a = run(), b = run();
  assert.deepEqual(a.keep.map(f => f.t), b.keep.map(f => f.t), 're-running must not erode the sample');
  assert.ok(a.keep.length > 300 && a.keep.length < 500, `kept ${a.keep.length}`);
  assert.ok(a.keep.every(f => f.why === 'negative'));
  assert.ok(hash01('x') >= 0 && hash01('x') < 1);
});

test('listFrames reads channel/day/file and skips junk; applyPrune counts failures', () => {
  const tree = {
    d: ['a', 'b'], 'd/a': ['20261204', 'notaday'], 'd/b': [],
    'd/a/20261204': ['f_143022.jpg', 'x.txt'],
  };
  const got = listFrames('d', { readdirFn: (p) => { if (p in tree) return tree[p]; throw new Error('ENOENT'); } });
  assert.equal(got.length, 1);
  assert.equal(got[0].ch, 'a');
  assert.equal(got[0].t, new Date(2026, 11, 4, 14, 30, 22).getTime());
  const r = applyPrune([{ path: 'ok' }, { path: 'bad' }], {
    rmFn: (p) => { if (p === 'bad') throw new Error('EACCES'); },
  });
  assert.deepEqual(r, { removed: 1, failed: 1 });
});
