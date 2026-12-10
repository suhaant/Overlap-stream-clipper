import { normalize, isScreaming, isEmojiOnly, KINDS,
         REACTION_TOKENS, REACTION_PHRASES } from './lexicon.mjs';

/**
 * WINDOW FEATURES
 *
 * One implementation, used by both the live detector and the dataset builder,
 * for the same reason src/lexicon.mjs exists: two copies of the same maths
 * drift, and then the model is trained on features the detector does not
 * actually compute.
 *
 * THE CONVERGENCE FIX.
 *
 * src/shape.mjs measures convergence per MESSAGE:
 *
 *     repetition   = 1 - uniqueTexts / messageCount
 *     lowDiversity = 1 - vocabSize / totalTokens
 *
 * Both are contaminated by a single person. The second line this project ever
 * recorded on ohnepixel was one chatter posting
 *
 *     GOLD GOLD GOLDGOLD GOLD GOLDGOLD GOLD GOLD...
 *
 * which contributes fourteen tokens and one vocabulary entry, moving
 * lowDiversity about as hard as a genuine crowd would. Convergence is supposed
 * to mean "many people said the same thing", and the message-level version
 * instead means "the same thing was said many times", which is a different
 * claim and is exactly what a spammer produces.
 *
 * The fix is to reduce each chatter to one representative message before
 * measuring anything, so agreement is counted over PEOPLE. A lone spammer then
 * contributes one vote no matter how much they type.
 *
 * The contaminated versions are still computed, as `msgRepetition` and
 * `msgLowDiversity`, so the difference can be measured on real data rather
 * than asserted. If they turn out to carry signal the crowd version misses,
 * that is worth knowing too.
 */

/** The reaction-shape gate's live threshold needs the same token list. */
const CLIP_REQUEST = KINDS.clipworthy;

/**
 * BOT COMMANDS.
 *
 * By near-universal Twitch convention a message beginning with `!` addresses a
 * chat bot rather than the room. On the first 90 minutes recorded from
 * ohnepixel, 36.6% of ALL messages were bang-prefixed, 9,801 of them `!rested`
 * typed by 5,456 distinct chatters.
 *
 * That is catastrophic for convergence, because a command spree is
 * indistinguishable from a genuine reaction by every measure this file
 * computes: hundreds of different people, short identical text, perfect
 * agreement. The three highest-convergence windows in that sample were all
 * `!rested`, scoring 0.96 -- higher than any real moment. A model trained on
 * unfiltered chat would learn to detect channel-point commands.
 *
 * So commands are excluded from every agreement measure and counted
 * separately. The share is kept as a feature in its own right: a window that
 * is mostly commands is a bot event, which is evidence AGAINST a moment.
 *
 * The prefix test deliberately catches the misfires too (`!restedd`,
 * `!reste`, `!rested.`), since those are people fumbling the same command.
 */
const isCommand = (text) => /^\s*!/.test(text);

/** Longest run of one repeated token inside a message, as a share of its length. */
function selfRepetition(tk) {
  if (tk.length < 2) return 0;
  const counts = new Map();
  for (const w of tk) counts.set(w, (counts.get(w) ?? 0) + 1);
  // A loop rather than Math.max(...counts.values()): spreading a Map of a
  // few thousand distinct tokens allocates an array and, past the argument
  // limit, throws. Same answer, no allocation.
  let top = 0;
  for (const c of counts.values()) if (c > top) top = c;
  return top / tk.length;
}

/**
 * EVERYTHING ABOUT ONE MESSAGE THAT DOES NOT DEPEND ON THE WINDOW.
 *
 * Normalising and tokenising a message is the single most expensive thing
 * this file does, and the row builder asked for it again and again: three
 * window scales per row, and a message sits inside the 30s window for thirty
 * consecutive rows. Counting the separate calls to `normalize` inside
 * `tokens`, `isReactionish` and the clip-request scan, a single chat message
 * was being lowercased and split on the order of two hundred times.
 *
 * None of that work depends on which window is being measured, so it is done
 * once per message and kept, on the message under a symbol key. A symbol so
 * nothing new shows up in `JSON.stringify`, `Object.keys` or a spread, which
 * a plain field would break; a property rather than a WeakMap because the
 * lookup happens on every message of every window of every row -- millions
 * of times in a dataset build -- and a WeakMap get measured about twenty
 * times the cost of a property load.
 *
 * The cached values must stay in step with the uncached helpers in
 * src/lexicon.mjs -- `reaction` here has to mean exactly what `isReactionish`
 * means, including its order of checks. tests/features.test.mjs scores real
 * windows through the public function and would catch a drift, and
 * tools/bench-detector.mjs digests every row it builds for the same reason.
 *
 * Assumes a message's text does not change after it is first seen, which is
 * true of chat: a message is a record of something that was said.
 */
const MEMO = Symbol('described');

function describe(m) {
  const cached = m[MEMO];
  if (cached !== undefined) return cached;

  const text = m.text;
  const norm = normalize(text);
  const tk = norm.split(/\s+/).filter(Boolean);
  // An array of the distinct tokens rather than a Set of them. Every window
  // that contains this message walks these, and `for..of` over a Set
  // allocates an iterator each time -- a few hundred of them per row, all
  // immediately garbage. An indexed loop over an array allocates nothing.
  // Insertion order is preserved, which is what a Set would have given.
  const distinct = [];
  const seen = new Set();
  for (const w of tk) if (!seen.has(w)) { seen.add(w); distinct.push(w); }

  // isReactionish, inlined so the two normalize/tokens calls it would make
  // are the ones already done above. Same order of checks: a phrase hit wins
  // before the empty-token case is considered.
  let reaction = REACTION_PHRASES.some(p => norm.includes(p));
  if (!reaction && tk.length) {
    let hits = 0;
    for (const w of tk) if (REACTION_TOKENS.has(w)) hits++;
    reaction = hits / tk.length >= 0.5;
  }

  const d = {
    cmd: isCommand(text),
    who: m.user ?? m.login ?? '?',
    norm,
    normSpace: norm.replace(/\s+/g, ' '),
    tk,
    distinct,
    selfRep: selfRepetition(tk),
    reaction,
    emote: (m.emoteCount ?? 0) > 0 || isEmojiOnly(text),
    screaming: isScreaming(text),
    at: text.includes('@'),
    question: text.includes('?') && tk.length > 4,
    clipAsk: CLIP_REQUEST.some(p => norm.includes(p)),
    short: tk.length <= 4,
    long: tk.length > 8,
  };
  m[MEMO] = d;
  return d;
}

/**
 * Features for one window of messages.
 *
 * `windowMs` is passed rather than derived from the messages, because an empty
 * or one-message window still has a duration and the rates must not divide by
 * a span of zero.
 */
export function windowFeatures(messages, { windowMs = 4000, lo = 0, hi = messages.length } = {}) {
  const seconds = Math.max(windowMs / 1000, 0.001);

  // Commands are measured, then set aside. Everything below describes the room
  // talking to itself, not the room talking to a bot.
  //
  // `lo`/`hi` so the row builder can hand over a slice of its message array
  // without copying one per window per row; the default is the whole array,
  // which is what every other caller passes.
  const msgs = [];
  let allCount = 0;
  for (let i = lo; i < hi; i++) {
    const m = messages[i];
    if (!m || typeof m.text !== 'string' || !m.text.trim()) continue;
    allCount++;
    if (!describe(m).cmd) msgs.push(m);
  }
  const commandShare = allCount ? 1 - msgs.length / allCount : 0;

  if (!msgs.length) {
    return {
      messages: 0, chatters: 0, msgRate: 0, chatterRate: 0,
      crowdRepetition: 0, crowdDiversity: 0, topTokenShare: 0,
      msgRepetition: 0, msgLowDiversity: 0, selfRepetition: 0,
      brevity: 0, reactionWords: 0, emoteDensity: 0, screaming: 0,
      conversational: 0, clipRequest: 0, meanLength: 0, commandShare,
    };
  }

  // ONE REPRESENTATIVE PER CHATTER. First message, not a sampled or modal one:
  // first is causal, deterministic, and cannot be influenced by what someone
  // types later in the window.
  const firstByChatter = new Map();
  for (const m of msgs) {
    const who = describe(m).who;
    if (!firstByChatter.has(who)) firstByChatter.set(who, m);
  }
  const chatters = firstByChatter.size;

  // --- crowd-level agreement, computed over representatives only ---
  const repTexts = new Set();
  const repVocab = new Set();
  const tokenChatters = new Map();   // token -> how many DISTINCT chatters used it
  let repTokenTotal = 0;

  for (const m of firstByChatter.values()) {
    const { distinct, normSpace } = describe(m);
    repTexts.add(normSpace);
    // DISTINCT tokens per chatter, not every token. Counting every token lets
    // one person writing "GOLD GOLD GOLD" contribute five to the denominator
    // and one to the vocabulary, which is the same contamination this whole
    // function exists to remove -- just moved from repetition into diversity.
    repTokenTotal += distinct.length;
    for (let j = 0; j < distinct.length; j++) {
      const w = distinct[j];
      repVocab.add(w);
      tokenChatters.set(w, (tokenChatters.get(w) ?? 0) + 1);
    }
  }

  const crowdRepetition = chatters ? 1 - repTexts.size / chatters : 0;
  const crowdDiversity = repTokenTotal ? 1 - Math.min(repVocab.size / repTokenTotal, 1) : 0;
  // The cleanest statement of "86 people typed heist": the share of distinct
  // chatters who used the single most common token. Immune to message volume.
  let topToken = 0;
  for (const c of tokenChatters.values()) if (c > topToken) topToken = c;
  const topTokenShare = chatters ? topToken / chatters : 0;

  // --- the old, message-level versions, kept for comparison ---
  const msgTexts = new Set();
  const msgVocab = new Set();
  let msgTokenTotal = 0;
  let shortMsgs = 0, longMsgs = 0, reactionMsgs = 0, emoteMsgs = 0;
  let screams = 0, mentions = 0, realQuestions = 0, clipAsks = 0;
  let lengthTotal = 0, selfRepTotal = 0;

  for (const m of msgs) {
    const d = describe(m);
    const tk = d.tk;
    msgTexts.add(d.normSpace);
    msgTokenTotal += tk.length;
    const dd = d.distinct;
    for (let j = 0; j < dd.length; j++) msgVocab.add(dd[j]);

    lengthTotal += tk.length;
    selfRepTotal += d.selfRep;

    if (d.short) shortMsgs++;
    if (d.long) longMsgs++;
    if (d.reaction) reactionMsgs++;
    if (d.emote) emoteMsgs++;
    if (d.screaming) screams++;
    if (d.at) mentions++;
    if (d.question) realQuestions++;
    // Kept apart from every other signal on purpose: if the model turns out to
    // lean on this, it is detecting chat telling itself to clip rather than
    // detecting a moment. See docs/SCOPE.md.
    if (d.clipAsk) clipAsks++;
  }

  const n = msgs.length;
  return {
    messages: n,
    chatters,
    msgRate: n / seconds,
    chatterRate: chatters / seconds,

    crowdRepetition,
    crowdDiversity,
    topTokenShare,

    msgRepetition: 1 - msgTexts.size / n,
    msgLowDiversity: msgTokenTotal ? 1 - Math.min(msgVocab.size / msgTokenTotal, 1) : 0,
    selfRepetition: selfRepTotal / n,

    brevity: shortMsgs / n,
    reactionWords: reactionMsgs / n,
    emoteDensity: emoteMsgs / n,
    screaming: screams / n,
    conversational: (mentions + longMsgs + realQuestions) / n,
    clipRequest: clipAsks / n,
    meanLength: lengthTotal / n,
    commandShare,
  };
}

/** Crowd convergence, the replacement for shape.mjs's message-level version. */
export function convergence(f) {
  return 0.5 * f.crowdRepetition + 0.5 * f.crowdDiversity;
}

/** The old message-level convergence, for measuring the difference. */
export function legacyConvergence(f) {
  return 0.5 * f.msgRepetition + 0.5 * f.msgLowDiversity;
}

export const FEATURE_NAMES = Object.keys(windowFeatures([], {}));
