/**
 * WHICH CHANNEL IS WORTH AN HOUR.
 *
 * The clipper can watch two channels at a time and a run costs an hour, so
 * channel choice sets the ceiling on everything downstream. Until now
 * `tools/live-channels.mjs` took the first live channels in readdir order,
 * which is alphabetical, so `blackufa` and `blusewilly_retry` won every
 * contest they entered.
 *
 * Scoring the 20 recorded live runs against the clip button said what that
 * cost. Eleven of them ran on channels where nobody pressed clip at all --
 * more than half the clipping time spent where there was no demand to find.
 * The hours that did have demand ranged from 2 clipped moments to 34.
 *
 * So rank by whether people clip the channel. Not by viewers, which is a
 * proxy, and not by chat rate, which is what the detector already keys on and
 * would double-count. Twitch publishes the clips themselves; counting the ones
 * made in the last day is the demand signal measured directly, in the units
 * that matter -- clipped moments per hour is the same number recall is
 * divided by.
 *
 * Viewers stay as the tie-break for a channel with no clip history, because a
 * new channel should not be ranked last forever for lack of a measurement.
 */
import { getClips, resolveChannels } from './twitch-endpoints.mjs';

export const DEMAND_WINDOW_HOURS = 24;
/**
 * Long enough that the hourly job is not re-measuring constantly, short enough
 * that a channel that got popular today is not ranked on yesterday all week.
 */
export const DEMAND_TTL_MS = 6 * 3600_000;

/**
 * Clips per hour from a list of clips.
 *
 * Counted over the window asked for rather than over the span the clips
 * happen to cover: a channel that streamed for one hour of the last 24 and
 * produced 10 clips is not a 10/hour channel to a scheduler that has to pick
 * a channel to sit on, it is a channel that was mostly offline.
 */
export function clipsPerHour(clips, { hours = DEMAND_WINDOW_HOURS, now = Date.now() } = {}) {
  if (!hours) return 0;
  const since = now - hours * 3600_000;
  const n = clips.filter((c) => {
    const t = Date.parse(c.createdAt);
    return Number.isFinite(t) && t >= since && t <= now;
  }).length;
  return n / hours;
}

/**
 * Order channels best-first.
 *
 * Demand decides. Viewers break a tie, which in practice means they order the
 * channels nobody has clipped recently. Name breaks the remaining tie only so
 * the output is stable -- the alphabet is the last resort here rather than the
 * first, which is the whole point of this module.
 *
 * A channel with no measurement is not treated as zero: `undefined` sorts
 * below a real 0 only after viewers have had their say, so an unmeasured
 * channel with an audience still outranks a measured dead one.
 */
export function rankChannels(names, { demand = new Map(), viewers = new Map() } = {}) {
  const d = (c) => (demand.has(c) ? demand.get(c) : null);
  return [...names].sort((a, b) => {
    const [da, db] = [d(a), d(b)];
    if (da !== null && db !== null && da !== db) return db - da;
    if (da !== null && db === null && da > 0) return -1;
    if (db !== null && da === null && db > 0) return 1;
    const [va, vb] = [viewers.get(a) ?? 0, viewers.get(b) ?? 0];
    if (va !== vb) return vb - va;
    return a.localeCompare(b);
  });
}

/** Which channels have no usable cached measurement. */
export function staleChannels(names, cache = {}, { now = Date.now(), ttl = DEMAND_TTL_MS } = {}) {
  return names.filter((c) => {
    const hit = cache[c];
    return !hit || !Number.isFinite(hit.at) || now - hit.at >= ttl;
  });
}

/** Cached entries that are still fresh, as the Map rankChannels wants. */
export function demandFromCache(cache = {}, { now = Date.now(), ttl = DEMAND_TTL_MS } = {}) {
  const m = new Map();
  for (const [ch, hit] of Object.entries(cache)) {
    if (!hit || !Number.isFinite(hit.at) || !Number.isFinite(hit.clipsPerHour)) continue;
    if (now - hit.at >= ttl) continue;
    m.set(ch, hit.clipsPerHour);
  }
  return m;
}

/**
 * Every cached measurement, fresh or not, as channel -> clips/hour.
 *
 * `demandFromCache` drops entries past the TTL, which is right for choosing a
 * channel to watch now. Frame capture is the opposite case: it only wants
 * a stable ordering for which channels get slots that last hours, and a
 * two-day-old clip rate orders channels almost as well as a fresh one while
 * an empty map would silently fall back to list order. The capture tool also
 * makes no network calls, so it cannot refresh the cache itself.
 */
export function demandFromCacheAnyAge(cache = {}) {
  const m = new Map();
  for (const [ch, hit] of Object.entries(cache ?? {})) {
    if (hit && Number.isFinite(hit.clipsPerHour)) m.set(ch, hit.clipsPerHour);
  }
  return m;
}

/**
 * Measure the channels that need it, and fold the result into the cache.
 *
 * One channel failing must not lose the others: a bad id, a deleted channel or
 * a rate limit returns no entry for that channel rather than throwing, and it
 * simply ranks on viewers this time round.
 */
export async function measureDemand(names, {
  hours = DEMAND_WINDOW_HOURS, now = Date.now(), cache = {},
  resolve = resolveChannels, clips = getClips, onError = () => {},
} = {}) {
  const want = staleChannels(names, cache, { now, ttl: DEMAND_TTL_MS });
  if (!want.length) return { ...cache };

  let ids = new Map();
  try {
    ids = await resolve(want);
  } catch (e) {
    onError(`could not resolve channels: ${e.message}`);
    return { ...cache };
  }

  const out = { ...cache };
  const startedAt = new Date(now - hours * 3600_000).toISOString();
  const endedAt = new Date(now).toISOString();
  for (const ch of want) {
    const broadcasterId = ids.get(ch);
    if (!broadcasterId) { onError(`${ch}: no such channel`); continue; }
    try {
      const rows = await clips({ broadcasterId, startedAt, endedAt });
      out[ch] = { clipsPerHour: clipsPerHour(rows, { hours, now }), at: now };
    } catch (e) {
      onError(`${ch}: ${String(e.message).slice(0, 80)}`);
    }
  }
  return out;
}
