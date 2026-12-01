import { readFileSync } from 'node:fs';
import { expect, test, type Locator } from '@playwright/test';

const { minWidth, minHeight } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
  .app.windows.find((window: { label: string }) => window.label === 'main') as { minWidth: number; minHeight: number };

async function expectControlsInside(container: Locator, selector: string) {
  await expect.poll(() => container.evaluate((root, targets) => {
    const bounds = root.getBoundingClientRect();
    const controls = [...root.querySelectorAll(targets)];
    return controls.length > 0 && controls.every((control) => {
      const box = control.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.left >= bounds.left - 1 && box.top >= bounds.top - 1
        && box.right <= Math.min(bounds.right, innerWidth) + 1
        && box.bottom <= Math.min(bounds.bottom, innerHeight) + 1;
    });
  }, selector)).toBe(true);
}

for (const viewport of [{ width: minWidth, height: minHeight }, { width: 1102, height: 752 }]) {
  test(`desktop controls fit at ${viewport.width} × ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => {
      localStorage.setItem('tunefree_desktop_show_pet', 'false');
      localStorage.setItem('tunefree_show_desktop_lyric', 'false');
      localStorage.setItem('tunefree_lock_desktop_lyric', 'false');
      localStorage.setItem('tunefree_current_song', JSON.stringify({
        id: 'layout', source: 'qq', name: '窗口布局测试歌曲（长标题）',
        artist: '合成测试歌手', album: '', lrc: '[00:00.00]第一行\n[00:01.00]第二行',
      }));
    });
    await page.goto('/');
    const transport = page.locator('.mini-player');
    const controls = '.mini-player-summary, .transport-center, .transport-tools button, .progress-row';
    const sidebar = page.locator('.sidebar');
    await expect(sidebar.getByRole('button', { name: '关于', exact: true })).toBeVisible();
    await expectControlsInside(sidebar, 'nav button');

    for (const name of ['打开桌面歌词', '锁定桌面歌词', '关闭桌面歌词']) {
      const button = transport.getByRole('button', { name, exact: true });
      await expect(button).toBeEnabled();
      await expectControlsInside(transport, controls);
      await button.click();
    }
    await expect(transport.getByRole('button', { name: '打开桌面歌词', exact: true })).toBeVisible();

    await transport.getByRole('button', { name: '打开全屏播放器', exact: true }).click();
    const panel = page.locator('.full-player-panel');
    await expect(panel.locator('.full-queue-card')).toBeVisible();
    await expectControlsInside(panel, '.full-player-art, .full-lyrics-stage, .full-queue-card, .full-player-controls button');
    expect(await page.pageErrors()).toEqual([]);
  });
}
