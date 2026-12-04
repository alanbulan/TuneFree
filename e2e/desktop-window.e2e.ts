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

async function expectNoOverflow(container: Locator) {
  await expect.poll(() => container.evaluate((root) => [root, ...root.querySelectorAll('.sidebar-navigation, .nav-group')]
    .every((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight))).toBe(true);
}

async function toggleSidebar(sidebar: Locator, name: string) {
  // Check every animation frame: a transient overflow can leave a native scrollbar visible.
  const overflow = sidebar.evaluate((root) => new Promise<boolean>((resolve) => {
    const start = performance.now();
    let overflowed = false;
    const sample = () => {
      overflowed ||= root.scrollWidth > root.clientWidth || root.scrollHeight > root.clientHeight;
      if (performance.now() - start < 600) requestAnimationFrame(sample);
      else resolve(overflowed);
    };
    sample();
  }));
  await sidebar.page().getByRole('button', { name, exact: true }).click();
  expect(await overflow).toBe(false);
}

for (const lyrics of ['single', 'translated', 'empty'] as const) {
  test(`desktop stays compact through resize and sidebar toggles (${lyrics})`, async ({ page }) => {
    await page.setViewportSize({ width: minWidth, height: minHeight });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addInitScript((lyrics) => {
      localStorage.setItem('tunefree_desktop_show_pet', 'false');
      localStorage.setItem('tunefree_show_desktop_lyric', 'false');
      localStorage.setItem('tunefree_lock_desktop_lyric', 'false');
      if (lyrics !== 'empty') localStorage.setItem('tunefree_current_song', JSON.stringify({
        id: 'layout', source: 'qq', name: '窗口布局测试歌曲（长标题）',
        artist: '合成测试歌手', album: '',
        lrc: '[00:00.00]第一行\n[00:01.00]第二行' + (lyrics === 'translated'
          ? '\n[tunefree:translation]\n[00:00.00]Translation line\n[00:01.00]Another translation' : ''),
      }));
    }, lyrics);
    await page.goto('/');
    const transport = page.locator('.mini-player');
    const controls = '.mini-player-summary, .transport-center, .transport-tools button, .transport-controls button, .progress-row, .progress-bar';
    const sidebar = page.locator('.sidebar');
    await sidebar.getByRole('button', { name: '关于', exact: true }).click();
    if (lyrics === 'translated') await expect(transport.locator('.transport-mini-lyric-sub')).toHaveText('Translation line');

    // Cross both responsive boundaries, then return to the native minimum.
    for (const viewport of [
      { width: minWidth, height: minHeight },
      { width: 1200, height: 800 },
      { width: minWidth + 1, height: minHeight },
      { width: minWidth, height: minHeight },
    ]) {
      await page.setViewportSize(viewport);
      for (const collapsed of [false, true]) {
        if (collapsed) await toggleSidebar(sidebar, '收起侧边菜单');
        await expectNoOverflow(sidebar);
        await expectControlsInside(sidebar, '.sidebar-toggle, nav button');
        await sidebar.getByRole('button', { name: '关于', exact: true }).click();

        for (const name of ['打开桌面歌词', '锁定桌面歌词', '关闭桌面歌词']) {
          await expect(transport).toHaveJSProperty('offsetHeight', 96);
          await expectNoOverflow(transport);
          await expectControlsInside(transport, controls);
          if (lyrics !== 'empty') await expectControlsInside(transport.locator('.transport-mini-lyric'), 'span, em');
          const button = transport.getByRole('button', { name, exact: true });
          await expect(button).toBeEnabled();
          await button.click();
        }
      }
      await toggleSidebar(sidebar, '展开侧边菜单');
      await expectNoOverflow(sidebar);
      await expectControlsInside(sidebar, '.sidebar-toggle, nav button');
      await expect.poll(() => sidebar.getByRole('button', { name: '关于', exact: true }).evaluate((button) => button.getBoundingClientRect().height)).toBe(viewport.height <= 780 ? 38 : 42);
    }

    if (lyrics !== 'empty') {
      await transport.getByRole('button', { name: '打开全屏播放器', exact: true }).click();
      const panel = page.locator('.full-player-panel');
      await expect(panel.locator('.full-queue-card')).toBeVisible();
      await expectControlsInside(panel, '.full-player-art, .full-lyrics-stage, .full-queue-card, .full-player-controls button');
    }
    expect(await page.pageErrors()).toEqual([]);
  });
}
