#!/usr/bin/env node
/**
 * Give every row in the dataset a tail: what chat did AFTER the instant.
 *
 *   node tools/tail-features.mjs
 *   node tools/tail-features.mjs --in data/dataset.jsonl --out data/dataset-tail.jsonl
 *
 * The shipped detector decides 8 seconds after a peak and never looks again,
 * so every feature it has describes chat BEFORE the moment. Every chat method
 * in the literature peak-picks over a finished video and therefore has
 * hindsight for free; this repo gave that up to be online. The question this
 * file exists to answer is what the hindsight was worth.
 *
 * It appends columns rather than rebuilding, on purpose. The labels, the
 * backward windows and the row set stay exactly as they were, so a difference
 * in the evaluation afterwards is the tail and nothing else.
 *
 * Rows are written in the order they were read.
 */
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { readRange } from '../src/chatlog.mjs';
import { tailColumns } from '../src/windowrow.mjs';
import { TAIL_SCALES } from '../src/model.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const IN = flag('in', 'data/dataset.jsonl');
const OUT = flag('out', 'data/dataset-tail.jsonl');
const CHAT_DIR = flag('chat', 'data/chat');
const TAILS = TAIL_SCALES.map(t => t * 1000);
const MAX_TAIL = Math.max(...TAILS);

if (!existsSync(IN)) { console.error(`no dataset at ${IN}`); process.exit(1); }

const out = createWriteStream(OUT);
const write = (s) => new Promise(r => out.write(s) ? r() : out.once('drain', r));

/**
 * One channel's rows, held until the channel changes.
 *
 * The dataset is written channel by channel, so this never holds more than
 * one channel at a time -- but it does not assume that: a channel that came
 * back later would simply have its chat read again.
 */
let current = null;
let buffer = [];
let totalRows = 0, withTail = 0, noChat = 0;

async function flush() {
  if (!buffer.length) return;
  const from = buffer[0].t;
  const to = buffer[buffer.length - 1].t + MAX_TAIL;
  const { messages } = readRange(CHAT_DIR, current, from, to);

  for (const row of buffer) {
    // Past the end of what was recorded there is no tail, only missing data,
    // and a zero would read as "chat went silent" -- the same mistake the
    // chat-log audits exist to avoid. Leave the columns off; modelFeatures
    // skips a row that has none and the evaluation drops it from a tail fit.
    const covered = messages.length > 0 && row.t + MAX_TAIL <= messages[messages.length - 1].t;
    if (covered) { Object.assign(row, tailColumns(messages, row.t, TAILS)); withTail++; }
    else noChat++;
    await write(`${JSON.stringify(row)}\n`);
  }
  totalRows += buffer.length;
  process.stderr.write(`${current}: ${buffer.length} rows, ${messages.length} messages\n`);
  buffer = [];
}

const rl = createInterface({ input: createReadStream(IN), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  if (row.ch !== current) { await flush(); current = row.ch; }
  buffer.push(row);
}
await flush();
out.end();

console.error(`\n${totalRows} rows -> ${OUT}`);
console.error(`${withTail} with a tail, ${noChat} past the end of recorded chat`);
