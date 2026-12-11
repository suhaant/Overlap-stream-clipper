import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Does this file actually contain a picture?
 *
 * Two clips in the queue are 2,510 bytes of AAC and no video stream at all --
 * a render that failed in a way nothing downstream noticed, because the only
 * check was `size > 0`. Uploading one would put a 0.1-second black Short on a
 * real channel and spend 1,600 quota units doing it.
 *
 * Returns null when the question could not be answered (no ffprobe, a format
 * it refuses) as distinct from `{ hasVideo: false }`, which is a real answer.
 * The caller treats those differently on purpose: a missing tool must not stop
 * the posting stage, but a file that is positively picture-free must.
 */
export async function probeVideo(path, { run = promisify(execFile) } = {}) {
  try {
    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration',
      '-show_entries', 'stream=codec_type', '-of', 'json', path,
    ]);
    const j = JSON.parse(stdout);
    return {
      hasVideo: (j.streams ?? []).some((s) => s.codec_type === 'video'),
      durationSec: Number(j.format?.duration ?? 0),
    };
  } catch {
    return null;
  }
}

/** Below this a "clip" is a rendering accident, not a short clip. */
export const MIN_CLIP_SECONDS = 1;

/**
 * Judge a probe result against what was asked for. Shared by the posting gate
 * and the renderer so both agree on what "no picture" means. Returns a reason
 * string when the file is unusable, null when it is fine or unanswerable.
 *
 * The renderer uses it too: ffmpeg exited 0 for the 2,510-byte AAC-only
 * clips, so its exit code cannot be the check.
 */
export function unusableReason(seen) {
  if (!seen) return null;
  if (!seen.hasVideo) return 'no video stream';
  if (seen.durationSec < MIN_CLIP_SECONDS) return `only ${seen.durationSec.toFixed(2)}s long`;
  return null;
}
