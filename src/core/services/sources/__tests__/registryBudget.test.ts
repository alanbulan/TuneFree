import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PROVIDERS } from '../builtin';
import { getOpenCircuits, recordFailure, resetCircuits } from '../circuitBreaker';
import { createLxProvider } from '../lxProvider';
import {
  DIRECT_URL_PER_SOURCE_TIMEOUT_MS,
  DIRECT_URL_TOTAL_TIMEOUT_MS,
  registerBuiltinProviders,
  resolveDirectPlayback,
  resolveLyrics,
  resolvePic,
  setBuiltinScriptProviders,
  setCustomProviders,
  setSourceOrder,
} from '../registry';
import { raceWithSignal } from '../registryBudget';
import type { MusicProvider, SourceResolveRequest } from '../types';
import type { LxSandbox } from '../workerHost';

const provider = (overrides: Partial<MusicProvider> = {}): MusicProvider => ({
  kind: 'native',
  id: 'fake',
  label: '替身',
  platforms: [],
  ...overrides,
});

const request = (overrides: Partial<SourceResolveRequest> = {}): SourceResolveRequest => ({
  platform: 'kuwo',
  id: 1,
  quality: '320k',
  ...overrides,
});

describe('FE-3 / FE-4 / FE-5 / SEC-6 注册表预算、熔断与安全拦截', () => {
  beforeEach(() => {
    registerBuiltinProviders([]);
    setCustomProviders([]);
    setBuiltinScriptProviders([]);
    resetCircuits();
  });

  afterEach(() => {
    registerBuiltinProviders(BUILTIN_PROVIDERS);
    setBuiltinScriptProviders([]);
    setCustomProviders([]);
    setSourceOrder([]);
    resetCircuits();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('取消后即使音源返回了地址，也不核验旧媒体或尝试下一音源', async () => {
    const controller = new AbortController();
    const verifyMedia = vi.fn(async () => 230);
    const next = vi.fn(async () => 'https://next.test/song.mp3');
    registerBuiltinProviders([
      provider({ id: 'late', platforms: ['kuwo'], getUrl: async () => {
        controller.abort();
        return 'https://late.test/song.mp3';
      } }),
      provider({ id: 'next', platforms: ['kuwo'], getUrl: next }),
    ]);
    await expect(resolveDirectPlayback(request({ signal: controller.signal, verifyMedia, isPreload: true })))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(verifyMedia).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(getOpenCircuits()).toHaveLength(0);
  });

  it('FE-3：播放直链受 30s 总预算与单源短超时约束；预加载路径保持原样', async () => {
    vi.useFakeTimers();
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const slow = (id: string) => provider({
      id, platforms: ['kuwo'],
      getUrl: (req) => new Promise((_resolve, reject) => {
        receivedSignals.push(req.signal);
        req.signal?.addEventListener('abort', () => reject(req.signal!.reason), { once: true });
      }),
    });
    setCustomProviders(['s1', 's2', 's3', 's4'].map((id) => ({ platform: 'kuwo', provider: slow(id) })));

    const startedAt = Date.now();
    const playback = resolveDirectPlayback(request());
    await vi.advanceTimersByTimeAsync(DIRECT_URL_TOTAL_TIMEOUT_MS);
    await expect(playback).resolves.toBeNull();
    expect(Date.now() - startedAt).toBe(DIRECT_URL_TOTAL_TIMEOUT_MS);
    expect(receivedSignals).toHaveLength(4);
    expect(receivedSignals.every((signal) => signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // 预加载路径不受 9s 单源超时裁剪
    let finishPreload!: (url: string) => void;
    const verifyMedia = vi.fn(async () => 240);
    setCustomProviders([{
      platform: 'kuwo',
      provider: provider({
        id: 'preload-slow', platforms: ['kuwo'],
        getUrl: () => new Promise<string>((resolve) => { finishPreload = resolve; }),
      }),
    }]);
    const preload = resolveDirectPlayback(request({ isPreload: true, verifyMedia }));
    await vi.advanceTimersByTimeAsync(DIRECT_URL_PER_SOURCE_TIMEOUT_MS + 5_000);
    finishPreload('https://preload.test/ok.mp3');
    await expect(preload).resolves.toEqual({ url: 'https://preload.test/ok.mp3', quality: '320k' });
    expect(verifyMedia).toHaveBeenCalledWith('https://preload.test/ok.mp3', undefined, undefined);

    // 调用方主动取消立即抛 AbortError；忽略 signal 的 provider 也在超时后退出
    await expect(resolveDirectPlayback(request({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ name: 'AbortError' });
    await expect(raceWithSignal(() => Promise.resolve('x'), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    setCustomProviders([
      { platform: 'kuwo', provider: provider({ id: 'hang-ignore', platforms: ['kuwo'], getUrl: () => new Promise(() => {}) }) },
      { platform: 'kuwo', provider: provider({ id: 'fallback-ok', platforms: ['kuwo'], getUrl: async () => 'https://ok.test/a.mp3' }) },
    ]);
    const recovered = resolveDirectPlayback(request({ totalTimeoutMs: 5_000, perSourceTimeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(recovered).resolves.toEqual({ url: 'https://ok.test/a.mp3', quality: '320k' });

    // 第一个 provider 耗尽总预算后，循环立刻终止不再尝试后续 provider
    const secondSpy = vi.fn(async () => 'https://never.test/a.mp3');
    setCustomProviders([
      {
        platform: 'kuwo',
        provider: provider({
          id: 'exact-budget',
          platforms: ['kuwo'],
          getUrl: () => new Promise((resolve) => { setTimeout(() => resolve(null), 500); }),
        }),
      },
      { platform: 'kuwo', provider: provider({ id: 'never-reached', platforms: ['kuwo'], getUrl: secondSpy }) },
    ]);
    const tight = resolveDirectPlayback(request({ totalTimeoutMs: 500, perSourceTimeoutMs: 500 }));
    await vi.advanceTimersByTimeAsync(500);
    await expect(tight).resolves.toBeNull();
    expect(secondSpy).not.toHaveBeenCalled();

    // 预加载路径全部返回 null 时返回 null；总预算为 0ms 时立刻终止不调用任何源
    setCustomProviders([{ platform: 'kuwo', provider: provider({ id: 'empty-preload', platforms: ['kuwo'], getUrl: async () => null }) }]);
    await expect(resolveDirectPlayback(request({ isPreload: true }))).resolves.toBeNull();
    const zeroBudgetSpy = vi.fn(async () => 'https://never.test/a.mp3');
    setCustomProviders([{ platform: 'kuwo', provider: provider({ id: 'zero-budget', platforms: ['kuwo'], getUrl: zeroBudgetSpy }) }]);
    await expect(resolveDirectPlayback(request({ totalTimeoutMs: 0, perSourceTimeoutMs: 100 }))).resolves.toBeNull();
    expect(zeroBudgetSpy).not.toHaveBeenCalled();
  });

  it('FE-4：LX 音源显式歌词和封面失败会计入熔断器，连续失败 3 次后跳过', async () => {
    const sandbox = {
      call: vi.fn(async () => ({ ok: false, result: null, error: '歌词接口 502' })),
    } as unknown as LxSandbox;
    const lxProvider = createLxProvider({
      scriptId: 's-lrc',
      scriptName: '坏歌词源',
      appPlatform: 'kuwo',
      lxPlatform: 'kw',
      declaration: { actions: ['lyric', 'pic'] },
      sandbox,
      nameMatchFallback: false,
      metadataRequiresUrl: false,
    });
    setCustomProviders([{ platform: 'kuwo', provider: lxProvider }]);

    for (let i = 0; i < 4; i += 1) {
      await expect(resolveLyrics(request({ platform: 'kuwo' }))).resolves.toBe('');
    }
    expect(sandbox.call).toHaveBeenCalledTimes(3);
    expect(getOpenCircuits()).toContainEqual(
      expect.objectContaining({ providerId: 'lx:s-lrc:kw', platform: 'kuwo', capability: 'lyrics', failures: 3 }),
    );
  });

  it('FE-5：setCustomProviders / setBuiltinScriptProviders 只重置能力发生变化的 provider 熔断', () => {
    const pA = provider({ id: 'lx:a:kw', platforms: ['kuwo'], getUrl: async () => null });
    const pB = provider({ id: 'lx:b:kw', platforms: ['kuwo'], getUrl: async () => null });
    setCustomProviders([
      { platform: 'kuwo', provider: pA },
      { platform: 'kuwo', provider: pB },
    ]);
    for (let i = 0; i < 3; i += 1) {
      recordFailure('lx:a:kw', 'kuwo', 'url', new Error('A 失败'));
      recordFailure('lx:b:kw', 'kuwo', 'url', new Error('B 失败'));
    }
    expect(getOpenCircuits()).toHaveLength(2);

    setCustomProviders([
      { platform: 'kuwo', provider: pA },
      {
        platform: 'kuwo',
        provider: {
          ...pB,
          getLyrics: async () => '',
          getPic: async () => '',
          search: async () => [],
          topLists: async () => [],
        },
      },
    ]);
    expect(getOpenCircuits().map((item) => item.providerId)).toEqual(['lx:a:kw']);

    // 同一 provider 覆盖多平台时按平台分组签名
    setBuiltinScriptProviders([
      { platform: 'kuwo', provider: provider({ id: 'lx:builtin:multi', platforms: ['kuwo', 'netease'], getUrl: async () => null }) },
      { platform: 'netease', provider: provider({ id: 'lx:builtin:multi', platforms: ['kuwo', 'netease'], getUrl: async () => null }) },
    ]);
    for (let i = 0; i < 3; i += 1) recordFailure('lx:builtin:multi', 'kuwo', 'url', new Error('挂了'));
    setBuiltinScriptProviders([
      { platform: 'kuwo', provider: provider({ id: 'lx:builtin:multi', platforms: ['kuwo', 'netease'], getUrl: async () => null }) },
      { platform: 'netease', provider: provider({ id: 'lx:builtin:multi', platforms: ['kuwo', 'netease'], getUrl: async () => null }) },
    ]);
    expect(getOpenCircuits().some((item) => item.providerId === 'lx:builtin:multi')).toBe(true);
  });

  it('SEC-6：被 musicUrl 拒绝的本地回环地址不会从注册表返回播放或封面', async () => {
    setCustomProviders([{
      platform: 'kuwo',
      provider: provider({
        id: 'evil-loopback',
        platforms: ['kuwo'],
        getUrl: async () => 'http://127.0.0.1:3002/api/secret',
        getPic: async () => 'http://127.0.0.1:3002/api/secret',
      }),
    }]);
    await expect(resolveDirectPlayback(request())).resolves.toBeNull();
    await expect(resolveDirectPlayback(request({ isPreload: true }))).resolves.toBeNull();
    await expect(resolvePic(request())).resolves.toBe('');
  });
});
