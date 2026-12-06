import { expect, test, type Locator } from '@playwright/test';
import { routePlayableAudio } from './playableAudio';

const lrc = '[0,10000](0,4000,0)前(4000,2000,0)长音(6000,4000,0)后';

async function paint(word: Locator) {
  return word.evaluate((element) => {
    const style = getComputedStyle(element, '::after');
    const right = Number(style.clipPath.match(/inset\(\S+\s+([\d.]+)%/)?.[1]);
    return { fill: 100 - right,
      target: Number((element as HTMLElement).style.getPropertyValue('--word-progress').replace('%', '')),
      base: getComputedStyle(element).color, accent: style.color };
  });
}

test('main lyrics paint the media position immediately after forward and backward seeks', async ({ page }) => {
  await page.addInitScript((lrc) => {
    localStorage.setItem('tunefree_lyric_display_mode', 'karaoke');
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    localStorage.setItem('tunefree_current_song', JSON.stringify({
      id: 'sync', source: 'qq', name: '同步回归', artist: '测试', album: '', lrc,
      durationSeconds: 120, pic: 'https://example.test/cover.png',
    }));
  }, lrc);
  await routePlayableAudio(page, '**/sync.wav');
  await page.route('http://127.0.0.1:3002/**', (route) => route.fulfill({ json:
    new URL(route.request().url()).pathname === '/api/url'
      ? { url: 'https://example.test/sync.wav' } : {} }));
  await page.route('https://example.test/cover.png', (route) => route.fulfill({ status: 404 }));
  await page.goto('/');
  await page.getByRole('button', { name: '打开全屏播放器', exact: true }).click();
  const panel = page.locator('.full-player-panel');
  await panel.getByRole('button', { name: '播放或暂停' }).click();
  const slider = panel.getByRole('slider', { name: '播放进度' });
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveAttribute('max', '120');
  const word = panel.locator('.lyric-line.active .karaoke-word').nth(1);
  const bounds = (await slider.boundingBox())!;
  for (const time of [5, 4.5, 5.5]) {
    await page.mouse.click(bounds.x + bounds.width * time / 120, bounds.y + bounds.height / 2);
    // Wait only for the media clock's next sample, not the CSS animation to catch up.
    await expect(word).toHaveClass(/active/);
    await page.waitForTimeout(50);
    const state = await paint(word);
    expect(state.target).toBeGreaterThan(10);
    expect(state.target).toBeLessThan(95);
    expect(Math.abs(state.fill - state.target), 'paint must follow the sampled word progress').toBeLessThan(2);
  }
  // Continue playing through the word; filling is clock-driven on every frame.
  for (let sample = 0; sample < 4; sample++) {
    await page.waitForTimeout(50);
    const state = await paint(word);
    expect(Math.abs(state.fill - state.target)).toBeLessThan(2);
  }
  expect(await page.pageErrors()).toEqual([]);
});

test('desktop lyrics keep the unelapsed part of a sustained word unhighlighted', async ({ page }) => {
  await page.addInitScript(() => {
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, (event: unknown) => void>();
    let nextId = 0;
    Object.defineProperty(window, '__sendLyricSync', { value: (event: string, payload: unknown) =>
      listeners.get(event)?.({ event, payload, id: 1 }) });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener() {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++nextId, callback); return nextId; },
      unregisterCallback() {},
      metadata: { currentWindow: { label: 'desktop-lyric' }, currentWebview: { label: 'desktop-lyric' } },
      invoke: async (command: string, args: { event: string; handler: number }) => {
        if (command === 'plugin:event|listen') listeners.set(args.event, callbacks.get(args.handler)!);
        return 1;
      },
    } });
  });
  await page.goto('/desktop-lyric/index.html');
  await page.getByRole('region', { name: '桌面歌词控制区域', exact: true }).waitFor();
  await page.evaluate((lrc) => {
    const send = (window as unknown as { __sendLyricSync: (event: string, payload: unknown) => void }).__sendLyricSync;
    send('lyric-song', { trackKey: 'qq:sync', id: 'sync', source: 'qq', title: '同步回归', artist: '测试', lrc });
    send('lyric-tick', { trackKey: 'qq:sync', currentTime: 5, isPlaying: false, advancing: false,
      lyricDisplayMode: 'karaoke', lyricOffsetSeconds: 0 });
  }, lrc);
  const words = page.locator('.desktop-lyric-current-line .karaoke-word');
  await expect(words.nth(1)).toHaveClass(/active/);
  const state = await paint(words.nth(1));
  expect(state.target).toBe(50);
  expect(state.fill).toBe(50);
  expect(state.base, 'the base must not paint the whole word before its duration elapses').not.toBe(state.accent);
  expect(state.base).toBe(await words.nth(2).evaluate((element) => getComputedStyle(element).color));
  expect(state.accent).toBe(await words.nth(0).evaluate((element) => getComputedStyle(element).color));
  expect(await page.pageErrors()).toEqual([]);
});
