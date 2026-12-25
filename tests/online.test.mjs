import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OnlineDetector, advance, advanceScored, calibrateThreshold, solveThreshold, toCandidate, CALIBRATION, calibrationFor } from '../src/online.mjs';

/** A detector driven by scores directly, bypassing feature building. */
const det = (threshold = 0.5, opts = {}) => new OnlineDetector(() => 0, threshold, opts);

/** Feed a score series one second apart; collect what it fires. */
function run(d, scores, startAt = 1_700_000_000_000) {
  const fired = [];
  scores.forEach((s, i) => {
    const out = advanceScored(d, startAt + i * 1000, s);
    if (out) fired.push({ ...out, index: i });
  });
  return fired;
}

test('fires at the peak, not at the first threshold crossing', () => {
  // The crossing is the start of a reaction. Firing there cuts the clip
  // before the thing people are reacting to has landed.
  const fired = run(det(0.5, { settleMs: 8000 }), [0.1, 0.2, 0.6, 0.8, 0.95, 0.7, 0.3, 0.1]);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].index, 6, 'commits when the score falls back below threshold');
  assert.equal(fired[0].score, 0.95);
  assert.equal(fired[0].t % 1000, 0);
  // The peak was at index 4, committed at 6: two seconds of settle.
  assert.equal(fired[0].decidedAt - fired[0].t, 2000);
});

test('the settle window bounds how long it will wait', () => {
  // A score that never falls back must still commit, or a long hype train
  // becomes one clip decided minutes later.
  const fired = run(det(0.5, { settleMs: 5000 }), new Array(30).fill(0.9));
  assert.ok(fired.length >= 1);
  assert.ok(fired[0].decidedAt - fired[0].armedAt <= 5000 + 1000);
});

test('an armed detector commits when chat goes quiet', () => {
  // Regression. advance() returns early when there is too little chat to
  // build a row; without an expiry check the detector stayed armed until
  // chat returned and then fired on a peak up to 2,011 seconds old.
  const d = det(0.5, { settleMs: 4000 });
  const t0 = 1_700_000_000_000;
  assert.equal(advanceScored(d, t0, 0.9), null, 'arms');
  assert.equal(d.state, 'armed');

  assert.equal(advance(d, null, t0 + 1000), null, 'still inside the settle window');
  const fired = advance(d, null, t0 + 9000);
  assert.ok(fired, 'must commit once settled, even with no chat');
  assert.equal(fired.score, 0.9);
  assert.equal(fired.t, t0, 'fires on the peak it actually saw');
  assert.equal(d.state, 'idle');
});

test('refractory stops one eruption becoming six clips', () => {
  const scores = [];
  for (let i = 0; i < 120; i++) scores.push(i % 4 === 0 ? 0.9 : 0.2);
  const fired = run(det(0.5, { settleMs: 2000, refractorySec: 45 }), scores);
  for (let i = 1; i < fired.length; i++) {
    assert.ok(fired[i].decidedAt - fired[i - 1].decidedAt >= 45_000,
      'fires closer together than the refractory period');
  }
});

test('calibrateThreshold hits the requested fire rate', () => {
  // A channel of pure noise: the only thing setting the rate is the threshold,
  // so if the search is right the measured rate lands on target.
  const t0 = 1_700_000_000_000;
  let seed = 1;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const rows = Array.from({ length: 3600 * 4 }, (_, i) => ({ t: t0 + i * 1000, r: rand() }));
  const byChannel = { noise: { rows, hours: 4 } };

  for (const target of [3, 6, 12]) {
    const { threshold, firesPerHour } = calibrateThreshold(byChannel, (r) => r.r, { firesPerHour: target });
    assert.ok(threshold > 0 && threshold < 1, `implausible threshold ${threshold}`);
    assert.ok(Math.abs(firesPerHour - target) <= 1.0,
      `asked for ${target}/hour, measured ${firesPerHour.toFixed(2)}`);
  }
});

test('toCandidate matches the shape the heuristic emits', () => {
  const c = toCandidate({ t: 1_700_000_050_000, score: 0.8137, decidedAt: 1_700_000_055_000 });
  assert.equal(c.source, 'model');
  assert.equal(c.peakAt - c.onsetAt, 3500, 'walks back by the measured reaction lag');
  assert.equal(c.clipEndAt - c.clipStartAt, c.durationMs);
  assert.equal(c.durationMs, 30_000);
  assert.equal(c.decisionLagMs, 5000);
  assert.equal(c.modelScore, 0.8137);
  for (const k of ['id', 'peakAt', 'onsetAt', 'clipStartAt', 'clipEndAt', 'durationMs']) {
    assert.ok(c[k] !== undefined, `missing ${k}, which watch.mjs reads`);
  }
});

test('does not score until the buffer spans the longest feature window', () => {
  // Every feature is a ratio to a 30s baseline, so a cold buffer inflates all
  // of them. Scoring before 30s have passed fired on seven people typing "EZ".
  const alwaysFire = () => 1;
  const det = new OnlineDetector(alwaysFire, 0.5);
  const t0 = 1_000_000;
  for (let i = 0; i < 60; i++) det.ingest({ t: t0 + i * 200, user: `u${i}`, text: 'EZ' });

  // 10s in: plenty of chat, but no baseline to compare it to.
  assert.equal(det.tick(t0 + 10_000), null);
  assert.equal(det.state, 'idle');

  // Past the warmup the same detector arms and fires.
  for (let i = 0; i < 60; i++) det.ingest({ t: t0 + 31_000 + i * 200, user: `v${i}`, text: 'EZ' });
  det.tick(t0 + 43_000);
  assert.equal(det.state, 'armed');
});

/** An hour of scores, one a second, with a deterministic spread. */
function hourOfScores(startAt = 1_700_000_000_000) {
  const h = [];
  for (let i = 0; i < 3600; i++) {
    // Deterministic pseudo-noise in [0,1), peaky enough to cross any threshold.
    const s = ((Math.sin(i * 12.9898) * 43758.5453) % 1 + 1) % 1;
    h.push({ t: startAt + i * 1000, s });
  }
  return h;
}

test('solveThreshold hits the requested rate on its own history', () => {
  const history = hourOfScores();
  for (const firesPerHour of [2, 6, 12]) {
    const thr = solveThreshold(history, { firesPerHour, iterations: 22 });
    const probe = new OnlineDetector(null, thr);
    let fires = 0;
    for (const { t, s } of history) if (advanceScored(probe, t, s)) fires++;
    assert.ok(Math.abs(fires - firesPerHour) <= 1,
      `asked for ${firesPerHour}/hour, replay produced ${fires}`);
  }
});

test('a self-calibrating detector keeps the fallback until it has enough history', () => {
  const start = 1_700_000_000_000;
  const d = new OnlineDetector(null, 0.99, { autoCalibrate: { firesPerHour: 6 } });
  const history = hourOfScores(start);

  // Ten minutes is under minSpanMs, so nothing is solved and 0.99 stands.
  for (const { t, s } of history.slice(0, 600)) advanceScored(d, t, s);
  assert.equal(d.calibrations, 0);
  assert.equal(d.threshold, 0.99);

  // Past the minimum span it solves. Direction is not the thing to assert --
  // with this much noise a 0.99 fallback already over-fires, so calibration
  // correctly raises it. What must hold is that the RATE lands on target.
  for (const { t, s } of history.slice(600)) advanceScored(d, t, s);
  assert.ok(d.calibrations > 0, 'never calibrated');

  const next = hourOfScores(start + 3_600_000);
  let fires = 0;
  for (const { t, s } of next) if (advanceScored(d, t, s)) fires++;
  assert.ok(fires >= 3 && fires <= 10, `asked for 6/hour, next hour fired ${fires}`);
});

test('self-calibration converges to the same rate from either side', () => {
  const start = 1_700_000_000_000;
  const history = [...hourOfScores(start), ...hourOfScores(start + 3_600_000)];
  const ran = (fallback) => {
    const d = new OnlineDetector(null, fallback, { autoCalibrate: { firesPerHour: 6 } });
    let fires = 0;
    for (const { t, s } of history) if (advanceScored(d, t, s)) fires++;
    return { fires, threshold: d.threshold };
  };
  const low = ran(0.01);    // fires constantly before calibrating
  const high = ran(0.99);   // fires never before calibrating
  assert.ok(Math.abs(low.threshold - high.threshold) < 0.05,
    `thresholds did not converge: ${low.threshold} vs ${high.threshold}`);
});

test('the internal solver does not itself self-calibrate', () => {
  // solveThreshold builds probe detectors; if those inherited autoCalibrate
  // each probe would solve again, and the search would not terminate.
  const history = hourOfScores();
  const started = Date.now();
  solveThreshold(history, { firesPerHour: 6, iterations: 22 });
  assert.ok(Date.now() - started < 5000, 'solveThreshold took too long: likely recursing');
});

test('a raid mutes the detector and drops a pending decision', () => {
  const start = 1_700_000_000_000;
  const d = det(0.5, { settleMs: 8000 });
  // Armed on a genuine-looking crossing...
  assert.equal(advanceScored(d, start, 0.9), null);
  assert.equal(d.state, 'armed');
  // ...then a raid lands. The pending peak must not be committed.
  d.suppressUntil(start + 90_000);
  assert.equal(d.state, 'idle');
  const during = run(d, Array(60).fill(0.95), start + 1000);
  assert.deepEqual(during, [], 'the raid crowd scores perfectly and must not fire');
  // Afterwards it works again, so the mute is bounded rather than permanent.
  const after = run(d, [0.1, 0.9, 0.95, 0.2], start + 91_000);
  assert.equal(after.length, 1);
});

test('suppression only ever extends', () => {
  const d = det();
  d.suppressUntil(5000);
  d.suppressUntil(2000);
  assert.equal(d.quietUntil, 5000);
});

/**
 * The window the threshold is solved against is not the same thing as the
 * period of the rate it is solved for, and conflating them is what made the
 * calibrator spend a busy hour's budget in a dead one.
 */
test('the calibration window is longer than the hour its target is quoted in', () => {
  // A window equal to the target's period forces the rate hour by hour, which
  // is rate-holding by construction. See the comment on windowMs.
  assert.ok(CALIBRATION.windowMs > 60 * 60_000,
    'a one-hour window cannot distinguish a dead hour from a busy one');
  assert.equal(CALIBRATION.windowMs, 4 * 60 * 60_000);
});

test('a quiet stretch after a busy one fires less, and only a long window sees that', () => {
  /**
   * Three hours of strong scores, then one weak hour. The weak hour is the
   * hasanabi case: a dead stretch of a channel that is normally busy.
   *
   * With a one-hour window the calibrator has nothing but the weak hour to
   * look at by the time it reaches it, so it lowers the threshold until the
   * weak hour fires at the target too. With four hours of history the strong
   * hours are still in view and the threshold stays where they put it.
   */
  const series = [];
  let t = 0;
  const push = (hours, peak) => {
    for (let i = 0; i < hours * 3600; i++, t += 1000) {
      // A peak every four minutes, so the state machine has something to arm
      // on, against a quiet floor.
      series.push({ t, s: i % 240 < 3 ? peak : 0.05 });
    }
  };
  push(3, 0.9);
  const quietFrom = t;
  push(1, 0.45);

  const firesInQuietHour = (windowMs) => {
    const det = new OnlineDetector(null, 0.99, {
      autoCalibrate: { firesPerHour: 6, windowMs, minSpanMs: 20 * 60_000, everyMs: 60_000, iterations: 22 },
    });
    let fires = 0;
    for (const { t, s } of series) {
      const f = advanceScored(det, t, s);
      if (f && t >= quietFrom) fires++;
    }
    return fires;
  };

  const short = firesInQuietHour(60 * 60_000);
  const long = firesInQuietHour(4 * 60 * 60_000);
  assert.ok(short > long,
    `a rolling hour fired ${short} times in the quiet hour, four hours fired ${long}`);
});

test('a model trained before a knob changed does not pin the old value', () => {
  // data/model.json was written when windowMs was one hour. The decision that
  // belongs to the model is the rate; the window belongs to this code.
  const stored = { firesPerHour: 6, windowMs: 3600000, minSpanMs: 1200000, everyMs: 60000, iterations: 22 };
  const merged = calibrationFor(stored);
  assert.equal(merged.windowMs, CALIBRATION.windowMs);
  assert.equal(merged.firesPerHour, 6);
  assert.equal(calibrationFor(null), null);
});

test('a stored calibration with no rate falls back to the current default', () => {
  assert.equal(calibrationFor({}).firesPerHour, CALIBRATION.firesPerHour);
});

test('toCandidate carries the threshold and model it fired under, null when not given', () => {
  const fired = { t: 1_700_000_050_000, score: 0.9, decidedAt: 1_700_000_055_000 };
  const c = toCandidate(fired, { threshold: 0.123456789, model: 'm@t' });
  assert.equal(c.threshold, 0.1235);
  assert.equal(c.model, 'm@t');
  const bare = toCandidate(fired);
  assert.equal(bare.threshold, null);
  assert.equal(bare.model, null);
  assert.equal(toCandidate(fired, { threshold: NaN }).threshold, null, 'a non-finite threshold is not recorded as a number');
});
