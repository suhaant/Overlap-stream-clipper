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
/**
 * How much of a requested window the footage has to actually cover.
 *
 * Not 1.0: the newest segment is still being written when a clip is asked
 * for, so demanding the whole window would reject the ordinary case of a
 * moment that has only just ended.
 */
export const COVERAGE_FLOOR = 0.75;

/**
 * Did ffmpeg stop because the manifest URL went bad, rather than the stream
 * ending? Only used to label the restart in the log: either way the response is
 * to re-resolve, and whether that works is what tells the two apart (an ended
 * stream makes yt-dlp fail, an expired token makes it hand back a fresh URL).
 */
export function looksLikeExpiredToken(stderr = '') {
  return /\b(401|403|forbidden|unauthori[sz]ed|token|expired)\b/i.test(stderr);
}

/** Restart delay: 1s, 2s, 4s ... capped at 30s. */
export function restartDelayMs(attempt) {
  return Math.min(30000, 1000 * 2 ** attempt);
}

export class StreamBuffer {
  constructor(channel, {
    dir, segmentSec = 4, retainSec = 900, maxBytes = 1.5e9,
    // Seams for tests: both shell out to real binaries by default.
    resolve: resolveFn, spawnFn = spawn, maxRestarts = 5, healthyRunMs = 60000,
  } = {}) {
    this.resolveFn = resolveFn;
    this.spawnFn = spawnFn;
    // Consecutive failed restarts before giving up. A run that lasts at least
    // healthyRunMs resets the count, so a token that expires every few hours is
    // handled forever, while a dead stream is abandoned after a bounded effort.
    this.maxRestarts = maxRestarts;
    this.healthyRunMs = healthyRunMs;
    this.restarts = 0;
    this.stopped = false;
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
    if (this.resolveFn) { this.manifest = this.resolveFn(this.channel); return this.manifest; }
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
    this.stopped = false;
    this.#launch();
    this.pruneTimer = setInterval(() => this.prune(), 30000);
    return this;
  }

  #launch() {
    const launchedAt = Date.now();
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
    this.proc = this.spawnFn(ffmpegBin(), args);

    /**
     * Notice when the recorder dies.
     *
     * It used to be `stderr.on('data', () => {})` and no exit handler at all,
     * which is the same shape of bug as the chat recorder's dead sockets: the
     * thing stops working and nothing says so. When hasanabi ended his stream
     * 76 minutes into a 90-minute run, ffmpeg exited, the prune timer went on
     * deleting what was left, and the detector went on firing on chat that
     * outlives a broadcast -- so a fire landed with no footage behind it and
     * produced a 1-second clip. The tail of stderr is kept because the reason
     * ffmpeg gave was being thrown away.
     */
    this.exited = null;
    let tail = '';
    this.proc.stderr.on('data', (d) => { tail = (tail + d).slice(-500); });
    this.proc.on('error', (e) => { this.exited = { code: null, error: e.message, stderr: tail }; });
    this.proc.on('close', (code, signal) => {
      // SIGINT is stop() doing its job, not a death.
      if (signal === 'SIGINT' || this.stopped) return;
      this.exited = { code, signal, stderr: tail.trim().slice(-200), at: Date.now() };
      this.#recover(launchedAt);
    });
  }

  /**
   * Twitch's manifest URL carries a signed token that expires after hours.
   * When it does, ffmpeg's playlist fetches start failing and it exits -- and
   * before this, that was final: the recorder stayed dead, `extract` refused
   * every clip with "the recorder died", and a long run silently recorded
   * nothing for the rest of the night. The old URL is useless, so ask yt-dlp
   * for a new one and start again.
   *
   * If yt-dlp cannot resolve, the stream has ended and retrying is noise, so
   * that gives up immediately rather than burning the retry budget.
   */
  #recover(launchedAt) {
    if (Date.now() - launchedAt >= this.healthyRunMs) this.restarts = 0;
    const info = this.exited;
    if (this.restarts >= this.maxRestarts) { this.onExit?.({ ...info, gaveUp: 'too many restarts' }); return; }
    const delay = restartDelayMs(this.restarts++);
    this.restartTimer = setTimeout(() => {
      if (this.stopped) return;
      try {
        this.resolveManifest();
      } catch (e) {
        this.onExit?.({ ...info, gaveUp: `could not re-resolve: ${String(e.message).slice(0, 100)}` });
        return;
      }
      this.exited = null;
      this.#launch();
      this.onRestart?.({ attempt: this.restarts, expired: looksLikeExpiredToken(info.stderr), stderr: info.stderr });
    }, delay);
    this.restartTimer.unref?.();
  }

  /** True while the recorder is still running. */
  healthy() { return Boolean(this.proc) && !this.exited; }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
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
        /**
         * A segment ends where the next one starts. The newest has no next
         * one, so its end is bounded by how recently it was written.
         *
         * This used to be a flat `Date.now()`, on the reasoning that the last
         * segment is still being written. It is -- right up until the recorder
         * dies, and then that one stale file goes on claiming to extend to the
         * present moment forever. Which means a buffer with no live footage at
         * all still satisfies "does any segment cover this window?", and
         * `extract` cheerfully cuts a clip out of a single stale fragment. One
         * ran 1.05 seconds instead of 30.
         *
         * mtime is the honest bound: while ffmpeg is writing, it is now, so
         * nothing changes for a healthy buffer. One segment of grace past it
         * covers write buffering.
         */
        endMs: i + 1 < all.length ? all[i + 1].startMs : Math.min(
          Date.now(),
          (() => {
            try { return statSync(s.path).mtimeMs + this.segmentSec * 2000; }
            catch { return s.startMs; }
          })(),
        ),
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
    this.lastSkip = null;
    const want = endMs - startMs;
    const covering = this.segments().filter(s => s.startMs < endMs && s.endMs > startMs);
    if (!covering.length) {
      this.lastSkip = { reason: 'no segments overlap that window', wantMs: want, haveMs: 0 };
      return null;
    }

    // Guard against a segment still mid-write.
    const usable = covering.filter(s => { try { return statSync(s.path).size > 2048; } catch { return false; } });
    if (!usable.length) {
      this.lastSkip = { reason: 'the only segments there are still being written', wantMs: want, haveMs: 0 };
      return null;
    }

    /**
     * Refuse a window the footage does not actually cover.
     *
     * `coveredMs` has been computed here since the beginning and no caller
     * ever looked at it, so "one stale 4-second fragment overlaps your
     * 30-second request" counted as success and shipped a 1.05-second clip
     * into the review queue as if it were a clip. A fire with no footage
     * behind it is not a clip, and the honest answer is no clip.
     *
     * Three quarters, not all of it: the newest segment is mid-write at the
     * moment of asking, so insisting on the full window would reject the
     * normal case of a moment that has only just finished.
     */
    const have = Math.min(endMs, usable[usable.length - 1].endMs) - Math.max(startMs, usable[0].startMs);
    if (have < want * COVERAGE_FLOOR) {
      this.lastSkip = {
        reason: this.exited
          ? `the recorder died ${Math.round((Date.now() - this.exited.at) / 1000)}s ago`
          : 'the buffer only holds part of that window',
        wantMs: want, haveMs: Math.max(0, have),
      };
      return null;
    }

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
