import { abortReasonError } from '../resolverMatch';

/** 调用超时后的健康探测（ping → pong）时限。 */
export const SANDBOX_PING_TIMEOUT_MS = 2_000;
/** 连续调用超时达到上限时直接重建沙箱（即使仍能回 pong）。 */
export const SANDBOX_MAX_CONSECUTIVE_TIMEOUTS = 3;
/** 单条日志上限（约 2 KB），防止异常脚本 console 洪峰撑爆内存与界面。 */
export const SANDBOX_LOG_LINE_LIMIT = 2_048;
/** 沙箱空闲后自动释放 Worker 的时长（8 分钟）。 */
export const SANDBOX_IDLE_TIMEOUT_MS = 8 * 60_000;

/** 供播放总预算 / 单源超时区分「调用方主动取消」与「单源超时」。 */
export class SourceTimeoutError extends Error {
  constructor(message = '音源调用超时') {
    super(message);
    this.name = 'SourceTimeoutError';
  }
}

/** 截断单条超长日志，保证字符数不超过上限。 */
export const truncateSandboxLog = (message: string): string => (
  message.length <= SANDBOX_LOG_LINE_LIMIT
    ? message
    : `${message.slice(0, SANDBOX_LOG_LINE_LIMIT - 1)}…`
);

export interface FrameCoalescer {
  schedule: () => void;
  cancel: () => void;
}

/**
 * 把高频日志通知合并到每帧最多一次：优先 `requestAnimationFrame`，
 * 无浏览器帧调度时回退到 16ms 定时器；`cancel()` 保证释放时零残留计时器。
 */
export const createFrameCoalescer = (callback: () => void): FrameCoalescer => {
  let scheduled = false;
  let frameId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    scheduled = false;
    frameId = null;
    timerId = null;
    callback();
  };

  const cancel = () => {
    if (!scheduled) return;
    scheduled = false;
    if (frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameId);
    }
    if (timerId !== null) clearTimeout(timerId);
    frameId = null;
    timerId = null;
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    if (typeof requestAnimationFrame === 'function') {
      frameId = requestAnimationFrame(run);
    } else {
      timerId = setTimeout(run, 16);
    }
  };

  return { schedule, cancel };
};

/** 等待异步操作完成，但调用方信号中止时立刻以 AbortError 退出。 */
export const waitWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReasonError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    void promise
      .then((value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      })
      .catch((error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
  });
};

export interface SandboxWatchdogHooks {
  idleTimeoutMs: number;
  canIdle: () => boolean;
  sendPing: () => void;
  onHang: (message: string) => void;
  onIdleTimeout: () => void;
}

/** 管理单个沙箱的超时探活（ping/pong、连续超时计数）与空闲休眠定时器。 */
export class SandboxWatchdog {
  private consecutiveTimeouts = 0;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuildPending = false;

  constructor(private readonly hooks: SandboxWatchdogHooks) {}

  get needsRebuild(): boolean {
    return this.rebuildPending;
  }

  resetForInit(): void {
    this.clearTimers();
    this.consecutiveTimeouts = 0;
    this.rebuildPending = false;
  }

  clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  clearPing(): void {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  clearTimers(): void {
    this.clearIdle();
    this.clearPing();
  }

  recordResponsive(): void {
    this.consecutiveTimeouts = 0;
    this.clearPing();
  }

  recordPong(): void {
    this.clearPing();
    this.scheduleIdle();
  }

  recordTimeout(): void {
    this.consecutiveTimeouts += 1;
    if (this.consecutiveTimeouts >= SANDBOX_MAX_CONSECUTIVE_TIMEOUTS) {
      this.rebuildPending = true;
      this.hooks.onHang('音源连续调用超时，已中止运行');
      return;
    }
    if (this.pingTimer !== null) return;
    this.clearIdle();
    this.hooks.sendPing();
    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      this.rebuildPending = true;
      this.hooks.onHang('脚本无响应，已终止运行');
    }, SANDBOX_PING_TIMEOUT_MS);
  }

  scheduleIdle(): void {
    if (this.hooks.idleTimeoutMs <= 0 || this.pingTimer !== null || !this.hooks.canIdle()) return;
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pingTimer === null && this.hooks.canIdle()) this.hooks.onIdleTimeout();
    }, this.hooks.idleTimeoutMs);
  }
}
