import { expect, test, type Page } from '@playwright/test';

async function fixture(page: Page, theme: string) {
  await page.addInitScript((theme) => {
    localStorage.setItem('tunefree_theme_mode', theme);
    localStorage.setItem('tunefree_desktop_show_pet', 'false');
    let status = 'unconfigured', portrait: object | null = null, fail = false, calls = 0;
    let hold = false, finish: (() => void) | undefined;
    const generated = { personality: '旋律收藏型', tagline: '让熟悉的旋律陪你走远',
      summary: '你的曲库里收着温柔而清晰的旋律，也留了一些尝试不同声音的空间。这些音乐样本呈现出一份旋律优先、兼顾情绪与探索的趣味画像。',
      tags: ['旋律优先', '多元尝试', '温柔氛围'], generatedAt: Date.now(), model: 'fixture-only',
      basis: { trackCount: 12, libraryTrackCount: 12, artistCount: 4, recentPlayCount: null, recentTrackCount: null, includesRecentPlays: false },
      dimensions: ['melody', 'rhythm', 'emotion', 'variety', 'discovery'].map((key, i) => ({ key, score: [88, 52, 78, 64, 45][i],
        reason: '从曲库中的歌曲看，你偏爱清晰的旋律，同时愿意尝试多样的音乐表达。', evidenceSongs: ['合成测试歌曲'] })) };
    Object.defineProperty(window, '__portraitFixture', { value: {
      configure: () => { status = 'ready'; window.dispatchEvent(new CustomEvent('tunefree:recommendation-changed')); },
      failNext: () => { fail = true; }, calls: () => calls,
      holdNext: () => { hold = true; }, finish: () => { finish?.(); finish = undefined; },
      disable: () => { portrait = null; status = 'disabled'; window.dispatchEvent(new CustomEvent('tunefree:recommendation-changed')); },
      changePortrait: () => {
        portrait = { ...generated, personality: '律动节拍探索型', tags: ['电子律动', '节拍驱动', '新声探索'],
          dimensions: generated.dimensions.map((dimension, index) => ({ ...dimension, score: [42, 96, 48, 90, 95][index] })) };
        window.dispatchEvent(new CustomEvent('tunefree:listening-evidence-changed'));
      },
      clear: () => { portrait = null; status = 'insufficient'; window.dispatchEvent(new CustomEvent('tunefree:recommendation-changed')); },
    } });
    Object.defineProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { value: { unregisterListener: () => {} } });
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
      transformCallback: () => 1, unregisterCallback: () => {},
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      invoke: async (command: string) => {
        if (command === 'get_listening_portrait') return { status, sampleTracks: status === 'insufficient' ? 0 : 12, includesRecentPlays: false, portrait };
        if (command === 'generate_listening_portrait') {
          calls++;
          if (hold) { hold = false; await new Promise<void>((resolve) => { finish = resolve; }); }
          else await new Promise((resolve) => setTimeout(resolve, 300));
          if (fail) { fail = false; throw { code: 'LLM_REQUEST_FAILED', message: '模型服务请求超时，请重试' }; }
          portrait = generated; return generated;
        }
        if (command === 'get_llm_config') return { localRecommendationEnabled: true, enabled: true, baseUrl: '', model: '', timeoutMs: 60000,
          maxCandidates: 80, maxResults: 30, cacheTtlSeconds: 86400, uploadRecentEvents: false, hasApiKey: false,
          databaseSizeBytes: 0, llmCacheEntries: 0, lastError: null };
        if (command === 'get_local_server_info') return { port: 43210, token: 'fixture' };
        if (command === 'scan_download_dir' || command === 'list_platform_accounts') return [];
        if (command.startsWith('plugin:event|')) return 1;
        return null;
      },
    } });
  }, theme);
  await page.route('http://127.0.0.1:43210/**', (route) => route.fulfill({ json: { hosts: [], playlists: [], songs: [] } }));
}

for (const theme of ['light', 'dark']) {
  test(`portrait setup, generation, cache and keyboard detail (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1100, height: 720 }); await fixture(page, theme); await page.goto('/');
    const card = page.getByRole('article', { name: '我的听歌人格' });
    await expect(card.getByRole('heading', { name: '解锁你的听歌人格' })).toBeVisible();
    await expect(card.locator('.portrait-skeleton')).toBeVisible();
    await card.getByRole('button', { name: '配置 AI' }).click();
    await expect(page.getByRole('textbox', { name: 'API 根地址' })).toBeVisible();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '首页', exact: true }).click();
    await page.evaluate(() => (window as unknown as { __portraitFixture: { configure: () => void } }).__portraitFixture.configure());
    await card.getByRole('button', { name: '生成我的画像' }).click();
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    await expect(card.locator('.listening-radar-polygon')).toBeVisible();
    for (const width of [1100, 1440, 1100]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(page.locator('.mini-player')).toHaveJSProperty('offsetHeight', 96);
      expect(await card.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      for (const name of ['收起侧边菜单', '展开侧边菜单']) {
        await page.getByRole('button', { name, exact: true }).click();
        await expect.poll(() => page.locator('.hero-grid').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
    }
    await page.locator('.view-scroll').evaluate((node) => { node.scrollTop = 0; });
    await expect(card).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath(`portrait-${theme}.png`), animations: 'disabled' });
    const details = card.getByRole('button', { name: '查看解读' });
    await details.focus(); await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '旋律收藏型' });
    await expect(dialog).toBeVisible(); await expect(dialog.getByRole('row')).toHaveCount(6);
    await expect(dialog).toHaveCSS('transition-property', 'opacity, transform, display, overlay');
    await page.screenshot({ path: testInfo.outputPath(`portrait-details-${theme}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0); await expect(details).toBeFocused();
    await details.click(); await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '关闭听歌画像' }).click();
    await expect(dialog).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __portraitFixture: { failNext: () => void } }).__portraitFixture.failNext());
    await card.getByRole('button', { name: '重新解读' }).click();
    await expect(card.getByRole('status')).toContainText('模型服务请求超时');
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __portraitFixture: { clear: () => void } }).__portraitFixture.clear());
    await expect(card.getByRole('heading', { name: '让音乐慢慢勾勒你' })).toBeVisible();
    await expect(card.locator('.listening-radar-polygon')).toHaveCount(0);
    expect(await page.pageErrors()).toEqual([]);
  });

  test(`portrait refresh masks old results, preserves space and restores after failure (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1100, height: 720 }); await fixture(page, theme); await page.goto('/');
    const card = page.getByRole('article', { name: '我的听歌人格' });
    await expect(card.getByRole('button', { name: '配置 AI' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __portraitFixture: { configure: () => void } }).__portraitFixture.configure());
    await card.getByRole('button', { name: '生成我的画像' }).click();
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    const height = await card.evaluate((node) => node.getBoundingClientRect().height);
    await page.evaluate(() => {
      const fixture = (window as unknown as { __portraitFixture: { holdNext: () => void; failNext: () => void } }).__portraitFixture;
      fixture.holdNext(); fixture.failNext();
    });
    await card.getByRole('button', { name: '重新解读' }).click();
    await expect(card).toHaveAttribute('aria-busy', 'true');
    await expect(card.locator('.portrait-loading')).toBeVisible();
    await expect(card.locator('.portrait-content')).toBeHidden();
    await expect(card.getByRole('button', { name: '查看解读' })).toHaveCount(0);
    expect(await card.evaluate((node) => node.getBoundingClientRect().height)).toBe(height);
    expect(await card.locator('.portrait-loading-title').evaluate((node) => getComputedStyle(node, '::after').animationName)).toBe('portrait-shimmer');
    await page.screenshot({ path: testInfo.outputPath(`portrait-loading-${theme}.png`) });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await card.locator('.portrait-loading-title').evaluate((node) => getComputedStyle(node, '::after').animationName)).toBe('none');
    await page.evaluate(() => (window as unknown as { __portraitFixture: { finish: () => void } }).__portraitFixture.finish());
    await expect(card).toHaveAttribute('aria-busy', 'false');
    await expect(card.locator('.portrait-loading')).toBeHidden();
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    await expect(card.getByRole('status')).toContainText('模型服务请求超时');
    await card.getByRole('button', { name: '查看解读' }).click();
    const dialog = page.getByRole('dialog', { name: '旋律收藏型' });
    await expect(dialog).toHaveCSS('transform', 'none');
    await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
    expect(await page.pageErrors()).toEqual([]);
  });

  test(`portrait colors follow the AI profile and reset when AI is disabled (${theme})`, async ({ page }, testInfo) => {
    const radarRequests: string[] = [];
    page.on('request', (request) => { if (request.url().includes('ListeningRadar')) radarRequests.push(request.url()); });
    await page.setViewportSize({ width: 1100, height: 720 }); await fixture(page, theme); await page.goto('/');
    const card = page.getByRole('article', { name: '我的听歌人格' });
    await expect(card.getByRole('button', { name: '配置 AI' })).toBeVisible();
    await expect(card).toHaveAttribute('aria-busy', 'false');
    await expect(card.locator('.portrait-loading')).toBeHidden();
    expect(radarRequests).toEqual([]);
    expect(await card.locator('.portrait-loading-title').evaluate((node) => getComputedStyle(node, '::after').animationName)).toBe('none');
    await page.screenshot({ path: testInfo.outputPath(`portrait-unconfigured-${theme}.png`), animations: 'disabled' });
    await page.evaluate(() => (window as unknown as { __portraitFixture: { configure: () => void } }).__portraitFixture.configure());
    await card.getByRole('button', { name: '生成我的画像' }).click();
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    const originalColor = await card.locator('.portrait-eyebrow').evaluate((node) => getComputedStyle(node).color);
    await page.evaluate(() => (window as unknown as { __portraitFixture: { changePortrait: () => void } }).__portraitFixture.changePortrait());
    await expect(card.getByRole('heading', { name: '律动节拍探索型' })).toBeVisible();
    const nextColor = await card.locator('.portrait-eyebrow').evaluate((node) => getComputedStyle(node).color);
    expect(nextColor).not.toBe(originalColor);
    await page.locator('.view-scroll').evaluate((node) => { node.scrollTop = 0; });
    await page.screenshot({ path: testInfo.outputPath(`portrait-dynamic-${theme}.png`), animations: 'disabled' });
    await card.getByRole('button', { name: '查看解读' }).click();
    const dialog = page.getByRole('dialog', { name: '律动节拍探索型' });
    await expect(dialog.locator('.portrait-eyebrow')).toHaveCSS('color', nextColor);
    await page.evaluate(() => (window as unknown as { __portraitFixture: { disable: () => void } }).__portraitFixture.disable());
    await expect(dialog).toHaveCount(0);
    await expect(card.getByRole('button', { name: '配置 AI' })).toBeVisible();
    expect(await card.evaluate((node) => (node as HTMLElement).style.getPropertyValue('--portrait-primary-light'))).toBe('');
    await page.evaluate(() => (window as unknown as { __portraitFixture: { configure: () => void } }).__portraitFixture.configure());
    await card.getByRole('button', { name: '生成我的画像' }).click();
    await expect(card.getByRole('heading', { name: '旋律收藏型' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.pageErrors()).toEqual([]);
  });
}
