import { bindResponseLifetime } from './responseLifetime';
import { buildLocalServerHeaders, getLocalServerBase, LOCAL_SERVER_TOKEN_HEADER } from './config';

type ProxyOptions = Omit<RequestInit, 'credentials' | 'mode'>;
type Decoder<T> = (response: Response) => Promise<T | null>;
type ProxyFailure = 'network' | 'timeout' | 'invalid' | 'upstream' | 'limited' | 'rejected';
type FailureHandler = (failure: ProxyFailure) => void;

const API_LIMIT = 16 * 1024 * 1024;
const ERROR_LIMIT = 8 * 1024;

const backupProxy = (): string | null => {
  try {
    const value = localStorage.getItem('tunefree_cors_proxy');
    if (!value) return null;
    const proxy = new URL(value);
    const host = proxy.hostname.replace(/\.+$/, '');
    const stale = ['127.0.0.1', 'localhost', '[::1]'].includes(host)
      && proxy.pathname === '/api/cors-proxy';
    if (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password
      || stale || host === 'corsproxy.io' || host.endsWith('.corsproxy.io')) return null;
    return value;
  } catch {
    return null;
  }
};

export const createLinkedAbort = (
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } => {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromCaller();
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeoutId = setTimeout(() => controller.abort(new DOMException('请求超时', 'TimeoutError')), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abortFromCaller);
    },
  };
};

export const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError');
};

const classifyStatus = (url: string, status: number): ProxyFailure => {
  if (status === 403 || status === 429 || status >= 500) {
    let host: string;
    try { host = new URL(url).host; } catch { host = '未知主机'; }
    console.warn(`[Proxy] 目标 ${host} 响应 HTTP ${status}`);
  }
  if (status === 429) return 'limited';
  return status >= 500 || status === 408 ? 'upstream' : 'rejected';
};

async function request(url: string, options: ProxyOptions, timeoutMs: number): Promise<Response | null>;
async function request<T>(
  url: string, options: ProxyOptions, timeoutMs: number, decode: Decoder<T>, onFailure?: FailureHandler,
): Promise<T | null>;
async function request<T>(
  url: string, options: ProxyOptions, timeoutMs: number, decode?: Decoder<T>, onFailure?: FailureHandler,
): Promise<Response | T | null> {
  const signal = options.signal ?? undefined;
  const method = options.method?.toUpperCase() ?? 'GET';
  const backup = method === 'GET' || method === 'HEAD' ? backupProxy() : null;
  const target = encodeURIComponent(url);
  let failure: ProxyFailure = 'network';
  for (const proxy of backup ? [null, backup] : [null]) {
    throwIfAborted(signal);
    const linked = createLinkedAbort(signal, timeoutMs);
    let bounded: Response | undefined;
    try {
      const headers = new Headers(options.headers);
      headers.delete(LOCAL_SERVER_TOKEN_HEADER);
      if (!proxy) {
        for (const [key, value] of Object.entries(buildLocalServerHeaders())) headers.set(key, value);
      }
      const base = proxy ?? `${getLocalServerBase()}/api/cors-proxy?url=`;
      const response = await fetch(`${base}${target}`, {
        ...options, method, credentials: 'omit', signal: linked.signal, headers,
        ...(proxy ? { mode: 'cors' } : { redirect: 'error' }),
      });
      if (!response.ok) {
        failure = classifyStatus(url, response.status);
        const retry = failure === 'upstream' && !proxy && backup;
        if (retry || decode) {
          void response.body?.cancel().catch(() => {});
          if (retry) continue;
          break;
        }
      }
      bounded = bindResponseLifetime(response, linked, response.ok ? API_LIMIT : ERROR_LIMIT);
      if (!decode) return bounded;
      const data = await decode(bounded);
      throwIfAborted(signal);
      if (data !== null) return data;
      failure = 'invalid';
    } catch {
      throwIfAborted(signal);
      failure = linked.signal.aborted ? 'timeout' : bounded ? 'invalid' : 'network';
    } finally {
      if (!bounded) linked.cleanup();
      else if (decode && !bounded.bodyUsed) void bounded.body?.cancel().catch(() => {});
    }
  }
  throwIfAborted(signal);
  onFailure?.(failure);
  return null;
}

export const proxyFetch = (
  url: string, options: ProxyOptions = {}, timeoutMs = 8000,
): Promise<Response | null> => request(url, options, timeoutMs);

export const proxyFetchDecoded = <T>(
  url: string, decode: Decoder<T>, signal?: AbortSignal, timeoutMs = 8000,
): Promise<T | null> => request(url, { signal }, timeoutMs, decode);

const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  const wrapped = /^\s*[\w.]+\s*\((.*)\)\s*;?\s*$/s.exec(text);
  return JSON.parse(wrapped?.[1] ?? text);
};

export const proxyFetchJson = (
  url: string, timeoutMs = 8000, signal?: AbortSignal, onFailure?: FailureHandler,
): Promise<unknown> => request(url, { signal }, timeoutMs, readJson, onFailure);

export async function proxyFetchJsonWithValidator<T>(
  url: string, options: ProxyOptions, validator: (data: unknown) => data is T, timeoutMs?: number,
): Promise<T | null>;
export async function proxyFetchJsonWithValidator(
  url: string, options?: ProxyOptions, validator?: (data: unknown) => boolean, timeoutMs?: number,
): Promise<unknown>;
export async function proxyFetchJsonWithValidator(
  url: string, options: ProxyOptions = {}, validator: (data: unknown) => boolean = () => true, timeoutMs = 8000,
): Promise<unknown> {
  return request(url, options, timeoutMs, async (response) => {
    const data = await readJson(response);
    return validator(data) ? data : null;
  });
}
