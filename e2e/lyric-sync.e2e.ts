import { expect, test } from '@playwright/test';
import { routePlayableAudio } from './playableAudio';

// Native audio/frame alignment is checked separately on macOS. This checks the
// user's seek gestures and lyric clock without changing source timestamps.
test('dragging forward and backward selects the lyric at the actual media time', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('tunefree_lyric_display_mode', 'karaoke');
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    localStorage.setItem('tunefree_current_song', JSON.stringify({
      id: 'sync', source: 'qq', name: '同步回归', artist: '测试', album: '',
      lrc: '[00:00.00]开头\n[00:20.00]第一段\n[00:40.00]第二段\n[01:00.00]第三段\n[01:40.00]结尾',
      durationSeconds: 120, pic: 'https://example.test/cover.png',
    }));
  });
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
  const bounds = (await slider.boundingBox())!;
  for (const [seconds, text] of [[70, '第三段'], [30, '第一段'], [50, '第二段']] as const) {
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * seconds / 120, bounds.y + bounds.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(seconds - 2);
    await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(seconds + 2);
    await expect(panel.locator('.lyric-line.active')).toHaveText(text);
  }
  await panel.getByRole('button', { name: '播放或暂停' }).click();
  await page.waitForTimeout(300);
  const paused = Number(await slider.inputValue());
  await page.waitForTimeout(300);
  expect(Number(await slider.inputValue())).toBeCloseTo(paused, 1);
  await panel.getByRole('button', { name: '播放或暂停' }).click();
  await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(paused + 0.3);
  expect(await page.pageErrors()).toEqual([]);
});
