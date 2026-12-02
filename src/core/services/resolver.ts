import { normalizeMusicUrl } from "./utils";
import { resolveAutosource } from "./gdStudioExtras";
import {
  abortReasonError,
  firstSuccessfulWithConcurrency,
  hasPlayableId,
  prepareFallbackSearch,
  type SongMeta,
} from "./resolverMatch";
import {
  fallbackPlatformsFor,
  getNameMatchCandidates,
  isRejectedUrl,
  resolveDirectPlayback,
  resolveFull,
  resolveLyrics,
  resolvePic,
  searchSongs as searchPlatformSongs,
} from "./sources/registry";
import { getProviderPlaybackUrl, toSourceResolveRequest, type ResolvedPlaybackUrl, type SourceResolveRequest } from "./sources/types";
import { UNVERIFIED_SHORT_SECONDS } from "./sources/playbackVerification";
import { readSongDuration } from "./songDuration";
import { resolveAccountUrl } from './accountResolution';
import { resolveLyricFallback } from './lyricsFallback';

/**
 * 解析链路的编排层。
 *
 * 这里**不再判断任何具体平台**：谁是某个平台的解析器、歌词从哪来、兜底去搜哪些平台，
 * 全部由 `sources/registry.ts` 依据各 provider 的声明派生。
 */

/**
 * 解析链路的公共可选项：
 * - signal 会贯穿到底层每一次 fetch，取消时以 AbortError reject（而非返回 null）；
 * - forceRefresh 跳过歌词 / 播放链接缓存读取；
 * - rejectedUrls 是刚刚播放失败的地址，返回它们的音源视为失败，链路继续尝试下一个音源。
 */
export interface ResolveOptions {
  signal?: AbortSignal;
  forceRefresh?: boolean;
  rejectedUrls?: readonly string[];
  verifyMedia?: SourceResolveRequest['verifyMedia'];
  /** 播放先取 URL，歌词和封面由补充请求获取。 */
  deferMetadata?: boolean;
  /** 歌词请求使用的当前播放音质。 */
  quality?: string;
  /** 预加载路径：不启用播放总时限与单源短超时。 */
  isPreload?: boolean;
  /** 直链解析总时间预算（毫秒）。 */
  totalTimeoutMs?: number;
  /** 单源直链解析超时（毫秒）。 */
  perSourceTimeoutMs?: number;
}

export type ParsedSongFull = {
  url: string | null;
  lrc: string;
  pic: string;
  resolvedSource: string;
  resolvedId?: string | number;
  resolvedLyricId?: string | number;
  resolvedPicId?: string;
  /** 跨源匹配结果的元数据，供延后获取歌词和封面时使用。 */
  resolvedSongMeta?: SongMeta;
  playbackAccount?: string;
  playbackQuality?: string;
  playbackNotice?: string;
};

// 跨音源 fallback（与 Flutter / 移动 PWA 对齐）：
// 原源解析失败时，用「歌名 + 歌手」在其它音源搜索同曲并解析。
const FALLBACK_SEARCH_LIMIT = 6;
const FALLBACK_CANDIDATE_LIMIT = 3;
const FALLBACK_SOURCE_CONCURRENCY = 3;
const FALLBACK_TOTAL_TIMEOUT_MS = 15_000;
const NAME_MATCH_TOTAL_TIMEOUT_MS = 8_000;

// 内置平台的解析与歌词已抽到 sources/ 下，这里保留原导出名以便调用方无感。
export { fetchNativeUrl } from "./sources/nativeUrl";
export { fetchNativeLyrics, fetchNativeLyrics as fetchFallbackLyrics } from "./sources/nativeLyrics";

/** 统一的解析请求构造：歌曲元数据供 provider 使用（按歌名匹配、脚本内部缓存、GD 专属平台）。 */
const toSourceRequest = (
  id: string | number,
  source: string,
  quality: string,
  songMeta?: SongMeta,
  options?: ResolveOptions,
): SourceResolveRequest => toSourceResolveRequest({ ...songMeta, id, source }, quality, options);

/** 歌词：由注册表按 provider 声明的优先级接力（自定义源 → 原生 → GD）。 */
export const getLyrics = async (
  id: string | number,
  source: string,
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<string> => {
  const request = toSourceRequest(id, source, options?.quality || "320k", songMeta, { ...options, verifyMedia: undefined });
  const native = hasPlayableId(id) ? await resolveLyrics(request) : '';
  return resolveLyricFallback(request, native);
};

const checkExternalUrl = async (request: SourceResolveRequest, url?: string | null): Promise<string | null> => {
  if (!url) return null;
  const normalized = normalizeMusicUrl(url);
  if (!normalized || isRejectedUrl(request, normalized)) return null;
  try {
    await request.verifyMedia?.(normalized, request.durationSeconds, request.signal);
    return normalized;
  } catch (error) {
    if (request.signal?.aborted) throw abortReasonError(request.signal);
    console.warn('[Resolver] 音频核验失败：', error);
    return null;
  }
};

const getDirectSongPlayback = async (
  id: string | number,
  source: string,
  quality: string = "320k",
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ResolvedPlaybackUrl | null> => {
  if (!hasPlayableId(id) || !source || source === "undefined") {
    return null;
  }
  const request = toSourceRequest(id, source, quality, songMeta, options);
  const account = await resolveAccountUrl(request);
  const url = await checkExternalUrl(request, account?.url);
  return url ? { url, quality: account?.quality || quality } : resolveDirectPlayback(request);
};

const resolveDirectSongFull = async (
  id: string | number,
  platform: string,
  quality: string = "320k",
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ParsedSongFull | null> => {
  if (!hasPlayableId(id) || !platform || platform === "undefined") {
    return null;
  }

  const request = toSourceRequest(id, platform, quality, songMeta, options);
  const account = await resolveAccountUrl(request);
  const accountUrl = await checkExternalUrl(request, account?.url);
  if (account && accountUrl) {
    return {
      url: accountUrl,
      lrc: options?.deferMetadata ? '' : await getLyrics(id, platform, songMeta, { ...options, quality: account.quality || quality }),
      pic: songMeta?.pic ? normalizeMusicUrl(songMeta.pic) : '',
      resolvedSource: platform, resolvedId: id, resolvedLyricId: songMeta?.lyricId || id,
      resolvedPicId: songMeta?.picId, playbackAccount: platform,
      ...(account.quality ? { playbackQuality: account.quality } : {}),
    };
  }
  // 专属平台（如 GD 的 joox / bilibili）由 provider 一次性拿 url + 歌词 + 封面。
  const full = await resolveFull(request);
  if (full) {
    return {
      ...full,
      resolvedSource: platform,
      resolvedId: id,
      resolvedLyricId: songMeta?.lyricId || id,
      resolvedPicId: songMeta?.picId,
      ...(!full.url && account?.message ? { playbackNotice: account.message } : {}),
    };
  }

  const [stream, lrc] = await Promise.all([
    resolveDirectPlayback(request),
    options?.deferMetadata ? Promise.resolve('') : getLyrics(id, platform, songMeta, { ...options, quality }),
  ]);
  const declaredPic = songMeta?.pic ? normalizeMusicUrl(songMeta.pic) : "";
  // 自定义音源常在 pic action 里给封面；只有缺封面时才多花一次请求。
  const pic = declaredPic || (options?.deferMetadata ? '' : await resolvePic(request));

  if (!stream && !lrc && !pic && !account?.message) return null;

  return {
    url: stream?.url ?? null,
    ...(stream && { playbackQuality: stream.quality }),
    lrc,
    pic,
    resolvedSource: platform,
    resolvedId: id,
    resolvedLyricId: songMeta?.lyricId || id,
    resolvedPicId: songMeta?.picId,
    ...(!stream && account?.message ? { playbackNotice: account.message } : {}),
  };
};

/**
 * 兜底末段：按歌名 + 歌手尝试开启了「按歌名匹配」的自定义音源。
 *
 * 这类调用只能拿到 URL、无法像
 * 搜索结果那样校验候选，存在匹配到翻唱的风险，因此每个音源默认关闭。
 */
const resolveNameMatchFallback = async (
  originalSource: string,
  originalId: string | number,
  quality: string,
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ParsedSongFull | null> => {
  const candidates = getNameMatchCandidates();
  if (candidates.length === 0 || !songMeta?.name) return null;

  return firstSuccessfulWithConcurrency(
    candidates,
    2,
    NAME_MATCH_TOTAL_TIMEOUT_MS,
    async (candidate, signal) => {
      try {
        const stream = await getProviderPlaybackUrl(candidate.provider, {
          platform: candidate.platform,
          id: "",
          quality,
          name: songMeta.name,
          artist: songMeta.artist,
          album: songMeta.album,
          durationSeconds: songMeta.durationSeconds,
          verifyMedia: options?.verifyMedia,
          signal,
        });
        if (!stream) return null;
        const normalized = normalizeMusicUrl(stream.url);
        if (!normalized || isRejectedUrl(options ?? {}, normalized)) return null;
        // 保持原平台与原 id 的元数据绑定，避免播放器把曲目认成另一首歌。
        return {
          url: normalized,
          playbackQuality: stream.quality,
          lrc: "",
          pic: songMeta.pic ? normalizeMusicUrl(songMeta.pic) : "",
          resolvedSource: originalSource,
          resolvedId: originalId,
          resolvedLyricId: songMeta.lyricId || originalId,
          resolvedPicId: songMeta.picId,
        };
      } catch (error) {
        if (!signal.aborted) {
          console.warn("[Resolver] 按歌名匹配自定义音源失败：", error);
        }
        return null;
      }
    },
    options?.signal,
  );
};

const resolveFallbackSongFull = async (
  originalSource: string,
  originalId: string | number,
  quality: string,
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ParsedSongFull | null> => {
  const search = await prepareFallbackSearch(songMeta);
  if (!search) return null;

  // 候选平台由注册表按 provider 声明派生（含「仅在存在自定义音源时参与」的 kg / mg）。
  const fallbackSources = fallbackPlatformsFor(originalSource);
  if (fallbackSources.length === 0) {
    return resolveNameMatchFallback(originalSource, originalId, quality, songMeta, options);
  }

  const matched = await firstSuccessfulWithConcurrency(
    fallbackSources,
    FALLBACK_SOURCE_CONCURRENCY,
    FALLBACK_TOTAL_TIMEOUT_MS,
    async (source, signal) => {
      try {
        const tried = new Set<string | number>();
        for (const query of search.queries) {
          if (signal.aborted || tried.size >= FALLBACK_CANDIDATE_LIMIT) return null;
          const results = await searchPlatformSongs(query, source, 1, FALLBACK_SEARCH_LIMIT, signal);
          if (signal.aborted || !Array.isArray(results)) return null;
          for (const candidate of results) {
            if (signal.aborted || tried.size >= FALLBACK_CANDIDATE_LIMIT) return null;
            if (!hasPlayableId(candidate.id) || candidate.source === originalSource
              || tried.has(candidate.id) || !search.matches(candidate)) continue;
            tried.add(candidate.id);
            const originalDuration = readSongDuration(songMeta?.durationSeconds);
            const candidateDuration = readSongDuration(candidate.durationSeconds);
            // 旧收藏缺少原曲时长时，不得把短于试听阈值的候选元数据当作可信目标时长，以免放行 1 分钟试听。
            const expectedDuration = originalDuration
              ?? (candidateDuration && candidateDuration > UNVERIFIED_SHORT_SECONDS ? candidateDuration : undefined);
            const parsed = await resolveDirectSongFull(candidate.id, candidate.source, quality,
              { ...candidate, durationSeconds: expectedDuration }, { ...options, signal });
            if (signal.aborted) return null;
            if (parsed?.url) {
              return { ...parsed, pic: parsed.pic || candidate.pic || songMeta?.pic || "", resolvedSongMeta: candidate };
            }
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          console.warn(`[Resolver] fallback source failed (${source}):`, error);
        }
      }
      return null;
    },
    options?.signal,
  );

  if (matched) return matched;
  return resolveNameMatchFallback(originalSource, originalId, quality, songMeta, options);
};

export const getSongPlaybackUrl = async (
  id: string | number,
  source: string,
  quality: string = "320k",
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ResolvedPlaybackUrl | null> => {
  options = { ...options, deferMetadata: true };
  // embeat 源：走 autosource 跨源匹配
  if (source === "embeat" && songMeta) {
    try {
      const autosource = await resolveAutosource({
        name: songMeta.name || "",
        artist: songMeta.artist || "",
        album: songMeta.album || "",
        source: "embeat",
      }, quality, options?.signal);
      const url = await checkExternalUrl(toSourceRequest(id, source, quality, songMeta, options), autosource?.url);
      if (url) return { url, quality: autosource.playbackQuality || quality };
    } catch (e) {
      if (options?.signal?.aborted) throw abortReasonError(options.signal);
      console.warn("[Resolver] resolveAutosource failed in getSongUrl, falling back:", e);
    }
  } else {
    const direct = await getDirectSongPlayback(id, source, quality, songMeta, options);
    if (direct) return direct;
  }

  const fallback = await resolveFallbackSongFull(source, id, quality, songMeta, options);
  return fallback?.url ? { url: fallback.url, quality: fallback.playbackQuality || quality } : null;
};

export const getSongUrl = async (...args: Parameters<typeof getSongPlaybackUrl>): Promise<string | null> =>
  (await getSongPlaybackUrl(...args))?.url ?? null;

export const parseSongFull = async (
  id: string | number,
  platform: string,
  quality: string = "320k",
  songMeta?: SongMeta,
  options?: ResolveOptions,
): Promise<ParsedSongFull | null> => {
  if (!platform || platform === "undefined") return null;

  // embeat 源（AI 推荐歌曲）：走 autosource 一站式跨源匹配通道
  if (platform === "embeat" && songMeta) {
    try {
      const autosource = await resolveAutosource({
        name: songMeta.name || "",
        artist: songMeta.artist || "",
        album: songMeta.album || "",
        source: "embeat",
      }, quality, options?.signal);
      const url = await checkExternalUrl(toSourceRequest(id, platform, quality, songMeta, options), autosource?.url);
      if (autosource && url) {
        return {
          ...autosource,
          url,
          resolvedSource: autosource.resolvedSource || platform,
          resolvedId: autosource.resolvedId,
          resolvedLyricId: autosource.resolvedLyricId,
        };
      }
    } catch (e) {
      if (options?.signal?.aborted) throw abortReasonError(options.signal);
      console.warn("[Resolver] resolveAutosource failed in parseSongFull, falling back:", e);
    }
    // autosource 失败时走常规 fallback
    const fallback = await resolveFallbackSongFull(platform, id, quality, songMeta, options);
    if (fallback?.url) return fallback;
    return null;
  }

  const direct = await resolveDirectSongFull(id, platform, quality, songMeta, options);
  if (direct?.url) return direct;

  const fallback = await resolveFallbackSongFull(platform, id, quality, songMeta, options);
  if (fallback?.url) return fallback;

  return direct;
};
