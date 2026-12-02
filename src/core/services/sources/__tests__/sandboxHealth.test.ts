import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostToSandboxMessage, SandboxToHostMessage } from '../protocol';
import {
  createFrameCoalescer,
  SANDBOX_IDLE_TIMEOUT_MS,
  SANDBOX_LOG_LINE_LIMIT,
  SANDBOX_PING_TIMEOUT_MS,
  SourceTimeoutError,
  truncateSandboxLog,
  waitWithAbort,
} from '../sandboxHealth';
import { LxSandbox, type SandboxDependencies } from '../workerHost';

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

const META = { name: 'S', description: '', version: '1', author: '', homepage: '' };

const announceReady = (controls: FakeWorkerControls) => {
  controls.emit({ kind: 'ready', version: '1.0.0' });
  controls.emit({ kind: 'loaded' });
  controls.emit({
    kind: 'send',
    event: 'inited',
    data: { sources: { wy: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] } } },
  });
};

describe('FE-1 / FE-2 / FE-6 沙箱健康探测、日志收敛、槽位释放与空闲休眠', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('FE-1：调用超时后发 ping，2s 无 pong 立即 terminate 且不再为 ready，下次调用按需重建', async () => {
    const created: FakeWorkerControls[] = [];
    const deps: Partial<SandboxDependencies> = {
      createWorker: () => {
        const controls = createFakeWorker((message, current) => {
          if (created.length >= 2 && message.kind === 'invoke') {
            current.emit({ kind: 'invoke-result', callId: message.callId, result: 'https://cdn.test/rebuilt.mp3' });
          }
        });
        created.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => `blob:worker-${created.length}`,
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    };

    const sandbox = new LxSandbox({ code: 'code', meta: META }, deps);
    const init = sandbox.initialize();
    announceReady(created[0]);
    await init;

    const timedOut = sandbox.call('wy', 'musicUrl', {}, { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(timedOut).resolves.toEqual({ ok: false, result: null, error: '音源调用超时' });
    expect(created[0].posted.some((msg) => msg.kind === 'ping')).toBe(true);
    expect(created[0].terminated()).toBe(false);

    // 2s 内无 pong → 终止 Worker，状态变为 failed（不再是 ready），标记可延迟重建
    await vi.advanceTimersByTimeAsync(SANDBOX_PING_TIMEOUT_MS);
    expect(created[0].terminated()).toBe(true);
    expect(sandbox.getSnapshot().status).toBe('failed');
    expect(sandbox.getSnapshot().status).not.toBe('ready');
    expect(sandbox.getSnapshot().error).toContain('脚本无响应');
    expect(sandbox.canRecover()).toBe(true);

    // 下次调用按需重建新 Worker 并正常返回结果
    const recovered = sandbox.call('wy', 'musicUrl', {});
    expect(created).toHaveLength(2);
    announceReady(created[1]);
    await expect(recovered).resolves.toMatchObject({ ok: true, result: 'https://cdn.test/rebuilt.mp3' });
    expect(sandbox.getSnapshot().status).toBe('ready');
    sandbox.dispose();
  });

  it('FE-1：即使持续回复 pong，连续 3 次超时也会终止并按需重建；中间成功会清零计数', async () => {
    const created: FakeWorkerControls[] = [];
    let shouldSucceed = false;
    const deps: Partial<SandboxDependencies> = {
      createWorker: () => {
        const controls = createFakeWorker((message, current) => {
          if (message.kind === 'ping') current.emit({ kind: 'pong' });
          if (message.kind === 'invoke' && shouldSucceed) {
            current.emit({ kind: 'invoke-result', callId: message.callId, result: 'https://cdn.test/ok.mp3' });
          }
        });
        created.push(controls);
        return controls.worker;
      },
      createObjectUrl: () => 'blob:worker',
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    };

    const sandbox = new LxSandbox({ code: 'code', meta: META }, deps);
    const init = sandbox.initialize();
    announceReady(created[0]);
    await init;

    // 超时 2 次但均回复 pong → 仍保持 ready
    for (let i = 0; i < 2; i += 1) {
      const p = sandbox.call('wy', 'musicUrl', {}, { timeoutMs: 200 });
      await vi.advanceTimersByTimeAsync(200);
      await p;
      expect(sandbox.getSnapshot().status).toBe('ready');
    }
    // 中间成功一次清零连续超时计数
    shouldSucceed = true;
    await expect(sandbox.call('wy', 'musicUrl', {})).resolves.toMatchObject({ ok: true });
    shouldSucceed = false;

    // 连续 3 次超时 → 第 3 次立刻终止 Worker
    for (let i = 0; i < 3; i += 1) {
      const p = sandbox.call('wy', 'musicUrl', {}, { timeoutMs: 200 });
      await vi.advanceTimersByTimeAsync(200);
      await p;
    }
    expect(created[0].terminated()).toBe(true);
    expect(sandbox.getSnapshot().status).toBe('failed');
    expect(sandbox.getSnapshot().error).toContain('连续调用超时');
    expect(sandbox.canRecover()).toBe(true);

    // 再次调用自动重建
    shouldSucceed = true;
    const retry = sandbox.call('wy', 'musicUrl', {});
    announceReady(created[1]);
    await expect(retry).resolves.toMatchObject({ ok: true, result: 'https://cdn.test/ok.mp3' });
    sandbox.dispose();
  });

  it('FE-1：超长 console 日志截断至 2 KB，高频日志每帧最多合并通知一次（含无 rAF 定时器回退）', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'code', meta: META }, {
      createWorker: () => controls.worker,
      createObjectUrl: () => 'blob:runtime',
      revokeObjectUrl: () => {},
      relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
      appVersion: '1.0.0',
    });
    const init = sandbox.initialize();
    announceReady(controls);
    await init;

    const listener = vi.fn();
    sandbox.subscribe(listener);
    const huge = 'x'.repeat(5_000);
    for (let index = 0; index < 80; index += 1) {
      controls.emit({ kind: 'console', level: 'log', message: `${index}:${huge}` });
    }
    // 同一帧内 80 条日志只排一次帧通知，尚未触发前不反复回调
    expect(listener).toHaveBeenCalledTimes(0);
    expect(rafCallbacks).toHaveLength(1);
    rafCallbacks[0](16);
    expect(listener).toHaveBeenCalledTimes(1);

    const snapshot = sandbox.getSnapshot();
    expect(snapshot.logs).toHaveLength(50);
    expect(snapshot.logs.every((line) => line.length <= SANDBOX_LOG_LINE_LIMIT)).toBe(true);
    expect(truncateSandboxLog('short')).toBe('short');
    expect(truncateSandboxLog('a'.repeat(3000)).length).toBe(SANDBOX_LOG_LINE_LIMIT);
    sandbox.dispose();

    // 无 requestAnimationFrame 时回退到 16ms 定时器并可取消
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    const fallbackNotify = vi.fn();
    const coalescer = createFrameCoalescer(fallbackNotify);
    coalescer.schedule();
    coalescer.schedule();
    await vi.advanceTimersByTimeAsync(16);
    expect(fallbackNotify).toHaveBeenCalledTimes(1);
    coalescer.schedule();
    coalescer.cancel();
    await vi.advanceTimersByTimeAsync(32);
    expect(fallbackNotify).toHaveBeenCalledTimes(1);
  });

  it('FE-2：调用被取消且无其它在途调用时，立即中止在途 relay 并释放并发槽位', async () => {
    const activeSignals: AbortSignal[] = [];
    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'code', meta: META }, {
      createWorker: () => controls.worker,
      createObjectUrl: () => 'blob:runtime',
      revokeObjectUrl: () => {},
      relay: (_payload, signal) => new Promise((_resolve, reject) => {
        activeSignals.push(signal!);
        signal!.addEventListener('abort', () => reject(signal!.reason ?? new Error('aborted')), { once: true });
      }),
      appVersion: '1.0.0',
    });
    const init = sandbox.initialize();
    announceReady(controls);
    await init;

    // 占满全部 6 个并发槽位
    const controller = new AbortController();
    const call1 = sandbox.call('wy', 'musicUrl', {}, { signal: controller.signal });
    for (let i = 0; i < 6; i += 1) {
      controls.emit({
        kind: 'request',
        callId: `req-${i}`,
        payload: { url: `https://api.test/${i}`, method: 'GET', headers: {}, bodyBase64: '' },
      });
    }
    expect(activeSignals).toHaveLength(6);
    expect(activeSignals.every((signal) => !signal.aborted)).toBe(true);

    // 取消唯一在途调用 → 立刻释放全部 6 个槽位，无需等 60s relay 超时
    controller.abort();
    await expect(call1).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(activeSignals.every((signal) => signal.aborted)).toBe(true);

    // 新请求立刻获得槽位执行
    controls.emit({
      kind: 'request',
      callId: 'req-next',
      payload: { url: 'https://api.test/next', method: 'GET', headers: {}, bodyBase64: '' },
    });
    expect(activeSignals).toHaveLength(7);

    // 存在其它在途调用时，取消其中一个不会中止另一个的 relay
    const cA = new AbortController();
    const cB = new AbortController();
    const pA = sandbox.call('wy', 'musicUrl', {}, { signal: cA.signal });
    const pB = sandbox.call('wy', 'lyric', {}, { signal: cB.signal });
    cA.abort();
    await expect(pA).rejects.toMatchObject({ name: 'AbortError' });
    expect(activeSignals[6].aborted).toBe(false);
    cB.abort();
    await expect(pB).rejects.toMatchObject({ name: 'AbortError' });
    expect(activeSignals[6].aborted).toBe(true);
    sandbox.dispose();
  });

  it('FE-6：待机态不创建 Worker，首次调用按需启动，空闲超时后释放并回到 standby', async () => {
    const created: FakeWorkerControls[] = [];
    let autoReply = true;
    const sandbox = new LxSandbox(
      {
        code: 'code',
        meta: META,
        initialSources: { wy: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] } },
      },
      {
        createWorker: () => {
          const controls = createFakeWorker((message, current) => {
            if (autoReply && message.kind === 'invoke') {
              current.emit({ kind: 'invoke-result', callId: message.callId, result: 'https://cdn.test/lazy.mp3' });
            }
          });
          created.push(controls);
          return controls.worker;
        },
        createObjectUrl: () => 'blob:lazy',
        revokeObjectUrl: () => {},
        relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
        appVersion: '1.0.0',
        idleTimeoutMs: SANDBOX_IDLE_TIMEOUT_MS,
      },
    );

    expect(sandbox.getSnapshot().status).toBe('standby');
    expect(created).toHaveLength(0);

    // 并发两次调用共用同一次按需启动
    const first = sandbox.call('wy', 'musicUrl', {});
    const second = sandbox.call('wy', 'musicUrl', {});
    expect(created).toHaveLength(1);
    expect(sandbox.getSnapshot().status).toBe('loading');
    announceReady(created[0]);
    await expect(first).resolves.toMatchObject({ ok: true, result: 'https://cdn.test/lazy.mp3' });
    await expect(second).resolves.toMatchObject({ ok: true, result: 'https://cdn.test/lazy.mp3' });
    expect(sandbox.getSnapshot().status).toBe('ready');

    // 空闲 8 分钟后自动释放 Worker 并回到 standby
    await vi.advanceTimersByTimeAsync(SANDBOX_IDLE_TIMEOUT_MS);
    expect(created[0].terminated()).toBe(true);
    expect(sandbox.getSnapshot().status).toBe('standby');

    // 再次调用重新按需启动
    const third = sandbox.call('wy', 'musicUrl', {});
    expect(created).toHaveLength(2);
    announceReady(created[1]);
    await expect(third).resolves.toMatchObject({ ok: true, result: 'https://cdn.test/lazy.mp3' });

    // SourceTimeoutError 中止原因触发 ping 探活，且 waitWithAbort 支持已中止信号
    autoReply = false;
    const timeoutController = new AbortController();
    const pendingTimeout = sandbox.call('wy', 'musicUrl', {}, { signal: timeoutController.signal });
    timeoutController.abort(new SourceTimeoutError('单源超时'));
    await expect(pendingTimeout).rejects.toThrow('单源超时');
    expect(created[1].posted.some((msg) => msg.kind === 'ping')).toBe(true);
    await expect(waitWithAbort(new Promise(() => {}), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(waitWithAbort(Promise.reject(new Error('boom')), new AbortController().signal)).rejects.toThrow('boom');

    // 取消等待按需启动的调用
    const lazySandbox = new LxSandbox(
      {
        code: 'code',
        meta: META,
        initialSources: { wy: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] } },
      },
      {
        createWorker: () => createFakeWorker().worker,
        createObjectUrl: () => 'blob:lazy-abort',
        revokeObjectUrl: () => {},
        relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
        appVersion: '1.0.0',
      },
    );
    const lazyAbort = new AbortController();
    const pendingLazy = lazySandbox.call('wy', 'musicUrl', {}, { signal: lazyAbort.signal });
    lazyAbort.abort();
    await expect(pendingLazy).rejects.toMatchObject({ name: 'AbortError' });
    lazySandbox.dispose();
    sandbox.dispose();
  });
});
