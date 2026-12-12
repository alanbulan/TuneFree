import { expect, test, type Page } from '@playwright/test';

const song = { id: 'first', name: '原收藏', source: 'qq', artist: '测试', album: '' };
const initial = JSON.stringify({ version: 1, favorites: [song], playlists: [] });

async function upload(page: Page, data: unknown) {
  await page.locator('.settings-backup-card input[type=file]').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
}

async function confirmImport(page: Page, name: '覆盖导入' | '合并导入') {
  const dialog = page.getByRole('dialog', { name: `${name}资料库` });
  await page.getByRole('tabpanel', { name: '高级' }).getByRole('button', { name, exact: true }).click();
  await dialog.getByRole('button', { name, exact: true }).click();
  await expect(dialog).toBeHidden();
}

test('可用空间连压缩快照也放不下时保留旧库，释放空间后可重试', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(value => localStorage.setItem('tunefree_library', value), initial);
  await page.goto('/');
  await page.getByRole('navigation', {name: '主导航', exact: true}).getByRole('button', {name: '设置', exact: true}).click();
  await page.getByRole('tab', { name: '高级' }).click();
  const songs = Array.from({ length: 5000 }, (_, index) => ({ ...song, id: String(index), name: `歌曲 ${index}` }));
  await upload(page, { favorites: songs, playlists: [] });
  await expect(page.getByText('导入预览')).toBeVisible();
  await page.evaluate(() => {
    let size = 0;
    for (let step = 4 * 1024 * 1024; step >= 256; step /= 2) {
      try {
        localStorage.setItem('test-pressure', 'x'.repeat(size + step));
        size += step;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error;
      }
    }
  });
  await confirmImport(page, '覆盖导入');
  await expect(page.getByText(/曲库保存失败/)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('tunefree_library'))).toBe(initial);
  expect(await page.evaluate(() => localStorage.getItem('tunefree_library_overflow'))).toBeNull();
  await page.evaluate(() => localStorage.removeItem('test-pressure'));
  await confirmImport(page, '覆盖导入');
  await expect(page.getByText('数据已覆盖导入')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('tunefree_library')!).favorites.length)).toBe(5000);
});

test('备份导入拒绝坏行，可合并、覆盖、撤销并在重载后保持原顺序', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(value => {
    if (!sessionStorage.getItem('fixture')) {
      localStorage.setItem('tunefree_library', value);
      sessionStorage.setItem('fixture', '1');
    }
  }, initial);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '主导航', exact: true });
  await nav.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '高级' }).click();
  await upload(page, { favorites: [song, {}], playlists: [] });
  await expect(page.getByText(/收藏第 2 首歌曲格式不正确/)).toBeVisible();
  await expect(page.getByText('导入预览')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('tunefree_library'))).toBe(initial);

  const songs = Array.from({ length: 5000 }, (_, index) => ({ ...song, id: String(index), name: `歌曲 ${index}` }));
  const backup = { version: 4, favorites: [songs[0]], playlists: [{ id: 'test', name: '测试歌单', createTime: 1, songs }] };
  await upload(page, backup);
  await expect(page.getByText(/1 首收藏 .* 1 个歌单 .* 5000 首歌单歌曲/)).toBeVisible();
  await confirmImport(page, '合并导入');
  await expect(page.getByText('数据已合并导入')).toBeVisible();
  const saved = () => page.evaluate(() => {
    const data = JSON.parse(localStorage.getItem('tunefree_library')!);
    return { favorites: data.favorites.map((entry: { id: string }) => entry.id), count: data.playlists[0].songs.length,
      first: data.playlists[0].songs[0].id, last: data.playlists[0].songs.at(-1).id };
  });
  const merged = { favorites: ['first', '0'], count: 5000, first: '0', last: '4999' };
  expect(await saved()).toEqual(merged);
  await upload(page, backup);
  await confirmImport(page, '覆盖导入');
  await expect(page.getByText('数据已覆盖导入')).toBeVisible();
  expect(await saved()).toEqual({ ...merged, favorites: ['0'] });
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.getByText('已撤销导入')).toBeVisible();
  await page.goto('/');
  await nav.getByRole('button', { name: '歌单', exact: true }).click();
  await expect(page.getByRole('button', { name: /测试歌单.*5000 首.*打开/ })).toBeVisible();
  expect(await saved()).toEqual(merged);
  expect(await page.pageErrors()).toEqual([]);
});
