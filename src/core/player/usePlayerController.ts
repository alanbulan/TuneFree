import { useMemo } from "react";
import { getSongKey } from '../types';
import { NEAR_END_PROGRESS_RATIO } from "./playerUtils";
import type {
  PlayerActions,
  PlayerAnalyser,
  PlayerNoticeState,
  PlayerNowPlaying,
  PlayerPlayModeState,
  PlayerProgress,
  PlayerQueueState,
  PlayerSettings,
} from "./types";
import { useAudioLifecycle } from "./useAudioLifecycle";
import { useLyricRefresh } from "./useLyricRefresh";
import { usePlaybackControls } from "./usePlaybackControls";
import { usePlaybackRecovery } from "./usePlaybackRecovery";
import { usePlayerRuntime } from "./usePlayerRuntime";
import { usePlayerSettingsActions } from "./usePlayerSettingsActions";
import { useQueueControls } from "./useQueueControls";
import { useRecommendationPlayback } from "./useRecommendationPlayback";
import { useSongPlayback } from "./useSongPlayback";
import { useSongResolver } from "./useSongResolver";

export interface PlayerController {
  actionsValue: PlayerActions;
  nowPlayingValue: PlayerNowPlaying;
  queueStateValue: PlayerQueueState;
  playModeValue: PlayerPlayModeState;
  settingsValue: PlayerSettings;
  analyserValue: PlayerAnalyser;
  progressValue: PlayerProgress;
  noticeValue: PlayerNoticeState;
}

export const usePlayerController = (): PlayerController => {
  const runtime = usePlayerRuntime();
  useLyricRefresh(runtime);
  const recommendation = useRecommendationPlayback(runtime);
  const recovery = usePlaybackRecovery(runtime, recommendation);
  const audio = useAudioLifecycle(runtime, recommendation, recovery);
  const resolver = useSongResolver(runtime);
  const playback = usePlaybackControls(runtime, audio, resolver, recommendation, recovery);
  const playSong = useSongPlayback(runtime, audio, playback, recovery, recommendation, resolver);
  const queue = useQueueControls(runtime, audio, playback, recommendation, resolver);
  const settings = usePlayerSettingsActions(runtime, recommendation);

  const actionsValue = useMemo<PlayerActions>(() => ({
    playSong, playQueue: queue.playQueue, togglePlay: playback.togglePlay,
    pausePlayback: playback.pausePlayback, resumePlayback: playback.resumePlayback,
    seek: playback.seek, setLyricOffsetSeconds: settings.setLyricOffsetSeconds,
    adjustLyricOffsetSeconds: settings.adjustLyricOffsetSeconds,
    playNext: queue.playNext, playPrev: queue.playPrev, addToQueue: queue.addToQueue,
    removeFromQueue: queue.removeFromQueue, reorderQueue: queue.reorderQueue, togglePlayMode: queue.togglePlayMode,
    clearQueue: queue.clearQueue, setAudioQuality: settings.setAudioQuality,
    initAudioContext: audio.initAudioContext,
  }), [audio.initAudioContext, playSong, playback, queue, settings]);

  // 布尔量而不是进度本身进入低频 context，翻转时才会触发订阅方重渲染。
  const isNearEnd = runtime.duration > 0 &&
    runtime.currentTime / runtime.duration > NEAR_END_PROGRESS_RATIO;
  const { currentSong, refs } = runtime;
  const nowPlayingValue = useMemo<PlayerNowPlaying>(() => {
    const key = currentSong && getSongKey(currentSong);
    const binding = key && refs.lyricBindings.current.get(key);
    const recordingKey = binding && (binding.source !== currentSong?.source ||
      String(binding.id) !== String(currentSong.id) || String(binding.lyricId ?? binding.id) !== String(currentSong.lyricId ?? currentSong.id))
      ? JSON.stringify([key, binding.source, binding.id, binding.lyricId]) : undefined;
    return {
      currentSong, recordingKey,
      isPlaying: runtime.isPlaying,
      isLoading: runtime.isLoading,
      playbackOrigin: runtime.playbackOrigin,
      isNearEnd,
    };
  }, [isNearEnd, currentSong, refs, runtime.isLoading, runtime.isPlaying, runtime.playbackOrigin]);
  const queueStateValue = useMemo(() => ({
    queue: runtime.queue, playMode: runtime.playMode,
  }), [runtime.playMode, runtime.queue]);
  const playModeValue = useMemo<PlayerPlayModeState>(() => ({
    playMode: runtime.playMode,
  }), [runtime.playMode]);
  const settingsValue = useMemo(() => ({ audioQuality: runtime.audioQuality }),
    [runtime.audioQuality]);
  const analyserValue = useMemo(() => ({ analyser: runtime.analyser }), [runtime.analyser]);
  const progressValue = useMemo(() => ({
    currentTime: runtime.currentTime,
    duration: runtime.duration,
    lyricOffsetSeconds: runtime.lyricOffsetSeconds,
    getPlaybackClock: audio.getPlaybackClock,
  }), [runtime.currentTime, runtime.duration, runtime.lyricOffsetSeconds, audio.getPlaybackClock]);
  const noticeValue = useMemo(() => ({
    playerNotice: runtime.playerNotice, unplayableSongKeys: runtime.unplayableSongKeys,
  }), [runtime.playerNotice, runtime.unplayableSongKeys]);

  return {
    actionsValue, nowPlayingValue, queueStateValue, playModeValue,
    settingsValue, analyserValue, progressValue, noticeValue,
  };
};
