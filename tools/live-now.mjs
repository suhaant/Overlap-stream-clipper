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
import { TwitchChat, rateOf } from '../src/chat.mjs';
import { MIN_MESSAGES } from '../src/windowrow.mjs';

/**
 * Sample a channel's real chat rate, and ask Twitch why it is what it is.
 *
 * Viewer count does not predict chat volume. nickeh30 had 8,319 viewers and
 * produced three messages in two and a half minutes, while ohnepixel at
 * 27,254 produced 284 a minute. A chat-only detector is blind on the first
 * and fine on the second, and nothing in the Helix streams response tells
 * them apart, so a channel picked on viewers alone can waste a whole test
 * run. One did.
 *
 * Two things this gets right that the first version did not. The clock starts
 * at the first message, not at connect: the WebSocket handshake, IRC auth and
 * JOIN take seconds, and counting those as dead air reported ohnepixel at 54
 * msg/min when it was running at 284. And it reads ROOMSTATE, which names the
 * restriction outright -- subs-only, followers-only, slow mode -- instead of
 * inferring it from a low number.
 */
function roomFlags(line) {
  const tags = Object.fromEntries((line.split(' ')[0] ?? '').replace(/^@/, '')
    .split(';').map(p => p.split('=')));
  const on = [];
  if (tags['subs-only'] === '1') on.push('subs-only');
  if (tags['emote-only'] === '1') on.push('emote-only');
  if (tags.r9k === '1') on.push('unique-only');
  if (Number(tags['followers-only']) >= 0) on.push(`followers-only${Number(tags['followers-only']) ? ` ${tags['followers-only']}m` : ''}`);
  if (Number(tags.slow) > 0) on.push(`slow ${tags.slow}s`);
  return on;
}

/**
 * How long to listen before calling a rate a rate.
 *
 * 25 seconds was the first answer and it was wrong in one direction every
 * time. Measured against the same channels right after, a 25-second probe read
 * hasanabi at 70 msg/min while 90 concurrent seconds read 206, and a watch run
 * on it counted 586 real messages in 76 seconds -- 459/min. Same bias on all
 * four channels sampled, between 1.4x and 3x low.
 *
 * Chat is bursty: a few tall spikes separated by lulls. A short window
 * therefore lands in a lull most of the time, so the *typical* short sample
 * sits well under the mean even though the estimator itself is unbiased. The
 * cure is a longer window, not a cleverer one.
 *
 * Which was affordable only after the clock fix below. The old probe ran
 * channels one after another to avoid the stall that corrupted wall-clock
 * timing, and eight channels at 90 seconds each would have been twelve
 * minutes. Rates now come from `tmi-sent-ts`, which no amount of stalling can
 * move, so the probes run concurrently and eight channels cost 90 seconds in
 * total -- longer window, shorter wait.
 */
const PROBE_MS = 90_000;

async function chatRate(login, ms = PROBE_MS) {
  return new Promise((resolve) => {
    const seen = [];
    let flags = null, chat;
    try { chat = new TwitchChat(login).connect(); } catch { return resolve(null); }
    chat.on('error', () => {});
    chat.on('roomstate', (line) => { if (!flags) flags = roomFlags(line); });
    chat.on('message', (m) => seen.push(m));
    setTimeout(() => {
      try { chat.close(); } catch {}
      /**
       * Rate from Twitch's own timestamps, never from our clock.
       *
       * Probing several channels stalls this process badly enough that a 25s
       * timer fired at 87s, which made the same channel read 350 msg/min
       * standalone and 8 inside the loop. `tmi-sent-ts` is stamped at Twitch
       * and is immune to whatever this process is doing -- which is also what
       * makes it safe to probe every channel at once now.
       */
      resolve({ ...rateOf(seen), flags: flags ?? [] });
    }, ms);
  });
}


const args = process.argv.slice(2);
const cfg = JSON.parse(readFileSync('channels.json', 'utf8'));
const trained = new Set(existsSync('data/model.json')
  ? JSON.parse(readFileSync('data/model.json', 'utf8')).trainedOn?.channelNames ?? []
  : []);

const mins = (s) => Math.round((Date.now() - new Date(s).getTime()) / 60000);
const PROBE = args.includes('--probe');
const show = async (rows) => {
  // All at once. Sequential probing is what kept the window too short to be
  // honest; see PROBE_MS.
  if (PROBE) console.log(`listening to ${rows.length} channels for ${PROBE_MS / 1000}s...\n`);
  const probes = PROBE
    ? new Map(await Promise.all(rows.map(async (s) => [s.user_login, await chatRate(s.user_login)])))
    : new Map();

  for (const s of rows) {
    const mark = trained.has(s.user_login) ? 'IN TRAINING SET' : 'held out';
    let chat = '';
    if (PROBE) {
      const r = probes.get(s.user_login);
      // Below the gate there is nothing to score: buildRow needs MIN_MESSAGES
      // in its shortest window, so a channel under ~75/min cannot sustain one.
      // buildRow needs MIN_MESSAGES inside its shortest (4s) window, so a
      // channel has to sustain roughly 75/min before there is anything to
      // score at all.
      const usable = r?.perMin != null && r.perMin >= MIN_MESSAGES * 15;
      chat = r
        ? `  ${(r.perMin == null ? '   ?' : String(Math.round(r.perMin)).padStart(4))} msg/min ` +
          `${String(r.chatters).padStart(3)} chatters  ${usable ? 'usable  ' : 'TOO QUIET'}` +
          `${r.flags.length ? ' ' + r.flags.join(', ') : ''}`
        : '  (probe failed)';
    }
    console.log(`${String(s.viewer_count).padStart(7)}  ${s.user_login.padEnd(22)} ` +
      `${String(mins(s.started_at)).padStart(5)}m  ${mark.padEnd(16)}${chat}`);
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
  await show(en.slice(0, PROBE ? 8 : 20));
} else {
  const logins = cfg.channels.filter(c => c.record !== false).map(c => c.login);
  const out = [];
  for (let i = 0; i < logins.length; i += 100) {
    const r = await helix('streams', { user_login: logins.slice(i, i + 100), first: 100 });
    out.push(...(r.data || []));
  }
  out.sort((a, b) => b.viewer_count - a.viewer_count);
  console.log(`${out.length} of ${logins.length} recorded channels live now\n`);
  await show(out);
}
