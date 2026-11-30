/**
 * How often this channel actually has a moment.
 *
 * The detector used to fire at a rate somebody typed in: 6 per hour, for every
 * channel, because the offline benchmark hands each channel six picks per
 * recorded hour and the live detector had to be comparable to it.
 *
 * That number is not a property of any channel, so this measures the property
 * instead -- moments per hour from the clip button, over the channel's recent
 * broadcasts.
 *
 * This reads a label, so it is worth being exact about what it does and does
 * not leak. It leaks nothing about the run being scored: the estimate comes
 * from PAST broadcasts, it reduces to one scalar per channel, and no timestamp
 * from it reaches the detector. It is what a person would look up once before
 * pointing the thing at a new channel -- how clippy is this channel -- not
 * knowledge of where tonight's moments are. Precision and recall are still
 * measured against tonight's presses, which this never sees.
 *
 * THE DENOMINATOR IS THE WHOLE PROBLEM. Measured on 2026-11-30, dividing total
 * moments by total VOD duration says hasanabi supplies 10.04/hour and ludwig
 * 8.07 -- near parity, and the wrong way round from what the live run showed.
 * The reason is that three of ludwig's five most recent VODs are 30-to-47-hour
 * marathons, and an hour where the streamer is asleep is an hour in the
 * denominator that could not have contained a moment. Its hourly counts show
 * it plainly: 25, 22, 21 in the busy hours and 1 or 2 across a long middle.
 *
 * So the estimator is the MEDIAN of per-hour counts over hours that contained
 * at least one moment. Hours are whole hours inside a VOD; the trailing part
 * hour is dropped rather than scaled up, because a count over 20 minutes is
 * not an hourly rate. Dropping empty hours is what makes a marathon comparable
 * to a four-hour stream, and the median rather than the mean is what stops one
 * extraordinary hour setting the budget for every ordinary one.
 *
 * The spread it reports matters as much as the number. Within a single
 * broadcast supply moves by a factor of three or more, so no scalar target is
 * ever exactly right; the self-calibrator in src/online.mjs re-solves the
 * threshold every minute against that target, and the target only sets the
 * level it aims at.
 */

import { locateClip, clusterPresses } from './align.mjs';

export const SUPPLY = {
  /**
   * Recent archive VODs to measure over.
   *
   * Eight rather than five because one marathon entering or leaving the sample
   * should not move the answer. On hasanabi, who streams eight-hour sessions,
   * the median is 9 or 10 at every sample size from 26 to 109 hours. On ludwig
   * it was 15.5, 8, 11, 9 at 3, 5, 8 and 12 VODs -- see `bimodal` below.
   */
  videos: 8,
  /** Below this many measurable hours the median is not worth having. */
  minHours: 6,
  /** What to use when the estimate is missing or too thin. */
  fallbackPerHour: 6,
  /**
   * Fire at this multiple of the channel's supply.
   *
   * The dial, and the one knob here that is a product decision rather than a
   * measurement. `npm run calibrator-modes -- --sweep` over 20 channels:
   *
   *   target        fires/h   precision   recall
   *   0.5x supply       5.3       0.428    0.220
   *   1x supply         9.9       0.404    0.389
   *   1.5x supply      14.0       0.351    0.480
   *   2x supply        18.3       0.320    0.570
   *   3x supply        25.5       0.273    0.678
   *   4x supply        28.7       0.250    0.698
   *
   * No cliff anywhere -- precision falls smoothly, so there is no operating
   * point the measurement picks out as correct. It is a straight trade against
   * how many clips a person will review per streaming hour, and 1x is the
   * conservative end of it rather than an optimum.
   */
  multiplier: 1,
  /**
   * Clamps. The floor keeps a quiet channel audible rather than effectively
   * muting it; the ceiling is review capacity, since 20/hour is a clip every
   * three minutes and nobody watches more than that per streaming hour.
   */
  min: 2,
  max: 20,
};

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const quantile = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
};

/**
 * Moments in each whole hour of each broadcast.
 *
 * @param spans [{ startMs, durationSec, moments: [ms] }]
 */
export function hourlyCounts(spans) {
  const counts = [];
  for (const s of spans) {
    const whole = Math.floor(s.durationSec / 3600);
    if (whole < 1) continue;
    const buckets = new Array(whole).fill(0);
    for (const t of s.moments) {
      const i = Math.floor((t - s.startMs) / 3_600_000);
      if (i >= 0 && i < whole) buckets[i]++;
    }
    counts.push(...buckets);
  }
  return counts;
}

/** The channel's supply, as a median over its active hours. */
export function supplyFrom(spans) {
  const counts = hourlyCounts(spans);
  const active = counts.filter(c => c > 0);
  return {
    perHour: median(active),
    activeHours: active.length,
    deadHours: counts.length - active.length,
    hours: counts.length,
    moments: counts.reduce((a, b) => a + b, 0),
    /** Within-broadcast spread, which is what says how approximate the median is. */
    p25: quantile(active, 0.25),
    p75: quantile(active, 0.75),
    busiest: counts.length ? Math.max(...counts) : null,
  };
}

/**
 * The fire rate to calibrate to, and why.
 *
 * Returns the fallback with a stated reason rather than throwing or guessing,
 * because a channel with no usable VOD history is normal -- a new channel, one
 * whose VODs have expired, a run started before any harvest -- and the run
 * should still happen.
 */
export function targetFor(supply, opts = {}) {
  const { fallbackPerHour, minHours, min, max, multiplier } = { ...SUPPLY, ...opts };
  const fallback = (reason) => ({ firesPerHour: fallbackPerHour, measured: null, reason });

  if (!supply || !Number.isFinite(supply.perHour)) return fallback('no clip history to measure');
  if (supply.activeHours < minHours) {
    return fallback(`only ${supply.activeHours} active hours measured, need ${minHours}`);
  }

  const raw = supply.perHour * multiplier;
  const clamped = Math.min(max, Math.max(min, raw));
  const dial = multiplier === 1 ? '' : ` at ${multiplier}x`;
  const reason = clamped === raw
    ? `${supply.perHour.toFixed(1)} moments in a median active hour${dial} ` +
      `(${supply.activeHours} hours, ${supply.p25}-${supply.p75} across the middle half)`
    : `${raw.toFixed(1)}/hour clamped to ${clamped} (${raw > clamped ? 'review capacity' : 'floor'})`;

  return {
    firesPerHour: Number(clamped.toFixed(2)),
    // What the channel supplies, not what we decided to do about it. The two
    // differ whenever the multiplier or a clamp is in play, and a scored run
    // needs both to say whether a low recall was the model or the budget.
    measured: Number(supply.perHour.toFixed(2)),
    bimodal: isBimodal(supply),
    reason: isBimodal(supply)
      ? `${reason}; this channel has no single rate, so the target is a guess at the middle`
      : reason,
  };
}

/**
 * Does this channel have one supply rate at all?
 *
 * ludwig does not. He alternates four-hour streams, which run 15-21 moments an
 * hour, with multi-day marathons whose middle hours run 0-4, and the median
 * over his hours therefore depends on how many marathon hours the sample
 * happens to include: 15.5, 8, 11 and 9 at four different sample sizes. That
 * is not noise in the estimator, it is a channel that genuinely has two modes,
 * and no scalar describes it.
 *
 * Worth saying out loud rather than papering over, because the number is still
 * the best available guess and a reader needs to know how much to trust it.
 * Which mode tonight is depends on the broadcast, which chat volume can see
 * live and this cannot. Not fixed here.
 */
export function isBimodal(supply, factor = 3) {
  return Boolean(supply && supply.p25 > 0 && supply.p75 / supply.p25 >= factor);
}

/**
 * Measure a channel's supply from the API.
 *
 * One clip query per VOD, bounded by that VOD's own span, rather than one long
 * range: the clips endpoint caps a range at about a thousand results, and a
 * busy channel's fortnight blows straight through it while a single session
 * never does.
 *
 * `slackMs` extends each query past the end of the broadcast because the press
 * trails the moment -- someone clips the last play after the stream ends.
 */
export async function measureSupply(channel, deps, opts = {}) {
  const { videos: wantVideos } = { ...SUPPLY, ...opts };
  const { resolveChannels, getClips, getVideos, slackMs = 15 * 60_000 } = deps;

  const userId = (await resolveChannels([channel])).get(channel);
  if (!userId) return { channel, supply: null, error: `cannot resolve ${channel}` };

  const vods = (await getVideos({ userId, first: wantVideos, maxPages: 1 }))
    .filter(v => Number.isFinite(v.durationSec) && v.durationSec > 0)
    .slice(0, wantVideos);
  if (!vods.length) return { channel, supply: null, error: 'no archive VODs' };

  const spans = [];
  for (const v of vods) {
    const startMs = new Date(v.createdAt).getTime();
    if (!Number.isFinite(startMs)) continue;
    const clips = await getClips({
      broadcasterId: userId,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(startMs + v.durationSec * 1000 + slackMs).toISOString(),
    });
    const located = clips
      .filter(c => c.videoId === v.id)   // a press from an adjacent broadcast
      .map(c => locateClip(c, v))
      .filter(Boolean);
    spans.push({
      id: v.id, startMs, durationSec: v.durationSec,
      // clusterPresses collapses the dozen people who clip one thing into one
      // event and keeps only presses that look live, which is the definition
      // tools/check-fires.mjs scores a run against. A different one here would
      // calibrate to a supply the recall denominator does not share.
      moments: clusterPresses(located).map(e => e.momentMs),
    });
  }

  return { channel, vods: spans.length, spans, supply: supplyFrom(spans) };
}
