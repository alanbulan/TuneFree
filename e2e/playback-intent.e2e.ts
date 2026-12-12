import { expect, test } from '@playwright/test';
import { routePlayableAudio } from './playableAudio';

for (const surface of ['控制条', '全屏播放器']) {
  test(`${surface}在等待地址时暂停，迟到的结果不会起播，再次点击才恢复`, async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(() => {
      localStorage.setItem('tunefree_current_song', JSON.stringify({
        source: 'qq', id: 'slow', name: '等待播放', artist: '本地夹具', album: '', durationSeconds: 120,
      }));
      localStorage.setItem('tunefree_desktop_show_pet', 'false');
    });
    const media: string[] = [];
    let count = 0;
    let deliver!: () => void;
    const pending = new Promise<void>((resolve) => { deliver = resolve; });
    page.on('request', (request) => {
      if (request.url().startsWith('https://intent.test/')) media.push(request.url());
    });
    await routePlayableAudio(page, 'https://intent.test/**');
    await page.route('http://127.0.0.1:3002/**', async (route) => {
      if (new URL(route.request().url()).pathname !== '/api/url') return route.fulfill({ json: {} });
      const attempt = ++count;
      if (attempt === 1) await pending;
      await route.fulfill({ json: { url: `https://intent.test/${attempt}.wav` } });
    });
    await page.goto('/');
    const mini = page.locator('.mini-player');
    const full = surface === '全屏播放器';
    if (full) await mini.getByRole('button', { name: '打开全屏播放器' }).click();
    const player = full ? page.locator('.full-player-panel') : mini;
    const button = player.getByRole('button', { name: '播放或暂停' });
    try {
      await button.click();
      await expect.poll(() => count).toBe(1);
      await expect(button).toHaveText('…');
      await button.click();
      await expect(button).not.toHaveText('…');
    } finally {
      deliver();
    }
    await expect(mini.locator('.transport-cover')).not.toHaveClass(/is-rotating/);
    expect(count).toBe(1);
    expect(media).toEqual([]);
    await button.click();
    await expect(mini.locator('.transport-cover')).toHaveClass(/is-rotating/);
    const slider = player.getByRole('slider', { name: '播放进度' });
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(0);
    expect(new Set(media)).toEqual(new Set(['https://intent.test/2.wav']));
    expect(count).toBe(2);
    await button.click();
    await expect(mini.locator('.transport-cover')).not.toHaveClass(/is-rotating/);
    expect(await page.pageErrors()).toEqual([]);
  });
}
