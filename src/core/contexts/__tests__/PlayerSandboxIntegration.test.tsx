import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PlayerProvider,
  usePlayerActions,
  usePlayerNowPlaying,
} from '../PlayerContext';
import type { Song } from '../../types';
import {
  isCircuitOpen,
  resetCircuits,
} from '../../services/sources/circuitBreaker';
import { createLxProvider } from '../../services/sources/lxProvider';
import {
  SANDBOX_INIT_TIMEOUT_MS,
  type HostToSandboxMessage,
  type SandboxToHostMessage,
} from '../../services/sources/protocol';
import {
  DIRECT_URL_PER_SOURCE_TIMEOUT_MS,
  registerBuiltinProviders,
  setBuiltinScriptProviders,
  setCustomProviders,
  setSourceOrder,
} from '../../services/sources/registry';
import { BUILTIN_PROVIDERS } from '../../services/sources/builtin';
import { SANDBOX_PING_TIMEOUT_MS } from '../../services/sources/sandboxHealth';
import { LxSandbox, type SandboxDependencies } from '../../services/sources/workerHost';

vi.mock('../../services/offlineDownloads', () => ({
  resolveOfflinePlayback: vi.fn().mockResolvedValue(null),
}));
vi.mock('../../services/recommendation', () => ({
  logRecommendationEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/sources/playbackVerification', async (original) => {
  const actual = await original<typeof import('../../services/sources/playbackVerification')>();
  return {
    ...actual,
    verifySourceMedia: vi.fn().mockResolvedValue(undefined),
  };
});

interface FakeWorkerControls {
  worker: Worker;
  posted: HostToSandboxMessage[];
  emit: (message: SandboxToHostMessage) => void;
  terminated: () => boolean;
}

const createFakeWorker = (
  onPost?: (message: HostToSandboxMessage, controls: FakeWorkerControls) => void,
): FakeWorkerControls => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const posted: HostToSandboxMessage[] = [];
  let terminated = false;
  const controls = {
    posted,
    emit: (message: SandboxToHostMessage) => {
      for (const listener of listeners.get('message') || []) listener({ data: message });
    },
    terminated: () => terminated,
  } as FakeWorkerControls;
  controls.worker = {
    postMessage: (message: HostToSandboxMessage) => {
      posted.push(message);
      onPost?.(message, controls);
    },
    addEventListener: (type: string, listener: (event: never) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener as (event: unknown) => void);
    },
    removeEventListener: (type: string, listener: (event: never) => void) => {
      listeners.get(type)?.delete(listener as (event: unknown) => void);
    },
    terminate: () => {
      terminated = true;
    },
  } as unknown as Worker;
  return controls;
};

const announceReady = (
  controls: FakeWorkerControls,
  actions: string[] = ['musicUrl'],
) => {
  controls.emit({ kind: 'ready', version: '1.0.0' });
  controls.emit({ kind: 'loaded' });
  controls.emit({
    kind: 'send',
    event: 'inited',
    data: { sources: { wy: { name: '网易', qualitys: ['320k'], actions } } },
  });
};

const audioInstances: FakeAudio[] = [];

class FakeAudio extends EventTarget {
  src = '';
  paused = true;
  currentTime = 0;
  duration = 180;
  playbackRate = 1;
  preload = '';
  crossOrigin: string | null = null;
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  load = vi.fn();
  removeAttribute = vi.fn(() => {
    this.src = '';
  });
  constructor() {
    super();
    audioInstances.push(this);
  }
}

const makeSong = (id: string, name: string): Song => ({
  id,
  name,
  artist: '测试歌手',
  album: '测试专辑',
  source: 'netease',
});

const META = (name: string) => ({
  name,
  description: '',
  version: '1.0.0',
  author: 'tester',
  homepage: '',
});

const sandboxes: LxSandbox[] = [];

describe('FE-8：真实 PlayerProvider 与音源沙箱端到端集成', () => {
  beforeEach(() => {
    localStorage.clear();
    audioInstances.length = 0;
    sandboxes.length = 0;
    resetCircuits();
    registerBuiltinProviders([]);
    setBuiltinScriptProviders([]);
    setCustomProviders([]);
    setSourceOrder([]);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network disabled in test')));
  });

  afterEach(() => {
    for (const sandbox of sandboxes) sandbox.dispose();
    sandboxes.length = 0;
    cleanup();
    setCustomProviders([]);
    setBuiltinScriptProviders([]);
    setSourceOrder([]);
    registerBuiltinProviders(BUILTIN_PROVIDERS);
    resetCircuits();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('超时且无心跳响应的沙箱会被终止并自动回退到下一个健康音源播放', async () => {
    vi.useFakeTimers();
    const hungWorkers: FakeWorkerControls[] = [];
    const healthyWorkers: FakeWorkerControls[] = [];

    const hungDeps: Partial<SandboxDependencies> = {
      createWorker: () => {
        // 死循环脚本：既不回应 invoke，也不回应 ping
        const controls = createFakeWorker();
        hungWorkers.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => 'blob:hung-worker',
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    };
    const healthyDeps: Partial<SandboxDependencies> = {
      createWorker: () => {
        const controls = createFakeWorker((message, current) => {
          if (message.kind === 'invoke') {
            current.emit({
              kind: 'invoke-result',
              callId: message.callId,
              result: 'https://audio.test/fallback-ok.mp3',
            });
          }
        });
        healthyWorkers.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => 'blob:healthy-worker',
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    };

    const hungSandbox = new LxSandbox({ code: 'hung', meta: META('卡死源') }, hungDeps);
    const healthySandbox = new LxSandbox({ code: 'healthy', meta: META('健康源') }, healthyDeps);
    sandboxes.push(hungSandbox, healthySandbox);

    const initHung = hungSandbox.initialize();
    announceReady(hungWorkers[0]);
    await initHung;

    const initHealthy = healthySandbox.initialize();
    announceReady(healthyWorkers[0]);
    await initHealthy;

    setSourceOrder(['hung', 'healthy']);
    setCustomProviders([
      {
        platform: 'netease',
        provider: createLxProvider({
          scriptId: 'hung',
          scriptName: '卡死源',
          appPlatform: 'netease',
          lxPlatform: 'wy',
          declaration: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] },
          sandbox: hungSandbox,
          nameMatchFallback: false,
        }),
      },
      {
        platform: 'netease',
        provider: createLxProvider({
          scriptId: 'healthy',
          scriptName: '健康源',
          appPlatform: 'netease',
          lxPlatform: 'wy',
          declaration: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] },
          sandbox: healthySandbox,
          nameMatchFallback: false,
        }),
      },
    ]);

    const view = renderHook(
      () => ({ actions: usePlayerActions(), now: usePlayerNowPlaying() }),
      { wrapper: PlayerProvider },
    );

    const playPromise = view.result.current.actions.playSong(makeSong('101', '测试曲目'));
    // 推进到播放路径单源超时 + 心跳探测超时（9s + 2s）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        DIRECT_URL_PER_SOURCE_TIMEOUT_MS + SANDBOX_PING_TIMEOUT_MS + 50,
      );
      await playPromise;
    });

    expect(hungWorkers[0].posted.some((m) => m.kind === 'ping')).toBe(true);
    expect(hungWorkers[0].terminated()).toBe(true);
    expect(view.result.current.now.isPlaying).toBe(true);
    expect(audioInstances[audioInstances.length - 1].src).toBe(
      'https://audio.test/fallback-ok.mp3',
    );

    // 补取歌词和封面会共同唤醒一次；重建仍无响应时应退出，备用音源继续播放。
    expect(hungWorkers).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(SANDBOX_INIT_TIMEOUT_MS + 1); });
    expect(hungWorkers[1].terminated()).toBe(true);
    expect(hungSandbox.getSnapshot().status).toBe('failed');
    expect(hungSandbox.canRecover()).toBe(false);
    expect(view.result.current.now.isPlaying).toBe(true);
  });

  it('解析中切歌立即中止上一首沙箱中继请求并释放并发槽位，第二首正常起播', async () => {
    const relaySignals: AbortSignal[] = [];
    const workers: FakeWorkerControls[] = [];

    const deps: Partial<SandboxDependencies> = {
      createWorker: () => {
        const controls = createFakeWorker((message, current) => {
          if (message.kind !== 'invoke') return;
          const payload = message.payload as { action?: string; info?: { musicInfo?: { songmid?: string } } };
          const songmid = payload?.info?.musicInfo?.songmid;
          if (songmid === '1') {
            // 第一首歌发起中继请求且故意挂起，模拟慢上游占槽
            current.emit({
              kind: 'request',
              callId: 'req-song-1',
              payload: {
                url: 'https://slow.test/song1',
                method: 'GET',
                headers: {},
                bodyBase64: '',
              },
            });
          } else if (songmid === '2') {
            current.emit({
              kind: 'invoke-result',
              callId: message.callId,
              result: 'https://audio.test/song-2.mp3',
            });
          }
        });
        workers.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => 'blob:switch-worker',
      revokeObjectUrl: () => {},
      relay: async (_payload, signal) => {
        if (!signal) throw new Error('expected abort signal');
        relaySignals.push(signal);
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          });
        });
      },
      appVersion: '1.0.0',
    };

    const sandbox = new LxSandbox({ code: 'switch', meta: META('切歌源') }, deps);
    sandboxes.push(sandbox);
    const init = sandbox.initialize();
    announceReady(workers[0]);
    await init;

    setSourceOrder(['switch']);
    setCustomProviders([
      {
        platform: 'netease',
        provider: createLxProvider({
          scriptId: 'switch',
          scriptName: '切歌源',
          appPlatform: 'netease',
          lxPlatform: 'wy',
          declaration: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] },
          sandbox,
          nameMatchFallback: false,
        }),
      },
    ]);

    const view = renderHook(
      () => ({ actions: usePlayerActions(), now: usePlayerNowPlaying() }),
      { wrapper: PlayerProvider },
    );

    // 启动第一首解析，等它把中继请求推入沙箱并发槽
    let firstPlay!: Promise<void>;
    await act(async () => {
      firstPlay = view.result.current.actions.playSong(makeSong('1', '慢歌'));
      await vi.waitFor(() => {
        expect(relaySignals).toHaveLength(1);
      });
    });
    expect(relaySignals[0].aborted).toBe(false);

    // 立即切到第二首：第一首的中继请求必须被立刻 abort 释放槽位，第二首起播成功
    await act(async () => {
      await view.result.current.actions.playSong(makeSong('2', '快歌'));
      await firstPlay;
    });

    expect(relaySignals[0].aborted).toBe(true);
    expect(view.result.current.now.currentSong?.id).toBe('2');
    expect(view.result.current.now.isPlaying).toBe(true);
    expect(audioInstances[audioInstances.length - 1].src).toBe('https://audio.test/song-2.mp3');
  });

  it('歌词显式失败会触发熔断，且仅能力未变的 provider 重建不会清零其他音源熔断', async () => {
    let lyricAttempts = 0;
    const workers: FakeWorkerControls[] = [];
    const deps: Partial<SandboxDependencies> = {
      createWorker: () => {
        const controls = createFakeWorker((message, current) => {
          if (message.kind !== 'invoke') return;
          const payload = message.payload as { action?: string };
          if (payload?.action === 'musicUrl') {
            current.emit({
              kind: 'invoke-result',
              callId: message.callId,
              result: 'https://audio.test/ok.mp3',
            });
            return;
          }
          if (payload?.action === 'lyric') {
            lyricAttempts += 1;
            current.emit({
              kind: 'invoke-error',
              callId: message.callId,
              message: '歌词接口维护中',
            });
          }
        });
        workers.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => 'blob:breaker-worker',
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    };

    const sandbox = new LxSandbox({ code: 'breaker', meta: META('熔断源') }, deps);
    sandboxes.push(sandbox);
    const init = sandbox.initialize();
    announceReady(workers[0], ['musicUrl', 'lyric']);
    await init;

    const buildEntry = (actions: string[]) => ({
      platform: 'netease',
      provider: createLxProvider({
        scriptId: 'breaker',
        scriptName: '熔断源',
        appPlatform: 'netease',
        lxPlatform: 'wy',
        declaration: { name: '网易', qualitys: ['320k'], actions },
        sandbox,
        nameMatchFallback: false,
      }),
    });

    setSourceOrder(['breaker']);
    setCustomProviders([buildEntry(['musicUrl', 'lyric'])]);

    const view = renderHook(
      () => ({ actions: usePlayerActions(), now: usePlayerNowPlaying() }),
      { wrapper: PlayerProvider },
    );

    // 连续 3 首歌词显式失败触发熔断（FE-4）
    for (const [index, id] of ['10', '11', '12'].entries()) {
      await act(async () => {
        await view.result.current.actions.playSong(makeSong(id, `曲目-${id}`));
      });
      await vi.waitFor(() => {
        expect(lyricAttempts).toBe(index + 1);
      });
    }
    await vi.waitFor(() => {
      expect(isCircuitOpen('lx:breaker:wy', 'netease', 'lyrics', false)).toBe(true);
    });

    // 能力签名不变的重建不得清零熔断（FE-5）
    setCustomProviders([buildEntry(['musicUrl', 'lyric'])]);
    expect(isCircuitOpen('lx:breaker:wy', 'netease', 'lyrics', false)).toBe(true);

    // 能力集合真正变化（如新增 search 能力）时才重置对应 provider 的熔断
    setCustomProviders([buildEntry(['musicUrl', 'lyric', 'search'])]);
    expect(isCircuitOpen('lx:breaker:wy', 'netease', 'lyrics', false)).toBe(false);
  });
});
