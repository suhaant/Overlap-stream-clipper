#!/usr/bin/env node
/**
 * What rate should each channel be calibrated to?
 *
 *   npm run supply hasanabi,ludwig
 *
 * Prints the moments-per-hour the clip button shows over each channel's recent
 * broadcasts, and the target the detector would adopt from it. Run it before a
 * live session on a channel you have not watched before: a target that comes
 * out as the fallback means the estimate was too thin to act on, and the run
 * will fire at the typed-in rate whether or not that suits the channel.
 *
 * `--hours` prints the per-hour counts the median is taken over, which is the
 * only way to see how approximate any single target is.
 */
import { loadEnv } from '../src/env.mjs';
loadEnv();
import { resolveChannels, getClips, getVideos } from '../src/twitch-endpoints.mjs';
import { measureSupply, targetFor, hourlyCounts, SUPPLY } from '../src/supply.mjs';

const args = process.argv.slice(2);
const SHOW_HOURS = args.includes('--hours');
const channels = (args.find(a => !a.startsWith('--')) || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
if (!channels.length) {
  console.error('usage: node tools/moment-supply.mjs <channel[,channel...]> [--hours]');
  process.exit(1);
}

console.log(`measuring over each channel's ${SUPPLY.videos} most recent archive VODs`);
console.log('moments per hour, median over hours that had at least one\n');
console.log('channel            VODs   active h   dead h   median   mid half    busiest   target');

const rows = [];
for (const ch of channels) {
  const r = await measureSupply(ch, { resolveChannels, getClips, getVideos });
  const t = targetFor(r.supply);
  rows.push({ ...r, target: t });
  const s = r.supply;
  if (!s || s.perHour === null) {
    console.log(`${ch.padEnd(18)} ${'-'.padStart(4)}   ${'-'.padStart(8)}   ${'-'.padStart(6)}   ` +
      `${'-'.padStart(6)}   ${'-'.padEnd(9)}   ${'-'.padStart(7)}   ${String(t.firesPerHour).padStart(5)}`);
    continue;
  }
  console.log(`${ch.padEnd(18)} ${String(r.vods).padStart(4)}   ${String(s.activeHours).padStart(8)}   ` +
    `${String(s.deadHours).padStart(6)}   ${s.perHour.toFixed(1).padStart(6)}   ` +
    `${`${s.p25}-${s.p75}`.padEnd(9)}   ${String(s.busiest).padStart(7)}   ` +
    `${String(t.firesPerHour).padStart(5)}`);
}

console.log('');
for (const r of rows) console.log(`${r.channel}: ${r.target.reason}`);

const split = rows.filter(r => r.target.bimodal);
if (split.length) {
  console.log(`\n${split.map(r => r.channel).join(', ')}: the middle half of the hours spans more`);
  console.log('than 3x, so no single target describes the channel. Run with --hours to see it:');
  console.log('typically short streams at one rate and marathons at another.');
}

if (SHOW_HOURS) {
  for (const r of rows) {
    if (!r.spans) continue;
    console.log(`\n${r.channel}, moments in each whole hour of each broadcast:`);
    for (const s of r.spans) {
      const c = hourlyCounts([s]);
      console.log(`  ${s.id}  ${(s.durationSec / 3600).toFixed(1).padStart(5)}h  ${c.join(' ')}`);
    }
  }
}

const measured = rows.filter(r => r.target.measured !== null).map(r => r.target.measured);
if (measured.length > 1) {
  const lo = Math.min(...measured), hi = Math.max(...measured);
  console.log(`\nspread across these channels: ${(hi / lo).toFixed(1)}x ` +
    `(${lo.toFixed(1)} to ${hi.toFixed(1)} moments in a median hour).`);
}
