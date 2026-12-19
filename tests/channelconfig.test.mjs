import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateChannelConfig, loadChannelConfig, layoutFor, maxBytesFor, diskBudget,
} from '../src/channelconfig.mjs';

test('a missing file yields the defaults', () => {
  const c = loadChannelConfig('nope.json', { defaults: { Foo: { layout: { cropAnchorX: 0.1 } } }, existsFn: () => false });
  assert.equal(layoutFor(c, 'FOO').cropAnchorX, 0.1);
});

test('file entries override defaults per key and merge layouts', () => {
  const c = loadChannelConfig('x', {
    defaults: { a: { layout: { cropAnchorX: 0.1, blurSigma: 20 } } },
    existsFn: () => true,
    readFn: () => JSON.stringify({ a: { layout: { cropAnchorX: 0.9 }, maxBytes: 2e9 } }),
  });
  assert.deepEqual(layoutFor(c, 'a'), { cropAnchorX: 0.9, blurSigma: 20 });
  assert.equal(maxBytesFor(c, 'a', 1), 2e9);
  assert.equal(maxBytesFor(c, 'other', 7), 7);
  assert.deepEqual(layoutFor(c, 'other'), {});
});

test('a broken file throws naming the path rather than falling back', () => {
  assert.throws(() => loadChannelConfig('c.json', { existsFn: () => true, readFn: () => '{oops' }), /c\.json/);
});

for (const [name, cfg, re] of [
  ['crop out of range', { a: { layout: { cropAnchorX: 12 } } }, /cropAnchorX/],
  ['string maxBytes', { a: { maxBytes: '1.5e9' } }, /maxBytes/],
  ['zero maxBytes', { a: { maxBytes: 0 } }, /maxBytes/],
  ['NaN layout', { a: { layout: { videoScale: NaN } } }, /finite/],
  ['unknown key', { a: { crop: 1 } }, /unknown key "crop"/],
  ['unknown layout key', { a: { layout: { cropAnchorY: 1 } } }, /cropAnchorY/],
  ['case duplicate', { a: {}, A: {} }, /duplicates/],
  ['array root', [], /object/],
]) {
  test(`refuses ${name}`, () => assert.throws(() => validateChannelConfig(cfg), re));
}

test('diskBudget sums per-channel caps and applies headroom', () => {
  const statfsFn = () => ({ bavail: 1000, bsize: 1e6 }); // 1 GB free
  const cfg = validateChannelConfig({ big: { maxBytes: 5e8 } });
  const r = diskBudget(['big', 'small'], cfg, { defaultMaxBytes: 3e8, statfsFn });
  assert.equal(r.needed, 8e8);
  assert.equal(r.free, 1e9);
  assert.equal(r.ok, true);  // 8e8 <= 0.8 * 1e9
  assert.equal(diskBudget(['big', 'small', 'x'], cfg, { defaultMaxBytes: 3e8, statfsFn }).ok, false);
});

test('an unreadable disk is unknown, not ok', () => {
  const r = diskBudget(['a'], {}, { defaultMaxBytes: 1, statfsFn: () => { throw new Error('x'); } });
  assert.equal(r.ok, null);
});
