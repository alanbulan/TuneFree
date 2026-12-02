import { abortReasonError } from '../resolverMatch';
import { normalizeSources, normalizeUpdateAlert, readSourceUrl, type SourceCallDiagnostic } from './diagnostics';
import { declarationPlatform } from './platformMap';
import {
  LX_INITED_EVENT,
  LX_REQUEST_EVENT,
  LX_UPDATE_ALERT_EVENT,
  SANDBOX_INIT_TIMEOUT_MS,
  SANDBOX_LOG_LIMIT,
  type HostToSandboxMessage,
  type LxScriptMeta,
  type LxSourceDeclaration,
  type LxUpdateAlert,
  type SandboxToHostMessage,
} from './protocol';
import { relaySourceRequest } from './relay';
import { buildRuntimeSource } from './runtime/runtimeSource';
import { getSourcePlaybackIssue } from './playbackVerification';
import {
  createFrameCoalescer,
  SANDBOX_IDLE_TIMEOUT_MS,
  SandboxWatchdog,
  SourceTimeoutError,
  truncateSandboxLog,
  waitWithAbort,
} from './sandboxHealth';
import { SandboxRelayQueue } from './sandboxRelayQueue';

/** 日志行首时间戳：`[HH:MM:SS]`，供诊断列表按时间阅读。 */
export const formatLogTime = (date: Date): string => [date.getHours(), date.getMinutes(), date.getSeconds()]
  .map((part) => String(part).padStart(2, '0'))
  .join(':');

export type SandboxStatus = 'idle' | 'standby' | 'loading' | 'ready' | 'failed';

/** 音源管理页展示的沙箱状态快照。 */
export interface SandboxSnapshot {
  status: SandboxStatus;
  error: string;
  /** 脚本在 `inited` 里声明的平台能力（洛雪平台键：wy/tx/kw/kg/mg 等）。 */
  sources: Record<string, LxSourceDeclaration>;
  updateAlert: LxUpdateAlert | null;
  /** 脚本实际访问过的主机，用于提示用户这个音源在跟谁通信。 */
  hosts: string[];
  logs: string[];
  calls: SourceCallDiagnostic[];
}

export interface SandboxCallOutcome {
  ok: boolean;
  result: unknown;
  error: string;
  mediaRejected?: boolean;
  mediaSeconds?: number;
}

export interface SandboxCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  verifyMusicUrl?: (url: string) => Promise<number>;
}

export interface SandboxDependencies {
  createWorker: (url: string) => Worker;
  createObjectUrl: (blob: Blob) => string;
  revokeObjectUrl: (url: string) => void;
  relay: typeof relaySourceRequest;
  appVersion: string;
  /** 空闲多久后释放常驻 Worker（毫秒）；0 表示不自动休眠。 */
  idleTimeoutMs?: number;
}

/** 调用兜底超时：脚本内部的请求各有时限，这里只防止永久挂起。 */
const DEFAULT_CALL_TIMEOUT_MS = 20_000;

const defaultDependencies = (appVersion: string): SandboxDependencies => ({
  createWorker: (url) => new Worker(url),
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
  relay: relaySourceRequest,
  appVersion,
  idleTimeoutMs: SANDBOX_IDLE_TIMEOUT_MS,
});

/**
 * 单个音源脚本的沙箱：一个单 Blob Worker + 一份运行时 + 一条 RPC 通道。
 *
 * 支持按需启动（standby）、空闲回收（5–10 分钟后释放 Worker）与挂起检测
 * （超时后 ping 探活，无 pong 或连续多次超时立即 terminate 并延迟重建）。
 */
export class LxSandbox {
  private readonly deps: SandboxDependencies;
  private readonly code: string;
  private readonly meta: LxScriptMeta;
  private worker: Worker | null = null;
  private runtimeUrl = '';
  private status: SandboxStatus = 'idle';
  private error = '';
  private sources: Record<string, LxSourceDeclaration> = {};
  private updateAlert: LxUpdateAlert | null = null;
  private readonly hosts = new Set<string>();
  private logs: string[] = [];
  private readonly callDiagnostics = new Map<string, SourceCallDiagnostic>();
  private readonly listeners = new Set<() => void>();
  private readonly logNotifier = createFrameCoalescer(() => this.notify());
  private readonly pendingCalls = new Map<
    string,
    { settle: (outcome: SandboxCallOutcome) => void; timer: ReturnType<typeof setTimeout>;
      source: string; action: string; quality: string; startedAt: number; verifyMusicUrl?: SandboxCallOptions['verifyMusicUrl'] }
  >();
  private readonly relays: SandboxRelayQueue;
  private readonly watchdog: SandboxWatchdog;
  private invokeSeq = 0;
  private initedSeen = false;
  private workerReadySeen = false;
  private loadedSeen = false;
  private initialization: Promise<void> | null = null;
  private finishInit: (() => void) | null = null;

  constructor(
    input: { code: string; meta: LxScriptMeta; initialSources?: Record<string, LxSourceDeclaration> },
    deps: Partial<SandboxDependencies> = {},
  ) {
    this.code = input.code;
    this.meta = input.meta;
    this.deps = { ...defaultDependencies(input.meta.version || '0.0.0'), ...deps };
    if (input.initialSources && Object.keys(input.initialSources).length > 0) {
      this.sources = { ...input.initialSources };
      this.status = 'standby';
    }
    this.relays = new SandboxRelayQueue({
      relay: this.deps.relay,
      post: (message) => this.post(message),
      onHost: (host) => {
        if (!this.hosts.has(host)) {
          this.hosts.add(host);
          this.notify();
        }
      },
      onLog: (message) => this.appendLog(message),
      onBusy: () => this.watchdog.clearIdle(),
      onIdle: () => this.watchdog.scheduleIdle(),
    });
    this.watchdog = new SandboxWatchdog({
      idleTimeoutMs: this.deps.idleTimeoutMs ?? SANDBOX_IDLE_TIMEOUT_MS,
      canIdle: () => this.status === 'ready' && this.worker !== null && this.pendingCalls.size === 0 && this.relays.isIdle(),
      sendPing: () => this.post({ kind: 'ping' }),
      onHang: (message) => this.fail(message),
      onIdleTimeout: () => this.enterStandby(),
    });
  }

  /** 沙箱因超时挂起被中止后，是否会在下次调用时自动重建。 */
  canRecover(): boolean {
    return this.watchdog.needsRebuild;
  }

  getSnapshot(): SandboxSnapshot {
    return {
      status: this.status,
      error: this.error,
      sources: { ...this.sources },
      updateAlert: this.updateAlert,
      hosts: [...this.hosts],
      logs: [...this.logs],
      calls: [...this.callDiagnostics.values()],
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 启动沙箱并等待脚本完成初始化；失败反映在快照状态里，不抛异常。 */
  async initialize(): Promise<void> {
    if (this.initialization) return this.initialization;
    this.watchdog.resetForInit();
    this.initedSeen = false;
    this.workerReadySeen = false;
    this.loadedSeen = false;
    if (!this.spawn()) return;
    this.initialization = this.waitForInit();
    await this.initialization;
  }

  /** 调用脚本注册的处理器（action：musicUrl / lyric / pic / search）。 */
  async call(
    source: string,
    action: string,
    info: Record<string, unknown>,
    options: SandboxCallOptions = {},
  ): Promise<SandboxCallOutcome> {
    if (options.signal?.aborted) throw abortReasonError(options.signal);
    if ((!this.worker || this.status !== 'ready')
      && (this.status === 'standby' || this.watchdog.needsRebuild || (this.status === 'loading' && this.initialization))) {
      await this.ensureReady(options.signal);
    }
    if (options.signal?.aborted) throw abortReasonError(options.signal);
    if (!this.worker || this.status !== 'ready') {
      return { ok: false, result: null, error: this.error || '沙箱不可用' };
    }

    this.watchdog.clearIdle();
    this.invokeSeq += 1;
    const callId = `invoke-${this.invokeSeq}`;
    return new Promise<SandboxCallOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settleCall(callId, { ok: false, result: null, error: '音源调用超时' });
        if (this.pendingCalls.size === 0) this.abortActiveRequests();
        if (this.worker && this.status === 'ready') this.watchdog.recordTimeout();
      }, options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
      const onAbort = () => {
        if (this.pendingCalls.delete(callId)) {
          clearTimeout(timer);
          const reason = options.signal!.reason;
          if (this.pendingCalls.size === 0) this.abortActiveRequests();
          if (reason instanceof SourceTimeoutError && this.worker && this.status === 'ready') {
            this.watchdog.recordTimeout();
          } else {
            this.watchdog.scheduleIdle();
          }
          reject(abortReasonError(options.signal!));
        }
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingCalls.set(callId, {
        source, action, quality: typeof info.type === 'string' ? info.type : '', startedAt: Date.now(),
        verifyMusicUrl: options.verifyMusicUrl,
        settle: (outcome) => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve(outcome);
        },
        timer,
      });
      this.post({ kind: 'invoke', callId, event: LX_REQUEST_EVENT, payload: { source, action, info } });
    });
  }

  /** 中止该沙箱所有在途源请求（停用音源、重载或全部调用取消时调用）。 */
  abortActiveRequests(): void {
    this.relays.abortAll();
  }

  dispose(): void {
    this.watchdog.clearTimers();
    this.logNotifier.cancel();
    this.finishInit?.();
    this.relays.clearCookies();
    for (const [callId, entry] of this.pendingCalls) {
      clearTimeout(entry.timer);
      entry.settle({ ok: false, result: null, error: '沙箱已释放' });
      this.pendingCalls.delete(callId);
    }
    this.abortActiveRequests();
    this.terminateWorker();
    this.initialization = null;
    this.status = this.status === 'failed' ? 'failed' : 'idle';
  }

  // ------------------------------------------------------------------ 内部

  /** 确保处于待机或加载中的沙箱已完成初始化，供调用方在构造请求参数前拿到实时能力声明。 */
  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.status === 'standby' || this.watchdog.needsRebuild) {
      this.initialization = null;
      this.error = '';
      await waitWithAbort(this.initialize(), signal);
      return;
    }
    if (this.initialization) await waitWithAbort(this.initialization, signal);
  }

  private notify(): void {
    this.logNotifier.cancel();
    for (const listener of this.listeners) listener();
  }

  private pushLog(message: string): void {
    const line = truncateSandboxLog(`[${formatLogTime(new Date())}] ${message}`);
    this.logs.push(line);
    if (this.logs.length > SANDBOX_LOG_LIMIT) this.logs.splice(0, this.logs.length - SANDBOX_LOG_LIMIT);
  }

  private appendLog(message: string): void {
    this.pushLog(message);
    this.logNotifier.schedule();
  }

  private enterStandby(): void {
    this.terminateWorker();
    this.initialization = null;
    this.initedSeen = false;
    this.workerReadySeen = false;
    this.loadedSeen = false;
    this.watchdog.resetForInit();
    this.status = 'standby';
    this.error = '';
    this.pushLog('[待机] 空闲超时，已释放运行环境，下次调用按需启动');
    this.notify();
  }

  private terminateWorker(): void {
    if (this.worker) {
      this.worker.removeEventListener('message', this.handleWorkerMessage as EventListener);
      this.worker.removeEventListener('error', this.handleWorkerError as EventListener);
      this.worker.terminate();
      this.worker = null;
    }
    if (this.runtimeUrl) {
      this.deps.revokeObjectUrl(this.runtimeUrl);
      this.runtimeUrl = '';
    }
  }

  private fail(message: string): void {
    this.status = 'failed';
    this.error = message;
    for (const callId of this.pendingCalls.keys()) {
      this.settleCall(callId, { ok: false, result: null, error: message });
    }
    this.dispose();
    this.pushLog(`[失败] ${message}`);
    this.notify();
  }

  private spawn(): boolean {
    if (this.worker) return true;
    this.status = 'loading';
    try {
      const source = buildRuntimeSource({ appVersion: this.deps.appVersion, code: this.code, meta: this.meta });
      this.runtimeUrl = this.deps.createObjectUrl(new Blob([source], { type: 'text/javascript' }));
      this.worker = this.deps.createWorker(this.runtimeUrl);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return false;
    }
    this.worker.addEventListener('message', this.handleWorkerMessage as EventListener);
    this.worker.addEventListener('error', this.handleWorkerError as EventListener);
    this.notify();
    return true;
  }

  private post(message: HostToSandboxMessage): void {
    this.worker?.postMessage(message);
  }

  private waitForInit(): Promise<void> {
    if (!this.worker || this.initedSeen || this.status === 'failed') return Promise.resolve();
    return new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        unsubscribe();
        this.finishInit = null;
        resolve();
      };
      const unsubscribe = this.subscribe(() => {
        if (this.initedSeen || this.status === 'failed') finish();
      });
      const timer = setTimeout(() => {
        this.fail(this.loadedSeen
          ? '脚本未完成初始化（未收到 inited），请检查更新或诊断信息'
          : this.workerReadySeen ? '脚本执行超时（尚未完成加载）'
            : '沙箱初始化超时（Worker 未回握手）');
        finish();
      }, SANDBOX_INIT_TIMEOUT_MS);
      this.finishInit = finish;
    });
  }

  private async acceptCallResult(callId: string, result: unknown): Promise<void> {
    const entry = this.pendingCalls.get(callId);
    if (!entry) return;
    const accept = (mediaSeconds?: number) => {
      this.settleCall(callId, { ok: true, result, error: '', mediaSeconds });
      this.watchdog.scheduleIdle();
    };
    if (entry.action !== 'musicUrl') return accept();
    const url = readSourceUrl(result);
    if (!url) {
      this.settleCall(callId, { ok: false, result: null, error: '解析结果格式错误：未返回有效的 HTTP(S) 播放地址' });
      this.watchdog.scheduleIdle();
      return;
    }
    try {
      const issue = getSourcePlaybackIssue(url, result);
      if (issue) throw new Error(issue);
      if (!entry.verifyMusicUrl) return accept();
      clearTimeout(entry.timer);
      accept(await entry.verifyMusicUrl(url));
    } catch (error) {
      this.settleCall(callId, { ok: false, result: null, mediaRejected: true,
        error: error instanceof Error ? error.message : '音频核验失败' });
      this.watchdog.scheduleIdle();
    }
  }

  private settleCall(callId: string, outcome: SandboxCallOutcome): void {
    const entry = this.pendingCalls.get(callId);
    if (!entry) return;
    this.pendingCalls.delete(callId);
    clearTimeout(entry.timer);
    const message = !outcome.ok ? outcome.error || '音源调用失败'
      : outcome.mediaSeconds !== undefined ? `已核验音频时长 ${Math.round(outcome.mediaSeconds)} 秒`
        : entry.action === 'musicUrl' ? '已返回播放地址，待核验' : '返回结果有效';
    this.callDiagnostics.set(`${entry.source}:${entry.action}`, {
      source: entry.source, action: entry.action, quality: entry.quality, ok: outcome.ok,
      message, durationMs: Date.now() - entry.startedAt, checkedAt: Date.now(), mediaSeconds: outcome.mediaSeconds,
    });
    this.appendLog(`[${outcome.ok ? '调用成功' : '调用失败'}] ${entry.source} · ${entry.action}${entry.quality ? ` · ${entry.quality}` : ''}：${message}`);
    entry.settle(outcome);
  }

  private handleSend(event: string, data: unknown): void {
    if (event === LX_INITED_EVENT) {
      const payload = (data || {}) as Record<string, unknown>;
      if (payload.status === false) {
        this.fail(typeof payload.message === 'string' ? payload.message : '脚本初始化失败');
        return;
      }
      this.sources = normalizeSources(payload.sources);
      if (!Object.entries(this.sources).some(([platform, declaration]) => declarationPlatform(platform, declaration))) {
        this.fail('脚本没有声明可用的平台与操作，请检查声明格式或更新音源');
        return;
      }
      this.initedSeen = true;
      this.status = 'ready';
      this.error = '';
      this.pushLog(`[已加载] 声明平台：${Object.keys(this.sources).join(' / ')}；尚未验证解析`);
      this.notify();
      this.watchdog.scheduleIdle();
      return;
    }
    if (event === LX_UPDATE_ALERT_EVENT) {
      this.updateAlert = normalizeUpdateAlert(data);
      this.notify();
      return;
    }
    this.appendLog(`[事件] ${event}`);
  }

  private handleWorkerMessage = (event: MessageEvent): void => {
    const message = event.data as SandboxToHostMessage | null;
    if (!message || typeof message !== 'object') return;
    switch (message.kind) {
      case 'ready':
        this.workerReadySeen = true;
        return;
      case 'loaded':
        this.loadedSeen = true;
        return;
      case 'load-error':
        this.fail(`脚本加载失败：${message.message}`);
        return;
      case 'send':
        this.handleSend(message.event, message.data);
        return;
      case 'request':
        this.relays.handleRequest(message.callId, message.payload);
        return;
      case 'invoke-result':
        this.watchdog.recordResponsive();
        void this.acceptCallResult(message.callId, message.result);
        return;
      case 'invoke-error':
        this.watchdog.recordResponsive();
        this.settleCall(message.callId, { ok: false, result: null, error: message.message });
        this.watchdog.scheduleIdle();
        return;
      case 'console':
        this.appendLog(`[${message.level}] ${message.message}`);
        return;
      case 'pong':
        this.watchdog.recordPong();
        return;
      case 'error':
        this.fail(message.message);
        return;
      default:
        return;
    }
  };

  private handleWorkerError = (event: ErrorEvent): void => {
    this.fail(event.message || '沙箱运行期错误');
  };
}
