import { useEffect, useLayoutEffect, useRef } from "react";
import { getLyrics } from "../services/api";
import { resolveLyricFallback } from "../services/lyricsFallback";
import { resolvePic } from "../services/sources/registry";
import { toSourceResolveRequest } from "../services/sources/types";
import { getSongKey } from "../types";
import {
  LYRIC_DISPLAY_MODE_CHANGE_EVENT,
  LYRIC_DISPLAY_MODE_STORAGE_KEY,
} from "../utils/lyricDisplayMode";
import { shouldFetchBetterLyrics } from "./playerUtils";
import { analyzeLyricTimeline } from '../utils/lyrics/timeline';
import { getLyricRequest, updateCover, updateLyrics } from "./songMetadata";
import type { PlayerRuntime } from "./usePlayerRuntime";

export const useLyricRefresh = (runtime: PlayerRuntime): void => {
  const { currentSong, refs, duration } = runtime;
  const songKey = currentSong?.url ? getSongKey(currentSong) : null;
  const binding = songKey ? refs.lyricBindings.current.get(songKey) : undefined;
  const onDuration = useRef<((seconds: number) => void) | null>(null);
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);

  useEffect(() => {
    const song = runtimeRef.current.currentSong;
    if (!songKey || !song) return;
    const { id, source, songMeta } = getLyricRequest(song, binding) ?? {
      id: '', source: binding?.source ?? song.source,
      songMeta: { name: song.name, artist: song.artist, album: song.album },
    };
    const quality = refs.activeQuality.current;
    const cover = new AbortController();
    if (String(id).trim() && !song.pic) {
      void resolvePic({ ...songMeta, platform: source, id, quality, signal: cover.signal })
        .then((pic) => {
          if (!cover.signal.aborted && pic) updateCover(runtimeRef.current, song, binding, pic);
        }).catch(() => {});
    }

    let lyrics: AbortController | undefined;
    const cancelLyrics = () => {
      lyrics?.abort();
      onDuration.current?.(0);
      onDuration.current = null;
    };
    const loadLyrics = async (forceRefresh: boolean) => {
      cancelLyrics();
      lyrics = new AbortController();
      const { signal } = lyrics;
      const knownDuration = runtimeRef.current.duration || binding?.songMeta?.durationSeconds || song.durationSeconds || 0;
      const existing = refs.currentSong.current?.lrc;
      if (shouldFetchBetterLyrics({ source }, existing) || analyzeLyricTimeline(existing, knownDuration).status === 'overrun') {
        const lrc = await getLyrics(id, source,
          { ...songMeta, ...(knownDuration > 0 ? { durationSeconds: knownDuration } : {}) },
          { signal, forceRefresh, quality }).catch(() => '');
        if (signal.aborted) return;
        updateLyrics(runtimeRef.current, song, binding, lrc);
      }
      if (knownDuration > 0) return;
      const seconds = runtimeRef.current.duration || await new Promise<number>((resolve) => {
        onDuration.current = resolve;
      });
      if (signal.aborted) return;
      const request = toSourceResolveRequest({ ...songMeta, source, id, durationSeconds: seconds }, quality,
        { signal, forceRefresh });
      const better = await resolveLyricFallback(request, refs.currentSong.current?.lrc || '').catch(() => '');
      if (!signal.aborted) updateLyrics(runtimeRef.current, song, binding, better);
    };
    void loadLyrics(false);
    const requestRefresh = () => { void loadLyrics(true); };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === LYRIC_DISPLAY_MODE_STORAGE_KEY) requestRefresh();
    };
    window.addEventListener(LYRIC_DISPLAY_MODE_CHANGE_EVENT, requestRefresh);
    window.addEventListener("storage", handleStorage);
    return () => {
      cover.abort();
      cancelLyrics();
      window.removeEventListener(LYRIC_DISPLAY_MODE_CHANGE_EVENT, requestRefresh);
      window.removeEventListener("storage", handleStorage);
    };
  }, [refs, songKey, binding]);

  useEffect(() => {
    if (duration > 0) {
      onDuration.current?.(duration);
      onDuration.current = null;
    }
  }, [duration]);
};
