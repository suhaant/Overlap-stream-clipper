import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clipsPerHour, demandFromCache, measureDemand, rankChannels, staleChannels,
  DEMAND_TTL_MS,
} from '../src/demand.mjs';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const agoH = (h) => new Date(NOW - h * 3600_000).toISOString();
const clip = (h) => ({ createdAt: agoH(h) });

// ---- the rate ---------------------------------------------------------------

test('clips per hour divides by the window, not by the span the clips cover', () => {
  // 12 clips in one busy hour of an otherwise dark day is half a clip an hour
  // to a scheduler choosing where to sit for the next hour.
  const clips = Array.from({ length: 12 }, () => clip(3));
  assert.equal(clipsPerHour(clips, { hours: 24, now: NOW }), 0.5);
});

test('clips outside the window are not counted', () => {
  assert.equal(clipsPerHour([clip(30), clip(25)], { hours: 24, now: NOW }), 0);
  assert.equal(clipsPerHour([clip(23)], { hours: 24, now: NOW }), 1 / 24);
});

test('a clip with an unparseable or future timestamp is ignored', () => {
  const future = { createdAt: new Date(NOW + 3600_000).toISOString() };
  assert.equal(clipsPerHour([{ createdAt: 'soon' }, future], { hours: 24, now: NOW }), 0);
});

test('no clips is zero, not NaN', () => {
  assert.equal(clipsPerHour([], { hours: 24, now: NOW }), 0);
  assert.equal(clipsPerHour([clip(1)], { hours: 0, now: NOW }), 0);
});

// ---- the ranking ------------------------------------------------------------

test('demand decides the order, not the alphabet', () => {
  // The measured case: blackufa won on name and had no clips all run.
  const demand = new Map([['blackufa', 0], ['ohnepixel', 1.2], ['sasavot', 0.8]]);
  assert.deepEqual(
    rankChannels(['blackufa', 'ohnepixel', 'sasavot'], { demand }),
    ['ohnepixel', 'sasavot', 'blackufa']);
});

test('an unmeasured channel with an audience outranks a measured dead one', () => {
  const demand = new Map([['blackufa', 0]]);
  const viewers = new Map([['newcomer', 9000], ['blackufa', 50]]);
  assert.deepEqual(rankChannels(['blackufa', 'newcomer'], { demand, viewers }),
    ['newcomer', 'blackufa']);
});

test('a measured channel with demand beats an unmeasured one however big', () => {
  const demand = new Map([['ludwig', 1.4]]);
  const viewers = new Map([['ludwig', 100], ['mystery', 90000]]);
  assert.deepEqual(rankChannels(['mystery', 'ludwig'], { demand, viewers }),
    ['ludwig', 'mystery']);
});

test('viewers break a tie between equal demand', () => {
  const demand = new Map([['a', 1], ['b', 1]]);
  const viewers = new Map([['a', 10], ['b', 400]]);
  assert.deepEqual(rankChannels(['a', 'b'], { demand, viewers }), ['b', 'a']);
});

test('the alphabet is the last resort, so the output is stable', () => {
  assert.deepEqual(rankChannels(['zeta', 'alpha', 'mid']), ['alpha', 'mid', 'zeta']);
});

test('ranking does not mutate the list it was given', () => {
  const names = ['b', 'a'];
  rankChannels(names, { demand: new Map([['a', 5]]) });
  assert.deepEqual(names, ['b', 'a']);
});

// ---- the cache --------------------------------------------------------------

test('a fresh entry is not re-measured, a stale one is', () => {
  const cache = {
    fresh: { clipsPerHour: 1, at: NOW - 1000 },
    old: { clipsPerHour: 1, at: NOW - DEMAND_TTL_MS - 1 },
  };
  assert.deepEqual(staleChannels(['fresh', 'old', 'never'], cache, { now: NOW }),
    ['old', 'never']);
});

test('an entry exactly at the ttl is stale, not fresh', () => {
  const cache = { edge: { clipsPerHour: 1, at: NOW - DEMAND_TTL_MS } };
  assert.deepEqual(staleChannels(['edge'], cache, { now: NOW }), ['edge']);
  assert.equal(demandFromCache(cache, { now: NOW }).size, 0);
});

test('a corrupt cache entry is ignored rather than ranked on', () => {
  const cache = {
    bad1: { clipsPerHour: 'lots', at: NOW },
    bad2: { clipsPerHour: 1, at: 'yesterday' },
    bad3: null,
    good: { clipsPerHour: 2, at: NOW },
  };
  assert.deepEqual([...demandFromCache(cache, { now: NOW })], [['good', 2]]);
  assert.deepEqual(staleChannels(['bad1', 'bad2', 'bad3', 'good'], cache, { now: NOW }),
    ['bad2', 'bad3']);
});

// ---- measuring --------------------------------------------------------------

const ok = {
  resolve: async (names) => new Map(names.map((n) => [n, `id-${n}`])),
  clips: async ({ broadcasterId }) =>
    (broadcasterId === 'id-busy' ? Array.from({ length: 48 }, () => clip(2)) : []),
};

test('measuring fills the cache with a rate and a timestamp', async () => {
  const out = await measureDemand(['busy', 'quiet'], { ...ok, now: NOW });
  assert.equal(out.busy.clipsPerHour, 2);
  assert.equal(out.busy.at, NOW);
  assert.equal(out.quiet.clipsPerHour, 0);
});

test('a fresh cache means no api call at all', async () => {
  let called = false;
  const cache = { busy: { clipsPerHour: 9, at: NOW - 1000 } };
  const out = await measureDemand(['busy'], {
    now: NOW, cache,
    resolve: async () => { called = true; return new Map(); },
    clips: async () => [],
  });
  assert.equal(called, false);
  assert.equal(out.busy.clipsPerHour, 9, 'the cached value survives untouched');
});

test('one channel failing does not lose the others', async () => {
  const errs = [];
  const out = await measureDemand(['busy', 'broken'], {
    ...ok, now: NOW, onError: (m) => errs.push(m),
    clips: async ({ broadcasterId }) => {
      if (broadcasterId === 'id-broken') throw new Error('429 rate limited');
      return Array.from({ length: 48 }, () => clip(2));
    },
  });
  assert.equal(out.busy.clipsPerHour, 2);
  assert.ok(!('broken' in out), 'the failed channel gets no entry, so it ranks on viewers');
  assert.match(errs[0], /broken.*429/);
});

test('a channel Twitch does not know is reported, not cached as zero', async () => {
  const errs = [];
  const out = await measureDemand(['gone'], {
    now: NOW, onError: (m) => errs.push(m),
    resolve: async () => new Map(), clips: async () => [],
  });
  assert.deepEqual(out, {});
  assert.match(errs[0], /gone: no such channel/);
});

test('resolve failing leaves the old cache intact rather than wiping it', async () => {
  const cache = { busy: { clipsPerHour: 3, at: NOW - DEMAND_TTL_MS - 1 } };
  const errs = [];
  const out = await measureDemand(['busy'], {
    now: NOW, cache, onError: (m) => errs.push(m),
    resolve: async () => { throw new Error('no token'); },
    clips: async () => [],
  });
  assert.equal(out.busy.clipsPerHour, 3, 'stale beats nothing when the api is down');
  assert.match(errs[0], /could not resolve/);
});

test('measuring asks for the window it reports on', async () => {
  let seen;
  await measureDemand(['busy'], {
    now: NOW, resolve: ok.resolve,
    clips: async (args) => { seen = args; return []; },
  });
  assert.equal(seen.startedAt, new Date(NOW - 24 * 3600_000).toISOString());
  assert.equal(seen.endedAt, new Date(NOW).toISOString());
});

test('demandFromCacheAnyAge keeps stale entries and skips malformed ones', async () => {
  const { demandFromCacheAnyAge } = await import('../src/demand.mjs');
  const m = demandFromCacheAnyAge({
    old: { clipsPerHour: 3, at: 1 }, bad: { clipsPerHour: 'x', at: 1 }, nil: null,
  });
  assert.deepEqual([...m], [['old', 3]]);
  assert.equal(demandFromCacheAnyAge(undefined).size, 0);
});
