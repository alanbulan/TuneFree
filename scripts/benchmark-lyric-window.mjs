import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, loadavg } from 'node:os';
import { chromium } from '@playwright/test';
import { preview } from 'vite';

const roots = { baseline: process.env.BENCH_BASELINE_ROOT, candidate: process.cwd() };
assert.ok(roots.baseline, 'BENCH_BASELINE_ROOT must point to a built baseline checkout');
const samples = Number(process.env.BENCH_SAMPLES ?? 7);
assert.ok(Number.isInteger(samples) && samples >= 5);
const output = process.env.BENCH_BROWSER_OUTPUT ?? join(tmpdir(), 'tunefree-lyric-window-benchmark.json');
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const servers = [], pages = {}, errors = [], measurements = [];
const artifactHashes = Object.fromEntries(Object.entries(roots).map(([side, root]) => {
  const assets = join(root, 'out/assets');
  return [side, Object.fromEntries(readdirSync(assets).filter(name => name.endsWith('.js')).sort()
    .map(name => [name, createHash('sha256').update(readFileSync(join(assets, name))).digest('hex')]))];
}));
try {
  for (const [side, root] of Object.entries(roots)) {
    const server = await preview({ configFile: false, root: resolve(root), logLevel: 'error',
      build: { outDir: 'out' }, preview: { host: '127.0.0.1', port: 0, strictPort: true } });
    servers.push(server);
    const port = server.httpServer.address().port;
    const baseURL = `http://127.0.0.1:${port}`;
    const page = await browser.newPage({ viewport: { width: 650, height: 420 }, deviceScaleFactor: 2 });
    page.on('pageerror', error => errors.push({ side, message: error.message }));
    await page.route('**/*', route => new URL(route.request().url()).origin === baseURL
      ? route.continue() : route.fulfill({ json: {} }));
    await page.addInitScript(() => {
      localStorage.setItem('tunefree_lyric_display_mode', 'karaoke');
      const callbacks = new Map(), handlers = new Map();
      let id = 0;
      window.__sendLyricFixture = (event, payload) => handlers.get(event)?.({ event, id: 1, payload });
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: event => handlers.delete(event) };
      window.__TAURI_INTERNALS__ = {
        transformCallback: callback => { callbacks.set(++id, callback); return id; },
        unregisterCallback: key => callbacks.delete(key),
        metadata: { currentWindow: { label: 'desktop-lyric' }, currentWebview: { label: 'desktop-lyric' } },
        invoke: async (command, args) => {
          if (command === 'plugin:event|listen') { handlers.set(args.event, callbacks.get(args.handler)); return 1; }
          if (command === 'get_runtime_info') return { os: 'macos', arch: 'arm64' };
          if (command === 'mark_desktop_lyric_ready') window.__fixtureReady = true;
          return null;
        },
      };
    });
    await page.goto(`${baseURL}/desktop-lyric/index.html`);
    await page.waitForFunction(() => window.__fixtureReady === true);
    const client = await page.context().newCDPSession(page);
    await client.send('Performance.enable');
    pages[side] = { page, client };
  }
  for (const count of [100, 300]) {
    const main = [], karaoke = [];
    for (let row = 0; row < count; row += 1) {
      const time = row * 3000;
      const words = [`甲${row}乙`, '歌词', '前半', '中心', '后半', '末尾'];
      main.push(`[${Math.floor(time / 60000)}:${String(time / 1000 % 60).padStart(2, '0')}]${words.join('')}`);
      karaoke.push(`[${time},3000]${words.map((word, index) => `(${time + index * 500},500,0)${word}`).join('')}`);
    }
    const lrc = `[tunefree:main]\n${main.join('\n')}\n[tunefree:karaoke]\n${karaoke.join('\n')}`;
    for (let sample = -2; sample < samples; sample += 1) {
      for (const side of ['baseline', 'candidate']) {
        const { page, client } = pages[side];
        await page.bringToFront();
        const metrics = async () => Object.fromEntries((await client.send('Performance.getMetrics')).metrics
          .map(item => [item.name, item.value]));
        const before = await metrics();
        const result = await page.evaluate(async ({ lrc, count, sample }) => {
          const trackKey = `qq:fixture-${count}-${sample}`;
          const firstWord = `甲0乙s${sample}`;
          const updatedLyrics = lrc.replaceAll('甲0乙', firstWord);
          const start = performance.now();
          const committed = new Promise((resolve, reject) => {
            const observer = new MutationObserver(() => {
              if (document.querySelector('.desktop-lyric-current-line .karaoke-word')?.textContent !== firstWord) return;
              observer.disconnect();
              clearTimeout(timeout);
              resolve(performance.now() - start);
            });
            const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('Lyric commit timed out')); }, 5000);
            observer.observe(document.body, { subtree: true, childList: true, characterData: true });
          });
          window.__sendLyricFixture('lyric-song', { trackKey, id: trackKey, source: 'qq',
            title: 'Local fixture', artist: 'Benchmark', lrc: updatedLyrics });
          window.__sendLyricFixture('lyric-tick', { trackKey, currentTime: 0, isPlaying: false,
            advancing: false, playbackRate: 1, lyricDisplayMode: 'karaoke', lyricOffsetSeconds: 0 });
          const commitMs = await committed;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const current = document.querySelector('.desktop-lyric-current-line');
          const words = [...current.querySelectorAll('.karaoke-word')].map(word => word.textContent);
          return { commitMs, elapsedMs: performance.now() - start, words };
        }, { lrc, count, sample });
        const after = await metrics();
        assert.deepEqual(result.words, [`甲0乙s${sample}`, '歌词', '前半', '中心', '后半', '末尾']);
        if (sample >= 0) measurements.push({ side, count, sample, ...result,
          scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
          taskMs: (after.TaskDuration - before.TaskDuration) * 1000 });
      }
    }
  }
  assert.deepEqual(errors, []);
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const summaries = [100, 300].flatMap(count => ['baseline', 'candidate'].map(side => {
    const rows = measurements.filter(row => row.count === count && row.side === side);
    return { count, side, samples: rows.length, ...Object.fromEntries(['commitMs', 'elapsedMs', 'scriptMs', 'taskMs']
      .map(key => [key, { median: median(rows.map(row => row[key])), min: Math.min(...rows.map(row => row[key])),
        max: Math.max(...rows.map(row => row[key])) }])) };
  }));
  writeFileSync(output, JSON.stringify({ date: new Date().toISOString(), browser: browser.version(), load: loadavg(),
    artifactHashes, summaries, measurements, errors,
    scope: 'Production desktop-lyric entry, fixture IPC receipt through parse and observed React DOM commit; elapsedMs also waits two animation frames. No native IPC, network, physical paint or whole-app latency claim.',
  }, null, 2) + '\n');
  console.log(JSON.stringify({ output, errors, summaries }, null, 2));
} finally {
  await browser.close();
  for (const server of servers) await new Promise(resolve => server.httpServer.close(resolve));
}
