import { CookieJar } from './cookieJar';
import {
  SANDBOX_MAX_CONCURRENT_REQUESTS,
  SANDBOX_MAX_QUEUED_REQUESTS,
  type HostToSandboxMessage,
  type SourceProxyPayload,
} from './protocol';
import type { relaySourceRequest } from './relay';

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

const isSourceProxyPayload = (value: unknown): value is SourceProxyPayload => {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  return typeof payload.url === 'string' && typeof payload.method === 'string'
    && typeof payload.bodyBase64 === 'string' && !!payload.headers
    && typeof payload.headers === 'object' && !Array.isArray(payload.headers)
    && Object.values(payload.headers).every((header) => typeof header === 'string');
};

export interface SandboxRelayHooks {
  relay: typeof relaySourceRequest;
  post: (message: HostToSandboxMessage) => void;
  onHost: (host: string) => void;
  onLog: (message: string) => void;
  onBusy: () => void;
  onIdle: () => void;
}

/** 单个沙箱的出站请求队列、并发上限与独立 cookie 会话。 */
export class SandboxRelayQueue {
  private readonly cookieJar = new CookieJar();
  private readonly pendingRelays = new Map<string, AbortController>();
  private queue: Array<{ run: () => void; cancel: () => void }> = [];
  private activeRequests = 0;

  constructor(private readonly hooks: SandboxRelayHooks) {}

  isIdle(): boolean {
    return this.activeRequests === 0 && this.queue.length === 0;
  }

  handleRequest(callId: string, payload: SourceProxyPayload): void {
    if (typeof callId !== 'string' || !callId) return;
    if (!isSourceProxyPayload(payload)) {
      this.hooks.post({ kind: 'reply', callId, error: '音源请求格式无效' });
      return;
    }
    if (this.activeRequests >= SANDBOX_MAX_CONCURRENT_REQUESTS && this.queue.length >= SANDBOX_MAX_QUEUED_REQUESTS) {
      this.hooks.post({ kind: 'reply', callId, error: '音源请求队列已满，请稍后重试' });
      return;
    }
    this.hooks.onBusy();
    const host = hostOf(payload.url);
    if (host) this.hooks.onHost(host);
    const outgoing = this.withSessionCookies(payload);
    this.enqueue(async () => {
      const controller = new AbortController();
      this.pendingRelays.set(callId, controller);
      try {
        const result = await this.hooks.relay(outgoing, controller.signal);
        if ('envelope' in result) {
          if (result.envelope.status >= 400) this.hooks.onLog(`[请求失败] ${host} · HTTP ${result.envelope.status}`);
          this.cookieJar.store(outgoing.url, result.envelope.cookies ?? []);
          this.hooks.post({ kind: 'reply', callId, envelope: result.envelope });
        } else {
          this.hooks.onLog(`[请求失败] ${host}：${result.error}`);
          this.hooks.post({ kind: 'reply', callId, error: result.error });
        }
      } catch (error) {
        this.hooks.post({
          kind: 'reply',
          callId,
          error: controller.signal.aborted
            ? '请求已取消'
            : error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.pendingRelays.delete(callId);
      }
    }, () => this.hooks.post({ kind: 'reply', callId, error: '请求已取消' }));
  }

  abortAll(): void {
    const queued = this.queue;
    this.queue = [];
    for (const entry of queued) entry.cancel();
    for (const controller of this.pendingRelays.values()) controller.abort();
    this.pendingRelays.clear();
  }

  clearCookies(): void {
    this.cookieJar.clear();
  }

  /** 出站请求补上会话 cookie（不覆盖脚本显式设置的 Cookie 头）。 */
  private withSessionCookies(payload: SourceProxyPayload): SourceProxyPayload {
    const existing = Object.keys(payload.headers).some((name) => name.toLowerCase() === 'cookie');
    if (existing) return payload;
    const cookie = this.cookieJar.headerFor(payload.url);
    if (!cookie) return payload;
    return { ...payload, headers: { ...payload.headers, cookie } };
  }

  private enqueue(task: () => Promise<void>, cancel: () => void): void {
    const run = () => {
      this.activeRequests += 1;
      void task().finally(() => {
        this.activeRequests -= 1;
        const next = this.queue.shift();
        if (next) next.run();
        else this.hooks.onIdle();
      });
    };
    if (this.activeRequests < SANDBOX_MAX_CONCURRENT_REQUESTS) run();
    else this.queue.push({ run, cancel });
  }
}
