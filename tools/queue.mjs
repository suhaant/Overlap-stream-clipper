#!/usr/bin/env node
/**
 * Review what the detector made.
 *
 *   npm run queue                     everything pending
 *   npm run queue -- --all            every state
 *   npm run queue -- --approve <id>   keep it
 *   npm run queue -- --reject <id> "too slow"
 *   npm run queue -- --posted <id> --platform tiktok --url https://...
 *   npm run queue -- --open <id>      open the mp4
 *
 * Deliberately not a dashboard. The backlog has one, and it is the right
 * thing eventually, but a reviewer needs the chat line and the clip and
 * nothing else, and that fits in a terminal today rather than next week.
 *
 * Nothing here uploads. `--posted` records that a clip went out, for whoever
 * or whatever put it there; it does not put it there.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { list, approve, reject, markPosted, counts, STATES } from '../src/queue.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const has = (n) => args.includes(`--${n}`);

const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};

// ---- actions ---------------------------------------------------------------
const note = args.find((a, i) => i > 0 && !a.startsWith('--') && args[i - 1]?.startsWith('--') &&
  !['approve', 'reject', 'posted', 'open', 'platform', 'url', 'state', 'channel'].includes(args[i - 1].slice(2)));

for (const [name, fn, past] of [['approve', approve, 'approved'], ['reject', reject, 'rejected']]) {
  const id = flag(name);
  if (!id) continue;
  try {
    const r = fn(id, note ?? undefined);
    console.log(`${past} ${id}${r.note ? ` (${r.note})` : ''}`);
  } catch (e) { console.error(e.message); process.exit(1); }
  process.exit(0);
}

const postedId = flag('posted');
if (postedId) {
  try {
    markPosted(postedId, { platform: flag('platform'), url: flag('url'), note: note ?? undefined });
    console.log(`recorded ${postedId} as posted to ${flag('platform')}`);
  } catch (e) { console.error(e.message); process.exit(1); }
  process.exit(0);
}

const openId = flag('open');
if (openId) {
  const row = list({}).find(r => r.id === openId);
  if (!row?.clipPath) { console.error(`no clip path for ${openId}`); process.exit(1); }
  if (!existsSync(row.clipPath)) { console.error(`file is gone: ${row.clipPath}`); process.exit(1); }
  execFile('open', [row.clipPath], () => {});
  console.log(`opening ${row.clipPath}`);
  process.exit(0);
}

// ---- listing ---------------------------------------------------------------
const state = has('all') ? undefined : (flag('state') ?? 'pending');
const rows = list({ state, channel: flag('channel') });
const c = counts();

console.log(STATES.map(s => `${s} ${c[s]}`).join('   ') + '\n');
if (!rows.length) {
  console.log(state ? `nothing ${state}` : 'queue is empty');
  process.exit(0);
}

for (const r of rows) {
  const missing = r.clipPath && !existsSync(r.clipPath) ? '  (file gone)' : '';
  console.log(`${r.id}`);
  console.log(`  ${r.state.padEnd(9)} ${String(r.kind ?? '?').padEnd(8)} ${r.why ?? ''}  ${ago(r.at)}  ${r.source ?? ''}${missing}`);
  if (r.chatLines?.length) console.log(`  chat: ${r.chatLines.join(' | ')}`);
  if (r.hook) console.log(`  hook: ${r.hook}`);
  if (r.url) console.log(`  url:  ${r.url}`);
  console.log();
}
console.log(`npm run queue -- --open <id>      to watch one`);
console.log(`npm run queue -- --approve <id>   /  --reject <id> "why"`);
