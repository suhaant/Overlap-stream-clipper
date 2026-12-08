import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captionable, cuesFrom, cuesToAss, meanConfidence, speechSeconds, titleFrom, transcribe,
  wordsFromJson, CAPTION_MIN_CONFIDENCE, CAPTION_MIN_WORDS,
} from '../src/transcribe.mjs';

/**
 * The fixtures here are shaped like real whisper-cli -ojf output, including
 * the parts that broke the first version: BPE tokens that split a word into
 * three, and bracketed control tokens mixed in with the text.
 */
const tok = (text, from, to, p = 0.9) => ({ text, offsets: { from, to }, p });
const seg = (...tokens) => ({ tokens });
const doc = (...segments) => ({ result: { language: 'en' }, transcription: segments });

test('BPE tokens are rejoined into words on the leading space', () => {
  // This is verbatim how whisper returned "Dolphins are violent."
  const words = wordsFromJson(doc(seg(
    tok(' Dol', 10140, 10230), tok('ph', 10230, 10370), tok('ins', 10370, 10510),
    tok(' are', 10510, 10840), tok(' violent', 10840, 11000), tok('.', 11000, 11100),
  )));
  assert.deepEqual(words.map((w) => w.text), ['Dolphins', 'are', 'violent.']);
  assert.equal(words[0].from, 10140);
  assert.equal(words[0].to, 10510, 'the word ends when its last token ends');
});

test('control and annotation tokens are dropped, not captioned', () => {
  const words = wordsFromJson(doc(seg(
    tok('[_BEG_]', 0, 0), tok(' Huh', 6000, 6500), tok('?', 6500, 7000),
    tok('[_TT_350]', 7000, 7000), tok(' [MUSIC]', 7000, 8000), tok(' Oh', 8000, 8500),
  )));
  assert.deepEqual(words.map((w) => w.text), ['Huh?', 'Oh']);
});

test('a word spanning two segments is not glued to the previous one', () => {
  const words = wordsFromJson(doc(
    seg(tok(' where', 1330, 2660), tok(' is', 2660, 3190)),
    seg(tok(' she', 3190, 4000), tok('?', 4000, 4200)),
  ));
  assert.deepEqual(words.map((w) => w.text), ['where', 'is', 'she?']);
});

test('confidence is averaged across the tokens of a word', () => {
  const words = wordsFromJson(doc(seg(tok(' Dol', 0, 1, 0.9), tok('ph', 1, 2, 0.3))));
  assert.equal(words.length, 1);
  assert.equal(Number(words[0].p.toFixed(3)), 0.6);
  assert.equal(Number(meanConfidence(words).toFixed(3)), 0.6);
  assert.equal(meanConfidence([]), 0, 'no words is no confidence, not NaN');
});

// ---- cues ------------------------------------------------------------------

const W = (text, from, to, p = 0.9) => ({ text, from, to, p });

test('cues hold at most four words', () => {
  const ws = [W('a', 0, 100), W('b', 100, 200), W('c', 200, 300), W('d', 300, 400), W('e', 400, 500)];
  assert.deepEqual(cuesFrom(ws).map((c) => c.text), ['a b c d', 'e']);
});

test('a cue ends where the sentence ends', () => {
  // Without this the real clip read "Hmm, where is / she? Huh? Dolphins?".
  const ws = [W('Hmm,', 0, 300), W('where', 300, 600), W('is', 600, 800), W('she?', 800, 1100),
    W('Huh?', 1150, 1400), W('Dolphins?', 1450, 1900)];
  assert.deepEqual(cuesFrom(ws).map((c) => c.text), ['Hmm, where is she?', 'Huh?', 'Dolphins?']);
});

test('a sentence break can be turned off', () => {
  const ws = [W('go.', 0, 100), W('now', 100, 200)];
  assert.deepEqual(cuesFrom(ws, { breakOnSentence: false }).map((c) => c.text), ['go. now']);
});

test('closing punctuation after the stop still ends the cue', () => {
  const ws = [W('"stop!"', 0, 100), W('he', 100, 200), W('said', 200, 300)];
  assert.deepEqual(cuesFrom(ws).map((c) => c.text), ['"stop!"', 'he said']);
});

test('a pause breaks a cue even when it is under three words', () => {
  const cues = cuesFrom([W('oh', 0, 200), W('my', 200, 400), W('god', 2000, 2200)]);
  assert.deepEqual(cues.map((c) => c.text), ['oh my', 'god']);
});

test('a cue breaks before it grows too wide to read', () => {
  // 'absolutely unbelievable' is 23 characters and fits the 24 default; adding
  // 'no' would make 26, so the break lands there and not a word earlier.
  const cues = cuesFrom([W('absolutely', 0, 100), W('unbelievable', 100, 200), W('no', 200, 300)]);
  assert.deepEqual(cues.map((c) => c.text), ['absolutely unbelievable', 'no']);
  assert.deepEqual(
    cuesFrom([W('absolutely', 0, 100), W('unbelievable', 100, 200)], { maxChars: 22 })
      .map((c) => c.text),
    ['absolutely', 'unbelievable'], 'one character tighter and they separate');
});

test('cue timings span their words and never overlap the next cue', () => {
  const cues = cuesFrom([W('a', 0, 100), W('b', 100, 200), W('c', 200, 300), W('d', 1000, 1100)],
    { maxWords: 3 });
  assert.equal(cues[0].from, 0);
  assert.equal(cues[0].to, 300);
  assert.ok(cues[0].to <= cues[1].from, 'two cues are never on screen at once');
});

test('a zero-length word is held to a readable floor when there is room', () => {
  // Not just "longer than zero": a 1 ms cue is also longer than zero and is
  // invisible. The hold has to actually reach minCueMs.
  const [a] = cuesFrom([W('flash', 1000, 1000), W('next', 5000, 5300)],
    { maxWords: 1, minCueMs: 160 });
  assert.equal(a.to - a.from, 160);
});

test('the hold is given up rather than overlapping the next cue', () => {
  const [a, b] = cuesFrom([W('flash', 1000, 1000), W('next', 1080, 1300)],
    { maxWords: 1, minCueMs: 160 });
  assert.equal(a.to, 1080, 'clipped to where the next cue starts');
  assert.ok(a.to > a.from, 'but still never zero-length');
  assert.equal(b.from, 1080);
});

test('no words is no cues', () => {
  assert.deepEqual(cuesFrom([]), []);
});

// ---- speech coverage -------------------------------------------------------

test('speechSeconds measures covered time, not the span from first to last', () => {
  // Two words 20s apart is not 20 seconds of speech.
  assert.equal(speechSeconds([W('hi', 0, 500), W('bye', 20000, 20500)]), 1);
  assert.equal(speechSeconds([]), 0);
});

test('overlapping word times are counted once', () => {
  assert.equal(speechSeconds([W('a', 0, 1000), W('b', 500, 1500)]), 1.5);
});

// ---- ASS output ------------------------------------------------------------

test('cues become ass dialogue lines with centre alignment and hundredths', () => {
  const ass = cuesToAss([{ text: 'dolphins are violent', from: 10140, to: 11000 }]);
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /Alignment.*\n.*Style: Spoken,/, 'the style row follows its format row');
  assert.match(ass, /Dialogue: 0,0:00:10\.14,0:00:11\.00,Spoken,,0,0,0,,DOLPHINS ARE VIOLENT/);
});

test('ass alignment 5 is centred, which is where the clip channels put it', () => {
  // 5 = middle-centre in ASS numbering. A wrong number here silently parks the
  // caption in a corner, and nothing errors.
  assert.match(cuesToAss([]), /,1,6,2,5,60,60,0,1$/m);
});

test('braces and backslashes cannot escape into ass override codes', () => {
  const ass = cuesToAss([{ text: 'what {\\an8}is this\\', from: 0, to: 1000 }]);
  assert.ok(!ass.includes('{'), 'no brace survives into the dialogue line');
  assert.ok(!/\\an8/.test(ass));
  assert.match(ass, /WHAT AN8IS THIS/);
});

test('a newline in a cue does not split the dialogue line', () => {
  const ass = cuesToAss([{ text: 'one\ntwo', from: 0, to: 500 }]);
  assert.equal(ass.split('\n').filter((l) => l.startsWith('Dialogue')).length, 1);
});

// ---- title -----------------------------------------------------------------

test('the title is a sentence that was actually said', () => {
  const words = [W('Oh', 0, 1), W('my', 1, 2), W('god.', 2, 3),
    W('Dolphins', 3, 4), W('are', 4, 5), W('actually', 5, 6), W('violent.', 6, 7)];
  assert.equal(titleFrom(words), 'Dolphins are actually violent.');
});

test('the title comes from the peak, not from the longest sentence', () => {
  // The real failure: a 62-character closing aside beat the three-word joke
  // the clip exists for, because it was longer.
  const words = [
    W('Dolphins', 3000, 3400), W('are', 3400, 3700), W('violent.', 3700, 4200),
    W('If', 24000, 24300), W('these', 24300, 24600), W('guys', 24600, 25000),
    W('are', 25000, 25300), W('in', 25300, 25600), W('here.', 25600, 26000),
  ];
  assert.equal(titleFrom(words, { peakMs: 4000 }), 'Dolphins are violent.');
  assert.equal(titleFrom(words, { peakMs: 25000 }), 'If these guys are in here.');
});

test('with no peak given, the middle of the speech is used', () => {
  const words = [
    W('early', 0, 400), W('line', 400, 800), W('here.', 800, 1200),
    W('middle', 9000, 9400), W('line', 9400, 9800), W('here.', 9800, 10200),
    W('late', 19000, 19400), W('line', 19400, 19800), W('here.', 19800, 20000),
  ];
  assert.equal(titleFrom(words), 'middle line here.');
});

test('a title too long for the limit is not chosen', () => {
  const words = [W('a'.repeat(80), 0, 1), W('b', 1, 2), W('c', 2, 3)];
  assert.equal(titleFrom(words, { maxChars: 20 }), null);
});

test('too little speech gives no title rather than a two-word one', () => {
  assert.equal(titleFrom([W('uh', 0, 1), W('oh', 1, 2)]), null);
  assert.equal(titleFrom([]), null);
});

test('space before punctuation is closed up', () => {
  const words = [W('what', 0, 1), W('is', 1, 2), W('that', 2, 3), W('?', 3, 4)];
  assert.equal(titleFrom(words), 'what is that?');
});

// ---- the guards ------------------------------------------------------------

const good = {
  language: 'en', confidence: 0.9, speechSeconds: 12,
  words: [W('dolphins', 0, 400), W('are', 400, 700), W('violent.', 700, 1200)],
};

test('a confident english clip with speech is captionable', () => {
  assert.deepEqual(captionable(good), { ok: true });
});

test('a russian clip is refused, with the language in the reason', () => {
  const r = captionable({ ...good, language: 'ru' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /ru/);
});

test('a clip with almost no speech is refused before it is captioned', () => {
  const r = captionable({ ...good, speechSeconds: 0.4 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /0\.4s of speech/);
});

test('a transcript the model is unsure of is refused', () => {
  const r = captionable({ ...good, confidence: CAPTION_MIN_CONFIDENCE - 0.01 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /confidence/);
});

test('confidence exactly at the floor is accepted', () => {
  assert.equal(captionable({ ...good, confidence: CAPTION_MIN_CONFIDENCE }).ok, true);
});

test('a failed run is "did not run", never "no speech"', () => {
  // The distinction matters: one is a broken install to fix, the other is a
  // clip to caption differently.
  const r = captionable(null);
  assert.equal(r.ok, false);
  assert.match(r.reason, /did not run/);
});

// ---- the runner ------------------------------------------------------------

test('transcribe converts to 16k mono pcm before calling whisper', async () => {
  const calls = [];
  const res = await transcribe('clips/a.mp4', {
    runFn: async (binary, args) => {
      calls.push({ binary, args });
      if (binary === 'whisper-cli') {
        const of = args[args.indexOf('-of') + 1];
        (await import('node:fs')).writeFileSync(`${of}.json`, JSON.stringify(
          doc(seg(tok(' hi', 0, 500, 0.95), tok(' there', 500, 3000, 0.95)))));
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(calls[0].binary, 'ffmpeg');
  assert.ok(calls[0].args.includes('16000') && calls[0].args.includes('pcm_s16le'));
  assert.equal(calls[1].binary, 'whisper-cli');
  assert.ok(calls[1].args.includes('-ojf'), 'full json, or there are no token timings');
  assert.deepEqual(res.words.map((w) => w.text), ['hi', 'there']);
  assert.equal(res.language, 'en');
  assert.equal(res.speechSeconds, 3);
});

test('transcribe returns null when the binary is missing, and cleans up', async () => {
  const res = await transcribe('clips/a.mp4', {
    runFn: async () => { throw new Error('spawn whisper-cli ENOENT'); },
  });
  assert.equal(res, null);
  assert.equal(captionable(res).ok, false);
});

test('a window is seeked before the input and taken from the source, video dropped', async () => {
  const calls = [];
  await transcribe('raw.ts', {
    startSec: 42, durationSec: 30,
    runFn: async (binary, args) => {
      calls.push({ binary, args });
      if (binary === 'whisper-cli') {
        const of = args[args.indexOf('-of') + 1];
        (await import('node:fs')).writeFileSync(`${of}.json`, JSON.stringify(doc(seg(tok(' hi', 0, 500)))));
      }
      return { stdout: '', stderr: '' };
    },
  });
  const a = calls[0].args;
  assert.ok(a.indexOf('-ss') < a.indexOf('-i'), 'seek before input, or a long source decodes from the top');
  assert.equal(a[a.indexOf('-ss') + 1], '42');
  assert.ok(a.indexOf('-t') > a.indexOf('-i'));
  assert.equal(a[a.indexOf('-t') + 1], '30');
  assert.ok(a.includes('-vn'), 'no video decode: only the audio is wanted');
});

test('with no window, no seek flags are passed at all', async () => {
  const calls = [];
  await transcribe('clip.mp4', {
    runFn: async (binary, args) => {
      calls.push({ binary, args });
      if (binary === 'whisper-cli') {
        const of = args[args.indexOf('-of') + 1];
        (await import('node:fs')).writeFileSync(`${of}.json`, JSON.stringify(doc(seg(tok(' hi', 0, 500)))));
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.ok(!calls[0].args.includes('-ss'));
  assert.ok(!calls[0].args.includes('-t'));
});

test('startSec 0 is a window, not a missing one', async () => {
  // `startSec === undefined` rather than a falsy check: clipping from the very
  // start of a source is ordinary, and a falsy test would silently drop it.
  const calls = [];
  await transcribe('clip.mp4', {
    startSec: 0, durationSec: 30,
    runFn: async (binary, args) => {
      calls.push({ binary, args });
      if (binary === 'whisper-cli') {
        const of = args[args.indexOf('-of') + 1];
        (await import('node:fs')).writeFileSync(`${of}.json`, JSON.stringify(doc(seg(tok(' hi', 0, 500)))));
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.ok(calls[0].args.includes('-ss'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-ss') + 1], '0');
});

// ---- what a live ad break taught this ---------------------------------------
// kr1stw clipped a Twitch commercial break, and the caption stage burned
// "[MUSIC] [MUSIC]" onto it. Two separate holes, both below.

test('an annotation split across tokens is dropped once it is joined', () => {
  // Whisper does not emit " [Music]" as one token. It emits " [", "Music",
  // "]" -- three tokens that each pass a per-token filter and only become an
  // annotation after they are joined into a word.
  const words = wordsFromJson(doc(seg(
    tok(' [', 0, 100), tok('Music', 100, 200), tok(']', 200, 300),
    tok(' really', 1000, 1400), tok(' happened', 1400, 1900),
  )));
  assert.deepEqual(words.map((w) => w.text), ['really', 'happened']);
});

test('a parenthesised annotation is dropped the same way', () => {
  const words = wordsFromJson(doc(seg(
    tok(' (', 0, 100), tok('laughs', 100, 200), tok(')', 200, 300), tok(' no', 400, 600),
  )));
  assert.deepEqual(words.map((w) => w.text), ['no']);
});

test('a bracket inside real speech does not delete the word', () => {
  const words = wordsFromJson(doc(seg(tok(' wait', 0, 100), tok('[', 100, 150), tok('what', 150, 300))));
  assert.deepEqual(words.map((w) => w.text), ['wait[what']);
});

test('two words over thirty seconds is refused however confident', () => {
  // The live clip: 20.4s of "speech", confidence 0.62, language en -- it
  // passed every gate there was, and had a vocabulary of one annotation.
  const r = captionable({ language: 'en', confidence: 0.95, speechSeconds: 20.4,
    words: [W('oh', 0, 500), W('no', 19000, 20400)] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /only 2 words/);
});

test('exactly the word floor is accepted', () => {
  const words = Array.from({ length: CAPTION_MIN_WORDS }, (_, i) => W(`w${i}`, i * 500, i * 500 + 400));
  assert.equal(captionable({ language: 'en', confidence: 0.9, speechSeconds: 12, words }).ok, true);
});

test('a result with no words at all is refused, not crashed on', () => {
  const r = captionable({ language: 'en', confidence: 0, speechSeconds: 0, words: [] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /only 0 words/);
});
