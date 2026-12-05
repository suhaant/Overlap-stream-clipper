import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContextTracker, withContext, CONTEXT } from '../src/context.mjs';

/** A row carrying one signal; everything else defaults to 0. */
const row = (sec, messages, extra = {}) =>
  ({ t: sec * 1000, w4_messages: messages, ...extra });

/**
 * Feed n seconds of history, one row per second.
 *
 * Jittered by default: a perfectly flat baseline has zero spread, and the
 * tracker deliberately reports z = 0 there rather than inventing one, so a
 * flat warm-up cannot be used to test that spikes are detected. Pass
 * jitter: 0 when the test needs exact values.
 */
function warm(tracker, { from = 0, n = 200, value = 10, jitter = 1 } = {}) {
  for (let i = 0; i < n; i++) {
    tracker.push(row(from + i, value + (jitter ? (i % 2 ? jitter : -jitter) : 0)));
  }
  return from + n;
}

test('a row does not contribute to its own baseline', () => {
  const t = new ContextTracker();
  const next = warm(t, { n: 200, value: 10 });
  // Steady 10 then a jump to 100. If the row were in its own baseline the
  // z-score would be pulled toward the new value and come out smaller.
  const f = t.push(row(next, 100));
  assert.ok(f.messages_z120 > 20, `expected a large z, got ${f.messages_z120}`);
});

test('no history yields a zero z rather than an invented one', () => {
  const t = new ContextTracker();
  const f = t.push(row(0, 500));
  assert.strictEqual(f.messages_z120, 0);
  assert.strictEqual(f.messages_z600, 0);
  // Rank defaults to the middle, not to 0 or 1.
  assert.strictEqual(f.messages_rank600, 0.5);
});

test('a window with no spread yields zero, not a divide by zero', () => {
  const t = new ContextTracker();
  const next = warm(t, { n: 200, value: 7, jitter: 0 });
  const f = t.push(row(next, 7));
  assert.strictEqual(f.messages_z120, 0);
  assert.ok(Number.isFinite(f.messages_z600));
});

test('z-score is channel-relative: the same ratio reads differently', () => {
  // Quiet channel, noisy baseline: 5 then 15 is within normal variation.
  const quiet = new ContextTracker();
  for (let i = 0; i < 200; i++) quiet.push(row(i, i % 2 ? 2 : 18));
  const qf = quiet.push(row(200, 30));

  // Busy channel, steady baseline: the same tripling is extraordinary.
  const busy = new ContextTracker();
  for (let i = 0; i < 200; i++) busy.push(row(i, 10 + (i % 2)));
  const bf = busy.push(row(200, 30));

  assert.ok(bf.messages_z120 > qf.messages_z120,
    `steady channel should read the jump as larger: ${bf.messages_z120} vs ${qf.messages_z120}`);
});

test('rank reports where the value sits in the trailing window', () => {
  const t = new ContextTracker();
  for (let i = 0; i < 200; i++) t.push(row(i, i));   // 0..199
  const f = t.push(row(200, 1000));
  assert.ok(f.messages_rank600 > 0.99, `expected near 1, got ${f.messages_rank600}`);
  const g = t.push(row(201, -1));
  assert.strictEqual(g.messages_rank600, 0);
});

test('slope spans real time, not row count', () => {
  const t = new ContextTracker();
  warm(t, { n: 60, value: 10, jitter: 0 });
  const f = t.push(row(60, 25));
  // 10s ago the value was 10; now 25.
  assert.strictEqual(f.messages_slope, 15);
});

test('burst duration accumulates while elevated and resets when it ends', () => {
  const t = new ContextTracker();
  let s = warm(t, { n: 200, value: 10 });
  t.push(row(s++, 9));                        // a quiet row: no burst in progress
  const a = t.push(row(s++, 100));
  assert.strictEqual(a.burstMs, 0);           // first elevated row starts the clock
  const b = t.push(row(s++, 100));
  assert.strictEqual(b.burstMs, 1000);        // one second of burst so far
  const c = t.push(row(s++, 0));
  assert.strictEqual(c.burstMs, 0);           // back below normal, clock resets
});

test('time since the last spike is capped rather than left empty', () => {
  const t = new ContextTracker();
  const f = t.push(row(0, 1));
  assert.strictEqual(f.sinceSpikeMs, CONTEXT.maxSinceMs);
});

test('time since the last spike counts up from the spike', () => {
  const t = new ContextTracker();
  let s = warm(t, { n: 200, value: 10 });
  t.push(row(s, 200));                   // the spike
  const f = t.push(row(s + 5, 10));
  assert.strictEqual(f.sinceSpikeMs, 5000);
});

test('the gap to the previous row is reported', () => {
  const t = new ContextTracker();
  t.push(row(0, 10));
  const f = t.push(row(45, 10));
  assert.strictEqual(f.gapMs, 45_000);
});

test('values older than the window stop counting', () => {
  const t = new ContextTracker();
  // A huge value far in the past, then a long steady stretch.
  t.push(row(0, 100_000));
  let s = warm(t, { from: 1, n: 200, value: 10 });
  const f = t.push(row(s, 10));
  // If the 100k row were still in the 120s window the std would be enormous.
  assert.ok(Math.abs(f.messages_z120) < 1,
    `stale value still in window: z = ${f.messages_z120}`);
});

test('withContext sorts by time and never reads ahead', () => {
  const unsorted = [row(2, 10), row(0, 10), row(1, 10)];
  const out = withContext(unsorted);
  assert.deepStrictEqual(out.map(r => r.t), [0, 1000, 2000]);
  // The first row has no history, so every z is 0.
  assert.strictEqual(out[0].messages_z120, 0);
  assert.strictEqual(out[0].gapMs, 0);
});

test('context features are finite on degenerate input', () => {
  const t = new ContextTracker();
  for (const r of [row(0, 0), row(1, 0), row(2, NaN), row(3, 5)]) {
    const f = t.push(r);
    for (const [k, v] of Object.entries(f)) {
      assert.ok(Number.isFinite(v), `${k} is ${v}`);
    }
  }
});

test('an ordinary alternating baseline is not treated as a burst', () => {
  // Why CONTEXT.elevated is 1.5 and not 1: a chat flipping between two nearby
  // values gives z of exactly +1 on every other row. At a threshold of 1 that
  // is a permanent burst, and burstMs stops meaning anything.
  const t = new ContextTracker();
  let s = warm(t, { n: 200, value: 10 });
  let elevated = 0;
  for (let i = 0; i < 40; i++) {
    const f = t.push(row(s++, 10 + (i % 2 ? 1 : -1)));
    if (f.burstMs > 0) elevated++;
  }
  assert.strictEqual(elevated, 0, 'steady chat should report no burst');
});
