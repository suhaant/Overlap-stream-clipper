import { existsSync, readFileSync, statfsSync } from 'node:fs';

/**
 * Per-channel settings that used to be hardcoded maps in watch.mjs.
 *
 * The file is optional and everything in it is validated, because a typo here
 * fails silently in the worst way: a `cropAnchorX` of 12 is clamped by the
 * renderer and crops the facecam out of every clip for that channel, and a
 * `maxBytes` of "1.5e9" (a string) makes `total > maxBytes` compare as NaN, so
 * the disk ceiling would never trigger. Bad values are refused, with the
 * channel and key named, rather than coerced.
 *
 * Shape: { "<login>": { "layout": { "cropAnchorX": 0.12 }, "maxBytes": 2e9 } }
 */
export const DEFAULT_CONFIG_PATH = 'data/channel-config.json';

const LAYOUT_KEYS = ['cropAnchorX', 'videoScale', 'videoOffsetY', 'blurSigma'];

/** Throws on the first invalid entry; returns a normalised, lower-cased map. */
export function validateChannelConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('channel config must be an object keyed by channel login');
  }
  const out = {};
  for (const [login, cfg] of Object.entries(raw)) {
    const at = `channel config "${login}"`;
    if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`${at}: expected an object`);
    }
    const entry = {};
    for (const key of Object.keys(cfg)) {
      if (key !== 'layout' && key !== 'maxBytes') throw new Error(`${at}: unknown key "${key}"`);
    }
    if (cfg.layout !== undefined) {
      const l = cfg.layout;
      if (l === null || typeof l !== 'object' || Array.isArray(l)) throw new Error(`${at}: layout must be an object`);
      for (const [k, v] of Object.entries(l)) {
        if (!LAYOUT_KEYS.includes(k)) throw new Error(`${at}: unknown layout key "${k}"`);
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at}: layout.${k} must be a finite number`);
      }
      if ('cropAnchorX' in l && (l.cropAnchorX < 0 || l.cropAnchorX > 1)) {
        throw new Error(`${at}: layout.cropAnchorX must be within 0..1`);
      }
      for (const k of ['videoScale', 'blurSigma']) {
        if (k in l && l[k] <= 0) throw new Error(`${at}: layout.${k} must be positive`);
      }
      entry.layout = { ...l };
    }
    if (cfg.maxBytes !== undefined) {
      if (typeof cfg.maxBytes !== 'number' || !Number.isFinite(cfg.maxBytes) || cfg.maxBytes <= 0) {
        throw new Error(`${at}: maxBytes must be a positive number`);
      }
      entry.maxBytes = cfg.maxBytes;
    }
    const key = login.toLowerCase();
    if (key in out) throw new Error(`${at}: duplicates another entry once lower-cased`);
    out[key] = entry;
  }
  return out;
}

/**
 * Load the file. A missing file is the normal case and yields `defaults`; a
 * present-but-broken one throws, since silently falling back would drop a
 * streamer's crop without anyone noticing until the clips are posted.
 * Entries in the file replace the defaults per channel, layout keys merged.
 */
export function loadChannelConfig(path = DEFAULT_CONFIG_PATH, { defaults = {}, readFn = readFileSync, existsFn = existsSync } = {}) {
  const merged = validateChannelConfig(defaults);
  if (!existsFn(path)) return merged;
  let raw;
  try { raw = JSON.parse(readFn(path, 'utf8')); }
  catch (e) { throw new Error(`${path}: ${e.message}`); }
  for (const [login, entry] of Object.entries(validateChannelConfig(raw))) {
    const base = merged[login] || {};
    merged[login] = { ...base, ...entry, ...(base.layout || entry.layout ? { layout: { ...base.layout, ...entry.layout } } : {}) };
  }
  return merged;
}

export const layoutFor = (config, ch) => config[String(ch).toLowerCase()]?.layout || {};

export function maxBytesFor(config, ch, fallback) {
  return config[String(ch).toLowerCase()]?.maxBytes ?? fallback;
}

/**
 * Compare the worst-case ring size of every channel against free disk.
 *
 * Each buffer is capped independently, so the real ceiling is the SUM, which no
 * single cap shows. `headroom` keeps room for clips, captions and the OS: a
 * budget that uses the last byte of the disk is a full disk. `statfsFn` is the
 * test seam; a failing statfs yields `ok: null` (unknown), never a guess.
 */
export function diskBudget(channels, config, { defaultMaxBytes, dir = '.', headroom = 0.8, statfsFn = statfsSync } = {}) {
  const needed = channels.reduce((n, ch) => n + maxBytesFor(config, ch, defaultMaxBytes), 0);
  let free = null;
  try {
    const s = statfsFn(dir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch { /* unknown */ }
  if (free === null || !Number.isFinite(free)) return { needed, free: null, ok: null };
  return { needed, free, ok: needed <= free * headroom };
}
