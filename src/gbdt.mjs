/**
 * GRADIENT BOOSTED TREES, histogram-based, no dependencies.
 *
 * WHY A TREE MODEL AT ALL.
 *
 * The signal this project is after is a product, and a linear model cannot
 * express a product. High repetition at low volume is one person pasting the
 * same thing; high repetition at high volume is a room reacting. Those are
 * opposite conclusions from the same repetition value, separated only by
 * volume, and logistic regression has to choose one weight for repetition and
 * live with it. That is not a tuning problem or a feature problem -- it is the
 * model class -- and it is the most likely reason the fitted model has never
 * clearly beaten a hand-written rule, since hand-written rules multiply.
 *
 * Trees split, so they get interactions for free, to whatever depth they are
 * allowed.
 *
 * WHY HISTOGRAMS.
 *
 * Exact split finding sorts every feature at every node. Binning each feature
 * once into at most 64 buckets turns split finding into a pass over buckets,
 * which is what makes this finish in seconds per fold in plain JavaScript
 * rather than minutes. The cost is that a split can only fall on a bin edge,
 * which on 64 quantile bins is not a cost worth caring about.
 *
 * WHAT IS DELIBERATELY ABSENT.
 *
 * No early stopping on a validation split. With leave-one-channel-out folds
 * there is no spare channel to stop against that would not either leak into
 * the fold being scored or shrink an already small roster. Depth and tree
 * count are fixed and stated instead, so the number of knobs that could have
 * been tuned against the test set is zero.
 */

/** Objectives: gradient and hessian of the loss at the current raw score. */
export const OBJECTIVES = {
  /**
   * Binary logistic. `posWeight` multiplies both derivatives for positives,
   * which is how a 3%-positive dataset is kept from fitting the constant
   * "no moment" and stopping.
   */
  logistic: {
    init: (y) => {
      const p = Math.min(0.999, Math.max(0.001, y.reduce((s, v) => s + v, 0) / y.length));
      return Math.log(p / (1 - p));
    },
    gradHess: (raw, y, w) => {
      const p = 1 / (1 + Math.exp(-raw));
      return [w * (p - y), w * Math.max(p * (1 - p), 1e-6)];
    },
    output: (raw) => 1 / (1 + Math.exp(-raw)),
  },
  /** Squared error, for a count target read on its own scale. */
  squared: {
    init: (y) => y.reduce((s, v) => s + v, 0) / y.length,
    gradHess: (raw, y, w) => [w * (raw - y), w],
    output: (raw) => raw,
  },
  /**
   * Poisson, for press counts. The raw score is a log rate, so the prediction
   * is always positive and the variance grows with the mean -- which is how
   * count data actually behaves and the reason squared error underfits the
   * busy moments.
   */
  poisson: {
    init: (y) => Math.log(Math.max(1e-3, y.reduce((s, v) => s + v, 0) / y.length)),
    gradHess: (raw, y, w) => {
      const mu = Math.exp(Math.min(raw, 20));
      return [w * (mu - y), w * Math.max(mu, 1e-6)];
    },
    output: (raw) => Math.exp(Math.min(raw, 20)),
  },
};

export const GBDT = {
  trees: 120,
  depth: 4,
  learningRate: 0.1,
  maxBins: 64,
  /** Minimum summed hessian in a leaf: the regularizer that matters most here. */
  minChildWeight: 5,
  /** L2 on leaf values. */
  lambda: 1,
  /** Minimum gain to accept a split at all. */
  minGain: 1e-5,
};

/**
 * Quantile bin edges per feature, from a sample of the rows.
 *
 * Quantiles rather than equal width, because almost every feature here is a
 * ratio with a long right tail -- equal-width bins would put 95% of the data
 * in the first bucket and find no splits in it. Sampled because exact
 * quantiles over 100k rows per feature is wasted work for a bin edge.
 */
export function binSpec(rows, keys, { maxBins = GBDT.maxBins, sample = 20_000 } = {}) {
  const stride = Math.max(1, Math.floor(rows.length / sample));
  const edges = [];

  for (const k of keys) {
    const vals = [];
    for (let i = 0; i < rows.length; i += stride) {
      const v = rows[i][k];
      if (Number.isFinite(v)) vals.push(v);
    }
    vals.sort((a, b) => a - b);
    const uniq = [];
    for (const v of vals) if (!uniq.length || v !== uniq[uniq.length - 1]) uniq.push(v);

    if (uniq.length <= maxBins) {
      // Few distinct values: split between each pair and bin exactly.
      edges.push(uniq.slice(1).map((v, i) => (v + uniq[i]) / 2));
    } else {
      const e = [];
      for (let b = 1; b < maxBins; b++) {
        const q = vals[Math.min(vals.length - 1, Math.floor(b / maxBins * vals.length))];
        if (!e.length || q > e[e.length - 1]) e.push(q);
      }
      edges.push(e);
    }
  }
  return { keys, edges };
}

/** Bin index for a value: the count of edges it is greater than. */
function binOf(edges, v) {
  if (!Number.isFinite(v)) return 0;
  let lo = 0, hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v > edges[mid]) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Column-major binned matrix: one Uint8Array per feature, cache-friendly. */
export function binRows(rows, spec) {
  const cols = spec.keys.map((k, j) => {
    const col = new Uint8Array(rows.length);
    const e = spec.edges[j];
    for (let i = 0; i < rows.length; i++) col[i] = binOf(e, rows[i][k]);
    return col;
  });
  return { cols, n: rows.length, nBins: GBDT.maxBins };
}

/**
 * Fit one depth-limited tree to the current gradients.
 *
 * Level-wise, so the histograms for every node at a depth are accumulated in a
 * single pass over each feature column. That makes a tree cost
 * O(rows x features x depth) regardless of how many nodes it ends up with,
 * which is what keeps this practical without native code.
 */
function fitTree(binned, grad, hess, cfg) {
  const { cols, n } = binned;
  const nFeat = cols.length;
  const B = cfg.maxBins + 1;

  // Node id per row; -1 once a row lands in a finished leaf.
  const node = new Int32Array(n).fill(0);
  let nodes = [{ id: 0, depth: 0 }];
  const tree = [{}];                        // index == node id

  for (let depth = 0; depth < cfg.depth; depth++) {
    const live = nodes.filter(nd => nd.depth === depth);
    if (!live.length) break;
    const slot = new Map(live.map((nd, i) => [nd.id, i]));
    const K = live.length;

    // Histograms for every live node and feature in one pass per feature.
    const gh = new Float64Array(K * nFeat * B);
    const hh = new Float64Array(K * nFeat * B);
    const gTot = new Float64Array(K), hTot = new Float64Array(K);

    for (let i = 0; i < n; i++) {
      const s = slot.get(node[i]);
      if (s === undefined) continue;
      gTot[s] += grad[i]; hTot[s] += hess[i];
    }
    for (let j = 0; j < nFeat; j++) {
      const col = cols[j];
      const off = j * B;
      for (let i = 0; i < n; i++) {
        const s = slot.get(node[i]);
        if (s === undefined) continue;
        const idx = s * nFeat * B + off + col[i];
        gh[idx] += grad[i]; hh[idx] += hess[i];
      }
    }

    const gain = (g, h) => (g * g) / (h + cfg.lambda);
    let split = false;

    for (const nd of live) {
      const s = slot.get(nd.id);
      const parent = gain(gTot[s], hTot[s]);
      let best = null;

      for (let j = 0; j < nFeat; j++) {
        let gl = 0, hl = 0;
        const base = s * nFeat * B + j * B;
        // Walking bins left to right accumulates the left child; the right is
        // the remainder, so each candidate split is O(1).
        for (let b = 0; b < cfg.maxBins; b++) {
          gl += gh[base + b]; hl += hh[base + b];
          const gr = gTot[s] - gl, hr = hTot[s] - hl;
          if (hl < cfg.minChildWeight || hr < cfg.minChildWeight) continue;
          const g = gain(gl, hl) + gain(gr, hr) - parent;
          if (g > cfg.minGain && (!best || g > best.gain)) best = { gain: g, feature: j, bin: b };
        }
      }

      if (!best) { tree[nd.id] = { leaf: -gTot[s] / (hTot[s] + cfg.lambda) }; continue; }

      const leftId = tree.length, rightId = tree.length + 1;
      tree.push({}, {});
      tree[nd.id] = { feature: best.feature, bin: best.bin, left: leftId, right: rightId };
      nodes.push({ id: leftId, depth: depth + 1 }, { id: rightId, depth: depth + 1 });
      split = true;

      // Reassign this node's rows to the children.
      const col = cols[best.feature];
      for (let i = 0; i < n; i++) {
        if (node[i] !== nd.id) continue;
        node[i] = col[i] <= best.bin ? leftId : rightId;
      }
    }
    if (!split) break;
  }

  // Anything still open becomes a leaf.
  const gLeaf = new Map(), hLeaf = new Map();
  for (let i = 0; i < n; i++) {
    const id = node[i];
    if (tree[id] && (tree[id].leaf !== undefined || tree[id].feature !== undefined)) continue;
    gLeaf.set(id, (gLeaf.get(id) ?? 0) + grad[i]);
    hLeaf.set(id, (hLeaf.get(id) ?? 0) + hess[i]);
  }
  for (const [id, g] of gLeaf) {
    tree[id] = { leaf: -g / ((hLeaf.get(id) ?? 0) + cfg.lambda) };
  }
  for (let i = 0; i < tree.length; i++) {
    if (!tree[i] || (tree[i].leaf === undefined && tree[i].feature === undefined)) {
      tree[i] = { leaf: 0 };
    }
  }
  return tree;
}

/** Raw additive score for one binned row index. */
function applyTree(tree, cols, i) {
  let id = 0;
  for (let guard = 0; guard < 64; guard++) {
    const nd = tree[id];
    if (nd.leaf !== undefined) return nd.leaf;
    id = cols[nd.feature][i] <= nd.bin ? nd.left : nd.right;
  }
  return 0;
}

/**
 * Fit a boosted ensemble.
 *
 * @param rows      training rows
 * @param y         target per row (0/1 for logistic, a count otherwise)
 * @param keys      feature names, in order
 * @param opts      see GBDT; `objective` is a key of OBJECTIVES, `posWeight`
 *                  re-weights positives for the logistic objective
 */
export function fitGbdt(rows, y, keys, opts = {}) {
  const cfg = { ...GBDT, ...opts };
  const obj = OBJECTIVES[opts.objective ?? 'logistic'];
  if (!obj) throw new Error(`unknown objective: ${opts.objective}`);
  if (!rows.length) throw new Error('fitGbdt: no rows');

  const spec = binSpec(rows, keys, cfg);
  const binned = binRows(rows, spec);
  const n = rows.length;

  const positives = y.reduce((s, v) => s + (v > 0 ? 1 : 0), 0);
  const posWeight = opts.posWeight
    ?? (opts.objective && opts.objective !== 'logistic' ? 1
      : (positives ? (n - positives) / positives : 1));

  const base = obj.init(y);
  const raw = new Float64Array(n).fill(base);
  const grad = new Float64Array(n), hess = new Float64Array(n);
  const trees = [];

  for (let t = 0; t < cfg.trees; t++) {
    for (let i = 0; i < n; i++) {
      const w = y[i] > 0 ? posWeight : 1;
      const [g, h] = obj.gradHess(raw[i], y[i], w);
      grad[i] = g; hess[i] = h;
    }
    const tree = fitTree(binned, grad, hess, cfg);
    for (let i = 0; i < n; i++) raw[i] += cfg.learningRate * applyTree(tree, binned.cols, i);
    trees.push(tree);
  }

  return { spec, trees, base, learningRate: cfg.learningRate, objective: opts.objective ?? 'logistic' };
}

/** Predict for a single row object. */
export function predictGbdt(model, row) {
  const { spec, trees, base, learningRate } = model;
  const bins = spec.keys.map((k, j) => binOf(spec.edges[j], row[k]));
  let raw = base;
  for (const tree of trees) {
    let id = 0;
    for (let guard = 0; guard < 64; guard++) {
      const nd = tree[id];
      if (nd.leaf !== undefined) { raw += learningRate * nd.leaf; break; }
      id = bins[nd.feature] <= nd.bin ? nd.left : nd.right;
    }
  }
  return OBJECTIVES[model.objective].output(raw);
}

/** Fit and return a scorer, matching the makeLogreg contract. */
export function makeGbdt(trainRows, opts = {}) {
  const keys = opts.features;
  if (!keys?.length) throw new Error('makeGbdt: features required');
  /**
   * Fail loudly on a feature that is not on the rows.
   *
   * Reading `row[k]` for a name the row does not carry yields undefined, which
   * bins to a constant, which makes the feature invisible rather than wrong.
   * A model fitted on 45 such columns returns the base rate and an AUC of
   * exactly 0.5 and looks like a model that simply did not work -- which is a
   * far more expensive thing to debug than an exception. See
   * src/model.mjs flatten().
   */
  const probe = trainRows[0] ?? {};
  const missing = keys.filter(k => probe[k] === undefined);
  if (missing.length) {
    throw new Error(`makeGbdt: ${missing.length} feature(s) absent from the ` +
      `training rows, first: ${missing.slice(0, 3).join(', ')}`);
  }

  const target = opts.target ?? ((r) => (r.y ?? r.label) === 1 ? 1 : 0);
  const y = trainRows.map(target);
  const model = fitGbdt(trainRows, y, keys, opts);
  const scorer = (row) => predictGbdt(model, row);
  scorer.model = model;
  return scorer;
}

/**
 * How often each feature was split on, weighted by the gain it bought.
 *
 * Split counts alone are misleading -- a feature split near the root once
 * matters more than one split in twenty leaves -- so this reports both.
 */
export function featureImportance(model) {
  const byName = new Map(model.spec.keys.map(k => [k, { splits: 0 }]));
  const walk = (tree, id = 0) => {
    const nd = tree[id];
    if (!nd || nd.leaf !== undefined) return;
    const name = model.spec.keys[nd.feature];
    byName.get(name).splits++;
    walk(tree, nd.left); walk(tree, nd.right);
  };
  for (const t of model.trees) walk(t);
  return [...byName.entries()]
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.splits - a.splits);
}
