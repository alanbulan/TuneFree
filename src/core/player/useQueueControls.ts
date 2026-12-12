import { useCallback, useEffect, useMemo } from "react";
import { getSongKey, isSameSong } from "../types";
import type { Song } from "../types";
import { resolveQueueStepIndex } from "./queueNavigation";
import { queueEntry } from './songMetadata';
import type { AudioLifecycle } from "./useAudioLifecycle";
import type { PlaybackControls } from "./usePlaybackControls";
import type { PlayerRuntime } from "./usePlayerRuntime";
import type { RecommendationPlayback } from "./useRecommendationPlayback";
import type { SongResolver } from "./useSongResolver";

export const useQueueControls = (
  runtime: PlayerRuntime,
  audio: AudioLifecycle,
  playback: PlaybackControls,
  recommendation: RecommendationPlayback,
  resolver: SongResolver,
) => {
  const { commitCurrentSong, commitQueue, refs, setIsLoading, setIsPlaying, setPlayMode } = runtime;
  const {
    audio: audioRef, currentSong: currentSongRef,
    playSong: playSongRef, queue: queueRef, playMode: playModeRef,
    audioQuality: audioQualityRef, playNext: playNextRef,
  } = refs;
  const playQueue = useCallback(async (songs: Song[], startSong?: Song) => {
    const seen = new Set<string>();
    const nextQueue: Song[] = [];
    for (const song of songs) {
      const key = getSongKey(song);
      if (seen.has(key)) continue;
      seen.add(key);
      nextQueue.push(queueEntry(song));
    }
    if (nextQueue.length === 0) return;
    const targetSong = startSong
      ? nextQueue.find((song) => isSameSong(song, startSong)) || nextQueue[0]
      : nextQueue[0];
    if (!targetSong) return;
    commitQueue(nextQueue);
    const activeAudio = audioRef.current;
    const previousKey = refs.attempt.current.candidate?.cacheKey;
    if (isSameSong(currentSongRef.current, targetSong) && activeAudio?.src &&
        activeAudio.src !== window.location.href && !activeAudio.paused &&
        (!previousKey || previousKey ===
          resolver.getParsedSongCacheKey(targetSong, refs.activeRequestQuality.current))) {
      commitCurrentSong({ ...currentSongRef.current, ...targetSong } as Song);
      return;
    }
    await playSongRef.current(targetSong);
  }, [commitCurrentSong, commitQueue, resolver, refs, audioRef, currentSongRef, playSongRef]);

  const playNext = useCallback((force = true) => {
    const queue = queueRef.current;
    const current = currentSongRef.current;
    if (queue.length === 0) return;
    if (force) recommendation.logEarlySkipIfNeeded();
    if (!force && playModeRef.current === "loop") {
      const previousKey = refs.attempt.current.candidate?.cacheKey;
      if (current && previousKey && previousKey !== resolver.getParsedSongCacheKey(current, refs.activeRequestQuality.current)) {
        void playSongRef.current(current);
        return;
      }
      if (audioRef.current) {
        audioRef.current.currentTime = 0;
        audio.updateCurrentTimeState(0);
        void audioRef.current.play().catch((error) =>
          console.error("单曲循环重播失败:", error));
      }
      return;
    }
    const nextIndex = resolveQueueStepIndex(refs, current, 1);
    const nextSong = nextIndex >= 0 ? queue[nextIndex] : undefined;
    if (!nextSong) return;
    if (current && isSameSong(nextSong, current)) {
      recommendation.startPlaybackSession();
      // A one-track queue starts a new play even when the last rendition fell back.
      if (audioRef.current) audioRef.current.currentTime = 0;
      void playSongRef.current(nextSong, audioQualityRef.current);
    } else {
      void playSongRef.current(nextSong);
    }
  }, [audio, recommendation, resolver, refs, audioRef, currentSongRef, playSongRef, queueRef, playModeRef, audioQualityRef]);

  const playPrev = useCallback(() => {
    const activeAudio = audioRef.current;
    if (activeAudio && activeAudio.currentTime > 3) {
      activeAudio.currentTime = 0;
      audio.updateCurrentTimeState(0);
      audio.updatePositionState();
      return;
    }
    if (queueRef.current.length === 0) return;
    recommendation.logEarlySkipIfNeeded();
    const prevIndex = resolveQueueStepIndex(refs, currentSongRef.current, -1);
    const prevSong = prevIndex >= 0 ? queueRef.current[prevIndex] : undefined;
    if (prevSong) void playSongRef.current(prevSong);
  }, [audio, recommendation, refs, audioRef, currentSongRef, playSongRef, queueRef]);

  const addToQueue = useCallback((song: Song) => {
    commitQueue((previous) => previous.some((queued) => isSameSong(queued, song))
      ? previous : [...previous, queueEntry(song)]);
  }, [commitQueue]);

  const removeFromQueue = useCallback((songId: string | number, source?: string) => {
    const matches = (song: Song) => String(song.id) === String(songId) &&
      (!source || song.source === source);
    const previousQueue = queueRef.current;
    const removedIndex = previousQueue.findIndex(matches);
    if (removedIndex < 0) return;
    const nextQueue = previousQueue.filter((song) => !matches(song));
    commitQueue(nextQueue);
    if (!currentSongRef.current || !matches(currentSongRef.current)) return;
    if (nextQueue.length === 0) {
      audio.clearActiveAudioSource();
      refs.lyricBindings.current.clear();
      commitCurrentSong(null);
      setIsPlaying(false);
      setIsLoading(false);
      if ("mediaSession" in navigator) {
        navigator.mediaSession.playbackState = "none";
        navigator.mediaSession.metadata = null;
      }
      return;
    }
    const nextSong = nextQueue[Math.min(removedIndex, nextQueue.length - 1)] || nextQueue[0];
    if (nextSong) void playSongRef.current(nextSong);
  }, [audio, commitCurrentSong, commitQueue, refs, setIsLoading, setIsPlaying, currentSongRef, playSongRef, queueRef]);

  const clearQueue = useCallback(() => {
    commitQueue(currentSongRef.current ? [queueEntry(currentSongRef.current)] : []);
  }, [commitQueue, currentSongRef]);

  const reorderQueue = useCallback((fromIndex: number, toIndex: number) => {
    const previousQueue = queueRef.current;
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= previousQueue.length ||
      toIndex >= previousQueue.length
    ) {
      return;
    }
    const nextQueue = [...previousQueue];
    const [moved] = nextQueue.splice(fromIndex, 1);
    if (!moved) return;
    nextQueue.splice(toIndex, 0, moved);
    commitQueue(nextQueue);
  }, [commitQueue, queueRef]);

  const togglePlayMode = useCallback(() => {
    setPlayMode((previous) => previous === "sequence" ? "loop" :
      previous === "loop" ? "shuffle" : "sequence");
  }, [setPlayMode]);

  useEffect(() => { playNextRef.current = playNext; }, [playNext, playNextRef]);
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.setActionHandler("play", () => void playback.resumePlayback());
    navigator.mediaSession.setActionHandler("pause", playback.pausePlayback);
    navigator.mediaSession.setActionHandler("previoustrack", playPrev);
    navigator.mediaSession.setActionHandler("nexttrack", () => playNext(true));
    navigator.mediaSession.setActionHandler("seekto", (details) => {
      if (details.seekTime !== undefined) playback.seek(details.seekTime);
    });
    return () => {
      navigator.mediaSession.setActionHandler("play", null);
      navigator.mediaSession.setActionHandler("pause", null);
      navigator.mediaSession.setActionHandler("previoustrack", null);
      navigator.mediaSession.setActionHandler("nexttrack", null);
      navigator.mediaSession.setActionHandler("seekto", null);
    };
  }, [playNext, playPrev, playback]);
  useEffect(() => {
    if (runtime.currentSong) {
      audio.updateMediaSession(runtime.currentSong, runtime.isPlaying ? "playing" : "paused");
    }
  }, [audio, runtime.currentSong, runtime.isPlaying]);
  const playingKey = runtime.isPlaying && runtime.currentSong && getSongKey(runtime.currentSong);
  useEffect(() => {
    const hasNext = playingKey && runtime.queue.length > 1 && runtime.playMode !== 'loop';
    resolver.preloadNextSong(hasNext ? currentSongRef.current : null, runtime.audioQuality);
  }, [resolver, currentSongRef, runtime.audioQuality, playingKey, runtime.playMode, runtime.queue]);

  return useMemo(() => ({
    playQueue, playNext, playPrev, addToQueue, removeFromQueue, reorderQueue, clearQueue, togglePlayMode,
  }), [addToQueue, clearQueue, playNext, playPrev, playQueue, removeFromQueue, reorderQueue, togglePlayMode]);
};
