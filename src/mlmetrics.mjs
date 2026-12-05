/**
 * Metrics for scoring a scorer, as opposed to scoring a product decision.
 *
 * precision@6/hour is the number the product cares about, but it is a terrible
 * thing to develop against: it reads only the top six scores of each hour, so
 * a change that improves the ranking of everything below sixth place shows up
 * as exactly zero. Average precision reads the whole ranking, which makes it
 * sensitive enough to tell whether a feature did anything.
 *
 * Everything here is computed per channel and then averaged, for the same
 * reason src/eval.mjs does it: pooling lets the one busiest channel decide the
 * number, and the claim is about streamers in general.
 */

/**
 * Average precision: the area under the precision-recall curve.
 *
 * Computed as the mean precision at every positive's rank, which is the
 * standard discrete form and needs no interpolation choices.
 *
 * Ties matter here. Many windows score identically -- a silent stretch gives
 * the same ratio over and over -- and ranking tied rows by their position in
 * the array would let a scorer collect credit from the order the dataset
 * happens to be in. Tied groups therefore share the average precision of the
 * group, which is the only order-independent answer.
 */
export function averagePrecision(scored) {
  const rows = [...scored].sort((a, b) => b.score - a.score);
  const totalPos = rows.reduce((s, r) => s + (r.y === 1 ? 1 : 0), 0);
  if (!totalPos) return null;

  let seen = 0, pos = 0, sum = 0;
  for (let i = 0; i < rows.length;) {
    // Consume the whole tied group before measuring, so order inside it cannot
    // change the result.
    let j = i, groupPos = 0;
    while (j < rows.length && rows[j].score === rows[i].score) {
      if (rows[j].y === 1) groupPos++;
      j++;
    }
    const groupSize = j - i;
    seen += groupSize; pos += groupPos;
    if (groupPos) sum += groupPos * (pos / seen);
    i = j;
  }
  return sum / totalPos;
}

/**
 * ROC-AUC via the rank-sum identity, with ties taking their mean rank.
 *
 * Reported alongside average precision because they fail differently: AUC is
 * insensitive to class imbalance and stays high on a scorer that merely gets
 * the silent windows right, which here are 97% of the data. A big gap between
 * the two is itself diagnostic.
 */
export function rocAuc(scored) {
  const rows = [...scored].sort((a, b) => a.score - b.score);
  const n = rows.length;
  const pos = rows.reduce((s, r) => s + (r.y === 1 ? 1 : 0), 0);
  const neg = n - pos;
  if (!pos || !neg) return null;

  let rankSum = 0;
  for (let i = 0; i < n;) {
    let j = i;
    while (j < n && rows[j].score === rows[i].score) j++;
    const meanRank = (i + 1 + j) / 2;      // ranks are 1-based
    for (let k = i; k < j; k++) if (rows[k].y === 1) rankSum += meanRank;
    i = j;
  }
  return (rankSum - pos * (pos + 1) / 2) / (pos * neg);
}

/** Precision at a fixed depth, for a budget stated as a count of picks. */
export function precisionAtDepth(scored, k) {
  const rows = [...scored].sort((a, b) => b.score - a.score).slice(0, k);
  if (!rows.length) return null;
  return rows.reduce((s, r) => s + (r.y === 1 ? 1 : 0), 0) / rows.length;
}

/** Mean squared error against a 0/1 label; a proper score, unlike accuracy. */
export function brier(scored) {
  if (!scored.length) return null;
  return scored.reduce((s, r) => s + (r.p - (r.y === 1 ? 1 : 0)) ** 2, 0) / scored.length;
}

// ---- regression metrics, for predicting how many people will press clip ----

/**
 * R^2 against the mean of the *evaluation* set.
 *
 * Stated explicitly because the alternative -- the training mean -- flatters a
 * model on a held-out channel whose press counts sit at a different level, and
 * this benchmark holds out whole channels. A negative R^2 here means the
 * prediction is worse than guessing that channel's own average, which is the
 * comparison that matters.
 */
export function r2(pairs) {
  if (pairs.length < 2) return null;
  const mean = pairs.reduce((s, p) => s + p.actual, 0) / pairs.length;
  const ssTot = pairs.reduce((s, p) => s + (p.actual - mean) ** 2, 0);
  const ssRes = pairs.reduce((s, p) => s + (p.actual - p.pred) ** 2, 0);
  return ssTot > 0 ? 1 - ssRes / ssTot : null;
}

export const mae = (pairs) => pairs.length
  ? pairs.reduce((s, p) => s + Math.abs(p.actual - p.pred), 0) / pairs.length : null;

export const rmse = (pairs) => pairs.length
  ? Math.sqrt(pairs.reduce((s, p) => s + (p.actual - p.pred) ** 2, 0) / pairs.length) : null;

/**
 * MAPE, reported with the count of rows it had to drop.
 *
 * MAPE divides by the actual, so it is undefined wherever nobody pressed clip
 * -- which is most windows. Silently dropping those rows turns it into "MAPE
 * among moments that happened", a different and much easier question, so the
 * denominator is returned with it. Use sMAPE or the Poisson deviance below to
 * judge the model; MAPE is here because it is the number that was asked for.
 */
export function mape(pairs) {
  const usable = pairs.filter(p => p.actual > 0);
  if (!usable.length) return { value: null, n: 0, dropped: pairs.length };
  const v = usable.reduce((s, p) => s + Math.abs((p.actual - p.pred) / p.actual), 0) / usable.length;
  return { value: v, n: usable.length, dropped: pairs.length - usable.length };
}

/** Symmetric MAPE: defined at zero, bounded at 2, so it needs no row dropped. */
export function smape(pairs) {
  if (!pairs.length) return null;
  let s = 0;
  for (const p of pairs) {
    const d = Math.abs(p.actual) + Math.abs(p.pred);
    s += d > 0 ? Math.abs(p.pred - p.actual) / (d / 2) : 0;
  }
  return s / pairs.length;
}

/**
 * Mean Poisson deviance: the right loss for a count target.
 *
 * Press counts are small non-negative integers whose variance grows with their
 * mean, which is the situation squared error handles worst. Lower is better; 0
 * is exact.
 */
export function poissonDeviance(pairs) {
  if (!pairs.length) return null;
  let s = 0;
  for (const p of pairs) {
    const yhat = Math.max(p.pred, 1e-9);
    s += 2 * ((p.actual > 0 ? p.actual * Math.log(p.actual / yhat) : 0) - (p.actual - yhat));
  }
  return s / pairs.length;
}
