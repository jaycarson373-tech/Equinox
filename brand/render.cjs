// Renders the launch kit from the HTML in brand/ with Playwright (Chromium) and ffmpeg:
//   node brand/render.cjs            -> equinox-trailer.mp4 (22 s, 1280x720, H.264), x-banner.png, x-avatar.png, og.png
// The trailer is drawn frame by frame (window.render(ms)) at 30 fps, so the timing is exact.
// Figures come from brand/snapshot.json: live public data at capture time, never invented.
const { chromium } = require('playwright');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dir = __dirname;
const snap = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'));
const FPS = 30, MS = 22000;

(async () => {
  const browser = await chromium.launch();
  const still = async (file, w, h, out) => {
    const page = await (await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })).newPage();
    await page.addInitScript((s) => { window.SNAP = s; }, snap);
    await page.goto('file://' + path.join(dir, file), { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(dir, out) });
    await page.close();
  };
  await still('banner.html', 1500, 500, 'x-banner.png');
  await still('avatar.html', 400, 400, 'x-avatar.png');
  await still('og.html', 1200, 630, 'og.png');
  fs.copyFileSync(path.join(dir, 'og.png'), path.join(dir, '..', 'public', 'og.png'));

  const frames = fs.mkdtempSync(path.join(os.tmpdir(), 'eqx-frames-'));
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })).newPage();
  await page.addInitScript((s) => { window.SNAP = s; }, snap);
  await page.goto('file://' + path.join(dir, 'trailer.html'), { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  const n = Math.round((MS / 1000) * FPS);
  for (let i = 0; i < n; i++) {
    await page.evaluate((t) => window.render(t), (i * 1000) / FPS);
    await page.screenshot({ path: path.join(frames, `f${String(i).padStart(4, '0')}.png`) });
  }
  await browser.close();
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frames, 'f%04d.png'),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart',
    path.join(dir, 'equinox-trailer.mp4')]);
  fs.rmSync(frames, { recursive: true, force: true });
  console.log(`rendered ${n} frames`);
})();
