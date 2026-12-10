#!/usr/bin/env node
/**
 * How fast is the detector, and does it still say the same thing?
 *
 *   node tools/bench-detector.mjs
 *   node tools/bench-detector.mjs --channel ohnepixel --rows 20000 --repeats 5
 *
 * Two numbers, and the second is the one that makes the first mean anything.
 *
 *   rows/sec   the scoring path: buildRow over real recorded chat at the same
 *              one-second step the dataset builder uses, then modelFeatures
 *              and the logistic regression, which is exactly what watch.mjs
 *              runs once a second per channel.
 *   digest     a hash of every row and every score produced. An optimisation
 *              that changes this is not an optimisation, it is a new
 *              detector, and the unit tests will not necessarily notice.
 *
 * Real chat, not synthetic: the cost is dominated by tokenising message text,
 * so generated messages of uniform length would measure the wrong thing.
 *
 * Reports the median of `repeats` runs. The first run is discarded -- it pays
 * for JIT warm-up and for faulting the chat file into memory, and including
 * it would let a change look like a speed-up by being measured second.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readRange, recordedSpan } from '../src/chatlog.mjs';
import { buildRow, SCALES } from '../src/windowrow.mjs';
import { modelFeatures } from '../src/model.mjs';
import { applyScaler, predict } from '../src/logreg.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const CHAT_DIR = flag('chat', 'data/chat');
const CHANNEL = flag('channel', 'ohnepixel');
const ROWS = Number(flag('rows', 20000));
const REPEATS = Number(flag('repeats', 5));
const STEP_MS = Number(flag('step', 1000));
const MODEL_PATH = flag('model', 'data/model.json');

const span = recordedSpan(CHAT_DIR, CHANNEL);
if (!span) { console.error(`no recorded chat for ${CHANNEL} in ${CHAT_DIR}`); process.exit(1); }

const needMs = ROWS * STEP_MS;
const MAX_SCALE = Math.max(...SCALES);

/**
 * The BUSIEST stretch, not the most recent one.
 *
 * Taking the end of the recording measures whatever the channel was doing
 * when the recorder last ran, which on a stream that had gone quiet is two
 * messages and no benchmark at all. Cost here is dominated by tokenising
 * message text, so the stretch worth timing is the one with the most text in
 * it -- and it is the same stretch every run, which is what the comparison
 * needs.
 */
const whole = readRange(CHAT_DIR, CHANNEL, span.startMs, span.endMs).messages;
if (whole.length < 1000) { console.error(`only ${whole.length} messages recorded for ${CHANNEL}`); process.exit(1); }

let best = { count: -1, lo: 0 };
for (let lo = 0, hi = 0; lo < whole.length; lo++) {
  while (hi < whole.length && whole[hi].t - whole[lo].t <= needMs) hi++;
  if (hi - lo > best.count) best = { count: hi - lo, lo };
  if (hi >= whole.length && whole[whole.length - 1].t - whole[lo].t <= needMs) break;
}
const from = whole[best.lo].t;
const to = from + needMs;
const messages = whole.filter(m => m.t >= from - MAX_SCALE && m.t <= to);

const starts = [];
for (let t = from + MAX_SCALE; t <= to && starts.length < ROWS; t += STEP_MS) starts.push(t);

const model = existsSync(MODEL_PATH) ? JSON.parse(readFileSync(MODEL_PATH, 'utf8')) : null;
const scorer = model
  ? (() => {
      const scaler = { keys: model.scaler.keys, min: model.scaler.min, max: model.scaler.max };
      const fitted = { w: model.weights, b: model.bias };
      return (row) => predict(fitted, applyScaler(scaler, modelFeatures(row)));
    })()
  : null;

console.log(`${CHANNEL}: ${messages.length.toLocaleString()} messages, ${starts.length.toLocaleString()} rows at ${STEP_MS}ms steps`);
console.log(`model: ${model ? MODEL_PATH : 'none (rows only)'}\n`);

/** One pass. Returns elapsed ms and a digest of everything it produced. */
function pass() {
  const h = createHash('sha256');
  let built = 0;
  const t0 = performance.now();
  for (const t of starts) {
    const row = buildRow(messages, t, { ch: CHANNEL });
    if (!row) continue;
    built++;
    h.update(JSON.stringify(row));
    if (scorer) h.update(scorer(row).toFixed(10));
  }
  const ms = performance.now() - t0;
  return { ms, built, digest: h.digest('hex').slice(0, 16) };
}

const runs = [];
for (let i = 0; i <= REPEATS; i++) {
  const r = pass();
  if (i === 0) { console.log(`warm-up    ${r.ms.toFixed(0)} ms  (discarded)`); continue; }
  runs.push(r);
  console.log(`run ${i}      ${r.ms.toFixed(0)} ms   ${(r.built / (r.ms / 1000)).toFixed(0)} rows/sec`);
}

const digests = new Set(runs.map(r => r.digest));
if (digests.size !== 1) { console.error(`\nNON-DETERMINISTIC: ${[...digests].join(' ')}`); process.exit(1); }

const sorted = runs.map(r => r.ms).sort((a, b) => a - b);
const median = sorted[Math.floor(sorted.length / 2)];
const built = runs[0].built;

console.log(`\nrows scored   ${built.toLocaleString()} of ${starts.length.toLocaleString()} (rest too thin to score)`);
console.log(`median        ${median.toFixed(0)} ms`);
console.log(`throughput    ${(built / (median / 1000)).toFixed(0)} rows/sec`);
console.log(`per row       ${(median * 1000 / built).toFixed(1)} us`);
console.log(`digest        ${runs[0].digest}`);
