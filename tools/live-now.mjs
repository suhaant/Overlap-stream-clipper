#!/usr/bin/env node
/**
 * Who is live right now, and which of them the model has never seen.
 *
 *   npm run live-now              the recorded channels
 *   npm run live-now -- --game    every English stream in the tracked game
 *
 * Picking a channel to test on by hand is how an in-sample result gets
 * reported as a held-out one. `data/model.json` names the channels it was
 * fitted on, so this marks them rather than leaving it to memory.
 */
import { readFileSync, existsSync } from 'node:fs';
import { loadEnv } from '../src/env.mjs';
loadEnv();
import { helix } from '../src/twitch-api.mjs';

const args = process.argv.slice(2);
const cfg = JSON.parse(readFileSync('channels.json', 'utf8'));
const trained = new Set(existsSync('data/model.json')
  ? JSON.parse(readFileSync('data/model.json', 'utf8')).trainedOn?.channelNames ?? []
  : []);

const mins = (s) => Math.round((Date.now() - new Date(s).getTime()) / 60000);
const show = (rows) => {
  for (const s of rows) {
    const mark = trained.has(s.user_login) ? 'IN TRAINING SET' : 'held out';
    console.log(`${String(s.viewer_count).padStart(7)}  ${s.user_login.padEnd(22)} ` +
      `${String(mins(s.started_at)).padStart(5)}m  ${mark.padEnd(16)}${s.game_name} [${s.language}]`);
  }
};

if (args.includes('--game')) {
  const seen = new Map();
  let cursor;
  // Four pages is 400 streams, well past where English channels stop being
  // big enough to have chat worth reading.
  for (let p = 0; p < 4; p++) {
    const r = await helix('streams', { game_id: cfg.gameId, first: 100, ...(cursor ? { after: cursor } : {}) });
    for (const s of r.data || []) seen.set(s.user_login, s);
    cursor = r.pagination?.cursor;
    if (!cursor) break;
  }
  const en = [...seen.values()].filter(s => s.language === 'en').sort((a, b) => b.viewer_count - a.viewer_count);
  console.log(`${en.length} English streams live in ${cfg.game}\n`);
  show(en.slice(0, 20));
} else {
  const logins = cfg.channels.filter(c => c.record !== false).map(c => c.login);
  const out = [];
  for (let i = 0; i < logins.length; i += 100) {
    const r = await helix('streams', { user_login: logins.slice(i, i + 100), first: 100 });
    out.push(...(r.data || []));
  }
  out.sort((a, b) => b.viewer_count - a.viewer_count);
  console.log(`${out.length} of ${logins.length} recorded channels live now\n`);
  show(out);
}
