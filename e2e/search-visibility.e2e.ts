import { expect, test } from '@playwright/test';
import { routePlayableAudio } from './playableAudio';

test('酷我慢图不阻塞播放，滚动翻页和从全屏检索歌手不串图', async ({ page, baseURL }, testInfo) => {
  const origin = new URL(baseURL!).origin;
  await page.setViewportSize({ width: 1400, height: 850 });
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await routePlayableAudio(page, 'https://search-audio.test/**');
  await page.route('**/api/url?**', (route) => route.fulfill({
    json: { url: 'https://search-audio.test/fixture.wav', quality: '320k' },
  }));
  await page.route('https://search-art.test/**', (route) => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  }));
  let releaseCovers!: () => void;
  const coversGate = new Promise<void>((resolve) => { releaseCovers = resolve; });
  const lookups: string[] = [];
  const searches: string[] = [];
  await page.route('**/api/cors-proxy**', async (route) => {
    const url = new URL(new URL(route.request().url()).searchParams.get('url')!);
    if (url.hostname === 'artistpicserver.kuwo.cn') {
      const id = url.searchParams.get('rid')!;
      lookups.push(id);
      await coversGate;
      return route.fulfill({ body: `https://search-art.test/${id}.png` });
    }
    if (url.hostname !== 'search.kuwo.cn') return route.fulfill({ status: 404 });
    const keyword = url.searchParams.get('all');
    const pageIndex = Number(url.searchParams.get('pn'));
    searches.push(`${keyword}:${pageIndex}`);
    const abslist = Array.from({ length: pageIndex > 1 ? 0 : 30 }, (_, index) => {
      const id = pageIndex * 30 + index + 1;
      return { MUSICRID: `MUSIC_${id}`, SONGNAME: `${keyword} ${id}`, ARTIST: '测试歌手', DURATION: '120' };
    });
    return route.fulfill({ json: { abslist } });
  });
  await page.goto('/');
  const navigation = page.getByRole('navigation', { name: '主导航' });
  await navigation.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: '指定音源' }).click();
  await page.getByRole('radio', { name: /酷我/ }).click();
  const input = page.getByRole('textbox', { name: '搜索关键词' });
  await input.fill("Don't Stop");
  const first = page.getByRole('button', { name: "立即播放 Don't Stop 1", exact: true });
  await expect(first).toBeVisible();
  await expect.poll(() => lookups.length).toBe(4);
  const player = page.locator('.mini-player');
  try {
    await first.click();
    await expect(player.locator('.transport-cover')).toHaveClass(/is-rotating/);
    expect(lookups).toHaveLength(4);
    expect(new Set(lookups).size).toBe(4);
    await page.screenshot({ path: testInfo.outputPath('play-before-cover.png'), animations: 'disabled' });
  } finally {
    releaseCovers();
  }
  const list = page.locator('.song-virtual-list');
  const bottom = () => list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await bottom();
  await expect(list.locator('[aria-setsize="60"]').first()).toBeAttached();
  await bottom();
  await expect(list.locator('[aria-posinset="60"] .song-cover img')).toHaveAttribute('src', 'https://search-art.test/60.png');
  expect(lookups.length).toBeLessThan(60);
  await expect.poll(() => searches).toEqual(["Don't Stop:0", "Don't Stop:1", "Don't Stop:2"]);
  await input.press('Enter');
  await expect(first).toBeVisible();
  expect(searches[3]).toBe("Don't Stop:0");
  await player.getByRole('button', { name: '打开全屏播放器' }).click();
  const fullPlayer = page.getByRole('dialog', { name: '全屏播放器' });
  const queued = fullPlayer.getByRole('button', { name: "播放 Don't Stop 2", exact: true });
  await expect(queued.locator('.queue-cover img')).toHaveAttribute('src', 'https://search-art.test/2.png');
  await fullPlayer.getByRole('button', { name: '更多', exact: true }).click();
  await fullPlayer.getByRole('button', { name: '搜索歌手' }).click();
  await expect(fullPlayer).not.toBeVisible();
  await expect(input).toHaveValue('测试歌手');
  await expect(list.locator('.song-title').first()).toHaveText('测试歌手 1');
  await navigation.getByRole('button', { name: '收藏', exact: true }).click();
  await navigation.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(input).toHaveValue('');
  expect(await page.evaluate(() => localStorage.getItem('tunefree_desktop_pending_query'))).toBeNull();
  expect(await page.pageErrors()).toEqual([]);
  await testInfo.attach('search-traffic', { body: JSON.stringify({ searches, lookups }), contentType: 'application/json' });
});
