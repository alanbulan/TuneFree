import { useCallback, useMemo } from "react";
import type { AudioLifecycle } from "./useAudioLifecycle";
import type { PlaybackRecovery } from "./usePlaybackRecovery";
import type { PlayerRuntime } from "./usePlayerRuntime";
import type { RecommendationPlayback } from "./useRecommendationPlayback";
import type { SongResolver } from "./useSongResolver";
import { beginAttempt, pauseAttempt } from './playbackAttempt';

export const usePlaybackControls = (
  runtime: PlayerRuntime,
  audioLifecycle: AudioLifecycle,
  resolver: SongResolver,
  recommendation: RecommendationPlayback,
  recovery: PlaybackRecovery,
) => {
  const { refs, setIsLoading, setIsPlaying, setPlaybackOrigin } = runtime;
  const {
    audio: audioRef, currentSong: currentSongRef, attempt: attemptRef,
    pendingQualityChange: pendingQualityChangeRef, activeQuality: activeQualityRef, audioQuality: audioQualityRef,
    playSong: playSongRef,
  } = refs;
  const pausePlayback = useCallback(() => {
    const audio = audioRef.current;
    const song = currentSongRef.current;
    if (!audio || !song) return;
    pauseAttempt(attemptRef.current);
    audio.pause();
    setIsPlaying(false);
    setIsLoading(false);
    audioLifecycle.updateMediaSession(song, "paused");
  }, [audioLifecycle, setIsLoading, setIsPlaying, audioRef, currentSongRef, attemptRef]);

  const resumePlayback = useCallback(async () => {
    const audio = audioRef.current;
    const song = currentSongRef.current;
    if (!song) return;
    const previousKey = attemptRef.current.candidate?.cacheKey;
    const stale = () => previousKey && previousKey !== resolver.getParsedSongCacheKey(song, refs.activeRequestQuality.current);
    if (stale()) {
      await playSongRef.current(song);
      return;
    }
    if (pendingQualityChangeRef.current &&
        activeQualityRef.current !== audioQualityRef.current) {
      await playSongRef.current(song, audioQualityRef.current);
      return;
    }
    if (!audio?.src || audio.src === window.location.href) {
      await playSongRef.current(song);
      return;
    }
    const signal = beginAttempt(attemptRef.current);
    setIsLoading(true);
    const interrupted = () => {
      if (signal.aborted) return true;
      if (!stale()) return false;
      audioLifecycle.clearActiveAudioSource();
      void playSongRef.current(song);
      return true;
    };
    try {
      const playable = await audioLifecycle.resumeAudioContext();
      if (!playable || interrupted()) return;
      await playable.play();
      if (interrupted()) return;
      setPlaybackOrigin(refs.mediaOrigin.current);
      audioLifecycle.syncPlaybackTime(true);
      setIsPlaying(true);
      setIsLoading(false);
      audioLifecycle.updateMediaSession(song, "playing");
    } catch (error: unknown) {
      if (interrupted()) return;
      console.error("Resume playback failed:", error);
      const isNotAllowed = error instanceof Error && error.name === "NotAllowedError";
      if (isNotAllowed) {
        pauseAttempt(attemptRef.current);
        recommendation.showPlayerNotice("播放被浏览器阻止，请再次点击播放", "warning");
        setIsPlaying(false);
        setIsLoading(false);
        return;
      }
      if (recovery.retryCachedSongResolution(song, refs.activeRequestQuality.current)) return;
      recovery.evictActiveParsedSong();
      audioLifecycle.clearActiveAudioSource();
      await playSongRef.current(song);
    }
  }, [audioLifecycle, recommendation, recovery, resolver, refs, setIsLoading, setIsPlaying, setPlaybackOrigin, audioRef, currentSongRef, attemptRef, pendingQualityChangeRef, activeQualityRef, audioQualityRef, playSongRef]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !currentSongRef.current) return;
    if (attemptRef.current.controller) {
      pausePlayback();
    } else {
      void resumePlayback();
    }
  }, [pausePlayback, resumePlayback, audioRef, currentSongRef, attemptRef]);

  const seek = useCallback((time: number) => {
    if (!audioRef.current) return;
    audioRef.current.currentTime = time;
    audioLifecycle.updateCurrentTimeState(time);
    audioLifecycle.updatePositionState();
  }, [audioLifecycle, audioRef]);

  return useMemo(() => ({ pausePlayback, resumePlayback, togglePlay, seek }),
    [pausePlayback, resumePlayback, seek, togglePlay]);
};

export type PlaybackControls = ReturnType<typeof usePlaybackControls>;
