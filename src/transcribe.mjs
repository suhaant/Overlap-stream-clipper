/**
 * WHAT WAS SAID: clip audio -> word-timed captions.
 *
 * The caption problem this solves. Until now a clip's headline came from
 * `hookFor(kind, game)` -- six classifier labels and a Twitch category field.
 * Neither input has any idea what happened, so 51 clips carried 7 distinct
 * captions and 21 of them said "chat erupted at this moment".
 *
 * The clip channels that work do not write a headline at all. They burn the
 * streamer's own speech, two or three words at a time, synced to the audio.
 * That is the context the pipeline was missing, and it was in the audio track
 * the whole time -- nothing here needs the model to understand a video.
 *
 * WHY LOCAL. whisper.cpp on an M-series machine does a 30-second clip in
 * about ten seconds with no API key, no upload of someone else's stream to a
 * third party, and no per-clip cost. The pipeline already depends on ffmpeg;
 * this is one more local binary.
 *
 * WHAT THIS REFUSES TO DO. Three guards, because a wrong caption burned into
 * a video is worse than no caption:
 *   - a language that is not the one asked for (a third of the recorded
 *     channels are Russian, French or CJK, and whisper will cheerfully
 *     hallucinate English over Russian speech),
 *   - a transcript the model itself is unsure of (mean token probability),
 *   - a clip with almost no speech in it, where what comes back is noise
 *     fitted to words.
 * Each is reported, not silently swallowed, so the caller can fall back to
 * the old hook and the reason shows up in the queue row.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const MODEL_PATH = process.env.WHISPER_MODEL ?? 'models/ggml-small.bin';
export const WHISPER_BIN = process.env.WHISPER_BIN ?? 'whisper-cli';

/** whisper emits bracketed control tokens ([_TT_350], [_BEG_]) among the text. */
const CONTROL = /^\[_.*_?\]$/;
/** ... and bracketed non-speech annotations it invents ([MUSIC], (laughs)). */
const ANNOTATION = /^[\s]*[[(][^\])]*[\])][\s]*$/;

/**
 * Tokens -> words.
 *
 * whisper splits on BPE tokens, not words: "Dolphins" comes back as "Dol",
 * "ph", "ins". A caption built from tokens reads like a ransom note, so they
 * are rejoined on the leading space that marks a word boundary.
 */
export function wordsFromJson(json) {
  const words = [];
  for (const seg of json?.transcription ?? []) {
    for (const tok of seg.tokens ?? []) {
      const raw = tok.text ?? '';
      if (CONTROL.test(raw.trim()) || ANNOTATION.test(raw)) continue;
      if (!raw.trim()) continue;
      const from = tok.offsets?.from ?? 0;
      const to = tok.offsets?.to ?? from;
      // A leading space is whisper's word boundary; anything else -- "ph",
      // "ins", "?" -- belongs to the word already being built.
      if (raw.startsWith(' ') || words.length === 0) {
        words.push({ text: raw.trim(), from, to, ps: [tok.p ?? 1] });
      } else {
        const w = words.at(-1);
        w.text += raw;
        w.to = Math.max(w.to, to);
        w.ps.push(tok.p ?? 1);
      }
    }
  }
  // The token filter above cannot catch an annotation whisper split across
  // tokens -- "[", "Music", "]" are three ordinary-looking tokens that only
  // become [Music] once joined. A live kr1stw clip captioned "[MUSIC] [MUSIC]"
  // over a Twitch ad break because of exactly this.
  return words
    .map(({ ps, ...w }) => ({ ...w, p: ps.reduce((a, b) => a + b, 0) / ps.length }))
    .filter((w) => w.text.length > 0 && !ANNOTATION.test(w.text));
}

/** Mean per-word confidence, 0 when there is nothing to be confident about. */
export function meanConfidence(words) {
  if (!words.length) return 0;
  return words.reduce((a, w) => a + w.p, 0) / words.length;
}

/**
 * Words -> on-screen cues.
 *
 * Two or three words is what the clip channels use and it is not a style
 * choice: a cue has to be readable in the time it is on screen, and a viewer
 * reading a full sentence is not watching the clip. A cue also breaks at a
 * pause, so the text tracks the speech rather than sliding across it.
 */
export function cuesFrom(words, {
  maxWords = 4, maxChars = 24, pauseMs = 420, minCueMs = 160,
  breakOnSentence = true,
} = {}) {
  const cues = [];
  let cur = null;
  let ended = false;
  for (const w of words) {
    const tooMany = cur && cur.words.length >= maxWords;
    const tooLong = cur && (cur.text.length + 1 + w.text.length) > maxChars;
    const afterPause = cur && (w.from - cur.to) >= pauseMs;
    if (!cur || tooMany || tooLong || afterPause || ended) {
      cur = { text: w.text, from: w.from, to: w.to, words: [w] };
      cues.push(cur);
    } else {
      cur.text += ` ${w.text}`;
      cur.to = Math.max(cur.to, w.to);
      cur.words.push(w);
    }
    // A cue that ends where the sentence ends reads as a phrase; one that runs
    // past it reads as "Hmm, where is / she? Huh? Dolphins?", which is how the
    // first version of this looked.
    ended = breakOnSentence && SENTENCE_END.test(w.text);
  }
  // A cue that ends the instant it starts flashes; hold it to a readable floor
  // without letting it run into the next one.
  return cues.map((c, i) => {
    const next = cues[i + 1];
    const wanted = Math.max(c.to, c.from + minCueMs);
    const to = next ? Math.min(wanted, next.from) : wanted;
    return { text: c.text, from: c.from, to: Math.max(to, c.from + 1) };
  });
}

const SENTENCE_END = /[.!?]["')\]]?$/;

/** Seconds of the clip that actually have a word in them. */
export function speechSeconds(words) {
  if (!words.length) return 0;
  let total = 0;
  let open = null;
  for (const w of words) {
    if (!open) { open = [w.from, w.to]; continue; }
    if (w.from <= open[1]) { open[1] = Math.max(open[1], w.to); continue; }
    total += open[1] - open[0];
    open = [w.from, w.to];
  }
  if (open) total += open[1] - open[0];
  return total / 1000;
}

/** Escape for an ASS dialogue line: braces open override blocks, \n is a break. */
const assText = (s) => s.replace(/[{}]/g, '').replace(/\\/g, '').replace(/\r?\n/g, ' ');

const assTime = (ms) => {
  const cs = Math.round(ms / 10);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};

/**
 * Cues -> an ASS subtitle file.
 *
 * ASS rather than drawtext filters: thirty cues is thirty `enable=between(...)`
 * expressions in one filter string, which is unreadable and re-encodes badly,
 * where libass does the timing, the outline and the centring itself.
 */
export function cuesToAss(cues, {
  width = 1080, height = 1920, fontSize = 92, marginV = 0, alignment = 5,
  font = 'Arial Black', outline = 6, shadow = 2,
} = {}) {
  const head = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`,
    'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, '
      + 'BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Spoken,${font},${fontSize},&H00FFFFFF,&H00000000,&H00000000,-1,0,`
      + `1,${outline},${shadow},${alignment},60,60,${marginV},1`, '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const lines = cues.map((c) =>
    `Dialogue: 0,${assTime(c.from)},${assTime(c.to)},Spoken,,0,0,0,,${assText(c.text.toUpperCase())}`);
  return [...head, ...lines].join('\n') + '\n';
}

/**
 * A title from what was said.
 *
 * The clip channels title with the line itself -- "defending the year 2014",
 * "Did he dead try to kill himself?" -- not with a description of the clip.
 * The most confident run of words near the peak is the closest thing to that
 * line this pipeline can get without a second model.
 */
export function titleFrom(words, { maxChars = 70, minWords = 3, peakMs } = {}) {
  if (words.length < minWords) return null;
  const sentences = [];
  let cur = [];
  for (const w of words) {
    cur.push(w);
    if (SENTENCE_END.test(w.text)) { sentences.push(cur); cur = []; }
  }
  if (cur.length) sentences.push(cur);

  // Nearest the peak, not longest. The peak is why the clip exists -- it is
  // where chat reacted -- so the line spoken around it is the line the clip
  // is about. Longest-but-fitting picked "If these guys are in here, then they
  // must already have the Orca" over "Dolphins are violent", which is the
  // whole joke.
  const peak = peakMs ?? ((words.at(-1).to + words[0].from) / 2);
  const scored = sentences
    .filter((s) => s.length >= minWords)
    .map((s) => ({
      text: s.map((w) => w.text).join(' ').trim(),
      distance: Math.min(...s.map((w) => Math.abs((w.from + w.to) / 2 - peak))),
    }))
    .filter(({ text }) => text.length <= maxChars)
    .sort((a, b) => a.distance - b.distance);
  if (!scored.length) return null;
  return scored[0].text.replace(/\s+([,.!?])/g, '$1').trim() || null;
}

/**
 * Run whisper over a media file. Returns null only when the tool itself could
 * not be run, which the caller must treat as "unknown", never as "no speech".
 */
export async function transcribe(mediaPath, {
  model = MODEL_PATH, bin = WHISPER_BIN, language = 'auto',
  startSec, durationSec, runFn = run, ffmpeg = 'ffmpeg',
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hypecut-asr-'));
  const wav = join(dir, 'a.wav');
  const out = join(dir, 'a');
  try {
    // whisper wants 16 kHz mono PCM; handing it an mp4 makes it guess.
    await runFn(ffmpeg, [
      '-y', '-loglevel', 'error',
      // Seek before -i, as the renderer does, so a long source is not decoded
      // from the top just to reach the window the clip was cut from.
      ...(startSec === undefined ? [] : ['-ss', String(startSec)]),
      '-i', mediaPath,
      ...(durationSec === undefined ? [] : ['-t', String(durationSec)]),
      '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
    await runFn(bin, ['-m', model, '-f', wav, '-ojf', '-of', out,
      '-l', language, '-nt', '--no-prints']);
    const json = JSON.parse(readFileSync(`${out}.json`, 'utf8'));
    const words = wordsFromJson(json);
    return {
      language: json?.result?.language ?? null,
      words,
      confidence: meanConfidence(words),
      speechSeconds: speechSeconds(words),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const CAPTION_MIN_CONFIDENCE = 0.6;
export const CAPTION_MIN_SPEECH_SECONDS = 2;
/**
 * Two words over thirty seconds is not speech the clip is about, whatever the
 * confidence says. The live clip that forced this had 20.4 seconds of
 * "speech" and a vocabulary of exactly one annotation.
 */
export const CAPTION_MIN_WORDS = 3;

/**
 * Should these captions be burned in? Returns a reason when not, because
 * "it silently did nothing" is the failure mode that wastes an afternoon.
 */
export function captionable(result, {
  language = 'en', minConfidence = CAPTION_MIN_CONFIDENCE,
  minSpeech = CAPTION_MIN_SPEECH_SECONDS, minWords = CAPTION_MIN_WORDS,
} = {}) {
  if (!result) return { ok: false, reason: 'transcription did not run' };
  if (language && result.language && result.language !== language) {
    return { ok: false, reason: `spoken language is ${result.language}, not ${language}` };
  }
  if ((result.words?.length ?? 0) < minWords) {
    return { ok: false, reason: `only ${result.words?.length ?? 0} words` };
  }
  if (result.speechSeconds < minSpeech) {
    return { ok: false, reason: `only ${result.speechSeconds.toFixed(1)}s of speech` };
  }
  if (result.confidence < minConfidence) {
    return { ok: false, reason: `transcript confidence ${result.confidence.toFixed(2)}` };
  }
  return { ok: true };
}
