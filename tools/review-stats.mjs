#!/usr/bin/env node
/**
 * How much of what the detector made did the operator keep?
 *
 *   npm run review-stats
 *   npm run review-stats -- --min 10     lower the evidence floor (default 25)
 *
 * Reads data/queue.jsonl only. Groups under the floor print their counts and
 * no rate: see src/reviewstats.mjs for why.
 */
import { readQueue } from '../src/queue.mjs';
import { reviewStats, MIN_EVENTS } from '../src/reviewstats.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--min');
const minEvents = i >= 0 ? Number(args[i + 1]) : MIN_EVENTS;
if (!Number.isInteger(minEvents) || minEvents < 1) {
  console.error(`--min needs a positive whole number, got ${JSON.stringify(args[i + 1] ?? null)}`);
  process.exit(1);
}

const s = reviewStats([...readQueue().values()], { minEvents });
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const line = (name, g) => {
  const counts = `${g.approved}/${g.decided} approved`;
  return g.measured
    ? `  ${name.padEnd(18)} ${pct(g.rate).padStart(6)}  95% CI [${pct(g.ci[0])}, ${pct(g.ci[1])}]  ${counts}`
    : `  ${name.padEnd(18)} ${'--'.padStart(6)}  fewer than ${minEvents} decisions, not a measurement  ${counts}`;
};

if (!s.pooled.decided) { console.log(`no decisions yet (${s.pending} pending)`); process.exit(0); }
console.log('approval is operator taste on rendered clips, not precision against viewers\n');
console.log(line('all', s.pooled));
for (const [title, g] of [['by channel', s.byChannel], ['by source', s.bySource], ['by model', s.byModel], ['by day decided (UTC)', s.byDay]]) {
  console.log(`\n${title}`);
  for (const [k, v] of Object.entries(g)) console.log(line(k, v));
}
const sec = (ms) => (ms == null ? 'n/a' : ms < 3.6e6 ? `${Math.round(ms / 60000)}m` : `${(ms / 3.6e6).toFixed(1)}h`);
console.log(`\nreview latency  p50 ${sec(s.latencyMs.p50)}  p90 ${sec(s.latencyMs.p90)}  (n=${s.latencyMs.n})`);
console.log(`pending ${s.pending}${s.oldestPendingMs != null ? `, oldest ${sec(s.oldestPendingMs)}` : ''}   revised after first decision ${s.revised}`);
