import { expect, test } from '@playwright/test';

test('旧歌单路径可前进后退，底栏、全屏和快捷键共享歌曲操作', async ({ page }) => {
  let requests = 0;
  let resolveSimilar!: () => void;
  const pending = new Promise<void>((resolve) => { resolveSimilar = resolve; });
  await page.exposeFunction('similarSongs', async () => {
    requests += 1;
    await pending;
    return [];
  });
  await page.addInitScript(() => {
    const song = { id: 'shared-action', name: '风铃', artist: '试音歌手', album: '', source: 'qq' };
    localStorage.setItem('tunefree_current_song', JSON.stringify(song));
    localStorage.setItem('tunefree_queue', JSON.stringify([song]));
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    let sequence = 0;
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener() {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => ++sequence,
      unregisterCallback() {},
      invoke: async (command: string) => {
        if (command === 'plugin:event|listen') return ++sequence;
        if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
        if (command === 'get_llm_config') return { localRecommendationEnabled: true, enabled: false };
        if (command === 'sync_recommendation_library') return true;
        if (command === 'get_similar_songs') return (window as unknown as { similarSongs: () => Promise<[]> }).similarSongs();
        if (command === 'list_platform_accounts') return [];
        return null;
      },
    } });
  });
  await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { playlists: [], songs: [] } }));
  await page.goto('/library/playlists/legacy');
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(page.getByRole('heading', { name: '我的歌单' })).toBeVisible();
  await nav.getByRole('button', { name: '收藏' }).click();
  await expect(page.getByRole('heading', { name: '我的收藏' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/library\/playlists\/legacy$/);
  await expect(page.getByRole('heading', { name: '我的歌单' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: '我的收藏' })).toBeVisible();
  const transport = page.locator('.mini-player');
  await transport.getByRole('button', { name: '喜欢当前歌曲' }).click();
  await expect(page.getByRole('button', { name: '取消收藏 风铃' })).toBeVisible();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.getByText('暂无收藏歌曲')).toBeVisible();
  const modifier = await page.evaluate(() => /Macintosh|MacIntel|Mac OS X/i.test(navigator.userAgent) ? 'Meta' : 'Control');
  await page.keyboard.press(`${modifier}+l`);
  await expect(transport.getByRole('button', { name: '取消喜欢' })).toBeVisible();
  await transport.getByRole('button', { name: '播放相似音乐' }).click();
  await transport.getByRole('button', { name: '打开全屏播放器' }).click();
  const panel = page.getByRole('dialog', { name: '全屏播放器' });
  await expect(panel.getByRole('button', { name: '计算中' })).toBeDisabled();
  await expect(transport.getByRole('button', { name: '播放相似音乐' })).toBeDisabled();
  expect(requests).toBe(1);
  resolveSimilar();
  await expect(panel.getByRole('button', { name: '相似歌曲' })).toBeEnabled();
  await panel.getByRole('button', { name: '已喜欢', exact: true }).click();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.getByRole('button', { name: '已喜欢', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('button', { name: '取消收藏 风铃' })).toBeVisible();
  expect(await page.pageErrors()).toEqual([]);
});
