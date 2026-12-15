#!/usr/bin/env node
/**
 * Per-channel census of the labelled dataset: how many clip events does each
 * channel carry, and which channels are too thin to measure precision@K on?
 *
 *   node tools/channel-events.mjs
 *   node tools/channel-events.mjs --dataset data/dataset-recent.jsonl --min-events 25
 *
 * "events" is the number of distinct clip events for the channel: presses
 * clustered into moments (clusterPresses, 45s window), restricted to the
 * channel's dataset time range. Several positive rows can belong to one event,
 * so positive rows are shown separately and are not the same number.
 *
 * "scored" is the subset that survives qualifyEvents with the same topPerHour
 * quota the evaluator uses. That is the set precision@K is actually scored
 * against, so it is usually smaller than "events". The measurability flag is
 * applied to "events", as the backlog asks; read "scored" alongside it.
 *
 * "hours" is first-to-last row timestamp on the channel, minus any gap longer
 * than --gap-min minutes (the recorder was off, so the gap is not coverage).
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { labelChannels } from '../src/labelled.mjs';
import { loadVideos } from '../src/clipstore.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DATASET = flag('dataset', 'data/dataset-recent.jsonl');
const MIN_EVENTS = Number(flag('min-events', 25));
const GAP_MS = Number(flag('gap-min', 10)) * 60_000;
const CLIP_DIR = 'data/clips';
const PER_HOUR = 6;

const rows = [];
let positiveRows = 0;
const rl = createInterface({ input: createReadStream(DATASET), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  rows.push(r);
  if (r.label === 1) positiveRows++;
}

// labelChannels groups rows by channel, attaches clustered events, and sets y.
// Called with the evaluator's defaults so "scored" matches what evaluate scores.
const { byChannel } = labelChannels(rows, {
  clipDir: CLIP_DIR, videos: loadVideos(), topPerHour: PER_HOUR, minPresses: 0, toleranceSec: 3,
});

// Coverage: sum of inter-row gaps, skipping any gap longer than GAP_MS.
function coverageHours(times) {
  const sorted = Float64Array.from(times).sort();
  let covered = 0;
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] - sorted[i - 1];
    if (d <= GAP_MS) covered += d;
  }
  return covered / 3_600_000;
}

const table = [];
for (const [ch, g] of Object.entries(byChannel)) {
  const positives = g.rows.filter(r => r.label === 1).length;
  const hours = coverageHours(g.rows.map(r => r.t));
  const events = g.allEvents.length;
  table.push({
    ch,
    rows: g.rows.length,
    positives,
    events,
    scored: g.events.length,
    hours,
    perHour: hours > 0 ? events / hours : 0,
    measurable: events >= MIN_EVENTS,
  });
}
table.sort((a, b) => b.events - a.events || a.ch.localeCompare(b.ch));

const totalEvents = table.reduce((s, r) => s + r.events, 0);
const big = table.filter(r => r.measurable);
const bigEvents = big.reduce((s, r) => s + r.events, 0);

const pad = (s, n) => String(s).padStart(n);
console.log(`${rows.length.toLocaleString()} rows, ${positiveRows.toLocaleString()} positive (label=1), ${DATASET}\n`);
console.log(`${'channel'.padEnd(20)}${pad('rows', 9)}${pad('positive', 10)}${pad('events', 8)}${pad('scored', 8)}${pad('hours', 9)}${pad('ev/hr', 8)}  flag`);
for (const r of table) {
  const flag = r.measurable ? '' : `not measurable (<${MIN_EVENTS} events)`;
  console.log(`${r.ch.padEnd(20)}${pad(r.rows.toLocaleString(), 9)}${pad(r.positives.toLocaleString(), 10)}`
    + `${pad(r.events, 8)}${pad(r.scored, 8)}${pad(r.hours.toFixed(1), 9)}${pad(r.perHour.toFixed(2), 8)}  ${flag}`);
}
console.log(`\n${table.length} channels, ${big.length} with >= ${MIN_EVENTS} events, `
  + `carrying ${bigEvents} of ${totalEvents} events (${totalEvents ? (100 * bigEvents / totalEvents).toFixed(1) : '0.0'}%)`);
