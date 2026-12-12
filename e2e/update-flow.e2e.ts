import { expect, test } from '@playwright/test';

interface UpdateFixture {
  checks: number;
  installs: string[];
  showUpdate: () => void;
  progress: (value: number) => void;
  failInstall: () => void;
}

type UpdateWindow = Window & { updateFixture: UpdateFixture };

test('检查与安装跨页共享，进度到顶后仍等待安装，失败后可以重试', async ({ page }, testInfo) => {
  await page.clock.install();
  await page.addInitScript(() => {
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    const callbacks = new Map<number, (event: unknown) => void>();
    let sequence = 0;
    let handler: number;
    const fixture: UpdateFixture = {
      checks: 0, installs: [], showUpdate: () => {}, failInstall: () => {},
      progress: (progress) => callbacks.get(handler)?.({ event: 'update-progress', payload: { progress } }),
    };
    Object.defineProperty(window, 'updateFixture', { value: fixture });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (callback: (event: unknown) => void) => {
        const id = ++sequence;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke: async (command: string, args: { event: string; handler: number; version: string }) => {
        if (command === 'plugin:event|listen') {
          if (args.event === 'update-progress') handler = args.handler;
          return args.handler;
        }
        if (command === 'plugin:app|version') return '1.0.0';
        if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
        if (command === 'get_runtime_info') return { os: 'macos', arch: 'aarch64' };
        if (command === 'get_llm_config') return { localRecommendationEnabled: false, enabled: false };
        if (command === 'list_platform_accounts') return [];
        if (command === 'check_for_update' && ++fixture.checks === 1) {
          return new Promise((resolve) => { fixture.showUpdate = () => resolve({ version: '2.0.0' }); });
        }
        if (command === 'download_and_install_update') {
          fixture.installs.push(args.version);
          return new Promise((_resolve, reject) => {
            const failure = Object.assign(new Error('隔离测试安装失败'), { code: 'UPDATE_FAILED' });
            fixture.failInstall = () => reject(failure);
          });
        }
        return null;
      },
    } });
  });
  await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { playlists: [], songs: [] } }));
  await page.goto('/');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('关于').click();
  await button('检查更新').click();
  await page.clock.fastForward(2200);
  await expect(button('正在检查…')).toBeDisabled();
  await page.evaluate(() => (window as unknown as UpdateWindow).updateFixture.showUpdate());
  await expect(button('正在下载 0%')).toBeDisabled();
  await button('首页').click();
  await expect(button('正在下载 0%')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as UpdateWindow).updateFixture.progress(64));
  await button('关于').click();
  await expect(button('正在下载 64%')).toBeDisabled();
  await page.clock.fastForward(2200);
  await page.evaluate(() => (window as unknown as UpdateWindow).updateFixture.progress(100));
  await expect(button('正在安装…')).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('install-pending.png'), animations: 'disabled' });
  await page.evaluate(() => (window as unknown as UpdateWindow).updateFixture.failInstall());
  await expect(page.getByRole('status')).toContainText('隔离测试安装失败');
  await button('检查更新').click();
  await expect(page.getByRole('status')).toContainText('当前已是最新版本 (v1.0.0)');
  const calls = await page.evaluate(() => {
    const { checks, installs } = (window as unknown as UpdateWindow).updateFixture;
    return { checks, installs };
  });
  expect(calls).toEqual({ checks: 2, installs: ['2.0.0'] });
  expect(await page.pageErrors()).toEqual([]);
});
