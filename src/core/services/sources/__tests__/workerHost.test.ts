import { createContext, runInContext } from 'node:vm';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildRuntimeSource } from '../runtime/runtimeSource';
import { createLxProvider } from '../lxProvider';
import { LxSandbox, type SandboxDependencies } from '../workerHost';
import type { HostToSandboxMessage, SandboxToHostMessage } from '../protocol';

// ============================================================ 运行时片段：端到端

const TEST_META = { name: '测试源', description: '说明', version: '9.9.9', author: 'me', homepage: '' };

/**
 * 在 `node:vm` 里模拟 Worker 全局，跑真实的单 Blob 运行时 + 用户脚本（不再调用 `importScripts`）。
 */
const createRuntimeHarness = (userCode?: string, extraGlobals: Record<string, unknown> = {}) => {
  const received: SandboxToHostMessage[] = [];
  const messageListeners: Array<(event: { data: unknown }) => void> = [];
  const otherListeners: Record<string, (event: unknown) => void> = {};
  const context = createContext({
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    crypto: globalThis.crypto,
    fetch: () => Promise.resolve({}),
    XMLHttpRequest: function FakeXhr() {},
    WebSocket: function FakeWs() {},
    EventSource: function FakeEs() {},
    importScripts: () => { throw new Error('should never call importScripts'); },
    indexedDB: { open: () => ({}) },
    caches: { open: () => Promise.resolve({}) },
    postMessage: (message: SandboxToHostMessage) => received.push(message),
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === 'message') messageListeners.push(listener);
      else otherListeners[type] = listener as (event: unknown) => void;
    },
    ...extraGlobals,
  });
  runInContext(
    buildRuntimeSource({
      appVersion: '1.2.3',
      ...(userCode !== undefined ? { code: userCode, meta: TEST_META } : {}),
    }),
    context,
  );
  const send = (message: HostToSandboxMessage): void => {
    for (const listener of messageListeners) listener({ data: message });
  };
  const dispatch = (type: string, event: unknown): void => {
    otherListeners[type]?.(event);
  };
  return { received, send, dispatch, run: (code: string) => runInContext(code, context) };
};

/** TS lib 目标不含 Array.prototype.at / findLast，这里提供等价工具。 */
const lastOf = <T,>(items: readonly T[]): T | undefined =>
  items.length > 0 ? items[items.length - 1] : undefined;

/** 从后往前找第一个满足条件的元素；保留类型守卫的收窄能力。 */
const lastMatching = <T, U extends T>(
  items: readonly T[],
  predicate: (item: T) => item is U,
): U | undefined => {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (predicate(item)) return item;
  }
  return undefined;
};

const envelopeOf = (payload: unknown): { status: number; statusText: string; headers: Record<string, string>; bodyBase64: string } => ({
  status: 200,
  statusText: 'OK',
  headers: { 'content-type': 'application/json' },
  bodyBase64: Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64'),
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('沙箱运行时（真实片段 + vm）', () => {
  it('单 Blob 启动后先握手，再直接执行内嵌用户脚本并注入元数据', () => {
    const userScript = `
      globalThis.__sawMeta = globalThis.lx.currentScriptInfo;
      globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, ({ source, action, info }) =>
        Promise.resolve('url://' + source + '/' + action + '/' + info.musicInfo.songmid));
      globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, { sources: { kw: { name: '酷我', qualitys: ['320k'], actions: ['musicUrl'] } } });
    `;
    const harness = createRuntimeHarness(userScript);
    expect(harness.received[0]).toEqual({ kind: 'ready', version: '1.2.3' });
    expect(harness.received.some((message) => message.kind === 'loaded')).toBe(true);
    expect(harness.received.find((message) => message.kind === 'send')).toEqual({
      kind: 'send',
      event: 'inited',
      data: { sources: { kw: { name: '酷我', qualitys: ['320k'], actions: ['musicUrl'] } } },
    });
    const meta = harness.run('__sawMeta') as Record<string, string>;
    expect(meta.name).toBe('测试源');
    expect(meta.version).toBe('9.9.9');
    expect(meta.rawScript).toBe(userScript);
  });

  it('env / version / EVENT_NAMES 与洛雪一致', () => {
    const harness = createRuntimeHarness();
    expect(harness.run('lx.env')).toBe('desktop');
    expect(harness.run('lx.version')).toBe('1.2.3');
    const events = harness.run('JSON.stringify(lx.EVENT_NAMES)') as string;
    expect(JSON.parse(events)).toEqual({ request: 'request', inited: 'inited', updateAlert: 'updateAlert' });
  });

  it('invoke 触发处理器，lx.request 经父窗口往返后 resolve（含 form 编码与超时字段）', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, ({ source }) =>
        new Promise((resolve, reject) => {
          lx.request('https://api.test/' + source, {
            method: 'post',
            headers: { 'x-a': 1 },
            form: { q: '歌名', n: 2 },
            timeout: 3000,
          }, (error, response) => {
            if (error) reject(error);
            else resolve(response.statusCode + '|' + response.body.value + '|' + response.raw.length);
          });
        }));
    `);
    harness.send({
      kind: 'invoke',
      callId: 'invoke-1',
      event: 'request',
      payload: { source: 'kw', action: 'musicUrl', info: { musicInfo: { songmid: '42' }, type: '320k' } },
    });
    await flush();

    const request = harness.received.find(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    expect(request).toBeDefined();
    expect(request!.payload.url).toBe('https://api.test/kw');
    expect(request!.payload.method).toBe('POST');
    expect(request!.payload.headers).toEqual({
      'x-a': '1',
      'content-type': 'application/x-www-form-urlencoded',
    });
    expect(request!.payload.timeoutMs).toBe(3000);
    expect(Buffer.from(request!.payload.bodyBase64, 'base64').toString('utf-8')).toBe(
      'q=%E6%AD%8C%E5%90%8D&n=2',
    );

    harness.send({ kind: 'reply', callId: request!.callId, envelope: envelopeOf({ value: 'ok' }) });
    await flush();
    expect(harness.received.find((message) => message.kind === 'invoke-result')).toEqual({
      kind: 'invoke-result',
      callId: 'invoke-1',
      result: `200|ok|${Buffer.byteLength('{"value":"ok"}')}`,
    });
  });

  it('json 选项与 Buffer body 都能正确编码', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, () => {
        lx.request('https://api.test/j', { method: 'PUT', json: { a: 1 } }, () => {});
        lx.request('https://api.test/b', { method: 'POST', body: Buffer.from('raw') }, () => {});
        return 'done';
      });
    `);
    harness.send({ kind: 'invoke', callId: 'c', event: 'request', payload: { source: 'kw', action: 'musicUrl', info: {} } });
    await flush();
    const requests = harness.received.filter(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    expect(requests[0].payload.headers['content-type']).toBe('application/json');
    expect(Buffer.from(requests[0].payload.bodyBase64, 'base64').toString('utf-8')).toBe('{"a":1}');
    expect(Buffer.from(requests[1].payload.bodyBase64, 'base64').toString('utf-8')).toBe('raw');
    await flush();
  });

  it('普通对象 body 与洛雪一致：默认序列化为 JSON，声明表单类型时按表单编码', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, () => {
        lx.request('https://api.test/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { source: 'tx', rid: '003aAYrm3GE0Ac' } }, () => {});
        lx.request('https://api.test/bare', { method: 'POST', body: { a: 1 } }, () => {});
        lx.request('https://api.test/form', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: { q: '歌名', n: 2 } }, () => {});
        return 'done';
      });
    `);
    harness.send({ kind: 'invoke', callId: 'c', event: 'request', payload: { source: 'tx', action: 'musicUrl', info: {} } });
    await flush();
    const requests = harness.received.filter(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    const bodyOf = (index: number) => Buffer.from(requests[index].payload.bodyBase64, 'base64').toString('utf-8');
    expect(bodyOf(0)).toBe('{"source":"tx","rid":"003aAYrm3GE0Ac"}');
    expect(requests[0].payload.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(bodyOf(1)).toBe('{"a":1}');
    expect(requests[1].payload.headers['content-type']).toBe('application/json');
    expect(bodyOf(2)).toBe(`q=${encodeURIComponent('歌名')}&n=2`);
    await flush();
  });

  it('请求失败、处理器抛错、缺少处理器都会回执 invoke-error', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, ({ action }) => {
        if (action === 'boom') throw new Error('处理器炸了');
        return new Promise((resolve, reject) => {
          lx.request('https://api.test/x', {}, (error) => {
            if (error) reject(error);
            else resolve('ok');
          });
        });
      });
    `);

    harness.send({ kind: 'invoke', callId: 'invoke-boom', event: 'request', payload: { source: 'kw', action: 'boom', info: {} } });
    await flush();
    expect(
      harness.received.find((message) => message.kind === 'invoke-error' && message.callId === 'invoke-boom'),
    ).toEqual({ kind: 'invoke-error', callId: 'invoke-boom', message: '处理器炸了' });

    harness.send({ kind: 'invoke', callId: 'invoke-req', event: 'request', payload: { source: 'kw', action: 'url', info: {} } });
    await flush();
    const request = harness.received.find(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    harness.send({ kind: 'reply', callId: request!.callId, error: '源代理请求失败（HTTP 502）' });
    await flush();
    expect(
      harness.received.find((message) => message.kind === 'invoke-error' && message.callId === 'invoke-req'),
    ).toEqual({ kind: 'invoke-error', callId: 'invoke-req', message: '源代理请求失败（HTTP 502）' });

    harness.send({ kind: 'invoke', callId: 'invoke-none', event: 'musicUrl', payload: { source: 'kw', action: 'musicUrl', info: {} } });
    await flush();
    expect(
      harness.received.find((message) => message.kind === 'invoke-error' && message.callId === 'invoke-none'),
    ).toEqual({ kind: 'invoke-error', callId: 'invoke-none', message: '脚本未注册 musicUrl 处理器' });
  });

  it('回包里的 set-cookie 会以数组形式暴露给脚本', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, () => new Promise((resolve, reject) => {
        lx.request('https://api.test/login', {}, (error, response) => {
          if (error) return reject(error);
          const cookies = response.headers['set-cookie'];
          resolve(Array.isArray(cookies) ? cookies.join('|') : 'not-array');
        });
      }));
    `);
    harness.send({ kind: 'invoke', callId: 'c-cookie', event: 'request', payload: { source: 'kw', action: 'musicUrl', info: {} } });
    await flush();
    const request = harness.received.find(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    harness.send({
      kind: 'reply',
      callId: request!.callId,
      envelope: {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/plain' },
        cookies: ['sid=1; Path=/', 'Hm_Iuvt_abc=xyz; Path=/'],
        bodyBase64: '',
      },
    });
    await flush();
    expect(
      harness.received.find((message) => message.kind === 'invoke-result'),
    ).toEqual({ kind: 'invoke-result', callId: 'c-cookie', result: 'sid=1; Path=/|Hm_Iuvt_abc=xyz; Path=/' });
  });

  it('旧脚本仍可读取原始二进制和自动解析的 JSON 字符串，默认不切换编码', async () => {
    const harness = createRuntimeHarness();
    const response = harness.run(`lx.request('https://api.test/file', {binary: true}).then(
      ({body, raw}) => [body, Buffer.isBuffer(raw), raw.toString('hex')])`);
    const binary = Buffer.from([0, 0xd6, 0xd0, 0xce, 0xc4, 0xff]);
    const json = harness.run(`lx.request('https://api.test/text').then(({body, raw}) => [body, raw.toString()])`);
    const requests = harness.received.filter((message) => message.kind === 'request');
    expect(requests).toHaveLength(2);
    harness.send({ kind: 'reply', callId: requests[1].callId, envelope: envelopeOf('{"a":1}') });
    harness.send({ kind: 'reply', callId: requests[0].callId, envelope: {
      status: 200, statusText: 'OK', headers: {}, bodyBase64: binary.toString('base64'),
    } });
    await expect(response).resolves.toEqual([binary.toString(), true, '00d6d0cec4ff']);
    await expect(json).resolves.toEqual(['{"a":1}', JSON.stringify('{"a":1}')]);
  });

  it('响应体按内容类型解析：JSON 自动解析、普通文本保留原文', async () => {
    const harness = createRuntimeHarness(`
      lx.on(lx.EVENT_NAMES.request, () => new Promise((resolve, reject) => {
        lx.request('https://api.test/a', {}, (error, response) => {
          if (error) return reject(error);
          resolve(JSON.stringify({ body: response.body, rawLen: response.raw.length, status: response.statusCode }));
        });
      }));
    `);

    harness.send({ kind: 'invoke', callId: 'c1', event: 'request', payload: { source: 'kw', action: 'musicUrl', info: {} } });
    await flush();
    const first = harness.received.find(
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    harness.send({
      kind: 'reply',
      callId: first!.callId,
      envelope: {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/plain' },
        bodyBase64: Buffer.from('{"a":1}', 'utf-8').toString('base64'),
      },
    });
    await flush();
    const textResult = harness.received.find(
      (message): message is Extract<SandboxToHostMessage, { kind: 'invoke-result' }> => message.kind === 'invoke-result',
    );
    expect(JSON.parse(textResult!.result as string)).toEqual({ body: { a: 1 }, rawLen: 7, status: 200 });

    harness.send({ kind: 'invoke', callId: 'c2', event: 'request', payload: { source: 'kw', action: 'musicUrl', info: {} } });
    await flush();
    const second = lastMatching(
      harness.received,
      (message): message is Extract<SandboxToHostMessage, { kind: 'request' }> => message.kind === 'request',
    );
    harness.send({
      kind: 'reply',
      callId: second!.callId,
      envelope: {
        status: 500,
        statusText: 'Server Error',
        headers: { 'content-type': 'application/json' },
        bodyBase64: Buffer.from('not json', 'utf-8').toString('base64'),
      },
    });
    await flush();
    const lastResult = lastMatching(
      harness.received,
      (message): message is Extract<SandboxToHostMessage, { kind: 'invoke-result' }> => message.kind === 'invoke-result',
    );
    expect(JSON.parse(lastResult!.result as string)).toEqual({ body: 'not json', rawLen: 8, status: 500 });
  });

  it('utils.crypto / utils.buffer / Buffer 在沙箱里可用，错误与日志会回传', () => {
    const harness = createRuntimeHarness(`
      console.log('加载日志', 1);
      lx.send(lx.EVENT_NAMES.updateAlert, { log: '有新版本', updateUrl: 'https://example.test' });
      globalThis.__cryptoOk = lx.utils.crypto.md5('abc') === '900150983cd24fb0d6963f7d28e17f72';
      globalThis.__bufferOk = lx.utils.buffer.bufToString(lx.utils.buffer.from('hi'), 'base64') === 'aGk=';
      globalThis.__globalBufferOk = Buffer.isBuffer(Buffer.from([1, 2]));
      globalThis.__documentOk = document.getElementsByTagName('script')[0].innerText === lx.currentScriptInfo.rawScript;
      globalThis.__windowOk = window === globalThis;
      throw new Error('加载期错误');
    `);
    expect(harness.run('__cryptoOk')).toBe(true);
    expect(harness.run('__bufferOk')).toBe(true);
    expect(harness.run('__globalBufferOk')).toBe(true);
    expect(harness.run('__documentOk')).toBe(true);
    expect(harness.run('__windowOk')).toBe(true);
    expect(harness.received.find((message) => message.kind === 'console')).toEqual({
      kind: 'console',
      level: 'log',
      message: '加载日志 1',
    });
    expect(
      harness.received.find((message) => message.kind === 'send' && message.event === 'updateAlert'),
    ).toEqual({ kind: 'send', event: 'updateAlert', data: { log: '有新版本', updateUrl: 'https://example.test' } });
    expect(harness.received.find((message) => message.kind === 'load-error')).toEqual({
      kind: 'load-error',
      message: '加载期错误',
    });
  });

  it('未处理的拒绝、全局错误与 ping 都有定义行为', () => {
    const harness = createRuntimeHarness();
    harness.dispatch('unhandledrejection', { reason: new Error('未处理') });
    harness.dispatch('error', { message: '全局错误' });
    harness.send({ kind: 'ping' });
    expect(harness.received).toContainEqual({ kind: 'error', message: 'unhandledrejection: 未处理' });
    expect(harness.received).toContainEqual({ kind: 'error', message: '全局错误' });
    expect(harness.received).toContainEqual({ kind: 'pong' });
  });

  it.each([
    ['fetch', 'fetch("https://evil.test")'],
    ['XMLHttpRequest', 'new XMLHttpRequest()'],
    ['importScripts', 'importScripts("blob:https://evil.test/1")'],
    ['WebSocket', 'new WebSocket("wss://evil.test")'],
    ['EventSource', 'new EventSource("https://evil.test")'],
    ['indexedDB', 'indexedDB.open("db")'],
    ['caches', 'caches.open("c")'],
  ])('SEC-1：用户脚本直接调用 %s 会报错（含原型链收敛）', (_label, expression) => {
    const workerProto = {
      fetch: () => Promise.resolve({}),
      XMLHttpRequest: function ProtoXhr() {},
      importScripts: () => {},
    };
    function FakeWorkerGlobalScope() {}
    FakeWorkerGlobalScope.prototype = workerProto;
    const harness = createRuntimeHarness(expression, {
      WorkerGlobalScope: FakeWorkerGlobalScope,
      navigator: { sendBeacon: () => true },
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    });
    const loadError = harness.received.find((message) => message.kind === 'load-error');
    expect(loadError).toBeDefined();
    expect(workerProto.fetch).toBeUndefined();
    expect(workerProto.XMLHttpRequest).toBeUndefined();
    expect(workerProto.importScripts).toBeUndefined();
  });
});

// ============================================================ 宿主：Worker 生命周期

interface FakeWorkerControls {
  worker: Worker;
  posted: HostToSandboxMessage[];
  emit: (message: SandboxToHostMessage) => void;
  emitError: (message: string) => void;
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
    emitError: (message: string) => {
      for (const listener of listeners.get('error') || []) listener({ message });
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

const buildDeps = (
  controls: FakeWorkerControls,
  overrides: Partial<SandboxDependencies> = {},
): SandboxDependencies => ({
  createWorker: () => controls.worker,
  createObjectUrl: () => 'blob:runtime',
  revokeObjectUrl: () => {},
  relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
  appVersion: '1.0.0',
  ...overrides,
});

const announceReady = (controls: FakeWorkerControls) => {
  controls.emit({ kind: 'ready', version: '1.0.0' });
  controls.emit({ kind: 'loaded' });
  controls.emit({
    kind: 'send',
    event: 'inited',
    data: { sources: { wy: { name: '网易', qualitys: ['320k'], actions: ['musicUrl'] } } },
  });
};

const mountSandbox = async (
  onPost?: Parameters<typeof createFakeWorker>[0],
  overrides: Partial<SandboxDependencies> = {},
) => {
  const controls = createFakeWorker(onPost);
  const sandbox = new LxSandbox({ code: 'code', meta: META }, buildDeps(controls, overrides));
  const initialized = sandbox.initialize();
  announceReady(controls);
  await initialized;
  return { sandbox, controls };
};

describe('LxSandbox', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('脚本明确报告初始化失败时释放 Worker，不注册为就绪', async () => {
    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'code', meta: META }, buildDeps(controls));
    const initialized = sandbox.initialize();
    controls.emit({ kind: 'send', event: 'inited', data: { status: false, message: '认证失败' } });
    await initialized;
    expect(sandbox.getSnapshot()).toMatchObject({ status: 'failed', error: '认证失败', sources: {} });
    expect(controls.terminated()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([null, {}, { url: 'https://api.test', method: 'GET', headers: null, bodyBase64: '' }])(
    '畸形请求不会抛出宿主异常或调用 relay：%j', async (payload) => {
      const relay = vi.fn();
      const { sandbox, controls } = await mountSandbox(undefined, { relay });
      expect(() => controls.emit({ kind: 'request', callId: 'bad-request', payload } as unknown as SandboxToHostMessage)).not.toThrow();
      expect(lastOf(controls.posted)).toEqual({ kind: 'reply', callId: 'bad-request', error: '音源请求格式无效' });
      expect(relay).not.toHaveBeenCalled();
      sandbox.dispose();
    },
  );

  it('初始化：单 Blob 启动握手后，inited 到达即就绪（不再发 load 消息）', async () => {
    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'code', meta: META }, buildDeps(controls));
    const initialized = sandbox.initialize();

    expect(controls.posted).toEqual([]);
    controls.emit({ kind: 'ready', version: '1.0.0' });
    expect(controls.posted).toEqual([]);

    announceReady(controls);
    await initialized;

    const snapshot = sandbox.getSnapshot();
    expect(snapshot.status).toBe('ready');
    expect(snapshot.sources.wy?.qualitys).toEqual(['320k']);
    expect(snapshot.logs.some((line) => line.includes('声明平台：wy'))).toBe(true);
  });

  it('初始化：Worker 报错或脚本加载失败都进入 failed 且带原因', async () => {
    const errorControls = createFakeWorker();
    const errorSandbox = new LxSandbox({ code: 'x', meta: META }, buildDeps(errorControls));
    const errorInit = errorSandbox.initialize();
    errorControls.emitError('WebAssembly 不可用');
    await errorInit;
    expect(errorSandbox.getSnapshot()).toMatchObject({ status: 'failed', error: 'WebAssembly 不可用' });

    const loadControls = createFakeWorker();
    const loadSandbox = new LxSandbox({ code: 'x', meta: META }, buildDeps(loadControls));
    const loadInit = loadSandbox.initialize();
    loadControls.emit({ kind: 'load-error', message: '语法错误' });
    await loadInit;
    expect(loadSandbox.getSnapshot()).toMatchObject({ status: 'failed', error: '脚本加载失败：语法错误' });
    expect(errorControls.terminated()).toBe(true);
    expect(loadControls.terminated()).toBe(true);
  });

  it('初始化期间释放会立即结束等待，且不会留下迟到的超时通知', async () => {
    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'x', meta: META }, buildDeps(controls));
    const initialized = sandbox.initialize();
    const settled = vi.fn();
    void initialized.then(settled);
    sandbox.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sandbox.getSnapshot().status).toBe('idle');
    expect(sandbox.getSnapshot().error).toBe('');
  });

  it('初始化：未收到握手或 inited 均应失败，执行过脚本不代表完成初始化', async () => {
    const silentControls = createFakeWorker();
    const silent = new LxSandbox({ code: 'x', meta: META }, buildDeps(silentControls));
    const silentInit = silent.initialize();
    await vi.advanceTimersByTimeAsync(10_000);
    await silentInit;
    expect(silent.getSnapshot().status).toBe('failed');
    expect(silent.getSnapshot().error).toContain('Worker 未回握手');

    const loadingControls = createFakeWorker();
    const loading = new LxSandbox({ code: 'x', meta: META }, buildDeps(loadingControls));
    const loadingInit = loading.initialize();
    loadingControls.emit({ kind: 'ready', version: '1' });
    await vi.advanceTimersByTimeAsync(10_000);
    await loadingInit;
    expect(loading.getSnapshot()).toMatchObject({ status: 'failed', error: '脚本执行超时（尚未完成加载）' });

    const lateControls = createFakeWorker();
    const late = new LxSandbox({ code: 'x', meta: META }, buildDeps(lateControls));
    const lateInit = late.initialize();
    lateControls.emit({ kind: 'ready', version: '1' });
    lateControls.emit({ kind: 'loaded' });
    await vi.advanceTimersByTimeAsync(10_000);
    await lateInit;
    expect(late.getSnapshot().status).toBe('failed');
    expect(late.getSnapshot().error).toContain('未收到 inited');
    expect(lateControls.terminated()).toBe(true);
  });

  it('创建 Worker 抛错（例如 CSP 拒绝）时记录失败原因', async () => {
    const sandbox = new LxSandbox(
      { code: 'x', meta: META },
      buildDeps(createFakeWorker(), {
        createWorker: () => {
          throw new Error('CSP 拒绝创建 Worker');
        },
      }),
    );
    await sandbox.initialize();
    expect(sandbox.getSnapshot()).toMatchObject({ status: 'failed', error: 'CSP 拒绝创建 Worker' });
  });

  it('call：回执成功与失败', async () => {
    const { sandbox } = await mountSandbox((message, controls) => {
      if (message.kind === 'invoke') {
        controls.emit({ kind: 'invoke-result', callId: message.callId, result: 'https://cdn.test/x.mp3' });
      }
    });
    await expect(sandbox.call('wy', 'musicUrl', {})).resolves.toEqual({ ok: true, result: 'https://cdn.test/x.mp3', error: '' });
    expect(sandbox.getSnapshot().calls).toMatchObject([{ source: 'wy', action: 'musicUrl', ok: true }]);

    const { sandbox: failing } = await mountSandbox((message, controls) => {
      if (message.kind === 'invoke') {
        controls.emit({ kind: 'invoke-error', callId: message.callId, message: '源接口 500' });
      }
    });
    await expect(failing.call('wy', 'musicUrl', {})).resolves.toEqual({
      ok: false,
      result: null,
      error: '源接口 500',
    });
    expect(failing.getSnapshot().calls).toMatchObject([{ ok: false, message: '源接口 500' }]);
    expect(failing.getSnapshot().logs.some((line) => line.includes('[调用失败]'))).toBe(true);
  });

  it('畸形平台声明与空能力不能宣告就绪', async () => {
    for (const sources of [{}, { unknown: { actions: ['musicUrl'] } }, { kw: { actions: [] } },
      { kw: { qualitys: [] } }, { kw: { actions: 'musicUrl' } }, { kw: { qualitys: [1] } }]) {
      const controls = createFakeWorker();
      const sandbox = new LxSandbox({ code: 'code', meta: META }, buildDeps(controls));
      const initialized = sandbox.initialize();
      controls.emit({ kind: 'send', event: 'inited', data: { sources } });
      await initialized;
      expect(sandbox.getSnapshot().status).toBe('failed');
      expect(sandbox.getSnapshot().error).toContain('没有声明可用');
    }
  });

  it('调用返回错误文案记为失败，后续成功可以恢复该平台的最近结果', async () => {
    let result: unknown = '接口正在维护';
    const { sandbox } = await mountSandbox((message, controls) => {
      if (message.kind === 'invoke') controls.emit({ kind: 'invoke-result', callId: message.callId, result });
    });
    expect((await sandbox.call('wy', 'musicUrl', { type: '320k' })).ok).toBe(false);
    expect(sandbox.getSnapshot().calls[0]).toMatchObject({ ok: false, quality: '320k' });
    expect(sandbox.getSnapshot().status).toBe('ready');
    result = { url: 'https://cdn.test/recovered.mp3' };
    expect((await sandbox.call('wy', 'musicUrl', { type: '320k' })).ok).toBe(true);
    expect(sandbox.getSnapshot().calls).toHaveLength(1);
    expect(sandbox.getSnapshot().calls[0].ok).toBe(true);
  });

  it('call：超时与取消', async () => {
    const { sandbox } = await mountSandbox();

    const stalled = sandbox.call('wy', 'musicUrl', {}, { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(stalled).resolves.toEqual({ ok: false, result: null, error: '音源调用超时' });

    const controller = new AbortController();
    const cancelled = sandbox.call('wy', 'musicUrl', {}, { signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });

    await expect(sandbox.call('wy', 'musicUrl', {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('调用超时后移除调用方的 abort 监听器', async () => {
    const { sandbox } = await mountSandbox();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = sandbox.call('wy', 'musicUrl', {}, { signal: controller.signal, timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('call：沙箱不可用时不调用脚本', async () => {
    const controls = createFakeWorker();
    const sandbox = new LxSandbox({ code: 'code', meta: META }, buildDeps(controls));
    await expect(sandbox.call('wy', 'musicUrl', {})).resolves.toEqual({
      ok: false,
      result: null,
      error: '沙箱不可用',
    });

    const failedControls = createFakeWorker();
    const broken = new LxSandbox({ code: 'code', meta: META }, buildDeps(failedControls));
    const brokenInit = broken.initialize();
    failedControls.emit({ kind: 'load-error', message: '炸' });
    await brokenInit;
    await expect(broken.call('wy', 'musicUrl', {})).resolves.toEqual({
      ok: false,
      result: null,
      error: '脚本加载失败：炸',
    });
  });

  it('源请求：转发给 relay 并回包，记录访问过的主机', async () => {
    const relayCalls: unknown[] = [];
    const { sandbox, controls } = await mountSandbox(undefined, {
      relay: async (payload) => {
        relayCalls.push(payload);
        return { envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: 'AA==' } };
      },
    });

    controls.emit({
      kind: 'request',
      callId: 'req-1',
      payload: { url: 'https://api.example.test/url', method: 'GET', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(relayCalls).toHaveLength(1);
    expect(lastOf(controls.posted)).toEqual({
      kind: 'reply',
      callId: 'req-1',
      envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: 'AA==' },
    });
    expect(sandbox.getSnapshot().hosts).toEqual(['api.example.test']);

    // 非法 URL 不记录主机，也不会抛错。
    controls.emit({
      kind: 'request',
      callId: 'req-2',
      payload: { url: 'not a url', method: 'GET', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sandbox.getSnapshot().hosts).toEqual(['api.example.test']);
  });

  it('源请求：relay 返回错误或抛异常都会回传', async () => {
    let mode: 'error' | 'throw' = 'error';
    const { controls } = await mountSandbox(undefined, {
      relay: async () => {
        if (mode === 'error') return { error: '源代理请求失败（HTTP 403）' };
        throw new Error('网络中断');
      },
    });

    controls.emit({ kind: 'request', callId: 'r1', payload: { url: 'https://a.test/x', method: 'GET', headers: {}, bodyBase64: '' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(lastOf(controls.posted)).toEqual({ kind: 'reply', callId: 'r1', error: '源代理请求失败（HTTP 403）' });

    mode = 'throw';
    controls.emit({ kind: 'request', callId: 'r2', payload: { url: 'https://a.test/x', method: 'GET', headers: {}, bodyBase64: '' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(lastOf(controls.posted)).toEqual({ kind: 'reply', callId: 'r2', error: '网络中断' });
  });

  it('源请求：带上会话 cookie，并记录回包里的 set-cookie', async () => {
    const relayed: Array<Record<string, string>> = [];
    const { controls } = await mountSandbox(undefined, {
      relay: async (payload) => {
        relayed.push(payload.headers);
        return {
          envelope: {
            status: 200,
            statusText: 'OK',
            headers: {},
            cookies: ['sid=abc; Path=/; HttpOnly'],
            bodyBase64: '',
          },
        };
      },
    });

    controls.emit({
      kind: 'request',
      callId: 'r-login',
      payload: { url: 'https://api.test/login', method: 'POST', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(relayed[0].cookie).toBeUndefined();

    // 第二次请求应自动带上第一次登录得到的 cookie
    controls.emit({
      kind: 'request',
      callId: 'r-next',
      payload: { url: 'https://api.test/song', method: 'GET', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(relayed[1].cookie).toBe('sid=abc');

    // 脚本自己设了 Cookie 头时以脚本为准
    controls.emit({
      kind: 'request',
      callId: 'r-manual',
      payload: { url: 'https://api.test/song', method: 'GET', headers: { Cookie: 'custom=1' }, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(relayed[2].Cookie).toBe('custom=1');
    expect(relayed[2].cookie).toBeUndefined();

    // 其它主机拿不到这个 cookie
    controls.emit({
      kind: 'request',
      callId: 'r-other',
      payload: { url: 'https://other.test/x', method: 'GET', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(relayed[3].cookie).toBeUndefined();
  });

  it('源请求：abortActiveRequests 取消在途请求并回包', async () => {
    const { sandbox, controls } = await mountSandbox(undefined, {
      relay: (_payload, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        }),
    });
    controls.emit({
      kind: 'request',
      callId: 'r-cancel',
      payload: { url: 'https://a.test/slow', method: 'GET', headers: {}, bodyBase64: '' },
    });
    await vi.advanceTimersByTimeAsync(0);
    sandbox.abortActiveRequests();
    await vi.advanceTimersByTimeAsync(0);
    expect(lastOf(controls.posted)).toEqual({ kind: 'reply', callId: 'r-cancel', error: '请求已取消' });
  });

  it('请求洪峰保持有界队列，取消时清空等待任务，不会在后台继续发起请求', async () => {
    const started: AbortSignal[] = [];
    const { sandbox, controls } = await mountSandbox(undefined, {
      relay: (_payload, signal) => new Promise((_resolve, reject) => {
        started.push(signal!);
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      }),
    });
    for (let index = 0; index < 1000; index += 1) {
      controls.emit({ kind: 'request', callId: `burst-${index}`,
        payload: { url: 'https://a.test/slow', method: 'GET', headers: {}, bodyBase64: '' } });
    }
    expect(started).toHaveLength(6);
    expect(controls.posted.filter(message => message.kind === 'reply' && message.error?.includes('队列已满'))).toHaveLength(930);
    sandbox.abortActiveRequests();
    await vi.advanceTimersByTimeAsync(0);
    expect(started.every(signal => signal.aborted)).toBe(true);
    expect(started).toHaveLength(6);
    expect(controls.posted.filter(message => message.kind === 'reply')).toHaveLength(1000);
    controls.emit({ kind: 'request', callId: 'after-cancel',
      payload: { url: 'https://a.test/next', method: 'GET', headers: {}, bodyBase64: '' } });
    expect(started).toHaveLength(7);
    sandbox.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(started.every(signal => signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('源请求：并发超过上限时排队执行', async () => {
    const started: string[] = [];
    const resolvers: Array<() => void> = [];
    const { controls } = await mountSandbox(undefined, {
      relay: async (payload) => {
        started.push(payload.url);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        return { envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } };
      },
    });

    for (let index = 0; index < 8; index += 1) {
      controls.emit({
        kind: 'request',
        callId: `req-${index}`,
        payload: { url: `https://a.test/${index}`, method: 'GET', headers: {}, bodyBase64: '' },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(6);
    resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(7);
    resolvers.forEach((resolve) => resolve());
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(8);
  });

  it('记录 updateAlert、日志上限与订阅通知', async () => {
    const { sandbox, controls } = await mountSandbox();
    const listener = vi.fn();
    const unsubscribe = sandbox.subscribe(listener);

    controls.emit({ kind: 'send', event: 'other', data: {} });
    controls.emit({ kind: 'send', event: 'updateAlert', data: { log: '' } });
    controls.emit({ kind: 'send', event: 'updateAlert', data: { log: '升级到 2.0', updateUrl: 'https://u' } });
    controls.emit({ kind: 'console', level: 'warn', message: '警告' });
    controls.emit({ kind: 'console', level: 'error', message: '脚本自己的错误日志' });
    controls.emit({ kind: 'pong' });
    for (let index = 0; index < 60; index += 1) {
      controls.emit({ kind: 'console', level: 'log', message: `第 ${index} 条` });
    }

    const snapshot = sandbox.getSnapshot();
    expect(snapshot.updateAlert).toEqual({ log: '升级到 2.0', updateUrl: 'https://u' });
    expect(snapshot.logs).toHaveLength(50);
    expect(lastOf(snapshot.logs)).toContain('[log] 第 59 条');
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    const before = listener.mock.calls.length;
    controls.emit({ kind: 'console', level: 'log', message: '卸载后' });
    expect(listener.mock.calls.length).toBe(before);
  });

  it('畸形消息被忽略', async () => {
    const { controls } = await mountSandbox();
    expect(() => {
      controls.emit(null as unknown as SandboxToHostMessage);
      controls.emit(42 as unknown as SandboxToHostMessage);
      controls.emit({ kind: 'unknown' } as unknown as SandboxToHostMessage);
    }).not.toThrow();
  });

  it('Worker 运行期异常会停止沙箱并撤销就绪状态', async () => {
    const { sandbox, controls } = await mountSandbox();
    const pending = sandbox.call('wy', 'musicUrl', { type: '320k' });
    controls.emitError('晚到的错误');
    await expect(pending).resolves.toMatchObject({ ok: false, error: '晚到的错误' });
    expect(sandbox.getSnapshot().status).toBe('failed');
    expect(sandbox.getSnapshot().calls).toEqual([expect.objectContaining({
      source: 'wy', action: 'musicUrl', ok: false, message: '晚到的错误',
    })]);
    expect(controls.terminated()).toBe(true);
    expect(sandbox.getSnapshot().logs.some((line) => line.includes('晚到的错误'))).toBe(true);

    const emptyError = await mountSandbox();
    emptyError.controls.emitError('');
    expect(emptyError.sandbox.getSnapshot().error).toBe('沙箱运行期错误');
  });

  it('区分地址、实际整曲和脚本声明的试听', async () => {
    const { sandbox, controls } = await mountSandbox();
    const url = 'https://media.test/song.mp3';
    const verifyMusicUrl = vi.fn(async () => 240.6);
    const invoke = (result: unknown, verify = true) => {
      const call = sandbox.call('wy', 'musicUrl', { type: '128k' }, verify ? { verifyMusicUrl } : {});
      const message = lastOf(controls.posted);
      if (message?.kind !== 'invoke') throw new Error('测试沙箱未发出调用');
      controls.emit({ kind: 'invoke-result', callId: message.callId, result });
      return call;
    };
    await expect(invoke(url, false)).resolves.toMatchObject({ ok: true });
    expect(sandbox.getSnapshot().calls[0]).toMatchObject({ message: '已返回播放地址，待核验' });
    await expect(invoke({ url, freeTrialInfo: { end: 60 } })).resolves.toMatchObject({ ok: false, mediaRejected: true });
    expect(verifyMusicUrl).not.toHaveBeenCalled();
    await expect(invoke(url)).resolves.toMatchObject({ ok: true, mediaSeconds: 240.6 });
    expect(sandbox.getSnapshot().calls[0]).toMatchObject({ message: '已核验音频时长 241 秒', mediaSeconds: 240.6 });
    verifyMusicUrl.mockRejectedValueOnce(new Error('音频只有 60 秒'));
    await expect(invoke(url)).resolves.toMatchObject({ ok: false, error: '音频只有 60 秒', mediaRejected: true });
    expect(sandbox.getSnapshot().calls[0]).toMatchObject({ ok: false, message: '音频只有 60 秒' });
  });

  it('脚本未处理的 Promise 异常会中止已初始化沙箱，并结算在途调用', async () => {
    const { sandbox, controls } = await mountSandbox();
    const pending = sandbox.call('wy', 'musicUrl', { type: '128k' });
    controls.emit({ kind: 'error', message: 'unhandledrejection: 音源上游请求失败' });
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'unhandledrejection: 音源上游请求失败' });
    expect(sandbox.getSnapshot()).toMatchObject({ status: 'failed', error: 'unhandledrejection: 音源上游请求失败' });
    expect(controls.terminated()).toBe(true);
    await expect(sandbox.call('wy', 'musicUrl', {})).resolves.toMatchObject({ ok: false });
  });

  it('默认依赖不可用（环境不支持 Worker 或 blob）时失败而不是抛出', async () => {
    const sandbox = new LxSandbox({ code: 'x', meta: META });
    await sandbox.initialize();
    expect(sandbox.getSnapshot().status).toBe('failed');
    expect(sandbox.getSnapshot().error).not.toBe('');
    // 释放路径同样使用默认依赖（撤销 blob），不应抛出。
    expect(() => sandbox.dispose()).not.toThrow();
  });

  it('dispose 终止 Worker、释放 blob，并把在途调用结算为失败', async () => {
    const revoked: string[] = [];
    const { sandbox, controls } = await mountSandbox(undefined, {
      createObjectUrl: () => 'blob:runtime',
      revokeObjectUrl: (url) => revoked.push(url),
    });

    const pending = sandbox.call('wy', 'musicUrl', {});
    sandbox.dispose();
    await expect(pending).resolves.toEqual({ ok: false, result: null, error: '沙箱已释放' });
    expect(controls.terminated()).toBe(true);
    expect(revoked).toEqual(['blob:runtime']);

    sandbox.dispose();
    expect(revoked).toEqual(['blob:runtime']);
  });

  it('真实沙箱连续超时进入可恢复 failed 后，首次解析先重建再按新音质请求', async () => {
    const workers: FakeWorkerControls[] = [];
    const invokedTypes: string[] = [];
    const sandbox = new LxSandbox(
      { code: 'code', meta: META },
      {
        createWorker: () => {
          const index = workers.length;
          const controls = createFakeWorker((message, ctrl) => {
            if (index === 1 && message.kind === 'invoke') {
              invokedTypes.push(String((message.payload.info as { type?: string }).type ?? ''));
              ctrl.emit({ kind: 'invoke-result', callId: message.callId, result: 'https://cdn.test/128.mp3' });
            }
          });
          workers.push(controls);
          return controls.worker;
        },
        createObjectUrl: () => 'blob:runtime',
        revokeObjectUrl: () => {},
        relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
        appVersion: '1.0.0',
      },
    );

    const init = sandbox.initialize();
    announceReady(workers[0]);
    await init;

    // 触发超时且 ping 无响应 → 进入可恢复 failed（canRecover() === true）
    const stalled = sandbox.call('wy', 'musicUrl', { type: '320k' }, { timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await stalled;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sandbox.getSnapshot().status).toBe('failed');
    expect(sandbox.canRecover()).toBe(true);

    const provider = createLxProvider({
      scriptId: 's1',
      scriptName: '超时源',
      appPlatform: 'netease',
      lxPlatform: 'wy',
      declaration: { actions: ['musicUrl'], qualitys: ['320k'] },
      sandbox,
      nameMatchFallback: false,
    });

    // 首次下载/播放解析：重建后的新 Worker 只声明 128k，首次请求必须直接发 128k
    const resolving = provider.getUrl!({ platform: 'netease', id: 1, quality: '320k' });
    await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2);
    workers[1].emit({ kind: 'ready', version: '1.0.0' });
    workers[1].emit({ kind: 'loaded' });
    workers[1].emit({
      kind: 'send',
      event: 'inited',
      data: { sources: { wy: { name: '网易', qualitys: ['128k'], actions: ['musicUrl'] } } },
    });
    await expect(resolving).resolves.toBe('https://cdn.test/128.mp3');
    expect(invokedTypes).toEqual(['128k']);
    sandbox.dispose();
  });

  it('真实沙箱待机唤醒后若撤销 search，首次搜索跳过脚本并立即回落内置搜索', async () => {
    const { registerBuiltinProviders, searchSongs, setCustomProviders } = await import('../registry');
    const { BUILTIN_PROVIDERS } = await import('../builtin');
    const workers: FakeWorkerControls[] = [];
    const invokeActions: string[] = [];
    const sandbox = new LxSandbox(
      {
        code: 'code',
        meta: META,
        initialSources: { wy: { name: '网易', actions: ['search', 'musicUrl'], qualitys: ['320k'] } },
      },
      {
        createWorker: () => {
          const controls = createFakeWorker((message) => {
            if (message.kind === 'invoke') invokeActions.push(String(message.payload.action));
          });
          workers.push(controls);
          return controls.worker;
        },
        createObjectUrl: () => 'blob:runtime',
        revokeObjectUrl: () => {},
        relay: async () => ({ envelope: { status: 200, statusText: 'OK', headers: {}, bodyBase64: '' } }),
        appVersion: '1.0.0',
      },
    );

    const builtinSearch = vi.fn(async () => [
      { id: 'builtin-1', source: 'netease', name: '晴天', artist: '周杰伦', album: '叶惠美' },
    ]);
    try {
      registerBuiltinProviders([{
        kind: 'native',
        id: 'native-test',
        label: '内置',
        platforms: ['netease'],
        searchPlatforms: ['netease'],
        fallback: true,
        search: builtinSearch,
      }]);
      setCustomProviders([{
        platform: 'netease',
        provider: createLxProvider({
          scriptId: 'revoked-search',
          scriptName: '撤销搜索源',
          appPlatform: 'netease',
          lxPlatform: 'wy',
          declaration: { actions: ['search', 'musicUrl'], qualitys: ['320k'] },
          sandbox,
          nameMatchFallback: false,
        }),
      }]);

      const pending = searchSongs('晴天', 'netease', 1, 5);
      await vi.advanceTimersByTimeAsync(0);
      expect(workers).toHaveLength(1);
      workers[0].emit({ kind: 'ready', version: '1.0.0' });
      workers[0].emit({ kind: 'loaded' });
      // 本次启动仅声明 musicUrl，撤销了 search
      workers[0].emit({
        kind: 'send',
        event: 'inited',
        data: { sources: { wy: { name: '网易', actions: ['musicUrl'], qualitys: ['128k'] } } },
      });

      await expect(pending).resolves.toEqual([
        { id: 'builtin-1', source: 'netease', name: '晴天', artist: '周杰伦', album: '叶惠美' },
      ]);
      expect(invokeActions).toEqual([]);
      expect(builtinSearch).toHaveBeenCalledTimes(1);
    } finally {
      setCustomProviders([]);
      registerBuiltinProviders(BUILTIN_PROVIDERS);
      sandbox.dispose();
    }
  });
});
