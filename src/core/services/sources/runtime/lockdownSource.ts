/**
 * 沙箱运行时片段：执行用户脚本前的全局能力收敛。
 *
 * 纵深防御（defence in depth），并非完整沙箱：
 * 在 Worker 作用域内先移除直接联网、动态脚本加载与持久化存储入口，
 * 迫使脚本通过 `lx.request` 走 Rust 源代理（统一执行 SSRF 与主机校验）。
 * 它不能替代进程级隔离，也不防御 JS 引擎漏洞逃逸。
 */
export const RUNTIME_LOCKDOWN_SOURCE = String.raw`
/* ---------- 纵深防御：收敛直接网络与存储出口（并非完整沙箱） ---------- */

const tfBlockedGlobalApis = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'importScripts',
  'indexedDB',
  'caches',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'openDatabase',
  'FileSystemSyncAccessHandle',
  'webkitRequestFileSystem',
  'requestFileSystem',
  'requestFileSystemSync',
];

const tfStripProperty = (target, name) => {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  try {
    delete target[name];
  } catch (error) {
    /* 不可删除时继续尝试覆写为不可写 undefined */
  }
  if (Object.prototype.hasOwnProperty.call(target, name)) {
    try {
      Object.defineProperty(target, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch (error) {
      try {
        target[name] = undefined;
      } catch (ignore) {
        /* 只读不可配置属性静默跳过 */
      }
    }
  }
};

const tfLockdownScope = () => {
  const targets = [];
  const pushTarget = (value) => {
    if (value && (typeof value === 'object' || typeof value === 'function') && targets.indexOf(value) < 0) {
      targets.push(value);
    }
  };

  let cursor = globalThis;
  while (cursor && cursor !== Object.prototype) {
    pushTarget(cursor);
    cursor = Object.getPrototypeOf(cursor);
  }
  if (typeof globalThis.self === 'object' && globalThis.self !== globalThis) {
    pushTarget(globalThis.self);
  }
  if (typeof WorkerGlobalScope === 'function') pushTarget(WorkerGlobalScope.prototype);
  if (typeof DedicatedWorkerGlobalScope === 'function') pushTarget(DedicatedWorkerGlobalScope.prototype);

  for (let i = 0; i < targets.length; i += 1) {
    for (let j = 0; j < tfBlockedGlobalApis.length; j += 1) {
      tfStripProperty(targets[i], tfBlockedGlobalApis[j]);
    }
  }

  for (let j = 0; j < tfBlockedGlobalApis.length; j += 1) {
    const api = tfBlockedGlobalApis[j];
    if (typeof globalThis[api] !== 'undefined') {
      try {
        Object.defineProperty(globalThis, api, {
          value: undefined,
          writable: false,
          configurable: false,
          enumerable: false,
        });
      } catch (error) {
        /* 无法遮蔽的宿主属性静默跳过 */
      }
    }
  }

  if (globalThis.navigator && typeof globalThis.navigator === 'object') {
    tfStripProperty(globalThis.navigator, 'sendBeacon');
    tfStripProperty(Object.getPrototypeOf(globalThis.navigator), 'sendBeacon');
  }
  if (globalThis.URL && typeof globalThis.URL === 'function') {
    tfStripProperty(globalThis.URL, 'createObjectURL');
    tfStripProperty(globalThis.URL, 'revokeObjectURL');
  }
};
`;
