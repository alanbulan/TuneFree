import type { Song, TopList } from '../../types';
import { abortReasonError } from '../resolverMatch';
import { normalizeMusicUrl, stableMusicUrl } from '../musicUrl';
import { hasRealTimedWords, isLyricImprovement } from '../../utils/lyrics/quality';
import { parseLyrics } from '../../utils/lyrics';
import {
  providerCanResolveUrl,
  providerHandles,
  providerLists,
  providerSearches,
  getProviderPlaybackUrl,
  type MusicProvider,
  type ResolvedPlaybackUrl,
  type SourceResolveRequest,
} from './types';
import type { ParsedSongFull } from '../resolver';
import { BUILTIN_PROVIDERS } from './builtin';
import { SourceMediaError } from './playbackVerification';
import { getPlaybackGeneration, invalidatePlayback } from './generation';
import {
  CircuitOpenError,
  isCircuitOpen,
  recordFailure,
  releaseCircuitProbe,
  recordSuccess,
  resetProviderCircuits,
  type SourceCapability,
} from './circuitBreaker';
import {
  createDirectUrlBudget,
  diffChangedProviderIds,
  DIRECT_URL_PER_SOURCE_TIMEOUT_MS,
  DIRECT_URL_TOTAL_TIMEOUT_MS,
  raceWithSignal,
} from './registryBudget';

export { DIRECT_URL_PER_SOURCE_TIMEOUT_MS, DIRECT_URL_TOTAL_TIMEOUT_MS };

/**
 * 通用解析器：**平台能力的唯一来源**。
 *
 * 这里不再出现任何写死的平台清单——每个 provider 自己声明它负责哪些平台、
 * 提供哪些能力（解析 / 歌词 / 封面 / 搜索 / 榜单）、以什么优先级参与，
 * resolver、搜索接口、界面选项、跨源兜底都从注册表派生。
 */

export interface RegisteredProvider {
  provider: MusicProvider;
  platform: string;
}

let builtinProviders: MusicProvider[] = [...BUILTIN_PROVIDERS];
/** 内置脚本（例如 GD 音乐台）产出的 provider，与静态内置 provider 同等对待。 */
let builtinScriptProviders: RegisteredProvider[] = [];
let customProviders: RegisteredProvider[] = [];
let scriptOrder: string[] = [];

/** 只更新排序和解析缓存代数，不重置通道健康状态。 */
export const setSourceOrder = (ids: string[]): void => {
  scriptOrder = [...ids];
  invalidatePlayback();
};
const orderOf = (provider: MusicProvider): number => {
  const index = scriptOrder.findIndex((id) => provider.id.startsWith(`lx:${id}:`));
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
};

/** 注册内置 provider（应用启动时调用一次）。 */
export const registerBuiltinProviders = (providers: MusicProvider[]): void => {
  builtinProviders = [...providers];
  invalidatePlayback();
};

/** 由音源管理器在导入 / 启停 / 删除 / 重载后调用；只重置发生能力变化的 provider 熔断。 */
export const setCustomProviders = (entries: RegisteredProvider[]): void => {
  const changed = diffChangedProviderIds(customProviders, entries);
  customProviders = entries;
  invalidatePlayback();
  resetProviderCircuits(changed);
};

/** 注册内置脚本产出的 provider；只重置发生能力变化的 provider 熔断。 */
export const setBuiltinScriptProviders = (entries: RegisteredProvider[]): void => {
  const changed = diffChangedProviderIds(builtinScriptProviders, entries);
  builtinScriptProviders = entries;
  invalidatePlayback();
  resetProviderCircuits(changed);
};

/** 内置 provider 全集（含内置脚本），按注册来源排序，优先级由调用方按需比较。 */
const allBuiltinProviders = (): MusicProvider[] => [
  ...builtinScriptProviders.map((entry) => entry.provider),
  ...builtinProviders,
];

/** 音源配置代数：导入或停用音源后立即让 parsed-song cache 失效。 */
export const getSourceGeneration = getPlaybackGeneration;

const customFor = (platform: string): MusicProvider[] =>
  customProviders
    .filter((entry) => providerHandles(entry.provider, platform))
    .map((entry) => entry.provider)
    .sort((left, right) => orderOf(left) - orderOf(right));

/** 自定义音源（跨源兜底与「按歌名匹配」用）。 */
export const getCustomProviders = (platform: string): MusicProvider[] => customFor(platform);

/** 所有显式允许按歌名匹配的自定义源。 */
export const getNameMatchCandidates = (): RegisteredProvider[] =>
  customProviders.filter((entry) => entry.provider.nameMatch === true)
    .sort((left, right) => orderOf(left.provider) - orderOf(right.provider));

/** 某平台可用的 provider，按能力与优先级排好序。 */
export const providersFor = (
  platform: string,
  capability: 'url' | 'metadata' = 'url',
): MusicProvider[] => {
  const custom = customFor(platform);
  const sortKey = (provider: MusicProvider): number =>
    capability === 'metadata'
      ? provider.lyricsPriority ?? provider.priority ?? 0
      : provider.priority ?? 0;
  const builtins = allBuiltinProviders()
    .filter((provider) => providerHandles(provider, platform))
    .sort((left, right) => sortKey(left) - sortKey(right));
  if (capability === 'metadata') return [...custom, ...builtins];
  return [...custom, ...builtins].sort((left, right) => orderOf(left) - orderOf(right));
};

const requireValidUrl = (candidate: string | null | undefined): string | null => {
  if (!candidate) return null;
  const normalized = normalizeMusicUrl(candidate);
  if (!normalized) throw new Error('返回的播放地址无效');
  return normalized;
};

const comparableUrl = (url: string): string => {
  const stable = stableMusicUrl(url) || url;
  try {
    return new URL(stable).href;
  } catch {
    return stable;
  }
};

/** 该地址是否是播放器刚刚播放失败的那个（两边都按最终交给播放器的形式比较）。 */
export const isRejectedUrl = (
  request: Pick<SourceResolveRequest, 'rejectedUrls'>,
  url: string,
): boolean => {
  if (!request.rejectedUrls?.length) return false;
  const target = comparableUrl(normalizeMusicUrl(url) || url);
  return request.rejectedUrls.some((rejected) => comparableUrl(normalizeMusicUrl(rejected) || rejected) === target);
};

/** 返回了刚刚播放失败的地址按解析失败处理：计入熔断，并让链路继续尝试下一个音源。 */
const rejectFailedUrl = (request: SourceResolveRequest, url: string | null | undefined): void => {
  if (url && isRejectedUrl(request, url)) throw new Error('返回的播放地址刚刚播放失败');
};

/**
 * 跑一个 provider 能力并把结果登记进熔断器。
 *
 * 只有**抛错**算失败：返回 null / 空字符串通常表示「这首歌没有这项内容」
 * （大量歌曲本来就没歌词），算进失败会误伤正常通道。
 */
const runProvider = async <T>(
  provider: MusicProvider,
  platform: string,
  capability: SourceCapability,
  request: Pick<SourceResolveRequest, 'signal'>,
  operation: () => Promise<T>,
  skipFailure?: () => boolean,
): Promise<T | null> => {
  if (request.signal?.aborted) throw abortReasonError(request.signal);
  if (isCircuitOpen(provider.id, platform, capability)) return null;
  try {
    const result = await operation();
    recordSuccess(provider.id, platform, capability);
    return result;
  } catch (error) {
    if (request.signal?.aborted) {
      releaseCircuitProbe(provider.id, platform, capability);
      throw abortReasonError(request.signal);
    }
    if (error instanceof SourceMediaError || skipFailure?.()) {
      releaseCircuitProbe(provider.id, platform, capability);
      return null;
    }
    recordFailure(provider.id, platform, capability, error);
    console.warn(`[Sources] ${capability} 失败（${provider.label} / ${platform}）：`, error);
    return null;
  }
};

const verifiedProviderUrl = async (
  provider: MusicProvider, request: SourceResolveRequest,
): Promise<ResolvedPlaybackUrl | null> => {
  const stream = await getProviderPlaybackUrl(provider, request);
  if (!stream) return null;
  const url = requireValidUrl(stream.url);
  if (!url) return null;
  rejectFailedUrl(request, url);
  if (provider.kind !== 'lx') await request.verifyMedia?.(url, request.durationSeconds, request.signal);
  return { ...stream, url };
};

/** Keep the URL and quality from the same successful attempt, including preload. */
export const resolveDirectPlayback = async (
  request: SourceResolveRequest,
): Promise<ResolvedPlaybackUrl | null> => {
  if (request.signal?.aborted) throw abortReasonError(request.signal);
  const providers = providersFor(request.platform, 'url').filter((provider) => provider.getUrl);
  if (providers.length === 0) return null;

  if (request.isPreload) {
    for (const provider of providers) {
      const url = await runProvider(provider, request.platform, 'url', request,
        () => verifiedProviderUrl(provider, request));
      if (url) return url;
    }
    return null;
  }

  const budget = createDirectUrlBudget(request);
  try {
    for (const provider of providers) {
      if (request.signal?.aborted) throw abortReasonError(request.signal);
      const attempt = budget.nextAttempt();
      if (!attempt) break;
      const attemptRequest: SourceResolveRequest = { ...request, signal: attempt.signal };
      try {
        const url = await runProvider(
          provider,
          request.platform,
          'url',
          request,
          () => raceWithSignal(() => verifiedProviderUrl(provider, attemptRequest), attempt.signal),
          attempt.isTotalExpired,
        );
        if (url) return url;
      } finally {
        attempt.cleanup();
      }
    }
    return null;
  } finally {
    budget.dispose();
  }
};

export const resolveDirectUrl = async (request: SourceResolveRequest): Promise<string | null> =>
  (await resolveDirectPlayback(request))?.url ?? null;

/** 同身份歌词按自定义优先接力；普通 LRC 不阻断后续真实逐字或翻译补全。 */
export const resolveLyrics = async (request: SourceResolveRequest): Promise<string> => {
  let best = '';
  for (const provider of providersFor(request.platform, 'metadata')) {
    if (!provider.getLyrics) continue;
    const lyrics = await runProvider(provider, request.platform, 'lyrics', request,
      () => provider.getLyrics!(request));
    if (lyrics && isLyricImprovement(best, lyrics, request.durationSeconds)) best = lyrics;
    if (hasRealTimedWords(parseLyrics(best))) return best;
  }
  return best;
};

/** 封面：同样「自定义优先、内置兜底」（自定义源常把封面放在 pic action 里）。 */
export const resolvePic = async (request: SourceResolveRequest): Promise<string> => {
  for (const provider of providersFor(request.platform, 'metadata')) {
    if (!provider.getPic) continue;
    const pic = await runProvider(provider, request.platform, 'pic', request,
      () => provider.getPic!(request));
    if (pic) {
      const normalized = normalizeMusicUrl(pic);
      if (normalized) return normalized;
    }
  }
  return '';
};

/** 整曲解析：交给第一个声明了 `resolveFull` 的 provider，否则返回 null 走通用链路。 */
export const resolveFull = async (
  request: SourceResolveRequest,
): Promise<ParsedSongFull | null> => {
  for (const provider of providersFor(request.platform, 'url')) {
    if (!provider.resolveFull) continue;
    const parsed = await runProvider(provider, request.platform, 'full', request, async () => {
      const full = await provider.resolveFull!(request);
      if (!full?.url) return full;
      const valid = requireValidUrl(full.url)!;
      rejectFailedUrl(request, valid);
      await request.verifyMedia?.(valid, request.durationSeconds, request.signal);
      return { ...full, url: valid };
    });
    if (parsed) return parsed;
  }
  return null;
};

// ---------------------------------------------------------------- 搜索 / 榜单

const searchProvidersFor = (platform: string): MusicProvider[] =>
  [...customFor(platform), ...builtinProviders, ...builtinScriptProviders.map((entry) => entry.provider)]
    .filter((provider) => providerSearches(provider, platform));

const searchProviderFor = (platform: string): MusicProvider | null =>
  searchProvidersFor(platform)[0] ?? null;

/** 搜索分发：按优先级接力负责该平台的搜索源，前一个撤销搜索或失败时回落到后续可用源。 */
export const searchSongs = async (
  keyword: string,
  platform: string,
  page: number,
  limit: number,
  signal?: AbortSignal,
): Promise<Song[]> => {
  const providers = searchProvidersFor(platform);
  if (providers.length === 0) return [];
  if (signal?.aborted) throw abortReasonError(signal);

  let lastError: unknown = null;
  let sawOpenCircuit = false;
  for (const provider of providers) {
    if (signal?.aborted) throw abortReasonError(signal);
    if (isCircuitOpen(provider.id, platform, 'search')) {
      sawOpenCircuit = true;
      continue;
    }
    try {
      const songs = await provider.search!(keyword, platform, page, limit, signal);
      if (songs === null) continue;
      recordSuccess(provider.id, platform, 'search');
      return songs;
    } catch (error) {
      if (signal?.aborted) {
        releaseCircuitProbe(provider.id, platform, 'search');
        throw abortReasonError(signal);
      }
      recordFailure(provider.id, platform, 'search', error);
      lastError = error;
    }
  }
  if (lastError !== null) throw lastError;
  if (sawOpenCircuit) throw new CircuitOpenError(platform, 'search');
  return [];
};

/** 搜索页可选的平台列表（顺序即展示顺序，全部来自 provider 声明）。 */
export const searchablePlatforms = (): string[] => {
  const seen = new Set<string>();
  for (const provider of builtinProviders) {
    for (const platform of provider.searchPlatforms ?? []) seen.add(platform);
  }
  for (const entry of builtinScriptProviders) {
    for (const platform of entry.provider.searchPlatforms ?? []) seen.add(platform);
  }
  for (const entry of customProviders) {
    if (providerSearches(entry.provider, entry.platform)) seen.add(entry.platform);
  }
  return [...seen];
};

/** 还没被熔断的搜索平台。 */
export const liveSearchPlatforms = (): string[] =>
  searchablePlatforms().filter((platform) => {
    const providers = searchProvidersFor(platform);
    return providers.length === 0
      || providers.some((provider) => !isCircuitOpen(provider.id, platform, 'search', false));
  });

/** 提供榜单的平台列表（首页「发现音乐」的音源标签由此派生）。 */
export const topListPlatforms = (): string[] => {
  const seen = new Set<string>();
  for (const provider of [...builtinProviders, ...builtinScriptProviders.map((entry) => entry.provider)]) {
    if (!provider.topLists) continue;
    for (const platform of provider.topListPlatforms ?? []) seen.add(platform);
  }
  for (const entry of customProviders) {
    if (providerLists(entry.provider, entry.platform)) seen.add(entry.platform);
  }
  return [...seen];
};

/** 聚合搜索的平台分组：core 一直参与，extended 恒定参与。 */
export const aggregatePlatforms = (includeExtended: boolean): string[] =>
  liveSearchPlatforms().filter((platform) => {
    const provider = searchProviderFor(platform);
    const tier = provider?.searchTier ?? 'core';
    return tier === 'core' || (tier === 'extended' && includeExtended);
  });

/** 该平台的解析是否依赖 GD 音乐台的公开接口（界面提示用）。 */
export const usesGDStudioQuota = (platform: string): boolean =>
  providersFor(platform, 'url').some((provider) => provider.gdStudioQuota === true);

/** 该平台的**搜索**是否占用 GD 公开接口频次（界面提示用）。 */
export const searchUsesGDStudioQuota = (platform: string): boolean =>
  searchProviderFor(platform)?.gdStudioQuota === true;

const topListProviderFor = (platform: string): MusicProvider | undefined =>
  [...customFor(platform), ...allBuiltinProviders()].find((provider) => providerLists(provider, platform));

export const getTopLists = async (platform: string): Promise<TopList[]> => {
  const provider = topListProviderFor(platform);
  return provider?.topLists ? provider.topLists(platform) : [];
};

export const getTopListDetail = async (
  id: string | number,
  platform: string,
): Promise<Song[]> => {
  const provider = topListProviderFor(platform);
  return provider?.topListDetail ? provider.topListDetail(id, platform) : [];
};

// ---------------------------------------------------------------- 跨源兜底

/** 保留平台既有的跨源换源资格，不因高优先自定义搜索源缺少 fallback 字段而退出自动换源。 */
const fallbackModeFor = (platform: string): MusicProvider['fallback'] => {
  const providers = searchProvidersFor(platform);
  if (providers.some((provider) => provider.fallback === true)) return true;
  if (providers.some((provider) => provider.fallback === 'with-custom')) return 'with-custom';
  return undefined;
};

/** 跨源兜底的候选平台（排除原平台）。 */
export const fallbackPlatformsFor = (originalSource: string): string[] => {
  const candidates: string[] = [];
  for (const platform of searchablePlatforms()) {
    if (platform === originalSource) continue;
    const mode = fallbackModeFor(platform);
    if (mode === true) candidates.push(platform);
    else if (mode === 'with-custom' && customFor(platform).some(providerCanResolveUrl)) {
      candidates.push(platform);
    }
  }
  return candidates;
};
