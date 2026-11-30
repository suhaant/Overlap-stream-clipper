import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hourlyCounts, supplyFrom, targetFor, measureSupply, isBimodal, SUPPLY } from '../src/supply.mjs';

/**
 * The denominator is the whole finding here, so most of these tests are about
 * it. Dividing moments by raw VOD duration said hasanabi (10.04/hour) is
 * clippier than ludwig (8.07) -- the opposite of what the live run showed --
 * purely because three of ludwig's recent VODs are 30-to-47-hour marathons
 * whose sleeping hours sit in the denominator.
 */
const H = 3_600_000;
/** A broadcast starting at 0 with `n` moments in each listed hour. */
const span = (perHour, startMs = 0) => ({
  startMs,
  durationSec: perHour.length * 3600,
  // Spread evenly inside their own hour, so a busy hour's moments all stay in
  // it rather than spilling over the boundary.
  moments: perHour.flatMap((n, h) =>
    Array.from({ length: n }, (_, i) => startMs + h * H + Math.round((i + 1) * (H / (n + 1))))),
});

test('moments land in the hour of the broadcast they happened in', () => {
  assert.deepEqual(hourlyCounts([span([3, 0, 5])]), [3, 0, 5]);
});

test('a trailing part hour is dropped, not scaled up to a full one', () => {
  // 90 minutes with 4 moments is not "4 in the first hour and 0 in the second",
  // and it is certainly not 8/hour. Only the whole hour is measurable.
  const s = { startMs: 0, durationSec: 5400, moments: [1000, 2000, 3000, 70 * 60_000] };
  assert.deepEqual(hourlyCounts([s]), [3]);
});

test('a broadcast shorter than an hour contributes nothing', () => {
  assert.deepEqual(hourlyCounts([{ startMs: 0, durationSec: 1800, moments: [1000, 2000] }]), []);
});

test('a press outside the broadcast cannot be counted against it', () => {
  // The clips query runs past the end of the VOD because the press trails the
  // moment; the moment itself still has to be inside.
  const s = { startMs: 0, durationSec: 7200, moments: [1000, 3 * H + 5000, -5000] };
  assert.deepEqual(hourlyCounts([s]), [1, 0]);
});

test('sleeping hours do not drag a marathon stream down', () => {
  // The shape of ludwig's 30-hour VOD: busy, dead for a long middle, busy.
  const marathon = span([18, 20, 22, 0, 0, 0, 0, 0, 0, 19, 21, 17]);
  const s = supplyFrom([marathon]);
  assert.equal(s.deadHours, 6);
  assert.equal(s.activeHours, 6);
  // Total over duration would be 117/12 = 9.75. The median active hour is ~19.
  assert.ok(s.perHour >= 18 && s.perHour <= 21, `median active hour was ${s.perHour}`);
});

test('one extraordinary hour does not set the budget for the ordinary ones', () => {
  const s = supplyFrom([span([8, 9, 8, 9, 60])]);
  assert.equal(s.busiest, 60);
  assert.equal(s.perHour, 9);   // median, not the mean of 18.8
});

test('the spread is reported, because no single target is ever right', () => {
  const s = supplyFrom([span([2, 5, 9, 13, 18])]);
  assert.equal(s.perHour, 9);
  assert.ok(s.p25 <= s.perHour && s.perHour <= s.p75);
  assert.ok(s.p75 > s.p25, 'a channel that varies should not report a flat spread');
});

test('a channel with two modes is flagged rather than averaged over silently', () => {
  // ludwig: four-hour streams at 15-21/hour, marathons whose middles run 0-4.
  const short = span([19, 16, 17, 20, 18, 18, 14, 21]);
  const marathon = span([2, 1, 3, 4, 2, 1, 3, 2, 1, 4], 10 * H);
  const t = targetFor(supplyFrom([short, marathon]));
  assert.equal(t.bimodal, true);
  assert.match(t.reason, /no single rate/);
  // Still returns the median rather than refusing: it is the best guess there is.
  assert.ok(t.firesPerHour > 0);
});

test('a channel with one mode is not flagged', () => {
  // hasanabi: 9 or 10 at every sample size from 26 to 109 hours.
  const t = targetFor(supplyFrom([span([9, 9, 8, 8, 11, 11, 10, 12, 9, 13])]));
  assert.equal(t.bimodal, false);
  assert.doesNotMatch(t.reason, /no single rate/);
});

test('bimodality needs a nonzero quartile to divide by', () => {
  assert.equal(isBimodal(null), false);
  assert.equal(isBimodal({ p25: 0, p75: 9 }), false);
});

test('the target is the measured supply when there is enough of it', () => {
  const t = targetFor(supplyFrom([span(Array(10).fill(9))]));
  assert.equal(t.firesPerHour, 9);
  assert.equal(t.measured, 9);
});

test('too little history falls back to the typed-in rate and says so', () => {
  const t = targetFor(supplyFrom([span([9, 9])]), { fallbackPerHour: 6 });
  assert.equal(t.firesPerHour, 6);
  assert.equal(t.measured, null);
  assert.match(t.reason, /need/);
});

test('no history at all falls back rather than throwing', () => {
  for (const bad of [null, undefined, { perHour: null, activeHours: 0 }]) {
    const t = targetFor(bad, { fallbackPerHour: 6 });
    assert.equal(t.firesPerHour, 6);
    assert.equal(t.measured, null);
  }
});

test('a firehose channel is capped at what a person can review', () => {
  const t = targetFor(supplyFrom([span(Array(10).fill(45))]));
  assert.equal(t.firesPerHour, SUPPLY.max);
  assert.equal(t.measured, 45);
  assert.match(t.reason, /review capacity/);
});

test('a quiet channel keeps a floor rather than being muted', () => {
  const t = targetFor(supplyFrom([span(Array(10).fill(1))]));
  assert.equal(t.firesPerHour, SUPPLY.min);
  assert.equal(t.measured, 1);
  assert.match(t.reason, /floor/);
});

/** A fake Helix: two VODs, one clip pressed live in each hour of the first. */
function fakeApi() {
  const vodStart = Date.parse('2026-11-29T19:00:00Z');
  const videos = [
    { id: 'v1', createdAt: new Date(vodStart).toISOString(), durationSec: 3 * 3600 },
    { id: 'v2', createdAt: new Date(vodStart - 24 * H).toISOString(), durationSec: 2 * 3600 },
  ];
  const clipsFor = (v, perHour) => {
    const out = [];
    const hours = Math.floor(v.durationSec / 3600);
    for (let h = 0; h < hours; h++) {
      for (let i = 0; i < perHour; i++) {
        const offset = h * 3600 + 120 + i * 300;   // seconds into the VOD
        out.push({
          id: `${v.id}-${h}-${i}`, videoId: v.id, vodOffset: offset,
          // Pressed 20s after the moment: inside LIVE_GAP, so it counts as live.
          createdAt: new Date(Date.parse(v.createdAt) + offset * 1000 + 20_000).toISOString(),
          viewCount: 10, durationSec: 30,
        });
      }
    }
    return out;
  };
  return {
    resolveChannels: async () => new Map([['x', '42']]),
    getVideos: async () => videos,
    getClips: async ({ startedAt }) => {
      const v = videos.find(v => v.createdAt === startedAt);
      return v ? clipsFor(v, v.id === 'v1' ? 7 : 3) : [];
    },
  };
}

test('measuring a channel asks per VOD and buckets by hour', async () => {
  const r = await measureSupply('x', fakeApi());
  assert.equal(r.vods, 2);
  // v1: three hours of 7. v2: two hours of 3. Median active hour is 7 -- the
  // clips are grouped by clusterPresses first, and 300s apart is not a cluster.
  assert.deepEqual(r.supply.hours, 5);
  assert.equal(r.supply.deadHours, 0);
  assert.equal(r.supply.perHour, 7);
});

test('a channel that cannot be resolved reports why instead of guessing', async () => {
  const api = { ...fakeApi(), resolveChannels: async () => new Map() };
  const r = await measureSupply('nobody', api);
  assert.equal(r.supply, null);
  assert.match(r.error, /cannot resolve/);
  assert.equal(targetFor(r.supply).measured, null);
});

test('a channel with no archive VODs reports why instead of guessing', async () => {
  const api = { ...fakeApi(), getVideos: async () => [] };
  const r = await measureSupply('x', api);
  assert.equal(r.supply, null);
  assert.match(r.error, /no archive VODs/);
});

test('the multiplier turns supply into a precision/recall dial', () => {
  const s = supplyFrom([span(Array(10).fill(9))]);
  assert.equal(targetFor(s, { multiplier: 1 }).firesPerHour, 9);
  assert.equal(targetFor(s, { multiplier: 1.5 }).firesPerHour, 13.5);
  assert.equal(targetFor(s, { multiplier: 0.5 }).firesPerHour, 4.5);
  // The measured supply is still reported as itself, so a run's export says
  // what the channel has as well as what the detector was told to do.
  assert.equal(targetFor(s, { multiplier: 2 }).measured, 9);
  assert.match(targetFor(s, { multiplier: 2 }).reason, /at 2x/);
});

test('the multiplier is still bounded by review capacity', () => {
  const s = supplyFrom([span(Array(10).fill(9))]);
  const t = targetFor(s, { multiplier: 4 });
  assert.equal(t.firesPerHour, SUPPLY.max);
  assert.match(t.reason, /review capacity/);
});

test('the default multiplier is 1, so supply is the target unless asked', () => {
  assert.equal(SUPPLY.multiplier, 1);
  const s = supplyFrom([span(Array(10).fill(9))]);
  assert.equal(targetFor(s).firesPerHour, targetFor(s, { multiplier: 1 }).firesPerHour);
});
