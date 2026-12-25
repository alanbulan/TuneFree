import { expect, test } from '@playwright/test';

const platforms = process.env.TUNEFREE_E2E_ANDROID === '1' ? ['android'] as const : ['windows', 'macos'] as const;
const userAgents = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  macos: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  android: 'Mozilla/5.0 (Linux; Android 12; wv)',
};

for (const platform of platforms) {
  test.describe(`${platform} window chrome`, () => {
    test.use({ userAgent: userAgents[platform], hasTouch: platform === 'android', isMobile: platform === 'android' });

    test('keeps platform layout aligned through resizing and sidebar toggles', async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('tunefree_desktop_show_pet', 'false');
        localStorage.setItem('tunefree_theme_mode', 'light');
        localStorage.setItem('tunefree_current_song', JSON.stringify({
          id: 'layout', source: 'local', name: '布局测试', artist: 'TuneFree', album: '',
          lrc: '[00:00.00]底栏歌词居中',
        }));
        Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
        Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
          transformCallback: () => 1, unregisterCallback: () => {},
          metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
          invoke: async (command: string) => {
            if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
            if (command === 'get_llm_config') return { localRecommendationEnabled: false };
            if (command === 'scan_download_dir' || command === 'list_platform_accounts') return [];
            if (command.startsWith('plugin:event|')) return 1;
            return null;
          },
        } });
      });
      await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { hosts: [], playlists: [], songs: [] } }));
      await page.goto('/library');
      const sidebar = page.locator('.sidebar');
      const titlebar = page.locator('.window-bar');
      const player = page.locator('.mini-player');
      const lyric = player.locator('.transport-mini-lyric-text');
      await expect(lyric).toHaveText('底栏歌词居中');

      for (const viewport of [
        { width: 1200, height: 800 }, { width: 1728, height: 1084 },
        { width: 1100, height: 720 }, { width: 1101, height: 720 },
        ...(platform === 'android' ? [{ width: 1280, height: 720 }, { width: 800, height: 600 }] : []),
      ]) {
        await page.setViewportSize(viewport);
        for (const collapsed of [false, true]) {
          if (collapsed) await page.getByRole('button', { name: '收起侧边菜单', exact: true }).click();
          await expect(sidebar).toBeVisible();
          await expect(player).toHaveJSProperty('offsetHeight', 96);
          for (const control of [titlebar.locator('.command-search input'), lyric, player.locator('.control-button.primary')]) {
            const offset = await control.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return box.x + box.width / 2 - window.innerWidth / 2;
            });
            expect(Math.abs(offset), control.toString()).toBeLessThanOrEqual(0.5);
          }
          expect(await sidebar.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);

          if (platform !== 'macos') {
            await expect(titlebar.locator('.sidebar-toggle')).toBeVisible();
            await expect(sidebar.locator('.sidebar-topline')).toHaveCount(0);
            await expect(titlebar.locator('.sidebar-brand')).toBeVisible({ visible: !collapsed });
            expect((await titlebar.locator('.window-bar-leading').boundingBox())!.width).toBe((await sidebar.boundingBox())!.width);
            expect((await sidebar.locator('.sidebar-navigation').boundingBox())!.y).toBe(60);
          }

          if (platform === 'android') {
            await expect(titlebar.locator('.window-controls, .win-btn, [data-tauri-drag-region]')).toHaveCount(0);
            await expect(titlebar.locator('.window-bar-trailing button')).toHaveCount(1);
            await expect(titlebar.locator('.theme-toggle-btn')).toBeVisible();
            await expect(sidebar.getByRole('button', { name: '账号', exact: true })).toHaveCount(0);
            await expect(player.locator('.lyric-toggle-btn')).toHaveCount(0);
          } else if (platform === 'windows') {
            const layout = await titlebar.evaluate((node) => {
              const bar = node.getBoundingClientRect();
              const controls = [...node.querySelectorAll('.sidebar-toggle, .command-search, .theme-toggle-btn, .win-btn')];
              return {
                aligned: controls.every((control) => {
                  const box = control.getBoundingClientRect();
                  return Math.abs(box.top + box.height / 2 - (bar.top + bar.height / 2)) < 0.5
                    && box.left >= bar.left && box.right <= bar.right;
                }),
                buttons: [...node.querySelectorAll('.theme-toggle-btn, .win-btn')].map((button) => {
                  const box = button.getBoundingClientRect();
                  return { width: box.width, height: box.height };
                }),
              };
            });
            expect(layout.aligned).toBe(true);
            expect(layout.buttons).toEqual(Array.from({ length: 4 }, () => ({ width: 46, height: 44 })));
          } else {
            await expect(titlebar).toHaveClass(/is-macos/);
            await expect(titlebar.locator('.sidebar-topline, .win-btn')).toHaveCount(0);
            await expect(sidebar.locator('.sidebar-toggle')).toBeVisible();
            expect((await sidebar.locator('.sidebar-navigation').boundingBox())!.y)
              .toBe(viewport.height <= 780 ? (collapsed ? 108 : 106) : (collapsed ? 120 : 118));
            await expect(titlebar.locator('.theme-toggle-btn')).toHaveJSProperty('offsetHeight', 30);
          }
        }
        await page.getByRole('button', { name: '展开侧边菜单', exact: true }).click();
      }

      await page.getByRole('button', { name: /当前主题/ }).click();
      await expect(page.getByRole('button', { name: /当前主题：深色/ })).toBeVisible();
      if (platform === 'android') {
        await page.setViewportSize({ width: 390, height: 800 });
        await page.reload();
        await titlebar.getByRole('button', { name: '展开侧边菜单' }).tap();
        await expect(sidebar.locator('.sidebar-section-title').first()).toBeVisible();
        await sidebar.getByRole('button', { name: '搜索', exact: true }).tap();
        await expect(titlebar.getByRole('button', { name: '展开侧边菜单' })).toBeVisible();
      } else {
        await sidebar.getByRole('button', { name: '搜索', exact: true }).click();
        await expect(page.getByRole('button', { name: '收起侧边菜单', exact: true })).toBeVisible();
      }
      await expect(titlebar.locator('.command-search')).toHaveCount(0);
      expect(await page.pageErrors()).toEqual([]);
    });
  });
}
