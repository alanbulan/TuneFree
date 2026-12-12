import { expect, test } from '@playwright/test';

test('desktop lyric reports rejected hide, keeps ticking and stops only after confirmation', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    const events = { snapshots: 0, ticks: 0 };
    let visible = false;
    let rejectNextClose = true;
    Object.defineProperty(window, '__lyricEvents', { value: events });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      transformCallback: () => 1, unregisterCallback: () => {},
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      invoke: async (command: string, args?: { event?: string }) => {
        if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
        if (command === 'scan_download_dir' || command === 'list_platform_accounts') return [];
        if (command === 'show_desktop_lyric_window') visible = true;
        if (command === 'hide_desktop_lyric_window' && visible) {
          if (rejectNextClose) {
            rejectNextClose = false;
            throw new Error('桌面歌词窗口仍然可见');
          }
          visible = false;
        }
        if (command === 'plugin:event|emit_to') {
          if (args?.event === 'lyric-song') events.snapshots++;
          if (args?.event === 'lyric-tick') events.ticks++;
        }
        return command.startsWith('plugin:event|') ? 1 : null;
      },
    } });
  });
  await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { playlists: [], songs: [] } }));
  await page.goto('/library');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const events = () => page.evaluate(() => (window as unknown as { __lyricEvents: { snapshots: number; ticks: number } }).__lyricEvents);
  await button('打开桌面歌词').click();
  await button('锁定桌面歌词').click();
  await button('关闭桌面歌词').click();
  await expect(page.getByText('桌面歌词未能关闭：桌面歌词窗口仍然可见')).toBeVisible();
  await expect(button('关闭桌面歌词')).toBeVisible();
  await expect(page.getByText('桌面歌词已关闭')).toHaveCount(0);
  const rejected = await events();
  expect(rejected.snapshots).toBe(1);
  await expect.poll(async () => (await events()).ticks).toBeGreaterThan(rejected.ticks);
  await button('关闭桌面歌词').click();
  await expect(page.getByText('桌面歌词已关闭')).toBeVisible();
  await expect(button('打开桌面歌词')).toBeVisible();
  const closed = await events();
  await page.waitForTimeout(1100);
  expect(await events()).toEqual(closed);
  await button('打开桌面歌词').click();
  await expect(button('锁定桌面歌词')).toBeVisible();
  expect((await events()).snapshots).toBe(2);
  expect(await page.pageErrors()).toEqual([]);
});

test('desktop lyric production entry loads its shared chunks and controls', async ({ page }) => {
  await page.goto('/desktop-lyric/index.html');
  const lyrics = page.getByRole('region', { name: '桌面歌词控制区域', exact: true });
  await expect(lyrics).toBeVisible();
  await lyrics.focus();
  await expect(page.getByRole('button', { name: '播放', exact: true })).toBeVisible();
  await expect(lyrics).toHaveCSS('box-shadow', 'none');
  await expect(lyrics).toHaveCSS('outline-style', 'none');
  expect(await page.pageErrors(), 'Desktop lyric entry must not throw uncaught errors').toEqual([]);
});

test('lyric resize frame appears during interaction and disappears after leaving or locking', async ({ page }) => {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/desktop-lyric/index.html');
  const lyrics = page.getByRole('region', { name: '桌面歌词控制区域', exact: true });
  const frameOpacity = () => lyrics.evaluate(element => getComputedStyle(element, '::before').opacity);
  await page.mouse.move(-20, -20);
  await expect.poll(frameOpacity).toBe('0');
  await expect(page.getByText('TuneFree Desktop', { exact: true })).toHaveCSS('font-size', '32px');
  await lyrics.hover();
  await expect.poll(frameOpacity).toBe('1');
  expect(await lyrics.evaluate(element => getComputedStyle(element, '::before').borderColor)).toBe('rgba(244, 244, 245, 0.65)');
  await expect(page.locator('.desktop-lyric-resize-s')).toHaveCSS('height', '16px');
  await page.getByRole('button', { name: '字号放大', exact: true }).click();
  await expect(page.getByText('TuneFree Desktop', { exact: true })).toHaveCSS('font-size', '34px');
  // A focused toolbar button must not pin the frame after the pointer exits the window.
  await page.mouse.move(-20, -20);
  await expect.poll(frameOpacity).toBe('0');
  await expect(page.getByRole('button', { name: '字号放大', exact: true })).toBeHidden();
  await lyrics.hover();
  await page.getByRole('button', { name: '锁定歌词（锁定后鼠标可直接穿透）', exact: true }).click();
  await expect.poll(frameOpacity).toBe('0');
  await expect(page.locator('.desktop-lyric-resize-handle')).toHaveCount(0);
  expect(await page.pageErrors()).toEqual([]);
});
