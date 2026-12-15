import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spanMinutes } from '../src/chatlog.mjs';

test('spanMinutes is the first-to-last gap in minutes, order independent', () => {
  assert.equal(spanMinutes([{ t: 120_000 }, { t: 0 }, { t: 60_000 }]), 2);
});

test('spanMinutes of nothing is 0, not -Infinity', () => {
  assert.equal(spanMinutes([]), 0);
});

test('spanMinutes survives a row count that overflows argument spreading', () => {
  const rows = Array.from({ length: 700_000 }, (_, i) => ({ t: i * 1000 }));
  // Guard that the fixture really is big enough to trip the old implementation.
  assert.throws(() => Math.max(...rows.map(r => r.t)), RangeError);
  assert.equal(spanMinutes(rows), 699_999 / 60);
});
