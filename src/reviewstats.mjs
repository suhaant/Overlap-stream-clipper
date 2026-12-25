/**
 * WHAT THE OPERATOR DID WITH WHAT THE DETECTOR MADE.
 *
 * src/queue.mjs keeps every approve and reject with a timestamp precisely so
 * this question can be asked later: of the clips a person looked at, what
 * share did they keep, per channel, per source (model vs heuristic) and per
 * day? That is the only live precision signal that exists without waiting for
 * the clip button to catch up, and it is the number a threshold change has to
 * be judged against.
 *
 * Three things keep it honest.
 *
 * It is APPROVAL, not precision against viewers. An operator who approves
 * everything scores 1.0. It measures taste on clips that were rendered, and
 * says nothing about moments the detector never fired on.
 *
 * Only the FIRST decision on a clip counts. A clip approved and then rejected
 * (or the reverse) is one judgement revised, not two; counting both would let
 * a reviewer who dithers move the rate. Revisions are reported separately.
 *
 * Fewer than MIN_EVENTS decisions is not a measurement (CLAUDE.md; the
 * per-channel averaging artefact in docs/FINDINGS.md came from exactly this).
 * Such groups are returned with `measured: false` and no interval, so a
 * caller cannot print a confident-looking rate for six clips by accident.
 * The pooled row has no such floor of its own beyond the same count, and is
 * weighted by decisions, not by channel.
 */
export const MIN_EVENTS = 25;

/** Wilson score interval: stays inside [0,1] and behaves at small n, unlike the normal approximation. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d;
  const h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const DECISIONS = new Set(['approved', 'rejected']);

/** Nearest-rank percentile of an unsorted array; null when empty. Loops, never spreads. */
function percentile(xs, q) {
  if (!xs.length) return null;
  const s = Float64Array.from(xs).sort();
  return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
}

/** The first approve/reject in a row's history, or null if nobody has judged it. */
export function firstDecision(row) {
  for (const h of row.history ?? []) if (DECISIONS.has(h.state)) return h;
  return null;
}

function summarise(items, minEvents) {
  const n = items.length;
  const kept = items.filter(i => i.decision.state === 'approved').length;
  const base = { decided: n, approved: kept, rejected: n - kept, measured: n >= minEvents };
  if (!base.measured) return { ...base, rate: null, ci: null };
  return { ...base, rate: kept / n, ci: wilson(kept, n) };
}

const group = (items, keyOf) => {
  const m = new Map();
  for (const i of items) {
    const k = keyOf(i);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(i);
  }
  return m;
};

/**
 * @param rows  readQueue() values (history folded in)
 * @returns pooled, per-channel / per-source / per-UTC-day approval, review
 *          latency, revisions, and how many candidates still wait.
 */
export function reviewStats(rows, { minEvents = MIN_EVENTS, now = Date.now() } = {}) {
  const decided = [];
  let pending = 0, revised = 0;
  const waiting = [];
  for (const row of rows) {
    const decision = firstDecision(row);
    if (!decision) {
      // `failed` with no decision cannot happen through the CLI, but a row that
      // was never judged is waiting whatever state it claims.
      if (row.state === 'pending') { pending++; waiting.push(now - row.at); }
      continue;
    }
    decided.push({ row, decision });
    if ((row.history ?? []).filter(h => DECISIONS.has(h.state)).some(h => h.state !== decision.state)) revised++;
  }

  const by = (keyOf) => Object.fromEntries(
    [...group(decided, keyOf)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, items]) => [k, summarise(items, minEvents)]));

  const latency = decided.map(d => d.decision.at - d.row.at).filter(x => Number.isFinite(x) && x >= 0);
  return {
    minEvents,
    pooled: summarise(decided, minEvents),
    byChannel: by(i => i.row.channel),
    bySource: by(i => i.row.source ?? 'unknown'),
    // Which weights made the clip. Rows queued before this was recorded have
    // none and say so, rather than being folded into whichever model is
    // current: that would credit today's fit with last month's taste.
    byModel: by(i => i.row.model ?? (i.row.source === 'heuristic' ? 'heuristic' : 'unknown')),
    // Day of the DECISION: that is when the operator's taste was applied, and
    // it is what a threshold change on a given date should be compared against.
    byDay: by(i => new Date(i.decision.at).toISOString().slice(0, 10)),
    latencyMs: { n: latency.length, p50: percentile(latency, 0.5), p90: percentile(latency, 0.9) },
    revised,
    pending,
    oldestPendingMs: waiting.length ? waiting.reduce((a, b) => (b > a ? b : a), 0) : null,
  };
}
