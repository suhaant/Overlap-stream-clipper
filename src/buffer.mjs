import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ffmpegBin } from './ffmpeg.mjs';

/**
 * ROLLING STREAM BUFFER.
 *
 * You cannot seek backwards on a live HLS manifest. By the time chat has spiked,
 * reacted and been measured, the moment is 20-30 seconds in the past, and Twitch's
 * live playlist only holds a short sliding window of segments. Asking ffmpeg to
 * `-ss` back into it is unreliable at best.
 *
 * So the stream is continuously recorded into a ring of short segments, copied not
 * re-encoded, and a detected spike is cut out of that ring afterwards. This is the
 * structural reason live clipping needs infrastructure that VOD clipping does not,
 * and it is why "clip it from the VOD later" and "clip it live" are different
 * products rather than the same product with a different trigger.
 *
 * Segments are named by wall-clock start time (strftime), so mapping a spike's
 * timestamps onto files is arithmetic rather than bookkeeping.
 */
export class StreamBuffer {
  constructor(channel, { dir, segmentSec = 4, retainSec = 900, maxBytes = 1.5e9 } = {}) {
    this.channel = channel;
    this.dir = dir || `buffer/${channel}`;
    this.segmentSec = segmentSec;
    this.retainSec = retainSec;
    // retainSec bounds time, not size, and disk is what actually runs out. Source
    // quality Twitch video is ~6 Mbps (Twitch's own ceiling for partners), so the
    // default 900 s window is ~675 MB -- but a raised retainSec, a higher-bitrate
    // source, or a prune timer that stalls would grow the ring without bound
    // while ffmpeg keeps writing. 1.5 GB is ~2x the default window at the ceiling:
    // headroom for normal use, a hard stop for abnormal use. Per channel, so N
    // channels need N x this.
    this.maxBytes = maxBytes;
    this.proc = null;
    this.manifest = null;
  }

  /** Resolve the live HLS manifest. yt-dlp handles Twitch's token dance for us. */
  resolveManifest() {
    const out = execFileSync('yt-dlp', [
      '-g', '--no-warnings', '--no-playlist',
      `https://www.twitch.tv/${this.channel}`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 });
    const urls = out.trim().split('\n').filter(Boolean);
    if (!urls.length) throw new Error(`no manifest for ${this.channel} (offline?)`);
    this.manifest = urls[urls.length - 1];
    return this.manifest;
  }

  start() {
    mkdirSync(this.dir, { recursive: true });
    if (!this.manifest) this.resolveManifest();

    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', this.manifest,
      '-c', 'copy',                 // no re-encode: buffering must stay cheap
      '-f', 'segment',
      '-segment_time', String(this.segmentSec),
      '-reset_timestamps', '1',
      '-strftime', '1',
      join(this.dir, 'seg_%Y%m%d-%H%M%S.ts'),
    ];
    this.proc = spawn(ffmpegBin(), args);
    this.proc.stderr.on('data', () => {});
    this.pruneTimer = setInterval(() => this.prune(), 30000);
    return this;
  }

  stop() {
    clearInterval(this.pruneTimer);
    this.proc?.kill('SIGINT');
  }

  /** Parse seg_YYYYMMDD-HHMMSS.ts back into a wall-clock start. */
  #startOf(name) {
    const m = name.match(/seg_(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.ts$/);
    if (!m) return null;
    const [, Y, M, D, h, mi, s] = m.map(Number);
    return new Date(Y, M - 1, D, h, mi, s).getTime();
  }

  segments() {
    let files;
    try { files = readdirSync(this.dir); } catch { return []; }
    return files
      .filter(f => f.endsWith('.ts'))
      .map(f => ({ path: join(this.dir, f), startMs: this.#startOf(f) }))
      .filter(s => s.startMs !== null)
      .sort((a, b) => a.startMs - b.startMs)
      .map((s, i, all) => ({
        ...s,
        // The last segment is still being written, so its end is "now".
        endMs: i + 1 < all.length ? all[i + 1].startMs : Date.now(),
      }));
  }

  /**
   * Delete segments past `retainSec`, then the oldest survivors until the ring
   * fits in `maxBytes`. Returns the paths removed.
   *
   * The newest segment is never removed, whatever the cap says: ffmpeg is still
   * writing it, and a cap smaller than one segment must degrade to "keep the
   * latest" rather than delete a file out from under the writer.
   */
  prune(now = Date.now()) {
    const cutoff = now - this.retainSec * 1000;
    const removed = [];
    const drop = s => { try { unlinkSync(s.path); removed.push(s.path); } catch {} };

    const segs = this.segments();
    const live = [];
    for (const s of segs) (s.endMs < cutoff ? drop : (x => live.push(x)))(s);

    let total = 0;
    const sizes = new Map();
    for (const s of live) {
      let size = 0;
      try { size = statSync(s.path).size; } catch {}
      sizes.set(s, size);
      total += size;
    }
    // `live` is oldest-first, so the cap eats history, never the present.
    for (let i = 0; total > this.maxBytes && i < live.length - 1; i++) {
      drop(live[i]);
      total -= sizes.get(live[i]);
    }
    return removed;
  }

  /**
   * Concatenate the segments covering [startMs, endMs] into one file.
   * Returns the offset into that file where the requested window begins, so the
   * caller can seek without a second re-encode.
   *
   * ASYNC, and it matters. This used to shell out with execFileSync, which
   * blocks the whole event loop until ffmpeg finishes -- so while a clip was
   * being cut, the detector's one-second tick did not run and arriving chat
   * was not read. Measured live on ohnepixel: a moment committed 29.8s after
   * its peak, against a settle window of 8s that docs/RESULTS.md calls a hard
   * bound. It is a hard bound only if the clock keeps ticking.
   *
   * The same stall also truncates the next clip, because the buffer's own
   * pruning and segment bookkeeping are on that loop too: two of the three
   * clips in that run were cut from a single 4-second segment.
   */
  extract(startMs, endMs, outPath) {
    const covering = this.segments().filter(s => s.startMs < endMs && s.endMs > startMs);
    if (!covering.length) return null;

    // Guard against a segment still mid-write.
    const usable = covering.filter(s => { try { return statSync(s.path).size > 2048; } catch { return false; } });
    if (!usable.length) return null;

    // Absolute paths, deliberately. The concat demuxer resolves relative entries
    // against the LIST FILE's directory, not the process working directory -- so a
    // list in clips/ referring to buffer/x.ts would look for clips/buffer/x.ts.
    const listPath = `${outPath}.list`;
    writeFileSync(listPath, usable.map(s => `file '${resolve(s.path).replace(/'/g, "'\\''")}'`).join('\n'));

    const result = {
      path: outPath,
      offsetSec: Math.max(0, (startMs - usable[0].startMs) / 1000),
      coveredMs: usable[usable.length - 1].endMs - usable[0].startMs,
      segments: usable.length,
    };

    return new Promise((resolveP, reject) => {
      const p = spawn(ffmpegBin(), [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'concat', '-safe', '0', '-i', listPath,
        '-c', 'copy', outPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { try { unlinkSync(listPath); } catch {} reject(e); });
      p.on('close', (code) => {
        try { unlinkSync(listPath); } catch {}
        if (code === 0) resolveP(result);
        else reject(new Error(`ffmpeg concat exited ${code}: ${err.slice(0, 200)}`));
      });
    });
  }
}
