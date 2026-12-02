import { abortReasonError } from '../resolverMatch';
import { SourceTimeoutError } from './sandboxHealth';
import type { MusicProvider, SourceResolveRequest } from './types';

/** 播放直链解析的总时间预算（毫秒）。 */
export const DIRECT_URL_TOTAL_TIMEOUT_MS = 30_000;
/** 播放直链解析的单源时间上限（毫秒）。 */
export const DIRECT_URL_PER_SOURCE_TIMEOUT_MS = 9_000;

export interface ProviderEntryLike {
  provider: MusicProvider;
  platform: string;
}

const providerCapabilities = (provider: MusicProvider): string[] => {
  const caps: string[] = [];
  if (provider.getUrl) caps.push('url');
  if (provider.getLyrics) caps.push('lyrics');
  if (provider.getPic) caps.push('pic');
  if (provider.resolveFull) caps.push('full');
  if (provider.search) caps.push('search');
  if (provider.topLists) caps.push('topLists');
  return caps;
};

/** 把每个 provider 的平台与能力编码成稳定签名，用于判断能力集合是否真正变化。 */
export const buildProviderSignatures = (entries: readonly ProviderEntryLike[]): Map<string, string> => {
  const grouped = new Map<string, string[]>();
  for (const { platform, provider } of entries) {
    const item = JSON.stringify([
      platform,
      provider.platforms,
      providerCapabilities(provider),
      provider.searchPlatforms ?? [],
      provider.topListPlatforms ?? [],
      Boolean(provider.nameMatch),
      provider.priority ?? null,
      provider.lyricsPriority ?? null,
      provider.fallback ?? null,
      provider.searchTier ?? null,
      Boolean(provider.gdStudioQuota),
      provider.capabilitySignature ?? null,
    ]);
    const list = grouped.get(provider.id);
    if (list) list.push(item);
    else grouped.set(provider.id, [item]);
  }
  const signatures = new Map<string, string>();
  for (const [id, list] of grouped) {
    signatures.set(id, JSON.stringify(list.sort()));
  }
  return signatures;
};

/** 找出两次注册之间新增、删除或能力/平台集合发生变化的 provider id。 */
export const diffChangedProviderIds = (
  previous: readonly ProviderEntryLike[],
  next: readonly ProviderEntryLike[],
): string[] => {
  const before = buildProviderSignatures(previous);
  const after = buildProviderSignatures(next);
  const changed = new Set<string>();
  for (const [id, signature] of before) {
    if (after.get(id) !== signature) changed.add(id);
  }
  for (const [id, signature] of after) {
    if (before.get(id) !== signature) changed.add(id);
  }
  return [...changed];
};

export interface DirectUrlAttempt {
  signal: AbortSignal;
  isTotalExpired: () => boolean;
  cleanup: () => void;
}

export interface DirectUrlBudget {
  nextAttempt: () => DirectUrlAttempt | null;
  dispose: () => void;
}

/** 构造播放路径的总预算 + 单源超时联动 AbortSignal。 */
export const createDirectUrlBudget = (request: SourceResolveRequest): DirectUrlBudget => {
  const totalMs = request.totalTimeoutMs ?? DIRECT_URL_TOTAL_TIMEOUT_MS;
  const perSourceMs = request.perSourceTimeoutMs ?? DIRECT_URL_PER_SOURCE_TIMEOUT_MS;
  const deadline = Date.now() + totalMs;
  const totalController = new AbortController();
  let totalExpired = false;

  const onCallerAbort = () => totalController.abort(abortReasonError(request.signal!));
  request.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const totalTimer = setTimeout(() => {
    totalExpired = true;
    totalController.abort(new SourceTimeoutError('播放解析总时间超时'));
  }, totalMs);

  const dispose = () => {
    clearTimeout(totalTimer);
    request.signal?.removeEventListener('abort', onCallerAbort);
  };

  const nextAttempt = (): DirectUrlAttempt | null => {
    if (totalExpired || totalController.signal.aborted) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      totalExpired = true;
      return null;
    }
    const sourceTimeout = Math.min(perSourceMs, remaining);
    const sourceController = new AbortController();
    const onTotalAbort = () => sourceController.abort(totalController.signal.reason);
    totalController.signal.addEventListener('abort', onTotalAbort, { once: true });
    const sourceTimer = setTimeout(() => {
      sourceController.abort(new SourceTimeoutError('单源解析超时'));
    }, sourceTimeout);
    return {
      signal: sourceController.signal,
      isTotalExpired: () => totalExpired,
      cleanup: () => {
        clearTimeout(sourceTimer);
        totalController.signal.removeEventListener('abort', onTotalAbort);
      },
    };
  };

  return { nextAttempt, dispose };
};

/** 当 provider 忽略 signal 时仍按预算及时退出。 */
export const raceWithSignal = <T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(abortReasonError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    void operation()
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
