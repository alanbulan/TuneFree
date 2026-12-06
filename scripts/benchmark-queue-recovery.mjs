import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, loadavg } from 'node:os';
import { chromium } from '@playwright/test';
import { preview } from 'vite';
import { routePlayableAudio } from '../e2e/playableAudio.ts';

const roots = { baseline: process.env.BENCH_BASELINE_ROOT, candidate: process.cwd() };
assert.ok(roots.baseline, 'Provide a built baseline with BENCH_BASELINE_ROOT');
const samples = Number(process.env.BENCH_SAMPLES ?? 7);
assert.ok(Number.isInteger(samples) && samples >= 5);
const output = process.env.BENCH_BROWSER_OUTPUT ?? join(tmpdir(), 'tunefree-queue-recovery-browser.json');
const browser = await chromium.launch();
const servers = [], urls = {}, measurements = [], errors = [];
const hashes = Object.fromEntries(Object.entries(roots).map(([side, root]) => [side,
  Object.fromEntries(readdirSync(join(root, 'out/assets')).filter(name => name.endsWith('.js')).sort()
    .map(name => [name, createHash('sha256').update(readFileSync(join(root, 'out/assets', name))).digest('hex')]))]));

try {
  for (const [side, root] of Object.entries(roots)) {
    const server = await preview({ configFile: false, root: resolve(root), logLevel: 'error',
      build: { outDir: 'out' }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
    servers.push(server);
    urls[side] = `http://127.0.0.1:${server.httpServer.address().port}`;
  }
  for (let sample = -1; sample < samples; sample++) for (const side of ['baseline', 'candidate']) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
    page.on('pageerror', error => errors.push({ side, sample, message: error.message }));
    const baseURL = urls[side];
    await page.route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
    await routePlayableAudio(page, 'https://queue-fixture.test/**');
    await page.addInitScript(() => {
      const queue = Array.from({ length: 5000 }, (_, index) => ({
        source: index === 0 ? 'kugou' : 'migu', id: String(index), name: `Fixture ${index}`,
        artist: 'Fixture', album: '', durationSeconds: 120,
      }));
      localStorage.setItem('tunefree_queue', JSON.stringify(queue));
      localStorage.setItem('tunefree_current_song', JSON.stringify(queue[0]));
      localStorage.setItem('tunefree_play_mode', JSON.stringify('shuffle'));
      localStorage.setItem('tunefree_quality', JSON.stringify('128k'));
      Math.random = () => 0.999999;
      window.__queueTiming = {};
      document.addEventListener('click', event => {
        if (event.target.closest?.('.mini-player button[aria-label="播放或暂停"]')) {
          window.__queueTiming.started = performance.now();
        }
      }, true);
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        this.addEventListener('playing', () => {
          window.__queueTiming.playing = performance.now();
          window.__queueTiming.url = this.currentSrc;
        }, { once: true });
        return play.apply(this, args);
      };
    });
    await page.goto(baseURL);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '音源', exact: true }).click();
    const script = `/**\n * @name Queue recovery fixture\n */
lx.on(lx.EVENT_NAMES.request, ({source, action}) => {
  if (action !== 'musicUrl') return '';
  return source === 'kg' ? '' : 'https://queue-fixture.test/playable.wav';
});
lx.send(lx.EVENT_NAMES.inited, { sources: {
  kg: { name: 'Fixture KG', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] },
  mg: { name: 'Fixture MG', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }
} });`;
    await page.locator('.sources-file-input').setInputFiles({ name: 'queue.js', mimeType: 'application/javascript', buffer: Buffer.from(script) });
    await page.getByText('已导入 1 个音源').waitFor();
    await page.locator('.mini-player').getByRole('button', { name: '播放或暂停' }).click();
    try { await page.waitForFunction(() => window.__queueTiming.playing > window.__queueTiming.started); }
    catch (error) {
      console.error({ side, sample, timing: await page.evaluate(() => window.__queueTiming),
        player: await page.locator('.mini-player').innerText(), errors });
      throw error;
    }
    const timing = await page.evaluate(() => window.__queueTiming);
    assert.equal(await page.locator('.mini-player .transport-title').innerText(), 'Fixture 1');
    assert.ok(timing.url.startsWith('https://queue-fixture.test/'));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tunefree_play_mode'))), 'shuffle');
    if (sample >= 0) measurements.push({ side, sample, ms: timing.playing - timing.started });
    await page.close();
  }
  assert.deepEqual(errors, []);
  const summaries = Object.fromEntries(['baseline', 'candidate'].map(side => {
    const values = measurements.filter(item => item.side === side).map(item => item.ms).sort((a, b) => a - b);
    return [side, { medianMs: values[Math.floor(values.length / 2)], minMs: values[0], maxMs: values.at(-1) }];
  }));
  const report = { date: new Date().toISOString(), roots, hashes, samples, load: loadavg(), measurements, summaries, errors,
    scope: 'Click to real HTMLAudioElement playing event through the production player, source sandbox, failed URL resolution, shuffle recovery and routed PCM audio. 5000 songs; drawn order fixed for reproducibility.',
    limitations: 'Local generated silent PCM, routed provider responses and Chromium; excludes real provider latency, native WebKit and audible hardware output. Includes cold recovery-order creation, rendering and media startup; do not attribute all elapsed time to queue traversal.' };
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ output, summaries, errors }, null, 2));
} finally {
  await browser.close();
  for (const server of servers) await new Promise(resolve => server.httpServer.close(resolve));
}
