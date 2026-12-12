import { expect, test } from '@playwright/test';

test('同名文件被替换后重新确认，更换目录只刷新一次，设置只取统计', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    const calls = { scans: 0, summaries: 0, deletes: [] as unknown[] };
    Object.defineProperty(window, '__downloadCalls', { value: calls });
    let directory = 'A';
    let replaced = false;
    let deleted = false;
    const filename = '同名.mp3';
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: () => 1, unregisterCallback: () => {},
      invoke: async (command: string, args?: { filename: string; entryId: string }) => {
        if (command.startsWith('plugin:event|')) return 1;
        if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
        if (command === 'get_llm_config') return { localRecommendationEnabled: false, enabled: false, baseUrl: '', model: '',
          timeoutMs: 60000, maxCandidates: 80, maxResults: 30, cacheTtlSeconds: 86400, uploadRecentEvents: false,
          hasApiKey: false, databaseSizeBytes: 0, llmCacheEntries: 0 };
        if (command === 'list_platform_accounts' || command === 'list_llm_models') return [];
        if (command === 'get_download_dir') return `/fixture/${directory}`;
        if (command === 'open_download_dir') throw Object.assign(new Error('授权失效'), { code: 'DOWNLOAD_DIR_UNAUTHORIZED' });
        if (command === 'select_download_dir') { directory = 'B'; return '/fixture/B'; }
        if (command === 'reset_download_dir') { directory = 'A'; return '/fixture/A'; }
        if (command === 'get_download_summary') {
          calls.summaries++;
          return { count: directory === 'A' ? 1 : 0, size: directory === 'A' ? 2048 : 0, indexSize: 111 };
        }
        if (command === 'scan_download_dir') {
          calls.scans++;
          if (directory === 'B' && deleted) return [];
          const entryId = directory === 'B' ? 'B' : replaced ? '新A' : '旧A';
          return [{ filename, entryId, quality: '320k', createTime: 1700000000000, size: 2048,
            song: { id: '1', source: 'qq', name: `录音${entryId}`, artist: '歌手', album: '' } }];
        }
        if (command === 'delete_download_file') {
          calls.deletes.push(args);
          if (directory === 'A') replaced = true;
          if (args?.entryId !== 'B' || directory !== 'B') throw Object.assign(new Error('文件已更改，请重新确认'), { code: 'IO' });
          deleted = true;
        }
        return null;
      },
    } });
  });
  await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { playlists: [], songs: [] } }));
  const calls = () => page.evaluate(() => (window as Window & { __downloadCalls?: {
    scans: number; summaries: number; deletes: unknown[];
  } }).__downloadCalls!);
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除本地文件' }).getByRole('button', { name: '删除', exact: true });
  await page.goto('/library/downloads');
  await click('删除 录音旧A');
  await expect(page.getByRole('dialog')).toContainText('同名.mp3');
  await confirm.click();
  await expect(page.getByText('文件已更改，请重新确认')).toBeVisible();
  await expect(page.getByRole('button', { name: '重新选择', exact: true })).toHaveCount(0);
  await expect(page.getByText('录音新A', { exact: true })).toBeVisible();
  const scanned = (await calls()).scans;
  await click('打开文件夹');
  await click('重新选择');
  await expect(page.getByText('/fixture/B')).toBeVisible();
  await click('删除 录音B');
  await confirm.click();
  await expect(page.getByText('暂无离线条目')).toBeVisible();
  expect(await calls()).toMatchObject({ scans: scanned + 2, deletes: [
    { filename: '同名.mp3', entryId: '旧A' }, { filename: '同名.mp3', entryId: 'B' },
  ] });
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '播放', exact: true }).click();
  await click('恢复默认');
  await page.getByRole('tab', { name: '高级' }).click();
  const offlineStat = page.locator('.storage-stat-item').filter({ hasText: '离线歌曲' });
  await offlineStat.scrollIntoViewIfNeeded();
  await expect(offlineStat).toContainText('1 首');
  await expect(page.getByText('111 B')).toBeVisible();
  expect((await calls()).scans).toBe(scanned + 2);
  expect((await calls()).summaries).toBeGreaterThan(0);
  expect(await page.pageErrors()).toEqual([]);
});
