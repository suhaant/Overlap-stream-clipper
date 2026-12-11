import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderClip } from '../src/render.mjs';
import { unusableReason } from '../src/probe.mjs';
import { ffmpegBin } from '../src/ffmpeg.mjs';

test('unusableReason: picture-free and sub-second files are refused, unanswerable probes are not', () => {
  assert.equal(unusableReason(null), null);
  assert.equal(unusableReason({ hasVideo: true, durationSec: 20 }), null);
  assert.equal(unusableReason({ hasVideo: false, durationSec: 0.106 }), 'no video stream');
  assert.equal(unusableReason({ hasVideo: true, durationSec: 0.4 }), 'only 0.40s long');
});

function source(dir) {
  const src = join(dir, 'src.mp4');
  execFileSync(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=3',
    '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', src]);
  return src;
}

test('renderClip rejects and deletes an output the probe says has no picture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-'));
  try {
    const out = join(dir, 'o.mp4');
    await assert.rejects(
      renderClip({ input: source(dir), startSec: 0, durationSec: 2, out, probe: async () => ({ hasVideo: false, durationSec: 0.1 }) }),
      /unusable clip \(no video stream\)/);
    assert.equal(existsSync(out), false, 'the husk must not be left for the queue');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('renderClip keeps a real render, and an inconclusive probe does not block it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-'));
  try {
    const src = source(dir);
    const a = await renderClip({ input: src, startSec: 0, durationSec: 2, out: join(dir, 'a.mp4') });
    assert.ok(existsSync(a.out));
    const b = await renderClip({ input: src, startSec: 0, durationSec: 2, out: join(dir, 'b.mp4'), probe: async () => null });
    assert.ok(existsSync(b.out));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
