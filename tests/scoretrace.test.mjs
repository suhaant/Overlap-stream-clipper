import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OnlineDetector, advance } from '../src/online.mjs';
import { ScoreTrace, replayTrace, peakBetween } from '../src/scoretrace.mjs';

// A live-shaped drive: scores come from a function of time, the detector is
// traced via its hooks, and the live fires are collected for comparison.
function drive(scoreAt, { threshold = 0.5, from = 0, to = 600_000, step = 1000, mutes = [], lull = () => false, opts = {} } = {}) {
  const det = new OnlineDetector((row) => row.s, threshold, opts);
  const trace = new ScoreTrace({ channel: 'x', startedAt: from, tickMs: det.tickMs }).attach(det);
  const fires = [];
  for (let t = from; t <= to; t += step) {
    for (const [at, until] of mutes) if (t === at) det.suppressUntil(until);
    // advance() is what OnlineDetector.tick reaches; a null row is a lull.
    const row = lull(t) ? null : { t, s: scoreAt(t) };
    const fired = advance(det, row, t);
    if (fired) fires.push(fired);
  }
  return { det, trace, fires };
}
const bump = (centres, h = 0.9) => (t) => centres.some(c => Math.abs(t - c) < 3000) ? h : 0.05;

test('a replay at the live threshold reproduces the live fires exactly', () => {
  const { trace, fires } = drive(bump([100_000, 300_000, 450_000]));
  assert.equal(fires.length, 3, 'the drive itself must fire, or this proves nothing');
  const again = replayTrace(trace, 0.5);
  assert.deepEqual(again, fires);
});

test('survives a JSON round trip through disk', () => {
  const { trace, fires } = drive(bump([100_000, 300_000]));
  const path = join(mkdtempSync(join(tmpdir(), 'trace-')), 't.json');
  trace.write(path);
  const back = ScoreTrace.from(JSON.parse(readFileSync(path, 'utf8')));
  assert.deepEqual(replayTrace(back, 0.5), fires);
});

test('a higher threshold drops the weak moment, a lower one finds what the live run missed', () => {
  const scoreAt = (t) => (Math.abs(t - 100_000) < 3000 ? 0.9 : Math.abs(t - 300_000) < 3000 ? 0.4 : 0.05);
  const { trace, fires } = drive(scoreAt, { threshold: 0.5 });
  assert.equal(fires.length, 1);
  assert.equal(replayTrace(trace, 0.95).length, 0);
  const lower = replayTrace(trace, 0.3);
  assert.equal(lower.length, 2);
  // The point of the module: what did the miss score?
  assert.equal(peakBetween(trace, 295_000, 305_000).score, 0.4);
});

test('a lull lets an armed window commit, in the replay as it did live', () => {
  // Armed at 100s, chat goes silent for good: only expireIfSettled can fire it.
  const { trace, fires } = drive(bump([100_000]), { lull: (t) => t > 101_000 });
  assert.equal(fires.length, 1);
  assert.ok(trace.s.includes(null), 'lull ticks must be recorded as null, not dropped');
  assert.deepEqual(replayTrace(trace, 0.5), fires);
});

test('a raid mute is replayed: the replay does not fire on the raid crowd', () => {
  const opts = { mutes: [[99_000, 200_000]] };
  const { trace, fires } = drive(bump([100_000, 300_000]), opts);
  assert.equal(fires.length, 1, 'live was deaf at 100s');
  assert.equal(trace.mutes.length, 1);
  assert.deepEqual(replayTrace(trace, 0.5), fires);
  // Without the mutes the same scores fire twice -- the replay must not drop them.
  assert.equal(replayTrace({ ...trace, mutes: [] }, 0.5).length, 2);
});

test('trace values are rounded and null scores stay null', () => {
  const tr = new ScoreTrace();
  tr.push(1, 0.123456789);
  tr.push(2, null);
  assert.deepEqual(tr.s, [0.12346, null]);
});

test('from() refuses an unknown version or ragged arrays', () => {
  assert.throws(() => ScoreTrace.from({ version: 2, t: [], s: [] }), /version/);
  assert.throws(() => ScoreTrace.from({ version: 1, t: [1, 2], s: [0.1] }), /malformed/);
});

test('replay of a hundred thousand ticks does not spread an array into a call', () => {
  const tr = new ScoreTrace();
  for (let i = 0; i < 300_000; i++) tr.push(i * 1000, 0.01);
  assert.equal(replayTrace(tr, 0.5).length, 0);
  assert.equal(peakBetween(tr, 0, 1e12).score, 0.01);
});

import { explainMisses } from '../src/scoretrace.mjs';

test('explainMisses separates a lull, a low score and a swallowed fire', () => {
  const tr = new ScoreTrace({ channel: 'x', startedAt: 0, tickMs: 1000 });
  for (let t = 0; t <= 300_000; t += 1000) {
    // 60s: a lull. 150s: scored 0.2. 240s: scored 0.9 -- over a 0.5 threshold.
    if (t >= 55_000 && t <= 65_000) tr.push(t, null);
    else if (Math.abs(t - 150_000) < 2000) tr.push(t, 0.2);
    else if (Math.abs(t - 240_000) < 2000) tr.push(t, 0.9);
    else tr.push(t, 0.05);
  }
  const out = explainMisses(tr, [{ atMs: 60_000 }, { atMs: 150_000 }, { atMs: 240_000 }], 0.5, 3000);
  assert.deepEqual(out.map(o => o.verdict), ['unseen', 'below', 'above']);
  assert.equal(out[1].peak.score, 0.2);
  assert.equal(out[2].peak.score, 0.9);
});

test('explainMisses reads only the window it was given', () => {
  const tr = new ScoreTrace({});
  tr.push(0, 0.99); tr.push(100_000, 0.1);
  const [o] = explainMisses(tr, [{ atMs: 100_000 }], 0.5, 5000);
  assert.equal(o.verdict, 'below', 'the 0.99 is 100s away and must not count');
});
