import { useCallback, useEffect, useMemo } from "react";
import { parseSongFull } from "../services/api";
import { getSourceGeneration, subscribeSourceGeneration } from "../services/sources/registry";
import { verifySourceMedia } from "../services/sources/playbackVerification";
import { pruneExpiredEntries } from "../utils/boundedCache";
import { throwIfAborted } from "../services/proxy";
import type { ResolveOptions } from "../services/resolver";
import { resolveOfflinePlayback } from "../services/offlineDownloads";
import { isSameSong } from "../types";
import type { AudioQuality, Song } from "../types";
import { getSongQualityKey, isAbortError, PARSED_SONG_CACHE_TTL_MS } from "./playerUtils";
import { resolveQueueStepIndex } from "./queueNavigation";
import { storeQueueCover } from './songMetadata';
import type { ParsedSongResolution } from "./types";
import type { PlayerRuntime } from "./usePlayerRuntime";

export const useSongResolver = (runtime: PlayerRuntime) => {
  const { commitQueue, refs } = runtime;
  const {
    parsedSongCache: parsedSongCacheRef, queue: queueRef, audioQuality: audioQualityRef,
    preloadedResolutionKey: preloadedResolutionKeyRef, preloadAbort: preloadAbortRef,
  } = refs;
  // 缓存键带上音源配置代数：导入 / 启停 / 删除自定义音源后立即失效，
  // 而不是等 TTL 到期（否则表现为「导入音源后仍然解析失败」）。
  const getParsedSongCacheKey = useCallback(
    (song: Pick<Song, "id" | "source">, quality: AudioQuality) =>
      `${getSongQualityKey(song, quality)}:${getSourceGeneration()}`,
    [],
  );

  const resolveParsedSong = useCallback(async function resolveCurrentSong(
    song: Song,
    quality: AudioQuality,
    options?: ResolveOptions & { excludedPaths?: string[] },
  ): Promise<ParsedSongResolution> {
    throwIfAborted(options?.signal);
    const { excludedPaths, ...online } = options ?? {};
    const local = await resolveOfflinePlayback(song, quality, excludedPaths);
    throwIfAborted(options?.signal);
    if (local?.url) {
      return {
        parsed: {
          url: local.url,
          lrc: local.lrc,
          pic: local.pic,
          playbackQuality: local.quality,
          resolvedSource: song.source,
          resolvedId: song.id,
          resolvedLyricId: song.lyricId || song.id,
        },
        cacheKey: null,
        filepath: local.filepath,
      };
    }
    const cacheKey = getParsedSongCacheKey(song, quality);
    pruneExpiredEntries(parsedSongCacheRef.current, 100);
    const cached = parsedSongCacheRef.current.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && !options?.forceRefresh) return { parsed: cached.data, cacheKey };
    if (cached) parsedSongCacheRef.current.delete(cacheKey);
    const parsed = await parseSongFull(song.id, song.source, quality, song,
      { ...online, deferMetadata: true, verifyMedia: verifySourceMedia });
    throwIfAborted(options?.signal);
    if (getParsedSongCacheKey(song, quality) !== cacheKey) {
      return resolveCurrentSong(song, quality, options);
    }
    if (parsed?.url) {
      parsedSongCacheRef.current.set(cacheKey, {
        data: parsed, expiresAt: Date.now() + PARSED_SONG_CACHE_TTL_MS,
      });
      pruneExpiredEntries(parsedSongCacheRef.current, 100);
    }
    return { parsed, cacheKey };
  }, [getParsedSongCacheKey, parsedSongCacheRef]);

  const preloadNextSong = useCallback((song: Song | null, quality = audioQualityRef.current) => {
    const nextSong = song && queueRef.current[resolveQueueStepIndex(refs, song, 1)];
    const cacheKey = nextSong && !isSameSong(nextSong, song) ? getParsedSongCacheKey(nextSong, quality) : null;
    if (preloadedResolutionKeyRef.current === cacheKey) return;
    preloadAbortRef.current?.abort();
    preloadAbortRef.current = null;
    preloadedResolutionKeyRef.current = cacheKey;
    if (!nextSong || !cacheKey) return;
    const controller = new AbortController();
    preloadAbortRef.current = controller;

    const releaseKey = () => {
      if (preloadAbortRef.current === controller) {
        preloadedResolutionKeyRef.current = null;
      }
    };

    void resolveParsedSong(nextSong, quality, { signal: controller.signal, isPreload: true })
      .then(({ parsed }) => {
        if (!parsed?.url || controller.signal.aborted ||
            getParsedSongCacheKey(nextSong, audioQualityRef.current) !== cacheKey) {
          releaseKey();
          return;
        }
        if (parsed.pic && !nextSong.pic) storeQueueCover({ commitQueue }, nextSong, parsed.pic);
      })
      .catch((error) => {
        releaseKey();
        if (isAbortError(error)) return;
        console.error("Preload next song failed:", error);
      })
      .finally(() => {
        if (preloadAbortRef.current === controller) preloadAbortRef.current = null;
      });
  }, [commitQueue, getParsedSongCacheKey, refs, resolveParsedSong, queueRef, audioQualityRef, preloadedResolutionKeyRef, preloadAbortRef]);

  useEffect(() => subscribeSourceGeneration(() => {
    parsedSongCacheRef.current.clear();
    preloadNextSong(refs.audio.current?.paused || refs.playMode.current === 'loop' ? null : refs.currentSong.current);
  }), [parsedSongCacheRef, preloadNextSong, refs]);

  return useMemo(() => ({ getParsedSongCacheKey, resolveParsedSong, preloadNextSong }),
    [getParsedSongCacheKey, preloadNextSong, resolveParsedSong]);
};

export type SongResolver = ReturnType<typeof useSongResolver>;
