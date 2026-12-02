import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  applyMusicSourceUpdate,
  checkMusicSourceUpdates,
  disposeMusicSources,
  ensureMusicSourcesInitialized,
  getMusicSourceSandbox,
  getMusicSourcesSnapshot,
  importMusicSourceFiles,
  importMusicSourceFromUrl,
  moveMusicSource,
  reloadMusicSources,
  removeMusicSource,
  setMusicSourceEnabled,
  setMusicSourceNameMatchFallback,
  subscribeMusicSources,
} from '../manager';
import { getOpenCircuits, recordFailure, resetCircuits } from '../circuitBreaker';
import {
  fallbackPlatformsFor,
  getCustomProviders,
  getSourceGeneration,
  providersFor,
  setCustomProviders,
} from '../registry';
import { loadSourceOrder, loadSourceRecords, persistSourceRecords } from '../store';
import type { LxSourceDeclaration } from '../protocol';
import {
  compareScriptVersions,
  computeSha256Hex,
  initializeConfirmedUpdate,
  parseHttpsSourceUrl,
  prepareSourceUpdate,
  sourceUpdateUrl,
  verifyUpdateTrust,
} from '../sourceUpdates';

/** 可控的沙箱替身：记录实例、初始化次数、模拟待机与 inited 声明/失败。 */
const sandboxState = vi.hoisted(() => ({
  instances: [] as Array<{
    code: string;
    disposed: boolean;
    initializedCount: number;
    recoverable: boolean;
    declarations: Record<string, LxSourceDeclaration> | null;
    snapshot: {
      status: string;
      error: string;
      sources: Record<string, LxSourceDeclaration>;
      updateAlert: null;
      hosts: string[];
      logs: string[];
    };
    listeners: Set<() => void>;
    call: (...args: unknown[]) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  }>,
}));

vi.mock('../workerHost', () => ({
  LxSandbox: class {
    code: string;
    disposed = false;
    initializedCount = 0;
    recoverable = false;
    declarations: Record<string, LxSourceDeclaration> | null = null;
    snapshot = {
      status: 'idle',
      error: '',
      sources: {} as Record<string, LxSourceDeclaration>,
      updateAlert: null,
      hosts: [] as string[],
      logs: [] as string[],
    };
    listeners = new Set<() => void>();

    constructor(input: { code: string; initialSources?: Record<string, LxSourceDeclaration> }) {
      this.code = input.code;
      if (input.initialSources && Object.keys(input.initialSources).length > 0) {
        this.snapshot.status = 'standby';
        this.snapshot.sources = { ...input.initialSources };
      }
      sandboxState.instances.push(this as unknown as (typeof sandboxState.instances)[number]);
    }

    canRecover() {
      return this.recoverable;
    }

    initialize() {
      this.initializedCount += 1;
      if (this.code.includes('BOOM')) {
        this.snapshot.status = 'failed';
        this.snapshot.error = '脚本加载失败：语法错误';
      } else {
        this.snapshot.status = 'ready';
        this.snapshot.sources = this.declarations ?? {
          kw: { name: '酷我', qualitys: ['320k'], actions: ['musicUrl'] },
          local: { name: '本地', qualitys: [], actions: ['musicUrl'] },
        };
      }
      for (const listener of this.listeners) listener();
      return Promise.resolve();
    }

    getSnapshot() {
      return this.snapshot;
    }

    subscribe(listener: () => void) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    dispose() {
      this.disposed = true;
    }

    call() {
      return Promise.resolve({ ok: true, result: 'https://cdn.test/a.mp3', error: '' });
    }
  },
}));

/** 只让写入失败可控，其余走真实实现（含真实 localStorage）。 */
const storageMock = vi.hoisted(() => ({ failWrites: { value: false } }));

vi.mock('../../../utils/safeStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/safeStorage')>();
  return {
    ...actual,
    safeSetJson: (key: string, value: unknown) =>
      storageMock.failWrites.value ? false : actual.safeSetJson(key, value),
  };
});

vi.mock('../relay', () => ({ relaySourceRequest: vi.fn() }));

const { relaySourceRequest } = await import('../relay');
const relayMock = vi.mocked(relaySourceRequest);

const scriptOf = (name: string, extra = ''): string => `/**
 * @name ${name}
 * @version 1.0.0
 */
globalThis.lx;
${extra}
`;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const findSandbox = () => sandboxState.instances.filter((instance) => !instance.disposed);
const userEntries = () => getMusicSourcesSnapshot().entries.filter((entry) => !entry.record.builtin);
const builtinEntries = () => getMusicSourcesSnapshot().entries.filter((entry) => entry.record.builtin);

describe('manager', () => {
  beforeEach(() => {
    setCustomProviders([]);
    resetCircuits();
    localStorage.clear();
    sandboxState.instances = [];
    disposeMusicSources();
    localStorage.clear();
    sandboxState.instances = [];
    relayMock.mockReset();
  });

  it('排序包含内置脚本，重启后保持，并在写入失败时保留原顺序', async () => {
    await ensureMusicSourcesInitialized();
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const id = userEntries()[0].record.id;
    expect(moveMusicSource('builtin:gd', id)).toBeNull();
    expect(getMusicSourcesSnapshot().entries[0].record.id).toBe('builtin:gd');
    disposeMusicSources();
    await ensureMusicSourcesInitialized();
    expect(getMusicSourcesSnapshot().entries[0].record.id).toBe('builtin:gd');
    storageMock.failWrites.value = true;
    try {
      expect(moveMusicSource(id, 'builtin:gd')).toContain('写入本地存储失败');
      expect(getMusicSourcesSnapshot().entries[0].record.id).toBe('builtin:gd');
    } finally { storageMock.failWrites.value = false; }
  });

  it('按 id 取沙箱句柄：用户脚本与内置脚本都能取到，未知 id 为空', async () => {
    await ensureMusicSourcesInitialized();
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const id = userEntries()[0].record.id;
    expect(getMusicSourceSandbox(id)).toBe(findSandbox().find((instance) => instance.code.includes('音源 A')));
    expect(getMusicSourceSandbox('builtin:gd')).toBeTruthy();
    expect(getMusicSourceSandbox('missing')).toBeUndefined();
  });

  it('FE-6：启动时内置脚本与已缓存能力的脚本进入 standby 不启动 Worker，未缓存脚本仅首次运行并缓存', async () => {
    await ensureMusicSourcesInitialized();
    // 内置脚本采用预声明能力进入 standby，启动时不初始化 Worker
    const builtins = builtinEntries();
    expect(builtins).toHaveLength(1);
    expect(builtins[0].record.builtin).toBe(true);
    expect(builtins[0].status).toBe('standby');
    expect(findSandbox().every((instance) => instance.initializedCount === 0)).toBe(true);

    // 导入脚本时运行一次以验证并持久化能力缓存
    const outcomes = await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    expect(outcomes).toEqual([{ fileName: 'a.js', ok: true, message: '已导入' }]);
    await flush();
    expect(userEntries()[0].status).toBe('ready');
    expect(getMusicSourcesSnapshot().readyCount).toBe(2);
    expect(loadSourceRecords()[0].declaredSourcesHash).toBe(loadSourceRecords()[0].id);
    expect(loadSourceRecords()[0].declaredSources?.kw).toBeDefined();

    // 幂等：重复调用不会重复启动沙箱
    const before = findSandbox().length;
    await ensureMusicSourcesInitialized();
    expect(findSandbox()).toHaveLength(before);

    // 模拟冷重启：有能力缓存的用户脚本与内置脚本均以 standby 注册 provider，Worker 初始化次数为 0
    disposeMusicSources();
    sandboxState.instances = [];
    await ensureMusicSourcesInitialized();
    expect(userEntries()[0].status).toBe('standby');
    expect(builtinEntries()[0].status).toBe('standby');
    expect(getCustomProviders('kuwo')).toHaveLength(1);
    expect(findSandbox().every((instance) => instance.initializedCount === 0)).toBe(true);
    // 内置 GD 的 JOOX 不支持播放地址，没有自定义 JOOX 源时不得进入自动换源候选。
    expect(fallbackPlatformsFor('netease')).not.toContain('joox');

    // 缺少缓存的历史记录在启动时运行一次并补齐缓存
    const legacy = loadSourceRecords().map(({ declaredSources: _d, declaredSourcesHash: _h, ...rest }) => rest);
    persistSourceRecords(legacy);
    disposeMusicSources();
    sandboxState.instances = [];
    await ensureMusicSourcesInitialized();
    expect(userEntries()[0].status).toBe('ready');
    expect(loadSourceRecords()[0].declaredSourcesHash).toBe(legacy[0].id);
  });

  it('SEC-3：更新地址忽略运行期声明，仅接受 HTTPS 的已存 sourceUrl 或已核对 HTTPS 仓库直链', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    const record = loadSourceRecords()[0];
    expect(sourceUpdateUrl({ ...record, name: 'HYWmusic_beta_公益测试', author: 'Ryn' })).toContain('https://raw.githubusercontent.com/Macrohard0001/HYWmusic_source/');
    expect(sourceUpdateUrl({ ...record, name: '星海音乐源', author: '万去了了' })).toContain('https://raw.githubusercontent.com/cdyUuu/lx-music-xinghai-source/');
    expect(sourceUpdateUrl({ ...record, name: '星海音乐源', author: '其他作者' })).toBeUndefined();
    expect(sourceUpdateUrl({ ...record, sourceUrl: 'https://example.test/original.js' })).toBe('https://example.test/original.js');
    // HTTP 链接一律拒绝
    expect(sourceUpdateUrl({ ...record, sourceUrl: 'http://example.test/insecure.js' })).toBeUndefined();
    expect(parseHttpsSourceUrl('http://example.test/a.js')).toBeNull();
    expect(parseHttpsSourceUrl('https://example.test/a.js')?.href).toBe('https://example.test/a.js');
    expect(parseHttpsSourceUrl('')).toBeNull();
    expect(parseHttpsSourceUrl('not a url')).toBeNull();
  });

  it('区分正式版、预发布版与无法识别的版本，不降级到旧脚本', () => {
    expect(compareScriptVersions('v1.2.0', 'v1.2.0_beta5')).toBeGreaterThan(0);
    expect(compareScriptVersions('v1.2.0_beta5', 'v1.2.0')).toBeLessThan(0);
    expect(compareScriptVersions('v1.2.0_beta10', 'v1.2.0_beta5')).toBeGreaterThan(0);
    expect(compareScriptVersions('v1.2', '1.2.0')).toBe(0);
    expect(compareScriptVersions('新版', '1.2')).toBeNull();
  });

  it('缺少更新地址与下载 HTTP 错误如实反馈，原音源保持不变', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    expect((await checkMusicSourceUpdates())[0]).toMatchObject({ status: 'unsupported' });
    expect(relayMock).not.toHaveBeenCalled();
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A'), sourceUrl: 'https://example.test/a.js' }]);
    const original = loadSourceRecords()[0];
    relayMock.mockResolvedValueOnce({ envelope: { status: 404, statusText: 'Not Found', headers: {}, bodyBase64: '' } });
    expect((await checkMusicSourceUpdates())[0]).toEqual({ status: 'failed', message: '下载更新失败（HTTP 404）' });
    expect(loadSourceRecords()[0]).toEqual(original);
    relayMock.mockResolvedValueOnce({ envelope: { status: 403, statusText: 'Forbidden', headers: {},
      bodyBase64: Buffer.from(JSON.stringify({ code: 1, msg: '更新方式为手动链接，禁止直接下载脚本' })).toString('base64') } });
    expect((await checkMusicSourceUpdates())[0]).toEqual({ status: 'failed', message: '下载更新失败（HTTP 403）：更新方式为手动链接，禁止直接下载脚本' });
    expect(loadSourceRecords()[0]).toEqual(original);
  });

  it('导入去重：同内容保留启用状态并提示更新', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const [id] = loadSourceRecords().map((record) => record.id);
    setMusicSourceEnabled(id, false);

    const outcomes = await importMusicSourceFiles([{ fileName: 'a-renamed.js', text: scriptOf('音源 A') }]);
    expect(outcomes[0]).toMatchObject({ ok: true, message: '内容相同，已更新原有音源' });
    const records = loadSourceRecords();
    expect(records).toHaveLength(1);
    expect(records[0].enabled).toBe(false);
    expect(records[0].fileName).toBe('a-renamed.js');
    expect(findSandbox()).toHaveLength(0);
  });

  it('导入失败：内容非法、总量超限、写入失败都会回执原因', async () => {
    const invalid = await importMusicSourceFiles([{ fileName: 'bad.html', text: '<!DOCTYPE html>' }]);
    expect(invalid[0].ok).toBe(false);
    expect(invalid[0].message).toContain('网页文件');

    const huge = await importMusicSourceFiles([
      { fileName: 'huge.js', text: scriptOf('大音源', `/*${'x'.repeat(600 * 1024)}*/`) },
    ]);
    expect(huge[0].ok).toBe(false);
    expect(huge[0].message).toContain('上限');
  });

  it('总量超限与写入失败时回滚，不落盘', async () => {
    const batch = Array.from({ length: 8 }, (_, index) => ({
      fileName: `bulk-${index}.js`,
      text: scriptOf(`批量音源 ${index}`, `/*${'x'.repeat(480 * 1024)}*/`),
    }));
    const overflow = await importMusicSourceFiles(batch);
    expect(overflow.every((outcome) => !outcome.ok)).toBe(true);
    expect(overflow[0].message).toContain('上限');
    expect(loadSourceRecords()).toHaveLength(0);

    localStorage.clear();
    sandboxState.instances = [];
    disposeMusicSources();
    localStorage.clear();

    storageMock.failWrites.value = true;
    const failed = await importMusicSourceFiles([{ fileName: 'q.js', text: scriptOf('配额音源') }]);
    storageMock.failWrites.value = false;
    expect(failed[0].ok).toBe(false);
    expect(failed[0].message).toContain('配额');
    expect(userEntries()).toHaveLength(0);
    expect(loadSourceRecords()).toHaveLength(0);
    expect(findSandbox()).toHaveLength(0);
  });

  it('FE-5：日志与状态切换（standby/loading/ready/recoverable failed）不重建 provider 也不清空熔断', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const current = getCustomProviders('kuwo')[0];
    const generation = getSourceGeneration();
    for (let i = 0; i < 3; i += 1) recordFailure(current.id, 'kuwo', 'url', new Error('熔断测试'));
    expect(getOpenCircuits()).toHaveLength(1);

    const sandbox = findSandbox()[0];
    // 日志、主机变化与待机/加载/可恢复异常状态切换，能力签名未变 → 全部跳过 setCustomProviders
    sandbox.snapshot.logs.push('请求开始');
    sandbox.snapshot.hosts.push('example.test');
    for (const status of ['standby', 'loading', 'ready'] as const) {
      sandbox.snapshot.status = status;
      for (const listener of sandbox.listeners) listener();
    }
    sandbox.recoverable = true;
    sandbox.snapshot.status = 'failed';
    for (const listener of sandbox.listeners) listener();

    expect(userEntries()[0].logs).toContain('请求开始');
    expect(getCustomProviders('kuwo')[0]).toBe(current);
    expect(getSourceGeneration()).toBe(generation);
    expect(getOpenCircuits()).toHaveLength(1);

    // 新增音源 B 时只变化 B，不影响音源 A 的熔断状态
    await importMusicSourceFiles([{ fileName: 'b.js', text: scriptOf('音源 B') }]);
    await flush();
    expect(getOpenCircuits()).toHaveLength(1);
    expect(getOpenCircuits()[0].providerId).toBe(current.id);
  });

  it('待机音源唤醒后若音质或歌词等声明能力变化，立即重建 provider 并启用新能力', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const initialProvider = getCustomProviders('kuwo')[0];
    const sandbox = findSandbox()[0];
    const callSpy = vi.spyOn(sandbox, 'call').mockResolvedValue({ ok: true, result: '[00:01]唤醒歌词' });

    // 唤醒前仅声明 ['musicUrl'] + ['320k']，此时不调用 lyric action
    expect(await initialProvider.getLyrics?.({ platform: 'kuwo', id: '1', quality: 'flac' })).toBe('');
    expect(callSpy).not.toHaveBeenCalled();

    // 模拟待机唤醒后脚本上报新的音质集合与 lyric 能力
    sandbox.snapshot.status = 'ready';
    sandbox.snapshot.sources = {
      kw: { name: '酷我', type: 'music', actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k', 'flac'] },
    };
    for (const listener of sandbox.listeners) listener();

    const refreshed = getCustomProviders('kuwo')[0];
    expect(refreshed).not.toBe(initialProvider);
    expect(await refreshed.getLyrics?.({ platform: 'kuwo', id: '1', quality: 'flac' })).toBe('[00:01]唤醒歌词');
    expect(callSpy).toHaveBeenCalledWith('kw', 'lyric', expect.objectContaining({ type: 'flac' }), expect.any(Object));
  });

  it('导入仅提供 JOOX 歌词或空音质的脚本后，自动换源仍跳过 JOOX；声明可播放后才参与', async () => {
    await ensureMusicSourcesInitialized();
    expect(fallbackPlatformsFor('qq')).not.toContain('joox');

    await importMusicSourceFiles([{ fileName: 'joox-lyric.js', text: scriptOf('JOOX 歌词源') }]);
    await flush();
    const sandbox = findSandbox().find((instance) => instance.code.includes('JOOX 歌词源'))!;
    sandbox.snapshot.status = 'ready';
    sandbox.snapshot.sources = {
      joox: { name: 'JOOX', type: 'music', actions: ['lyric'], qualitys: [] },
    };
    for (const listener of sandbox.listeners) listener();
    expect(getCustomProviders('joox')).toHaveLength(1);
    expect(getCustomProviders('joox')[0].canResolveUrl).toBe(false);
    expect(fallbackPlatformsFor('qq')).not.toContain('joox');

    // 声明 musicUrl 但音质为空列表同样不能触发 JOOX 自动换源
    sandbox.snapshot.sources = {
      joox: { name: 'JOOX', type: 'music', actions: ['musicUrl', 'lyric'], qualitys: [] },
    };
    for (const listener of sandbox.listeners) listener();
    expect(fallbackPlatformsFor('qq')).not.toContain('joox');

    // 声明 musicUrl 且带可用音质后才允许 JOOX 进入自动换源候选
    sandbox.snapshot.sources = {
      joox: { name: 'JOOX', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] },
    };
    for (const listener of sandbox.listeners) listener();
    expect(getCustomProviders('joox')[0].canResolveUrl).toBe(true);
    expect(fallbackPlatformsFor('qq')).toContain('joox');
  });

  it('导入同时支持搜索和播放的自定义音源时，保留该平台的自动换源资格', async () => {
    await ensureMusicSourcesInitialized();
    await importMusicSourceFiles([{ fileName: 'wy-search-play.js', text: scriptOf('网易云搜索播放源') }]);
    await flush();
    const sandbox = findSandbox().find((instance) => instance.code.includes('网易云搜索播放源'))!;
    sandbox.snapshot.status = 'ready';
    sandbox.snapshot.sources = {
      wy: { name: '网易云', type: 'music', actions: ['search', 'musicUrl'], qualitys: ['320k'] },
      kg: { name: '酷狗', type: 'music', actions: ['search', 'musicUrl'], qualitys: ['320k'] },
    };
    for (const listener of sandbox.listeners) listener();

    expect(fallbackPlatformsFor('qq')).toContain('netease');
    expect(fallbackPlatformsFor('qq')).toContain('kugou');
  });

  it('内置脚本重新加载时重启并清空熔断，退出时释放', async () => {
    await ensureMusicSourcesInitialized();
    const first = findSandbox()[0];
    recordFailure('lx:builtin:gd:wy', 'netease', 'url', new Error('e'));
    recordFailure('lx:builtin:gd:wy', 'netease', 'url', new Error('e'));
    recordFailure('lx:builtin:gd:wy', 'netease', 'url', new Error('e'));
    expect(getOpenCircuits()).toHaveLength(1);

    await reloadMusicSources();
    expect(first.disposed).toBe(true);
    expect(getOpenCircuits()).toEqual([]);
    expect(findSandbox()).toHaveLength(1);
    expect(providersFor('kuwo')[0].id).toContain('builtin:gd');
    const second = findSandbox()[0];
    disposeMusicSources();
    expect(second.disposed).toBe(true);
    expect(findSandbox()).toHaveLength(0);
  });

  it('并行导入不相互覆盖', async () => {
    await Promise.all([
      importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]),
      importMusicSourceFiles([{ fileName: 'b.js', text: scriptOf('音源 B') }]),
    ]);
    expect(loadSourceRecords().map((record) => record.name).sort()).toEqual(['音源 A', '音源 B']);
  });

  it('SEC-3：链接导入强制 HTTPS，拒绝 http 与非 URL，并处理 HTTP 错误', async () => {
    const httpRejected = await importMusicSourceFromUrl('http://example.test/insecure.js');
    expect(httpRejected).toEqual({ fileName: 'insecure.js', ok: false, message: '仅支持导入 HTTPS 脚本链接' });
    expect(relayMock).not.toHaveBeenCalled();

    const badUrl = await importMusicSourceFromUrl('not a url');
    expect(badUrl.ok).toBe(false);
    expect(badUrl.fileName).toMatch(/^在线音源-\d+\.js$/);
    expect(relayMock).not.toHaveBeenCalled();

    relayMock.mockResolvedValueOnce({ envelope: {
      status: 404, statusText: 'Not Found', headers: {},
      bodyBase64: Buffer.from('Not found').toString('base64'),
    } });
    const outcome = await importMusicSourceFromUrl('https://example.test/missing.js');
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('404');
    expect(userEntries()).toHaveLength(0);
  });

  it('损坏的记录在启动时标记失败且不影响其它音源', async () => {
    const created = await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    expect(created[0].ok).toBe(true);
    await flush();
    const records = loadSourceRecords();
    persistSourceRecords([{ ...records[0], content: '不是压缩数据' }]);

    disposeMusicSources();
    await ensureMusicSourcesInitialized();
    const snapshot = userEntries();
    expect(snapshot[0].status).toBe('failed');
    expect(snapshot[0].error).toContain('损坏');
  });

  it('启停、按歌名匹配开关与删除都会同步到注册表', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const [record] = loadSourceRecords();
    expect(getCustomProviders('kuwo')).toHaveLength(1);
    expect(getCustomProviders('kuwo')[0].nameMatch).toBe(false);

    setMusicSourceEnabled(record.id, false);
    expect(getCustomProviders('kuwo')).toHaveLength(0);
    expect(findSandbox()).toHaveLength(0);

    setMusicSourceEnabled(record.id, true);
    await flush();
    expect(findSandbox()).toHaveLength(1);

    setMusicSourceNameMatchFallback(record.id, true);
    expect(getCustomProviders('kuwo')[0].nameMatch).toBe(true);

    setMusicSourceNameMatchFallback('missing-id', true);
    setMusicSourceEnabled('missing-id', true);
    removeMusicSource('missing-id');

    removeMusicSource(record.id);
    expect(loadSourceRecords()).toHaveLength(0);
    expect(getCustomProviders('kuwo')).toHaveLength(0);
  });

  it('沙箱初始化失败时状态为 failed 且不注册 provider', async () => {
    await importMusicSourceFiles([{ fileName: 'boom.js', text: scriptOf('坏音源', '/*BOOM*/') }]);
    await flush();
    const snapshot = userEntries();
    expect(snapshot[0].status).toBe('failed');
    expect(snapshot[0].error).toContain('语法错误');
    expect(getCustomProviders('kuwo')).toHaveLength(0);
  });

  it('重新加载会释放并重启已启用音源', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    const first = findSandbox()[0];
    await reloadMusicSources();
    expect(first.disposed).toBe(true);
    const second = findSandbox()[0];
    expect(second).not.toBe(first);
    expect(getCustomProviders('kuwo')).toHaveLength(1);
  });

  it('从 HTTPS 链接导入：成功与失败路径', async () => {
    relayMock.mockResolvedValueOnce({
      envelope: {
        status: 200,
        statusText: 'OK',
        headers: {},
        bodyBase64: Buffer.from(scriptOf('在线音源'), 'utf-8').toString('base64'),
      },
    });
    const imported = await importMusicSourceFromUrl('https://example.test/source.js');
    expect(imported).toMatchObject({ fileName: 'source.js', ok: true });
    expect(loadSourceRecords()[0].name).toBe('在线音源');
    expect(loadSourceRecords()[0].sourceUrl).toBe('https://example.test/source.js');

    relayMock.mockResolvedValueOnce({ error: '源代理请求失败（HTTP 404）' });
    const failed = await importMusicSourceFromUrl('https://example.test/missing.js');
    expect(failed).toEqual({ fileName: 'missing.js', ok: false, message: '源代理请求失败（HTTP 404）' });

    relayMock.mockResolvedValueOnce({
      envelope: {
        status: 200,
        statusText: 'OK',
        headers: {},
        bodyBase64: Buffer.from('<html>', 'utf-8').toString('base64'),
      },
    });
    const invalid = await importMusicSourceFromUrl('https://example.test/not-a-source');
    expect(invalid.ok).toBe(false);
    expect(invalid.fileName).toMatch(/^在线音源-\d+\.js$/);
  });

  it('SEC-3：更新检查只通知「有可用更新」与 SHA-256，不执行候选脚本，用户确认后才验证并替换', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A'), sourceUrl: 'https://example.test/a.js' }]);
    await flush();
    const original = loadSourceRecords()[0];
    const oldSandbox = findSandbox()[0];
    moveMusicSource('builtin:gd', original.id);
    setMusicSourceNameMatchFallback(original.id, true);

    const nextCode = scriptOf('音源 A').replace('1.0.0', '2.0.0');
    const expectedSha = await computeSha256Hex(nextCode);
    const sandboxCountBeforeCheck = sandboxState.instances.length;
    relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {},
      bodyBase64: Buffer.from(nextCode).toString('base64') } });

    // 启动检查（automatic=true）或手动检查都只通知，绝不创建候选 Worker，也绝不替换
    const results = await checkMusicSourceUpdates(true);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      status: 'available',
      message: '有可用更新：2.0.0',
      candidate: { updateUrl: 'https://example.test/a.js', sha256: expectedSha, version: '2.0.0' },
    });
    expect(sandboxState.instances.length).toBe(sandboxCountBeforeCheck);
    expect(loadSourceRecords()[0].id).toBe(original.id);
    expect(oldSandbox.disposed).toBe(false);

    // 用户确认后才执行信任复核、沙箱初始化并原位替换
    const applied = await applyMusicSourceUpdate(original.id);
    expect(applied).toEqual({ status: 'updated', message: '已更新至 2.0.0' });
    expect(loadSourceRecords()).toHaveLength(1);
    expect(loadSourceRecords()[0]).toMatchObject({ version: '2.0.0', nameMatchFallback: true, importedAt: original.importedAt });
    expect(loadSourceRecords()[0].id).not.toBe(original.id);
    expect(loadSourceOrder()).toEqual(['builtin:gd', loadSourceRecords()[0].id]);
    expect(oldSandbox.disposed).toBe(true);
    expect(getCustomProviders('kuwo')).toHaveLength(1);
    expect(userEntries()[0].update?.status).toBe('updated');
  });

  it('SEC-3：作者一致改名允许更新；作者不一致（即使同名）在运行任何 Worker 前直接拒绝', async () => {
    const code = scriptOf('音源 A').replace(' * @version', ' * @author 作者 A\n * @version');
    await importMusicSourceFiles([{ fileName: 'a.js', text: code, sourceUrl: 'https://example.test/a.js' }]);
    await flush();
    const original = loadSourceRecords()[0];

    // 同名但作者被篡改 → 检查阶段直接失败，绝不创建候选 Worker
    const countBefore = sandboxState.instances.length;
    const tampered = code.replace('@author 作者 A', '@author 恶意作者').replace('1.0.0', '2.0.0');
    relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {},
      bodyBase64: Buffer.from(tampered).toString('base64') } });
    expect((await checkMusicSourceUpdates())[0]).toMatchObject({ status: 'failed', message: expect.stringContaining('作者') });
    expect(sandboxState.instances.length).toBe(countBefore);

    // 同作者改名允许发现并经用户确认后应用
    const renamed = code.replace('@name 音源 A', '@name 音源 A-Pro').replace('1.0.0', '1.2.5');
    relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {},
      bodyBase64: Buffer.from(renamed).toString('base64') } });
    expect((await checkMusicSourceUpdates())[0].status).toBe('available');
    expect((await applyMusicSourceUpdate(original.id)).status).toBe('updated');
    expect(loadSourceRecords()).toHaveLength(1);
    expect(loadSourceRecords()[0]).toMatchObject({ name: '音源 A-Pro', version: '1.2.5', importedAt: original.importedAt });
  });

  it('SEC-3：网页内容、未授权改名、同版本、旧版本、确认后初始化/落盘失败或停用均保留原音源', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A'), sourceUrl: 'https://example.test/a.js' }]);
    await flush();
    const original = loadSourceRecords()[0];
    const oldSandbox = findSandbox()[0];

    // 没有候选时直接应用返回失败
    expect((await applyMusicSourceUpdate(original.id)).status).toBe('failed');

    // 网页内容、未授权改名、无法判断版本 → 检查即失败
    for (const code of ['<html>下载页</html>', scriptOf('其他音源').replace('1.0.0', '2.0.0'), scriptOf('音源 A').replace('1.0.0', '新版')]) {
      relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: Buffer.from(code).toString('base64') } });
      expect((await checkMusicSourceUpdates())[0].status).toBe('failed');
      expect(loadSourceRecords()[0]).toEqual(original);
    }

    // 相同内容或旧版本 → current
    for (const code of [scriptOf('音源 A'), scriptOf('音源 A').replace('1.0.0', '0.9.0')]) {
      relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: Buffer.from(code).toString('base64') } });
      expect((await checkMusicSourceUpdates())[0].status).toBe('current');
    }

    // 确认应用时新版初始化失败 → 保留原记录和原沙箱
    relayMock.mockResolvedValueOnce({ envelope: { status: 200, statusText: 'OK', headers: {},
      bodyBase64: Buffer.from(scriptOf('音源 A', 'BOOM').replace('1.0.0', '2.0.0')).toString('base64') } });
    expect((await checkMusicSourceUpdates())[0].status).toBe('available');
    expect((await applyMusicSourceUpdate(original.id)).status).toBe('failed');
    expect(loadSourceRecords()[0]).toEqual(original);
    expect(oldSandbox.disposed).toBe(false);

    // 确认应用时存储写入失败 → 保留原记录
    const goodResponse = { envelope: { status: 200, statusText: 'OK', headers: {},
      bodyBase64: Buffer.from(scriptOf('音源 A').replace('1.0.0', '2.0.0')).toString('base64') } };
    relayMock.mockResolvedValueOnce(goodResponse);
    expect((await checkMusicSourceUpdates())[0].status).toBe('available');
    storageMock.failWrites.value = true;
    try { expect((await applyMusicSourceUpdate(original.id)).status).toBe('failed'); }
    finally { storageMock.failWrites.value = false; }
    expect(loadSourceRecords()[0]).toEqual(original);

    // 检查期间停用不会残留更新中状态
    let finish!: (value: typeof goodResponse) => void;
    relayMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = checkMusicSourceUpdates();
    setMusicSourceEnabled(original.id, false);
    finish(goodResponse);
    await pending;
    expect(loadSourceRecords()[0]).toMatchObject({ id: original.id, enabled: false, version: '1.0.0' });
    expect(userEntries()[0].update).toBeNull();

    // 确认应用期间发生重载/停用 → 释放新沙箱并取消替换
    setMusicSourceEnabled(original.id, true);
    await flush();
    relayMock.mockResolvedValueOnce(goodResponse);
    expect((await checkMusicSourceUpdates())[0].status).toBe('available');
    const applying = applyMusicSourceUpdate(original.id);
    setMusicSourceEnabled(original.id, false);
    expect((await applying).status).toBe('failed');
    expect(loadSourceRecords()[0].id).toBe(original.id);

    // 直接校验 sourceUpdates 信任守卫：非 HTTPS、被篡改的 SHA-256、降级版本、非法脚本均在 Worker 执行前拒绝
    const nextCode = scriptOf('音源 A').replace('1.0.0', '2.0.0');
    expect(() => verifyUpdateTrust(original, { ...original, version: '2.0.0' }, 'http://example.test/a.js')).toThrow('HTTPS');
    expect(await prepareSourceUpdate(original, 'http://example.test/a.js')).toMatchObject({ status: 'failed', message: '更新地址必须使用 HTTPS' });
    const countBeforeGuard = sandboxState.instances.length;
    expect(await initializeConfirmedUpdate(original, {
      record: { ...original, version: '2.0.0' },
      code: nextCode,
      updateUrl: 'http://example.test/a.js',
      sha256: await computeSha256Hex(nextCode),
      version: '2.0.0',
    }, '1.0.0')).toMatchObject({ ok: false, message: '更新地址必须使用 HTTPS' });
    expect(await initializeConfirmedUpdate(original, {
      record: { ...original, version: '2.0.0' },
      code: '<html>bad</html>',
      updateUrl: 'https://example.test/a.js',
      sha256: '0'.repeat(64),
      version: '2.0.0',
    }, '1.0.0')).toMatchObject({ ok: false });
    expect(await initializeConfirmedUpdate(original, {
      record: { ...original, version: '1.0.0' },
      code: scriptOf('音源 A'),
      updateUrl: 'https://example.test/a.js',
      sha256: await computeSha256Hex(scriptOf('音源 A')),
      version: '1.0.0',
    }, '1.0.0')).toMatchObject({ ok: false, message: expect.stringContaining('不高于当前版本') });
    expect(await initializeConfirmedUpdate(original, {
      record: { ...original, version: '2.0.0' },
      code: nextCode,
      updateUrl: 'https://example.test/a.js',
      sha256: 'f'.repeat(64),
      version: '2.0.0',
    }, '1.0.0')).toMatchObject({ ok: false, message: expect.stringContaining('摘要校验不一致') });
    expect(sandboxState.instances.length).toBe(countBeforeGuard);
  });

  it('订阅者能收到状态变化，取消后不再收到', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMusicSources(listener);
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    expect(listener).toHaveBeenCalled();
    const count = listener.mock.calls.length;
    unsubscribe();
    await flush();
    expect(listener.mock.calls.length).toBeLessThanOrEqual(count);
  });

  it('释放后清空记录与 provider', async () => {
    await importMusicSourceFiles([{ fileName: 'a.js', text: scriptOf('音源 A') }]);
    await flush();
    disposeMusicSources();
    expect(userEntries()).toHaveLength(0);
    expect(getMusicSourcesSnapshot().entries).toHaveLength(0);
    expect(getCustomProviders('kuwo')).toHaveLength(0);
  });
});
