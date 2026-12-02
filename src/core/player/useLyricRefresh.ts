import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getLyrics } from "../services/api";
import { resolvePic } from "../services/sources/registry";
import { getSongKey } from "../types";
import {
  LYRIC_DISPLAY_MODE_CHANGE_EVENT,
  LYRIC_DISPLAY_MODE_STORAGE_KEY,
} from "../utils/lyricDisplayMode";
import { evictParsedCacheForSong, shouldFetchBetterLyrics } from "./playerUtils";
import { analyzeLyricTimeline } from '../utils/lyrics/timeline';
import { getLyricRequest, updateCover, updateLyrics } from "./songMetadata";
import type { PlayerRuntime } from "./usePlayerRuntime";

export const useLyricRefresh = (runtime: PlayerRuntime): void => {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const { currentSong, refs } = runtime;
  const {
    lyricBindings: lyricBindingsRef, playRequestId: playRequestIdRef, lyricRefreshKey: lyricRefreshKeyRef,
    playAbort: playAbortRef, parsedSongCache: parsedSongCacheRef, activeQuality: activeQualityRef,
  } = refs;
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);

  useEffect(() => {
    const requestRefresh = () => setRefreshNonce((value) => value + 1);
    // storage 事件对同源所有键都会触发，这里只关心歌词显示模式（null 表示整体 clear）。
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === LYRIC_DISPLAY_MODE_STORAGE_KEY) requestRefresh();
    };
    window.addEventListener(LYRIC_DISPLAY_MODE_CHANGE_EVENT, requestRefresh);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(LYRIC_DISPLAY_MODE_CHANGE_EVENT, requestRefresh);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  useEffect(() => {
    if (!currentSong?.url) return;
    const binding = lyricBindingsRef.current.get(getSongKey(currentSong));
    const lyricRequest = getLyricRequest(currentSong, binding) || (binding ? {
      id: '', source: binding.source,
      songMeta: { name: currentSong.name, artist: currentSong.artist, album: currentSong.album },
    } : null);
    if (!lyricRequest) return;
    // 时长仅用于匹配与越界过滤，不放进依赖和 refreshKey，避免音频元数据到达时重复拉取。
    const knownDuration = runtimeRef.current.duration > 0 ? runtimeRef.current.duration : currentSong.durationSeconds || 0;
    const playbackQuality = activeQualityRef.current || runtimeRef.current.audioQuality || '320k';
    const needsLyrics = shouldFetchBetterLyrics({ source: lyricRequest.source }, currentSong.lrc)
      || analyzeLyricTimeline(currentSong.lrc, knownDuration).status === 'overrun';
    // 封面交给注册表：哪个 provider 能出封面由声明决定，不再判断具体平台。
    const needsCover = !!String(lyricRequest.id).trim() && !currentSong.pic;
    if (!needsLyrics && !needsCover) return;
    const requestId = playRequestIdRef.current;
    const refreshKey = [
      getSongKey(currentSong),
      lyricRequest.source,
      lyricRequest.id,
      lyricRequest.songMeta.lyricId || "",
      currentSong.lrc?.length || 0,
      refreshNonce, currentSong.pic || "", requestId,
    ].join(":");
    if (lyricRefreshKeyRef.current === refreshKey) return;
    lyricRefreshKeyRef.current = refreshKey;

    const controller = new AbortController();
    const playbackSignal = playAbortRef.current?.signal;
    const abort = () => controller.abort();
    playbackSignal?.addEventListener('abort', abort, { once: true });
    if (playbackSignal?.aborted) abort();
    const lyrics = needsLyrics ? getLyrics(lyricRequest.id, lyricRequest.source,
      { ...lyricRequest.songMeta, ...(knownDuration > 0 ? { durationSeconds: knownDuration } : {}) },
      { signal: controller.signal, forceRefresh: refreshNonce > 0, quality: playbackQuality }) : Promise.resolve('');
    const cover = needsCover
      ? resolvePic({
          ...lyricRequest.songMeta,
          platform: lyricRequest.source,
          id: lyricRequest.id,
          quality: playbackQuality,
          signal: controller.signal,
        })
      : Promise.resolve('');
    void Promise.allSettled([lyrics, cover]).then(([lyricResult, coverResult]) => {
      if (controller.signal.aborted || requestId !== playRequestIdRef.current) return;
      if (lyricResult.status === 'fulfilled' && updateLyrics(runtimeRef.current, currentSong, binding, lyricResult.value)) {
        evictParsedCacheForSong(parsedSongCacheRef.current, currentSong);
      }
      if (coverResult.status === 'fulfilled' && coverResult.value) {
        updateCover(runtimeRef.current, currentSong, binding, coverResult.value);
      }
    });
    const releaseKey = () => {
      if (lyricRefreshKeyRef.current === refreshKey) lyricRefreshKeyRef.current = null;
    };
    return () => {
      controller.abort();
      playbackSignal?.removeEventListener('abort', abort);
      releaseKey();
    };
  }, [currentSong, refreshNonce, lyricBindingsRef, playRequestIdRef, lyricRefreshKeyRef, playAbortRef, parsedSongCacheRef, activeQualityRef]);
};
