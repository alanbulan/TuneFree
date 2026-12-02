import { expect, test, type Locator } from '@playwright/test';
import { routePlayableAudio } from './playableAudio';

async function expectQuality(player: Locator, label: string) {
  const selector = player.getByRole('group', { name: '播放音质' });
  await expect(selector.getByRole('button', { pressed: true })).toHaveText(label);
  await expect(selector.locator('.quality-button.active .selection-indicator')).toHaveCount(1);
  await expect(selector.getByRole('button', { name: label, exact: true })).toHaveClass(/\bactive\b/);
}

for (const mode of ['script negotiation', 'player recovery'] as const) {
  test(`both quality selectors follow ${mode} and keep the next song's preference`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 1400, height: 850 });
    const appOrigin = new URL(baseURL!).origin;
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === appOrigin ? route.continue() : route.abort());
    await routePlayableAudio(page, 'https://quality-audio.test/**');
    const media = new Set<string>();
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.hostname === 'quality-audio.test') media.add(url.pathname);
    });
    await page.addInitScript(() => {
      const song = (source: string, id: string, name: string) => ({
        source, id, name, artist: '测试歌手', album: '', durationSeconds: 120,
      });
      localStorage.setItem('tunefree_library', JSON.stringify({ favorites: [
        song('kugou', '1', '第一首'), song('migu', '2', '第二首'),
      ], playlists: [] }));
      localStorage.setItem('tunefree_quality', JSON.stringify('320k'));
      localStorage.setItem('tunefree_play_mode', JSON.stringify('sequence'));
    });
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: '主导航' });
    await nav.getByRole('button', { name: '音源', exact: true }).click();
    // Exercise both a declared 128K limit and a 320K trial rejected at playback.
    const qualities = mode === 'script negotiation' ? ['128k'] : ['128k', '320k'];
    const script = `/**
 * @name 回退测试音源
 */
lx.on(lx.EVENT_NAMES.request, ({ source, action, info }) => {
  if (action !== 'musicUrl') return '';
  const url = 'https://quality-audio.test/' + source + '-' + info.type + '.wav';
  return source === 'kg' && info.type === '320k' ? { url, isTrial: true } : url;
});
lx.send(lx.EVENT_NAMES.inited, { sources: {
  kg: { name: '酷狗', type: 'music', actions: ['musicUrl'], qualitys: ${JSON.stringify(qualities)} },
  mg: { name: '咪咕', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] }
} });`;
    await page.locator('.sources-file-input').setInputFiles({
      name: 'quality.js', mimeType: 'application/javascript', buffer: Buffer.from(script),
    });
    await expect(page.getByText('已导入 1 个音源')).toBeVisible();
    await nav.getByRole('button', { name: '收藏', exact: true }).click();
    const mini = page.locator('.mini-player');
    await expectQuality(mini, '320K');
    await page.getByRole('button', { name: '立即播放 第一首', exact: true }).click();
    await expect(mini.locator('.transport-cover')).toHaveClass(/is-rotating/);
    await expectQuality(mini, '128K');
    expect(media.has('/kg-128k.wav')).toBe(true);
    expect(media.has('/kg-320k.wav')).toBe(false);
    const preference = () => page.evaluate(() => JSON.parse(localStorage.getItem('tunefree_quality')!));
    expect(await preference()).toBe('320k');

    await mini.getByRole('button', { name: '播放或暂停' }).click();
    await expect(mini.locator('.transport-cover')).not.toHaveClass(/is-rotating/);
    await expectQuality(mini, '128K');
    await mini.getByRole('button', { name: '播放或暂停' }).click();
    await expect(mini.locator('.transport-cover')).toHaveClass(/is-rotating/);
    await mini.getByRole('button', { name: '打开全屏播放器' }).click();
    const full = page.getByRole('dialog', { name: '全屏播放器' });
    await expectQuality(full, '128K');
    await full.getByRole('button', { name: '下一首' }).click();
    await expect(mini.locator('.transport-title')).toHaveText('第二首');
    await expect(full).toHaveClass(/is-playing/);
    await expectQuality(full, '320K');
    expect(media.has('/mg-320k.wav')).toBe(true);
    await full.getByRole('button', { name: '收起播放器' }).click();
    await expectQuality(mini, '320K');
    expect(await preference()).toBe('320k');
    expect(await page.pageErrors()).toEqual([]);
  });
}
