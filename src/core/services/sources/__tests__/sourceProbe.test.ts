import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../__tests__/deferred';
import { buildSourceEntry, type MusicSourceEntry, type MusicSourcePlatform } from '../sourceEntry';
import { PROBE_CONCURRENCY, pickProbePlatform, probeMusicSource, probeMusicSources } from '../sourceProbe';
import type { LxSandbox, SandboxSnapshot } from '../workerHost';

type CallArgs = [string, string, Record<string, unknown>, { signal?: AbortSignal; verifyMusicUrl?: (url: string) => Promise<number> }];
type ProbeSandbox = Pick<LxSandbox, 'ensureReady' | 'getSnapshot'> & { call: (...args: CallArgs) => Promise<unknown> };

const sandboxes = vi.hoisted(() => new Map<string, ProbeSandbox>());
const verifyMedia = vi.hoisted(() => vi.fn(async () => 325));

vi.mock('../manager', () => ({
  getMusicSourceSandbox: (id: string) => sandboxes.get(id),
}));
vi.mock('../playbackVerification', () => ({ verifySourceMedia: verifyMedia }));

const platform = (appPlatform: string, lxPlatform: string, overrides: Partial<MusicSourcePlatform> = {}): MusicSourcePlatform => ({
  appPlatform, lxPlatform, actions: ['musicUrl'], ...overrides,
});

const entry = (id: string, platforms: MusicSourcePlatform[] = [platform('kuwo', 'kw')]): MusicSourceEntry => ({
  record: {
    id, name: id, version: '', author: '', description: '', homepage: '', fileName: `${id}.js`,
    content: '', enabled: true, nameMatchFallback: false, importedAt: 0, bytes: 0,
  },
  status: 'ready', error: '', platforms, updateAlert: null, hosts: [], logs: [], calls: [], update: null,
});

const readySnapshot = (sources: SandboxSnapshot['sources']): SandboxSnapshot => ({
  status: 'ready', sources, error: '', updateAlert: null, hosts: [], logs: [], calls: [],
});

const readySandbox = (call: ProbeSandbox['call'], sources?: SandboxSnapshot['sources']): ProbeSandbox => ({
  ensureReady: async () => {}, getSnapshot: () => readySnapshot(sources ?? { kw: {} }), call,
});

describe('sourceProbe', () => {
  beforeEach(() => sandboxes.clear());

  it('按固定顺序挑第一个声明了播放地址的平台', () => {
    expect(pickProbePlatform(entry('a', [platform('kuwo', 'kw'), platform('netease', 'wy')]))?.lxPlatform).toBe('wy');
    expect(pickProbePlatform(entry('b', [platform('netease', 'wy', { actions: ['lyric'] }), platform('migu', 'mg')]))?.lxPlatform).toBe('mg');
    expect(pickProbePlatform(entry('b', [platform('netease', 'wy', { qualitys: [] }), platform('migu', 'mg')]))?.lxPlatform).toBe('mg');
    expect(pickProbePlatform(entry('c', [platform('joox', 'joox')]))).toBeNull();
  });

  it('单个检测：直接调用沙箱 musicUrl，按声明挑音质并带上检测歌曲', async () => {
    const url = 'https://cdn.test/a.mp3';
    const call = vi.fn(async (...args: CallArgs) => ({ ok: true, result: url, error: '',
      mediaSeconds: await args[3].verifyMusicUrl?.(url) }));
    sandboxes.set('a', readySandbox(call, { tx: { qualitys: ['320k', 'flac'] } }));
    const result = await probeMusicSource(entry('a', [platform('qq', 'tx', { qualitys: ['320k', 'flac'] })]));
    expect(result).toMatchObject({ id: 'a', ok: true, skipped: false, message: '通过音频核验' });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    const [source, action, info] = call.mock.calls[0];
    // 检测音质 128k 未声明时沿用解析链路的回落规则（取最高已知音质）。
    expect([source, action, info.type]).toEqual(['tx', 'musicUrl', 'flac']);
    expect(info.musicInfo).toMatchObject({ songmid: '001yS0N33yPm1B', duration: 325, source: 'tx' });
    expect(info.musicInfo).not.toHaveProperty('strMediaMid');
    expect(verifyMedia).toHaveBeenCalledWith(url, 325, undefined);

    sandboxes.set('a', readySandbox(call, { kg: {} }));
    await probeMusicSource(entry('a', [platform('kugou', 'kg')]));
    expect(call.mock.calls[1][2]).toMatchObject({ type: '128k', musicInfo: { hash: 'c41e80a18d1448fa47086372999c7f43' } });
  });

  it('单个检测：没有可测平台、沙箱未运行、调用失败分别给出原因', async () => {
    expect(await probeMusicSource(entry('x', []))).toMatchObject({ ok: false, skipped: true, message: '没有可检测的平台' });
    expect(await probeMusicSource(entry('missing'))).toMatchObject({ ok: false, skipped: false, message: '音源未运行，请先启用或重新加载' });
    sandboxes.set('bad', readySandbox(async () => ({ ok: false, result: null, error: '接口返回 403' })));
    expect(await probeMusicSource(entry('bad'))).toMatchObject({ ok: false, message: '接口返回 403' });
    sandboxes.set('empty', readySandbox(async () => ({ ok: false, result: null, error: '' })));
    expect(await probeMusicSource(entry('empty'))).toMatchObject({ ok: false, message: '音源调用失败' });
  });

  it('待机后首次检测等到实时声明，只请求新音质一次', async () => {
    const wake = deferred<void>();
    let snapshot: SandboxSnapshot = { ...readySnapshot({ tx: { qualitys: ['320k'] } }), status: 'standby' };
    const call = vi.fn(async (..._args: CallArgs) => ({ ok: true }));
    sandboxes.set('a', { ensureReady: () => wake.promise, getSnapshot: () => snapshot, call });
    const pending = probeMusicSources([buildSourceEntry(entry('a').record, snapshot)]);
    expect(call).not.toHaveBeenCalled();
    snapshot = readySnapshot({ tx: { qualitys: ['128k'] } });
    wake.resolve();
    await expect(pending).resolves.toMatchObject([{ ok: true }]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0].slice(0, 3)).toEqual(['tx', 'musicUrl', expect.objectContaining({ type: '128k' })]);
  });

  it('按实时可播放的平台选检测曲，撤销播放或清空音质时跳过', async () => {
    const call = vi.fn(async (..._args: CallArgs) => ({ ok: true }));
    const stale = entry('a', [platform('netease', 'wy')]);
    sandboxes.set('a', readySandbox(call, { wy: { qualitys: [] }, tx: { actions: ['lyric'] }, kg: {} }));
    expect(await probeMusicSource(stale)).toMatchObject({ ok: true });
    expect(call.mock.calls[0][0]).toBe('kg');
    expect(call.mock.calls[0][2].musicInfo).toMatchObject({ source: 'kg', hash: 'c41e80a18d1448fa47086372999c7f43' });
    sandboxes.set('a', readySandbox(call, { wy: { qualitys: [] }, tx: { actions: ['lyric'] } }));
    expect(await probeMusicSource(stale)).toMatchObject({ ok: false, skipped: true });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('初始化失败上报沙箱原因，取消唤醒不再分发检测请求', async () => {
    const call = vi.fn(async () => ({ ok: true }));
    const sandbox = readySandbox(call);
    const failed: SandboxSnapshot = { ...sandbox.getSnapshot(), status: 'failed', error: '脚本初始化失败' };
    sandboxes.set('a', { ...sandbox, getSnapshot: () => failed });
    expect(await probeMusicSource(entry('a'))).toMatchObject({ ok: false, skipped: false, message: failed.error });
    const controller = new AbortController();
    const wake = deferred<void>();
    const ensureReady = vi.fn(() => wake.promise);
    sandboxes.set('a', { ...sandbox, ensureReady });
    const pending = probeMusicSources([entry('a')], { signal: controller.signal });
    expect(ensureReady).toHaveBeenCalledWith(controller.signal);
    controller.abort();
    wake.resolve();
    await expect(pending).resolves.toEqual([]);
    await expect(probeMusicSource(entry('a'), controller.signal)).rejects.toHaveProperty('name', 'AbortError');
    expect(ensureReady).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });

  it('批量检测限制并发、回报进度，异常记为失败', async () => {
    let running = 0;
    let peak = 0;
    const ids = ['a', 'b', 'c', 'd', 'e'];
    for (const id of ids) {
      sandboxes.set(id, readySandbox(async () => {
        running += 1; peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        if (id === 'd') throw new Error('沙箱已崩溃');
        return { ok: true, result: 'https://cdn.test/a.mp3', error: '' };
      }));
    }
    const progress: Array<[number, string[]]> = [];
    const results = await probeMusicSources(ids.map((id) => entry(id)), { onProgress: (done, active) => progress.push([done, active]) });
    expect(peak).toBe(PROBE_CONCURRENCY);
    expect(results).toHaveLength(5);
    expect(results.find((item) => item.id === 'd')).toMatchObject({ ok: false, message: '沙箱已崩溃' });
    expect(results.filter((item) => item.ok)).toHaveLength(4);
    expect(progress[0]).toEqual([0, ['a']]);
    expect(progress[progress.length - 1]).toEqual([5, []]);
    expect(await probeMusicSources([])).toEqual([]);
  });

  it('取消后不再启动新检测，进行中的调用被中止且不计入结果', async () => {
    const controller = new AbortController();
    const call = vi.fn((...args: CallArgs) => new Promise((_resolve, reject) => {
      args[3].signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    for (const id of ['a', 'b', 'c']) sandboxes.set(id, readySandbox(call));
    const pending = probeMusicSources(['a', 'b', 'c'].map((id) => entry(id)), { signal: controller.signal, concurrency: 1 });
    await Promise.resolve();
    controller.abort();
    expect(await pending).toEqual([]);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
