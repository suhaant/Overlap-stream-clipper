/**
 * THE SECOND OPINION.
 *
 * The detector reads chat, so it fires on anything that makes a room talk at
 * once. Measured against the clip button that is right about one time in
 * three, and a recognisable share of the misses are not judgement calls at
 * all -- they are moments where nothing was happening on screen. One clip in
 * the queue is thirty seconds of "Commercial break in progress" that scored
 * 82. Chat erupted; chat was reacting to the ad.
 *
 * A model cannot fix that, because the model cannot see. This can: it looks
 * at the footage that was just cut and drops the ones that are a still
 * picture. It runs about six times an hour rather than continuously, so it is
 * free, and because it is a veto rather than a feature it needs no retraining
 * and no labelled data.
 *
 * HOW THE THRESHOLD WAS SET, AND WHAT IT DOES NOT CATCH.
 *
 * Mean scene score was measured across 147 raw extracts over the same ~30s
 * window production measures, and every clip under 0.0020 was looked at by
 * eye. Nine fall below it: two idle avatars, three game menus, a champion
 * select, a sponsor bingo card, a desktop screensaver -- and one genuine
 * static-camera gameplay moment, which is the price. Eight junk for one real
 * clip, 6.1% of all fires.
 *
 * The ad break that motivated this module is NOT caught, and the threshold
 * was left where it is anyway. Over the production window it scores 0.00217
 * while a live League of Legends fight scores 0.00218 -- one part in a
 * hundred thousand apart, so no threshold separates them. Catching the ad
 * break means moving to 0.0022, which drops three real gameplay clips
 * instead of one and turns an 8:1 trade into 3:1. With recall at 0.103 a
 * clip wrongly dropped is gone, so the cheaper trade wins.
 *
 * An earlier version of this comment claimed the ad break was caught. That
 * was measured over whole raw files rather than the clip window, and whole
 * files flatter the test: an ad break is static end to end, while a gameplay
 * raw picks up motion from the footage either side of the cut. Calibrate on
 * the span the code actually measures.
 *
 * WHY THERE IS NO AUDIO RESCUE. The first version of this spared a still clip
 * that had a loud onset, on the theory that an ad break is quiet. Measured,
 * that rescued all ten, the ad break included, so it was removed rather than
 * retuned. Ad breaks have music and menu screens have game audio; across 10
 * still and 27 moving extracts the loudness distributions overlap almost
 * entirely, and still clips have the HIGHER median onset (28.7 dB against
 * 23.5). Any threshold that looked useful here would be fitted noise.
 *
 * That is a narrow finding and not a verdict on audio. It says loudness does
 * not separate a static picture from a moving one, which is a question vision
 * answers better anyway. Whether loudness helps tell a good moment from a dull
 * one is untested, and is what watch.mjs is recording the feature for.
 *
 * IT FAILS OPEN, ALWAYS. Recall is 0.103 and precision 0.342, so a wrongly
 * dropped clip costs more than a wrongly kept one: the queue can be filtered
 * by a human later, a clip that was never cut is gone. Anything unmeasurable,
 * too short to judge, or accompanied by a noise is kept.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ffmpegBin } from './ffmpeg.mjs';

export const VETO = {
  /**
   * Mean scene score below which footage counts as a still picture. The p7 of
   * 147 measured extracts, chosen by eye rather than by percentile: it is the
   * line above which clips stop being menus and start being moments.
   */
  stillBelow: 0.0020,
  /**
   * Too few frames to average. A two-second extract of a scene transition
   * would otherwise score near zero and be dropped for being short.
   */
  minFrames: 60,
};

const SCORE = /lavfi\.scene_score=([\d.]+)/;

/** Mean scene score and frame count from the metadata print. */
export function meanScene(stdout = '') {
  let sum = 0;
  let n = 0;
  for (const line of String(stdout).split('\n')) {
    const m = SCORE.exec(line);
    if (!m) continue;
    const v = Number(m[1]);
    if (Number.isFinite(v)) { sum += v; n++; }
  }
  return n ? { score: sum / n, frames: n } : null;
}

/**
 * How much the picture moves over a span.
 *
 * `gte(scene,0)` selects every frame rather than filtering, so the metadata
 * print emits one score per frame and nothing is sampled away. freezedetect
 * was the obvious tool and was tried first; it found nothing in the ad break,
 * because the Twitch card animates a countdown and so is never literally
 * frozen. Scene score separates it from ordinary footage by 16x.
 */
export async function measureMotion(path, {
  startSec, durationSec, runFn = promisify(execFile), bin = ffmpegBin(),
} = {}) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (Number.isFinite(startSec)) args.push('-ss', String(startSec));
  args.push('-i', path);
  if (Number.isFinite(durationSec)) args.push('-t', String(durationSec));
  args.push(
    '-map', '0:v:0',
    '-vf', "select='gte(scene,0)',metadata=print:key=lavfi.scene_score:file=-",
    '-f', 'null', '-',
  );
  const { stdout } = await runFn(bin, args, { maxBuffer: 16 << 20 });
  return meanScene(stdout);
}

/** Keep or drop, and why. */
export function vetoVerdict({ motion } = {}, opts = {}) {
  const { stillBelow = VETO.stillBelow, minFrames = VETO.minFrames } = opts;

  if (!motion || !Number.isFinite(motion.score)) {
    return { drop: false, reason: 'motion not measured' };
  }
  if (motion.frames < minFrames) {
    return { drop: false, reason: `only ${motion.frames} frames, too few to judge` };
  }
  if (motion.score >= stillBelow) return { drop: false, reason: 'picture moves' };
  return {
    drop: true,
    reason: `still picture (scene ${motion.score.toFixed(5)} < ${stillBelow})`,
  };
}
