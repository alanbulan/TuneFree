import { expect, test } from '@playwright/test';

for (const platform of ['windows', 'macos'] as const) {
  test.describe(`${platform} window chrome`, () => {
    test.use({ userAgent: platform === 'windows'
      ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });

    test('keeps platform layout aligned through resizing and sidebar toggles', async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('tunefree_desktop_show_pet', 'false');
        localStorage.setItem('tunefree_theme_mode', 'light');
        Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
        Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
          transformCallback: () => 1, unregisterCallback: () => {},
          metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
          invoke: async (command: string) => {
            if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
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

      for (const viewport of [{ width: 1200, height: 800 }, { width: 1100, height: 720 }, { width: 1101, height: 720 }]) {
        await page.setViewportSize(viewport);
        for (const collapsed of [false, true]) {
          if (collapsed) await page.getByRole('button', { name: '收起侧边菜单', exact: true }).click();
          await expect(sidebar).toBeVisible();
          await expect(page.locator('.mini-player')).toHaveJSProperty('offsetHeight', 96);
          expect(await sidebar.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);

          if (platform === 'windows') {
            await expect(titlebar.locator('.sidebar-toggle')).toBeVisible();
            await expect(sidebar.locator('.sidebar-topline')).toHaveCount(0);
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
                leadingRight: node.querySelector('.window-bar-leading')!.getBoundingClientRect().right,
              };
            });
            expect(layout.aligned).toBe(true);
            expect(layout.buttons).toEqual(Array.from({ length: 4 }, () => ({ width: 46, height: 44 })));
            expect(layout.leadingRight).toBe((await sidebar.boundingBox())!.width);
            expect((await sidebar.locator('.sidebar-navigation').boundingBox())!.y).toBe(60);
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
      await sidebar.getByRole('button', { name: '搜索', exact: true }).click();
      await expect(titlebar.locator('.command-search')).toHaveCount(0);
      await expect(page.getByRole('button', { name: '收起侧边菜单', exact: true })).toBeVisible();
      expect(await page.pageErrors()).toEqual([]);
    });
  });
}
