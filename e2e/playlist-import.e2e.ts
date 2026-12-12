import { expect, test } from '@playwright/test';

test('链接导入缺页先确认，重试只补缺失 ID，重新打开后保持平台顺序和短曲时长', async ({ page }, testInfo) => {
  const requests: string[] = [];
  let bytes = 0;
  let inflight = 0;
  let peak = 0;
  const track = (id: number) => ({ id, name: `导入歌曲 ${id}`, dt: id === 1 ? 62000 : 240000, ar: [{ name: '歌手' }] });
  await page.route('**/api/cors-proxy**', async (route) => {
    const target = new URL(route.request().url()).searchParams.get('url') ?? '';
    const list = target.includes('/api/v6/playlist/detail');
    if (!list && !target.includes('/api/song/detail')) return route.fulfill({ status: 404 });
    requests.push(list ? 'playlist' : new URL(target).searchParams.get('ids') ?? '');
    const failed = requests.length === 2;
    const body = JSON.stringify(list ? { playlist: { name: '分页验收', tracks: [track(1), track(3)],
      trackCount: 3, trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }] } } : failed ? { error: 'busy' } : { songs: [track(2)] });
    bytes += Buffer.byteLength(body);
    peak = Math.max(peak, ++inflight);
    await route.fulfill({ body, status: failed ? 503 : 200, contentType: 'application/json' });
    inflight--;
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '歌单', exact: true }).click();
  await page.getByRole('button', { name: '导入在线歌单' }).click();
  const dialog = page.getByRole('dialog', { name: '导入在线歌单' });
  await dialog.getByPlaceholder('歌单链接或 ID').fill('https://music.163.com/playlist?id=32');
  await dialog.getByRole('button', { name: '导入', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('缺失 1 首');
  const library = () => page.evaluate(() => JSON.parse(localStorage.getItem('tunefree_library') ?? '{"playlists":[]}').playlists);
  expect(await library()).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('incomplete-playlist.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '重试缺失曲目' }).click();
  await expect(dialog).toHaveCount(0);
  expect(requests).toEqual(['playlist', '[2]', '[2]']);
  expect(peak).toBe(1);
  await testInfo.attach('playlist-traffic', { body: JSON.stringify({ requests, peak, bytes }), contentType: 'application/json' });
  await page.goto('/');
  await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '歌单', exact: true }).click();
  expect(await library()).toMatchObject([{ name: '分页验收', songs: [
    { id: '1', durationSeconds: 62 }, { id: '2', durationSeconds: 240 }, { id: '3', durationSeconds: 240 },
  ] }]);
  await page.getByRole('button', { name: /分页验收.*打开/ }).click();
  await expect(page.locator('.song-row .song-title')).toHaveText(['导入歌曲 1', '导入歌曲 2', '导入歌曲 3']);
  expect(await page.pageErrors()).toEqual([]);
});
