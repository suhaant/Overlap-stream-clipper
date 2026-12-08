#!/usr/bin/env node
/**
 * Review the pending queue in one page instead of 46 terminal round trips.
 *
 *   npm run review            serve on 8712, pending only
 *   npm run review -- --all   every state, so you can see what you already did
 *
 * The terminal reviewer in tools/queue.mjs stays the thing a script drives.
 * This is for a human with 46 clips and twenty minutes: the clip, the chat
 * line that fired it, and two buttons, with no typing between them.
 *
 * Verdicts go through the same approve/reject in src/queue.mjs that the CLI
 * uses, so the queue file has one writer's worth of semantics either way.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { approve, list, reject } from '../src/queue.mjs';
import { MIN_CLIP_SECONDS, probeVideo } from '../src/post.mjs';

const args = process.argv.slice(2);
const all = args.includes('--all');
const port = Number(process.env.REVIEW_PORT ?? 8712);

const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function rows() {
  const rs = list(all ? {} : { state: 'pending' })
    .filter((r) => r.clipPath && existsSync(r.clipPath))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  // A card with a black box and no explanation wastes the reviewer's time
  // twice: once clicking play, once wondering whether the page is broken.
  const seen = await Promise.all(rs.map((r) => probeVideo(r.clipPath)));
  return rs.map((r, i) => ({
    ...r,
    broken: seen[i] && (!seen[i].hasVideo || seen[i].durationSec < MIN_CLIP_SECONDS)
      ? (seen[i].hasVideo ? `only ${seen[i].durationSec.toFixed(2)}s` : 'no video stream')
      : null,
  }));
}

function card(r) {
  const chat = (r.chatLines ?? []).map((l) => `<span>${esc(l)}</span>`).join('');
  const player = r.broken
    ? `<div class="broken"><b>unplayable</b><span>${esc(r.broken)}</span><span>the render failed; drop it or re-render</span></div>`
    : `<video preload="none" controls playsinline src="/clip/${encodeURIComponent(r.id)}"></video>`;
  return `<article class="card${r.broken ? ' isbroken' : ''}" data-id="${esc(r.id)}" data-state="${esc(r.state)}">
  ${player}
  <div class="meta">
    <div class="top"><b>${esc(r.channel)}</b><span class="kind ${esc(r.kind)}">${esc(r.kind)}</span>
      <span class="score">${Math.round((r.score ?? 0))}</span><span class="when">${esc(ago(r.at))}</span></div>
    <div class="hook">${esc(r.hook)}</div>
    <div class="chat">${chat}</div>
    <div class="acts">
      <button class="ok" data-v="approve"${r.broken ? ' disabled title="there is no video in this file"' : ''}>Keep</button>
      <button class="no" data-v="reject">Drop</button>
      <span class="verdict">${r.state !== 'pending' ? esc(r.state) : ''}</span>
    </div>
  </div>
</article>`;
}

async function page() {
  const rs = await rows();
  const broken = rs.filter((r) => r.broken).length;
  return `<!doctype html><meta charset="utf-8"><title>hypecut review</title>
<style>
:root{color-scheme:dark}
body{margin:0;padding:24px;background:#0f1115;color:#e7e9ee;font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}
h1{font-size:16px;font-weight:600;margin:0 0 4px}
.sub{color:#8b93a3;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:18px}
.card{background:#171a21;border:1px solid #242938;border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.card.done{opacity:.35}
video{width:100%;aspect-ratio:9/16;background:#000;display:block}
.meta{padding:10px 12px 12px}
.top{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.kind{font-size:11px;padding:1px 7px;border-radius:99px;background:#2a3040;color:#aab3c5}
.kind.funny{background:#2b3a22;color:#bfe39a}.kind.shock{background:#3a2b22;color:#e8bb94}
.kind.unclear{background:#2a2a33;color:#9aa0b0}.kind.hype{background:#23303a;color:#9ad0e3}
.score{margin-left:auto;font-variant-numeric:tabular-nums;color:#e7e9ee;font-weight:600}
.when{color:#6f7788;font-size:12px}
.hook{color:#c6ccd8;margin-bottom:8px}
.chat{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:10px}
.chat span{font-size:11px;background:#1f2430;border-radius:4px;padding:2px 6px;color:#9aa3b4}
.acts{display:flex;gap:8px;align-items:center}
button{flex:1;padding:7px;border-radius:6px;cursor:pointer;font:inherit;font-weight:600}
.ok{background:#1d3324;border:1px solid #2f5438;color:#9fe0ad}
.no{background:#33201f;border:1px solid #58302e;color:#e8a49e}
button:hover:not(:disabled){filter:brightness(1.25)}
button:disabled{opacity:.35;cursor:not-allowed}
.broken{aspect-ratio:9/16;background:#140f10;border-bottom:1px solid #3a2326;display:flex;flex-direction:column;
  align-items:center;justify-content:center;gap:6px;text-align:center;padding:0 16px;color:#c98b86;font-size:12px}
.broken b{font-size:13px;color:#e8a49e}
.broken span{color:#7d6a6c}
.verdict{font-size:12px;color:#8b93a3;min-width:58px;text-align:right}
</style>
<h1>hypecut review</h1>
<div class="sub"><span id="left">${rs.length}</span> clip(s)${all ? '' : ' pending'} &mdash; play it, then Keep or Drop. Verdicts save as you click.${
    broken ? ` <b>${broken}</b> rendered with no video stream and can only be dropped.` : ''}</div>
<div class="grid">${rs.map(card).join('')}</div>
<script>
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-v]'); if (!b) return;
  const card = b.closest('.card'); const id = card.dataset.id;
  b.disabled = true;
  const res = await fetch('/verdict', { method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({ id, verdict: b.dataset.v }) });
  if (!res.ok) { b.disabled = false; card.querySelector('.verdict').textContent = 'failed'; return; }
  const { state } = await res.json();
  card.classList.add('done');
  card.querySelector('video').pause();
  card.querySelector('.verdict').textContent = state;
  const left = document.getElementById('left');
  left.textContent = Math.max(0, Number(left.textContent) - 1);
});
</script>`;
}

createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);

  if (req.method === 'GET' && url.pathname === '/') {
    page().then((html) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    }, (e) => { res.writeHead(500); res.end(String(e.message)); });
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/clip/')) {
    const id = decodeURIComponent(url.pathname.slice('/clip/'.length));
    const row = list({}).find((r) => r.id === id);
    if (!row?.clipPath || !existsSync(row.clipPath)) { res.writeHead(404); return res.end('no clip'); }
    const { size } = statSync(row.clipPath);
    // Safari will not play a video it cannot seek, and it cannot seek without
    // range replies, so this is required rather than an optimisation.
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range) {
      const start = Number(range[1] || 0);
      const end = range[2] ? Number(range[2]) : size - 1;
      res.writeHead(206, {
        'content-type': 'video/mp4', 'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1,
      });
      return createReadStream(row.clipPath, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': size });
    return createReadStream(row.clipPath).pipe(res);
  }

  if (req.method === 'POST' && url.pathname === '/verdict') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { id, verdict } = JSON.parse(body);
        const fn = verdict === 'approve' ? approve : verdict === 'reject' ? reject : null;
        if (!fn) throw new Error(`unknown verdict ${verdict}`);
        const row = fn(id, 'reviewed in the browser');
        console.log(`${row.state} ${id}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ state: row.state }));
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  res.writeHead(404); res.end('not found');
}).listen(port, '127.0.0.1', async () => {
  const rs = await rows();
  const broken = rs.filter((r) => r.broken).length;
  console.log(`review ${rs.length} clip(s)${broken ? ` (${broken} unplayable)` : ''} at http://localhost:${port}`);
});
