import { BoundedCache } from '../../utils/boundedCache';
import { mergeLyricTracks } from '../../utils/lyrics';
import { throwIfAborted } from '../proxy';
import { abortReasonError } from '../resolverMatch';
import type { Song } from '../../types';
import { isCircuitOpen } from './circuitBreaker';
import { buildMusicInfo, pickQuality } from './platformMap';
import type { LxSourceDeclaration } from './protocol';
import type { MusicProvider, ResolvedPlaybackUrl, SourceResolveRequest } from './types';
import { readReportedQuality } from '../playbackQuality';
import type { LxSandbox } from './workerHost';
import { readSourceUrl } from './diagnostics';
import { decodeKrcPayload } from './krcPayload';
import { getPlatformSongDuration } from '../songDuration';
import { SourceMediaError } from './playbackVerification';

/** 解析结果缓存时长（与 GD 的 urlCache 对齐）。 */
const URL_CACHE_TTL_MS = 5 * 60_000;
const URL_CACHE_LIMIT = 200;

interface SharedPendingUrl {
  promise: Promise<ResolvedPlaybackUrl | null>;
  activeCallers: number;
  settled: boolean;
  cancel: (reason: Error) => void;
}

export interface LxProviderInput {
  scriptId: string;
  scriptName: string;
  /** 应用侧平台键（netease / qq / kuwo / kugou / migu）。 */
  appPlatform: string;
  /** 洛雪平台键（wy / tx / kw / kg / mg）。 */
  lxPlatform: string;
  declaration: LxSourceDeclaration;
  sandbox: LxSandbox;
  /** 是否允许按歌名匹配（缺 id 的跨源兜底），默认关闭。 */
  nameMatchFallback: boolean;
  // 以下字段供「内置脚本」使用：用户脚本的解析顺序由管理页排序控制。
  priority?: number;
  lyricsPriority?: number;
  fallback?: boolean | 'with-custom';
  searchTier?: 'core' | 'extended';
  gdStudioQuota?: boolean;
  /** GD 等内置脚本可独立查询歌词和封面，无需先消耗一次 URL 请求。 */
  metadataRequiresUrl?: boolean;
  /** 内置脚本的预声明能力随包固定，不需要在无播放能力的平台上额外唤醒沙箱。 */
  builtin?: boolean;
}

/**
 * 把脚本返回的歌词还原成应用使用的单条 LRC。
 *
 * 洛雪协议里 `lyric` action 可以返回 `{ lyric, tlyric, rlyric }`，这里复用应用的
 * 合并逻辑（翻译 / 罗马音 / 逐字）拼成一条，和内置平台的歌词格式保持一致。
 */
const extractLyric = (result: unknown, source: string): string => {
  if (typeof result === 'string') return decodeKrcPayload(result);
  if (!result || typeof result !== 'object') return '';
  const record = result as Record<string, unknown>;
  const pick = (fields: readonly string[]): string => {
    for (const field of fields) {
      const value = record[field];
      if (typeof value === 'string' && value.trim()) {
        const decoded = decodeKrcPayload(value);
        if (decoded.trim()) return decoded.trim();
      }
    }
    return '';
  };
  const main = pick(['lyric', 'lrc', 'lrcx']);
  const translation = pick(['tlyric', 'trans', 'translation', 'translations']);
  const romanization = pick(['rlyric', 'romalrc', 'roma', 'romanization']);
  const pronunciation = pick(['pronunciation']);
  const karaoke = pick(['karaoke', 'qrc', 'yrc', 'krc', 'klyric', 'mrc']);
  if (!main && !translation && !romanization && !pronunciation && !karaoke) return '';
  if (!translation && !romanization && !pronunciation && !karaoke) return main;
  return mergeLyricTracks({ main, translation, romanization, pronunciation, karaoke, source });
};

/** 校验并收窄脚本返回的搜索结果（只有 id + name 是硬性要求）。 */
const extractSong = (raw: unknown, fallbackSource: string): Song | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const id = record.id === undefined || record.id === null ? '' : String(record.id).trim();
  const name = text(record.name);
  if (!id || !name) return null;
  const pic = text(record.pic);
  const picId = text(record.picId);
  const lyricId = text(record.lyricId);
  const urlId = text(record.urlId);
  const source = text(record.source) || fallbackSource;
  const durationSeconds = getPlatformSongDuration(record, source);
  return {
    id,
    name,
    artist: text(record.artist),
    album: text(record.album),
    ...(pic ? { pic } : {}),
    ...(picId ? { picId } : {}),
    ...(lyricId ? { lyricId } : {}),
    ...(urlId ? { urlId } : {}),
    source,
    ...(durationSeconds ? { durationSeconds } : {}),
  };
};

/** 把单个调用方挂到共享在途请求：单独取消只退出自己，全部调用方都取消后才中止底层脚本调用。 */
const attachSharedCaller = (entry: SharedPendingUrl, signal?: AbortSignal): Promise<ResolvedPlaybackUrl | null> => {
  throwIfAborted(signal);
  entry.activeCallers += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeCallers -= 1;
    });
  }
  return new Promise<ResolvedPlaybackUrl | null>((resolve, reject) => {
    let done = false;
    const detach = (): boolean => {
      if (done) return false;
      done = true;
      signal.removeEventListener('abort', onAbort);
      entry.activeCallers -= 1;
      return true;
    };
    const onAbort = () => {
      if (!detach()) return;
      const reason = abortReasonError(signal);
      if (entry.activeCallers === 0 && !entry.settled) entry.cancel(reason);
      reject(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.promise
      .then((value) => { if (detach()) resolve(value); })
      .catch((error) => { if (detach()) reject(error); });
  });
};

/**
 * 单个（脚本 × 平台）的 provider。
 *
 * 洛雪脚本的歌词与封面常常是 `musicUrl` 的副作用（脚本内部缓存了上一次解析的
 * 附带信息），因此 `getLyrics` / `getPic` 会先确保同一个 (id, 音质) 已经跑过
 * `musicUrl`，否则拿到空结果。
 */
export const createLxProvider = (input: LxProviderInput): MusicProvider => {
  const providerId = `lx:${input.scriptId}:${input.lxPlatform}`;
  const actions = new Set(input.declaration.actions ?? ['musicUrl']);
  const urlCache = new BoundedCache<string, ResolvedPlaybackUrl>(
    URL_CACHE_LIMIT,
    URL_CACHE_TTL_MS,
  );
  const urlRequested = new BoundedCache<string, boolean>(URL_CACHE_LIMIT, URL_CACHE_TTL_MS);
  // 同一个 cacheKey 共享一次在途脚本调用；播放和预加载各自持信号，仅当全部调用方取消时才中止底层请求。
  const pendingUrls = new Map<string, SharedPendingUrl>();
  const keyOf = (request: SourceResolveRequest): string => JSON.stringify([
    String(request.id).trim() || [request.name || '', request.artist || '', request.album || ''],
    request.quality,
  ]);

  const isPendingWake = (): boolean => {
    const snapshot = input.sandbox.getSnapshot?.();
    if (!snapshot) return false;
    return snapshot.status === 'standby'
      || snapshot.status === 'loading'
      || (snapshot.status === 'failed' && Boolean(input.sandbox.canRecover?.()));
  };

  // 脚本完成初始化（ready）后以实时声明为唯一真相；缺少该平台说明本次已撤销，绝不回落旧缓存。
  const liveDeclaration = (): LxSourceDeclaration | null => {
    const snapshot = input.sandbox.getSnapshot?.();
    if (!snapshot) return input.declaration;
    if (snapshot.status === 'ready') return snapshot.sources[input.lxPlatform] ?? null;
    return snapshot.sources[input.lxPlatform] ?? input.declaration;
  };

  const resolveUrl = async (request: SourceResolveRequest): Promise<ResolvedPlaybackUrl | null> => {
    throwIfAborted(request.signal);
    const allowPendingWake = isPendingWake() && !input.builtin;
    if (!allowPendingWake) {
      const current = liveDeclaration();
      if (!current || !new Set(current.actions ?? ['musicUrl']).has('musicUrl')) return null;
      if (pickQuality(request.quality, current.qualitys) === null) return null;
    }

    const trackKey = keyOf(request);
    const { verifyMedia, signal, durationSeconds } = request;
    const key = verifyMedia ? `${trackKey}:verified:${durationSeconds ?? ''}` : trackKey;
    if (!request.forceRefresh) {
      const cached = urlCache.get(key);
      if (cached) {
        urlRequested.set(trackKey, true);
        return cached;
      }
      const existing = pendingUrls.get(key);
      if (existing) return attachSharedCaller(existing, signal);
    } else {
      urlCache.delete(key);
    }

    const controller = new AbortController();
    const callSignal = signal ? controller.signal : undefined;
    const entry: SharedPendingUrl = {
      promise: Promise.resolve(null),
      activeCallers: 0,
      settled: false,
      cancel: (reason) => {
        if (pendingUrls.get(key) === entry) pendingUrls.delete(key);
        controller.abort(reason);
      },
    };
    entry.promise = (async () => {
      try {
        // 待机或初始化中的音源先唤醒拿到实时声明，再按最新平台/音质/动作发起首次解析。
        if (isPendingWake()) {
          await input.sandbox.ensureReady?.(callSignal);
          throwIfAborted(callSignal);
        }
        const activeDeclaration = liveDeclaration();
        if (!activeDeclaration) return null;
        const activeActions = new Set(activeDeclaration.actions ?? ['musicUrl']);
        if (!activeActions.has('musicUrl')) return null;
        const quality = pickQuality(request.quality, activeDeclaration.qualitys);
        if (quality === null) return null;

        const outcome = await input.sandbox.call(
          input.lxPlatform,
          'musicUrl',
          { type: quality, musicInfo: buildMusicInfo(request) },
          {
            signal: callSignal,
            ...(verifyMedia ? { verifyMusicUrl: (url: string) => verifyMedia(url, durationSeconds, callSignal) } : {}),
          },
        );
        throwIfAborted(callSignal);
        urlRequested.set(trackKey, true);
        if (outcome.mediaRejected) throw new SourceMediaError(outcome.error);
        if (!outcome.ok) throw new Error(outcome.error || '音源解析失败');
        const url = readSourceUrl(outcome.result);
        if (!url) throw new Error('解析结果格式错误：未返回有效的 HTTP(S) 播放地址');
        const resolved = { url, quality: readReportedQuality(outcome.result, input.gdStudioQuota) ?? quality };
        urlCache.set(key, resolved);
        return resolved;
      } finally {
        entry.settled = true;
        if (pendingUrls.get(key) === entry) pendingUrls.delete(key);
      }
    })();
    // 所有调用方都已自行取消时，吞掉共享底层 Promise 的拒绝以免触发未处理拒绝。
    entry.promise.catch(() => {});
    pendingUrls.set(key, entry);
    return attachSharedCaller(entry, signal);
  };

  const ensureUrlRequested = async (request: SourceResolveRequest): Promise<void> => {
    if (input.metadataRequiresUrl === false) return;
    const current = liveDeclaration();
    if (!current || !new Set(current.actions ?? ['musicUrl']).has('musicUrl')) return;
    if (isCircuitOpen(providerId, input.appPlatform, 'url', false)) return;
    const key = keyOf(request);
    if (urlRequested.has(key)) return;
    try {
      await resolveUrl(request);
    } catch {
      // 附带信息拿不到不影响主流程；错误已经记在沙箱状态里。
    }
  };

  const callWithFallbackGate = async (
    action: 'lyric' | 'pic',
    request: SourceResolveRequest,
  ): Promise<unknown> => {
    throwIfAborted(request.signal);
    if (isPendingWake()) {
      if (input.builtin && !liveDeclaration()?.actions?.includes(action)) return null;
      await input.sandbox.ensureReady?.(request.signal);
      throwIfAborted(request.signal);
    }
    const activeDeclaration = liveDeclaration();
    if (!activeDeclaration?.actions?.includes(action)) return null;
    await ensureUrlRequested(request);
    throwIfAborted(request.signal);
    const outcome = await input.sandbox.call(
      input.lxPlatform,
      action,
      { musicInfo: buildMusicInfo(request), type: pickQuality(request.quality, activeDeclaration.qualitys) },
      { signal: request.signal },
    );
    if (!outcome.ok) {
      throw new Error(outcome.error || (action === 'lyric' ? '音源歌词获取失败' : '音源封面获取失败'));
    }
    return outcome.result;
  };

  const supportsSearch = actions.has('search');
  const canResolveUrl = actions.has('musicUrl')
    && (input.declaration.qualitys === undefined || input.declaration.qualitys.length > 0);
  const capabilitySignature = JSON.stringify({
    actions: [...actions].sort(),
    qualitys: Array.isArray(input.declaration.qualitys) ? input.declaration.qualitys : null,
    metadataRequiresUrl: input.metadataRequiresUrl ?? true,
  });

  return {
    kind: 'lx',
    id: providerId,
    label: input.scriptName,
    platforms: [input.appPlatform],
    // 只有声明了 search 的脚本才参与搜索（洛雪协议本身没有搜索，这是我们的扩展）
    ...(supportsSearch ? { searchPlatforms: [input.appPlatform] } : {}),
    nameMatch: input.nameMatchFallback,
    capabilitySignature,
    canResolveUrl,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.lyricsPriority === undefined ? {} : { lyricsPriority: input.lyricsPriority }),
    ...(input.fallback === undefined ? {} : { fallback: input.fallback }),
    ...(input.searchTier === undefined ? {} : { searchTier: input.searchTier }),
    ...(input.gdStudioQuota === undefined ? {} : { gdStudioQuota: input.gdStudioQuota }),
    getUrl: async (request) => {
      const hasId = String(request.id ?? '').trim().length > 0;
      if (!hasId && !input.nameMatchFallback) return null;
      const resolved = await resolveUrl(request);
      if (!resolved) return null;
      request.onResolvedQuality?.(resolved.quality);
      return resolved.url;
    },
    getLyrics: async (request) =>
      extractLyric(await callWithFallbackGate('lyric', request), input.appPlatform),
    getPic: async (request) => readSourceUrl(await callWithFallbackGate('pic', request)) ?? '',
    ...(supportsSearch
      ? {
          search: async (keyword: string, _platform: string, page: number, limit: number, signal?: AbortSignal) => {
            throwIfAborted(signal);
            if (isPendingWake()) {
              await input.sandbox.ensureReady?.(signal);
              throwIfAborted(signal);
            }
            const activeDeclaration = liveDeclaration();
            if (!activeDeclaration || !new Set(activeDeclaration.actions ?? ['musicUrl']).has('search')) {
              return null;
            }
            const outcome = await input.sandbox.call(
              input.lxPlatform,
              'search',
              { keyword, page, limit },
              { signal },
            );
            if (!outcome.ok) throw new Error(outcome.error || '音源搜索失败');
            const list = Array.isArray(outcome.result) ? outcome.result : [];
            return list
              .map((item) => extractSong(item, input.appPlatform))
              .filter((song): song is Song => song !== null);
          },
        }
      : {}),
  };
};
