/**
 * CONTEXT FEATURES: where this instant sits in the channel's recent history.
 *
 * Every feature in src/model.mjs compares a 4- or 10-second window against a
 * 30-second one. That makes the model blind in two ways that matter.
 *
 * **"Normal" is estimated from half a minute.** A moment is a departure from
 * normal, and thirty seconds of chat is not a usable estimate of normal: a
 * moment that lasts twenty seconds is most of its own baseline, so the ratio
 * saturates and then falls while the moment is still happening. Minutes are
 * the right scale for the baseline, seconds for the signal.
 *
 * **Nothing knows how unusual an unusual value is.** `messages_r4 = 3` means
 * chat tripled. Whether tripling is remarkable depends on the channel: on a
 * quiet one it happens whenever two people talk at once, on ohnepixel it
 * essentially never happens by accident. A ratio cannot say. A z-score against
 * that channel's own trailing distribution can, and it stays channel-relative,
 * which is the property the leave-one-channel-out split demands -- it is fitted
 * on no channel at all, it is computed from each channel's own history as the
 * stream runs.
 *
 * Both are deviations measured against the channel itself, so nothing here
 * learns audience size, which is the trap src/model.mjs's docstring describes.
 *
 * STREAMING BY CONSTRUCTION. This is a class you push rows into rather than a
 * function over an array, because the live detector sees one row at a time and
 * the dataset builder sees them in order. One implementation, both paths --
 * the same reason src/windowrow.mjs exists. A row only ever sees rows pushed
 * before it, so the causality the benchmark rests on is structural here rather
 * than something to remember.
 */

/** The signals worth knowing the recent history of. */
export const CONTEXT_SIGNALS = [
  'w4_messages', 'w4_chatters', 'w4_crowdRepetition', 'w4_topTokenShare',
  'w4_crowdDiversity', 'w4_brevity', 'w4_emoteDensity',
];

export const CONTEXT = {
  /** Short baseline: four times the longest existing window. */
  shortMs: 120_000,
  /** Long baseline: ten minutes, about the length of a bit or a story. */
  longMs: 600_000,
  /** How far back the slope reaches. */
  slopeMs: 10_000,
  /**
   * z above this counts as elevated, for measuring how long a burst has run.
   *
   * Not 1. A chat alternating between two nearby values -- which is what an
   * ordinary stretch looks like at one row per second -- produces z of exactly
   * +1 on every other row, so a threshold of 1 sits at the median and
   * `burstMs` becomes a count of how long chat has been doing nothing in
   * particular. 1.5 is the first value that means "above its own normal
   * range".
   */
  elevated: 1.5,
  /** z above this counts as a spike, for time-since-last-spike. */
  spike: 2,
  /** Cap on time-since-last-spike, so "never" is a number rather than a hole. */
  maxSinceMs: 600_000,
};

/**
 * Welford-style running moments over a time window.
 *
 * Sum and sum-of-squares rather than a running variance, because values leave
 * the window as well as enter it and the subtractive form is what allows that
 * in constant time. Catastrophic cancellation is not a concern at these
 * magnitudes (counts and shares, windows of hundreds of samples).
 */
class Trailing {
  constructor(windowMs) { this.windowMs = windowMs; this.q = []; this.sum = 0; this.sumSq = 0; }

  /**
   * A single NaN would poison `sum` and `sumSq` permanently -- they are
   * running totals, so there is no later value that recovers them, and every
   * feature derived from this window would read NaN for the rest of the
   * stream. One missing field upstream would silently disable the model
   * instead of failing. Non-finite values are therefore treated as absent.
   */
  push(t, v) {
    const x = Number.isFinite(v) ? v : 0;
    this.q.push({ t, v: x }); this.sum += x; this.sumSq += x * x;
  }

  /** Drop everything older than `t - windowMs`. Call before reading. */
  trim(t) {
    const cutoff = t - this.windowMs;
    while (this.q.length && this.q[0].t < cutoff) {
      const { v } = this.q.shift();
      this.sum -= v; this.sumSq -= v * v;
    }
  }

  get n() { return this.q.length; }
  get mean() { return this.q.length ? this.sum / this.q.length : 0; }

  get std() {
    if (this.q.length < 2) return 0;
    const m = this.mean;
    // max(0, ...) because the subtractive form can go slightly negative on
    // a window of near-identical values.
    return Math.sqrt(Math.max(0, this.sumSq / this.q.length - m * m));
  }

  /** Share of the window strictly below `v`: where this value ranks. */
  rank(v) {
    if (!this.q.length) return 0.5;
    let below = 0;
    for (const e of this.q) if (e.v < v) below++;
    return below / this.q.length;
  }

  /** The value closest to `t - ms`, for a slope that spans real time. */
  at(t, ms) {
    const want = t - ms;
    let best = null, bestGap = Infinity;
    for (const e of this.q) {
      const gap = Math.abs(e.t - want);
      if (gap < bestGap) { bestGap = gap; best = e; }
    }
    return best ? best.v : null;
  }
}

/**
 * A z-score that refuses to invent one.
 *
 * With no spread in the trailing window -- a dead chat sending the same five
 * messages a second -- any division is arbitrary and a large made-up z would
 * be read as a spike. 0 ("ordinary") is the honest answer. The same goes for a
 * window too short to have a distribution yet, which is every row in the first
 * two minutes of a stream.
 */
const zScore = (v, mean, std, n, minN) => (n >= minN && std > 1e-9 ? (v - mean) / std : 0);

export class ContextTracker {
  constructor(opts = {}) {
    this.cfg = { ...CONTEXT, ...opts };
    this.signals = opts.signals ?? CONTEXT_SIGNALS;
    this.short = new Map();
    this.long = new Map();
    for (const s of this.signals) {
      this.short.set(s, new Trailing(this.cfg.shortMs));
      this.long.set(s, new Trailing(this.cfg.longMs));
    }
    /** Consecutive elevated rows, in milliseconds of elapsed time. */
    this.burstStart = null;
    this.lastSpikeT = null;
    this.lastT = null;
  }

  /**
   * Context features for `row`, from rows pushed before it, then absorb it.
   *
   * Returns the features for this row. The row is added to the history
   * afterwards, so a row never contributes to its own baseline -- the question
   * being asked is "how does this compare with what came before", and
   * including the value in its own reference makes a spike look smaller the
   * bigger it is.
   */
  push(row) {
    const t = row.t;
    const f = {};
    const minShort = 30, minLong = 60;

    for (const s of this.signals) {
      const sh = this.short.get(s), lo = this.long.get(s);
      sh.trim(t); lo.trim(t);
      const raw = row[s] ?? 0;
      const v = Number.isFinite(raw) ? raw : 0;
      const key = s.replace(/^w4_/, '');

      f[`${key}_z120`] = zScore(v, sh.mean, sh.std, sh.n, minShort);
      f[`${key}_z600`] = zScore(v, lo.mean, lo.std, lo.n, minLong);
      f[`${key}_rank600`] = lo.n >= minLong ? lo.rank(v) : 0.5;

      const then = sh.at(t, this.cfg.slopeMs);
      // No history yet means no slope, not a slope of v.
      f[`${key}_slope`] = then === null ? 0 : v - then;
    }

    // Time-domain structure, keyed on message volume: how long has chat been
    // elevated, and how long since it last spiked. A second spike inside a
    // minute is usually the same moment still going.
    const mz = f.messages_z120 ?? 0;
    if (mz >= this.cfg.elevated) { this.burstStart ??= t; } else { this.burstStart = null; }
    f.burstMs = this.burstStart === null ? 0 : t - this.burstStart;
    f.sinceSpikeMs = this.lastSpikeT === null
      ? this.cfg.maxSinceMs
      : Math.min(this.cfg.maxSinceMs, t - this.lastSpikeT);
    if (mz >= this.cfg.spike) this.lastSpikeT = t;

    // Gap since the previous row: rows exist only where chat was dense enough,
    // so a large gap means chat just woke up and every baseline above is stale.
    f.gapMs = this.lastT === null ? 0 : Math.min(this.cfg.maxSinceMs, t - this.lastT);
    this.lastT = t;

    for (const s of this.signals) {
      this.short.get(s).push(t, row[s] ?? 0);   // Trailing.push sanitises
      this.long.get(s).push(t, row[s] ?? 0);
    }
    return f;
  }
}

export const CONTEXT_FEATURES = (() => {
  const t = new ContextTracker();
  return Object.keys(t.push({ t: 0 }));
})();

/** Attach context features to a channel's rows, in time order. */
export function withContext(rows, opts = {}) {
  const sorted = [...rows].sort((a, b) => a.t - b.t);
  const tracker = new ContextTracker(opts);
  return sorted.map(r => ({ ...r, ...tracker.push(r) }));
}
