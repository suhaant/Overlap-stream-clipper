/**
 * The trained detector.
 *
 * Two decisions do most of the work here, and both come from the fact that the
 * benchmark holds out whole channels.
 *
 * **Features are channel-relative, not absolute.** ohnepixel sent 121k
 * messages in the recorded span and voodoosh sent 5k. A model handed raw
 * `w4_messages` learns audience size, which is the one thing guaranteed not to
 * transfer to a streamer it has never seen -- and worse, it would score well on
 * a pooled split and collapse on this one, which is exactly the trap the
 * channel split exists to catch. So every unbounded feature enters as a ratio
 * against the same feature over the 30s window: the channel's own baseline,
 * measured causally from chat before t and nothing after it.
 *
 * **Bounded features enter raw, plus a delta.** crowdRepetition is already a
 * share in [0,1] and comparable across channels, so it needs no normalising.
 * But the level matters less than the change -- a chat that is always repetitive
 * tells you nothing, a chat that just became repetitive tells you something --
 * so each one also enters as short-window minus long-window.
 */

import { fitScaler, applyScaler, fit, predict } from './logreg.mjs';

/**
 * Unbounded, scales with audience: enters only as a ratio to its own baseline.
 *
 * msgRate and chatterRate are deliberately absent. They are messages and
 * chatters divided by the window length, so dividing a 4s window by a 30s one
 * cancels the lengths and the ratio is *identical* to the count ratio -- the
 * first fit gave messages_r10 0.659 and msgRate_r10 0.658, which is the same
 * feature twice. Keeping both silently doubled rate's weight against every
 * other signal, which is the exact confound this benchmark is supposed to
 * expose rather than smuggle in.
 */
export const RATE_FEATURES = ['messages', 'chatters', 'meanLength'];

/** Already a share or density in [0,1]: comparable across channels as-is. */
export const SHARE_FEATURES = [
  'crowdRepetition', 'crowdDiversity', 'topTokenShare',
  'msgRepetition', 'msgLowDiversity', 'selfRepetition',
  'brevity', 'reactionWords', 'emoteDensity', 'screaming',
  'conversational', 'clipRequest', 'commandShare',
];

/**
 * A guarded ratio.
 *
 * The baseline is zero whenever the 30s window was silent, and a window with
 * no chat behind it carries no information about a spike. Returning 1 -- "the
 * same as baseline" -- is the honest answer, not Infinity and not 0.
 */
const ratio = (now, base) => (base > 0 ? now / base : 1);

/** The named feature vector the model actually sees. */
export function modelFeatures(r) {
  const f = {};

  for (const name of RATE_FEATURES) {
    f[`${name}_r4`] = ratio(r[`w4_${name}`] ?? 0, r[`w30_${name}`] ?? 0);
    f[`${name}_r10`] = ratio(r[`w10_${name}`] ?? 0, r[`w30_${name}`] ?? 0);
  }

  for (const name of SHARE_FEATURES) {
    const short = r[`w4_${name}`] ?? 0;
    const long = r[`w30_${name}`] ?? 0;
    f[`${name}_w4`] = short;
    f[`${name}_w30`] = long;
    f[`${name}_d`] = short - long;
  }

  // Only when the row was built with that tail. A row without one must come
  // out byte-identical to how it did before tails existed, or every stored
  // model silently starts scoring a different vector.
  for (const T of TAIL_SCALES) {
    if (r[`t${T}_msgRate`] === undefined) continue;
    Object.assign(f, tailFeatures(r, T));
  }
  if (r.a30_rmsDelta !== undefined) Object.assign(f, audioFeatures(r));
  if (r.v30_sceneMean !== undefined) Object.assign(f, videoFeatures(r));

  return f;
}

/**
 * HOW THE MOMENT SOUNDED.
 *
 * Measured by src/audio.mjs and recorded live since 2026-12-09, but never on
 * a labelled row, so the model has never been able to use it. All four are
 * already channel-relative: `rmsDelta` and `onset` are differences in dB
 * against the channel's own ten-minute baseline, and the two shares are
 * fractions. Nothing here is an absolute level, because a full-scale sine
 * reads -21 dB and absolute loudness means nothing across streams.
 */
export function audioFeatures(r) {
  return {
    audio_rmsDelta: r.a30_rmsDelta ?? 0,
    audio_onset: r.a30_onset ?? 0,
    audio_loudShare: r.a30_loudShare ?? 0,
    audio_quietShare: r.a30_quietShare ?? 0,
  };
}

/**
 * HOW MUCH THE PICTURE WAS MOVING.
 *
 * Scene score is what src/veto.mjs already computes, read over time instead
 * of as a yes/no on a finished clip. The level enters because scene score is
 * bounded in [0,1] and comparable across streams; the delta and ratio enter
 * because what matters is a change against what this channel normally looks
 * like, the same argument the chat ratios rest on.
 */
export function videoFeatures(r) {
  return {
    video_sceneMean: r.v30_sceneMean ?? 0,
    video_sceneMax: r.v30_sceneMax ?? 0,
    video_sceneDelta: r.v30_sceneDelta ?? 0,
    video_sceneRatio: r.v30_sceneRatio ?? 1,
  };
}

export const audioFeatureNames = () => Object.keys(audioFeatures({}));
export const videoFeatureNames = () => Object.keys(videoFeatures({}));

/**
 * Tail scales offered, in seconds.
 *
 * Two, because the question is whether waiting pays at all and then whether
 * waiting longer pays more. Adding a third costs another full evaluation for
 * a point on a line we have not established is worth drawing.
 */
export const TAIL_SCALES = [30, 60];

/**
 * What chat did AFTER the instant, in five numbers.
 *
 * Deliberately five and not fifty. The dataset has 1,241 positives; the
 * all-43-features fit already scored worse than the 15-feature one, so adding
 * thirteen shares at two scales would be the same mistake with a new name.
 *
 * The three ratios follow the rule the rest of the file follows -- compare
 * like with like, and divide by the channel's own baseline rather than
 * reading a level. `sustain` is the one that carries the idea: tail rate over
 * PEAK rate, so a burst that collapses the moment it ends scores near zero
 * and one that keeps going scores near one. A streamer asking a question gets
 * its answer and chat drops; a real moment has a tail. That is the whole
 * hypothesis, in one feature.
 */
export function tailFeatures(r, T) {
  const tailMsgRate = r[`t${T}_msgRate`] ?? 0;
  const tailChatterRate = r[`t${T}_chatterRate`] ?? 0;
  const tailRepetition = r[`t${T}_crowdRepetition`] ?? 0;

  return {
    [`messagesTail_r${T}`]: ratio(tailMsgRate, r.w30_msgRate ?? 0),
    [`chattersTail_r${T}`]: ratio(tailChatterRate, r.w30_chatterRate ?? 0),
    [`sustainTail_r${T}`]: ratio(tailMsgRate, r.w4_msgRate ?? 0),
    [`crowdRepetitionTail_${T}`]: tailRepetition,
    [`crowdRepetitionTail_d${T}`]: tailRepetition - (r.w4_crowdRepetition ?? 0),
  };
}

/** The tail feature names for one scale, without needing a row to ask. */
export const tailFeatureNames = (T) =>
  Object.keys(tailFeatures({ [`t${T}_msgRate`]: 0 }, T));

export const MODEL_FEATURES = Object.keys(modelFeatures({}));

/**
 * Cap the training set, keeping every positive.
 *
 * Positives are ~3% of windows, so a fold is ~95k negatives and ~3k positives
 * and the gradient is dominated by near-duplicate negatives from adjacent
 * seconds. Subsampling negatives costs nothing real and makes a 14-fold
 * leave-one-channel-out run finish in a minute rather than twenty.
 *
 * Deterministic in the row index rather than random, so a rerun gives the same
 * model and a change in the number is a change in the code.
 */
export function subsample(rows, { maxNegatives = 40_000 } = {}) {
  const pos = rows.filter(r => (r.y ?? r.label) === 1);
  const neg = rows.filter(r => (r.y ?? r.label) !== 1);
  if (neg.length <= maxNegatives) return [...pos, ...neg];
  const stride = neg.length / maxNegatives;
  const kept = [];
  for (let i = 0; i < maxNegatives; i++) kept.push(neg[Math.floor(i * stride)]);
  return [...pos, ...kept];
}

/**
 * Feature subsets, for the ablation that settles whether convergence earns its
 * place or whether message rate was doing the work the whole time.
 *
 * This is the open worry from Day 2, and comparing hand-written scorers could
 * not settle it: they differ in their weights as well as their inputs. Fitting
 * the same model on different inputs holds everything else still.
 */
export const FEATURE_SETS = {
  all: () => MODEL_FEATURES,
  // What a good message counter can see, and nothing more.
  rate: () => MODEL_FEATURES.filter(n => RATE_FEATURES.some(r => n.startsWith(`${r}_`))),
  // Everything except how much chat there is.
  shares: () => MODEL_FEATURES.filter(n => !RATE_FEATURES.some(r => n.startsWith(`${r}_`))),
  // Rate, plus only the crowd-agreement features.
  rateAndConvergence: () => MODEL_FEATURES.filter(n =>
    RATE_FEATURES.some(r => n.startsWith(`${r}_`)) ||
    /^(crowdRepetition|crowdDiversity|topTokenShare)_/.test(n)),
  // The shipped set plus what chat did for the next 30s / 60s. Scoring one of
  // these means the detector has to wait that long before it fires.
  rateAndConvergenceTail30: () => [...FEATURE_SETS.rateAndConvergence(), ...tailFeatureNames(30)],
  rateAndConvergenceTail60: () => [...FEATURE_SETS.rateAndConvergence(), ...tailFeatureNames(60)],
  // Tail alone, to see whether any gain is the tail or just more parameters.
  tailOnly30: () => tailFeatureNames(30),
  // The shipped set plus a second modality, and each modality alone.
  rateAndConvergenceAudio: () => [...FEATURE_SETS.rateAndConvergence(), ...audioFeatureNames()],
  rateAndConvergenceVideo: () => [...FEATURE_SETS.rateAndConvergence(), ...videoFeatureNames()],
  rateAndConvergenceAV: () => [...FEATURE_SETS.rateAndConvergence(), ...audioFeatureNames(), ...videoFeatureNames()],
  audioOnly: () => audioFeatureNames(),
  videoOnly: () => videoFeatureNames(),
};

/** Fit on these rows; returns a scorer usable by the evaluation harness. */
/**
 * The model's derived vector merged back onto the row, in one namespace.
 *
 * `MODEL_FEATURES` are derived names -- `messages_r4` is computed from
 * `w4_messages` and `w30_messages` -- so NONE of them exist as fields on a
 * dataset row. Anything that reads features off a row directly therefore sees
 * 45 undefined values, and a model fitted on that trains on nothing while
 * every test still passes. That is exactly what happened the first time a tree
 * model was pointed at this dataset: it reported an AP equal to the base rate
 * and an AUC of exactly 0.5, because every feature was constant.
 *
 * So anything that wants to read features by name reads them from here, and
 * extras already on the row (src/context.mjs output) are preserved.
 */
export function flatten(rows) {
  return rows.map(r => ({ ...r, ...modelFeatures(r) }));
}

/**
 * @param opts.derive  how to get the feature vector from a row. The default
 *   derives it, which is right for a raw dataset row. Pass `r => r` for rows
 *   already put through `flatten`, so a linear model and a tree model can be
 *   compared on byte-identical inputs.
 */
export function makeLogreg(trainRows, opts = {}) {
  const keys = opts.features ?? MODEL_FEATURES;
  const derive = opts.derive ?? modelFeatures;
  const rows = subsample(trainRows, opts);
  const vectors = rows.map(derive);
  const missing = keys.filter(k => vectors[0][k] === undefined);
  if (missing.length) {
    throw new Error(`makeLogreg: ${missing.length} feature(s) absent from the ` +
      `training rows, first: ${missing.slice(0, 3).join(', ')}`);
  }
  const scaler = fitScaler(vectors, keys);
  const X = vectors.map(v => applyScaler(scaler, v));
  const y = rows.map(r => ((r.y ?? r.label) === 1 ? 1 : 0));
  const model = fit(X, y, opts);

  const scorer = (r) => predict(model, applyScaler(scaler, derive(r)));
  // Exposed so tools can print what it learned instead of trusting the number.
  scorer.model = model;
  scorer.scaler = scaler;
  scorer.keys = keys;
  return scorer;
}

/** Weights by magnitude, for reading what the fit leaned on. */
export function weightReport(scorer, top = 12) {
  return (scorer.keys ?? MODEL_FEATURES)
    .map((name, i) => ({ name, weight: scorer.model.w[i] }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, top);
}
