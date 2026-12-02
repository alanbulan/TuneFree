import { useCallback, useEffect, useRef, useState } from "react";
import { getSongKey, type AudioQuality, type PlayMode, type Song } from "../types";
import {
  loadStoredAudioQuality,
  loadStoredCurrentSong,
  loadStoredPlayMode,
  loadStoredQueue,
  persistAudioQuality,
  persistCurrentSong,
  persistPlayMode,
  persistQueue,
} from "../contexts/playerPersistence";
import type { ShuffleOrder } from "../contexts/playerQueue";
import type { AudioHandlers, ParsedSongCacheEntry, PlaybackOrigin, PlayerNotice, PlayerRefs } from "./types";
import type { RecoveryStage } from "./playbackRecovery";

const QUEUE_PERSIST_DEBOUNCE_MS = 500;

const createPlayerRefs = (
  currentSong: Song | null,
  queue: Song[],
  playMode: PlayMode,
  audioQuality: AudioQuality,
): PlayerRefs => {
  const ref = <T,>(current: T) => ({ current });
  return {
    analyser: ref<AnalyserNode | null>(null),
    audio: ref<HTMLAudioElement | null>(null),
    audioContext: ref<AudioContext | null>(null),
    sourceNode: ref<MediaElementAudioSourceNode | null>(null),
    audioContextConnected: ref(false), playRequestId: ref(0),
    playAbort: ref<AbortController | null>(null),
    preloadAbort: ref<AbortController | null>(null),
    parsedSongCache: ref<Map<string, ParsedSongCacheEntry>>(new Map()),
    preloadedResolutionKey: ref<string | null>(null),
    playNext: ref<((force?: boolean) => void) | null>(null),
    playSong: ref<(song: Song, forceQuality?: AudioQuality) => Promise<void>>(async () => {}),
    currentSong: ref(currentSong), queue: ref(queue),
    shuffleOrder: ref<ShuffleOrder | null>(null), playMode: ref(playMode),
    audioQuality: ref(audioQuality), activeQuality: ref<AudioQuality>(audioQuality),
    activeRequestQuality: ref<AudioQuality>(audioQuality), mediaOrigin: ref<PlaybackOrigin | null>(null),
    progressFrame: ref<number | null>(null), lastProgressTime: ref(0),
    play30LoggedKey: ref<string | null>(null), completeLoggedKey: ref<string | null>(null),
    lyricRefreshKey: ref<string | null>(null), lyricBindings: ref(new Map()),
    lyricMismatchNoticedKey: ref<string | null>(null),
    recoveryStage: ref<RecoveryStage>("initial"),
    forceNoCorsPlayback: ref(false), activeParsedCacheKey: ref<string | null>(null),
    pendingQualityChange: ref(false), refreshedResolutions: ref<Map<string, string[]>>(new Map()),
    playbackSessionId: ref<string | null>(null),
    failedRecommendationRequestId: ref<string | null>(null),
    failedRecommendationSongKeys: ref<Set<string>>(new Set()),
    failedQueueSongKeys: ref<Set<string>>(new Set()),
    handlers: ref<AudioHandlers | null>(null),
    isIOS: ref(/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)),
  };
};

export const usePlayerRuntime = () => {
  const [currentSong, setCurrentSong] = useState<Song | null>(loadStoredCurrentSong);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [playbackOrigin, setPlaybackOrigin] = useState<PlaybackOrigin | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [lyricOffsetSeconds, setLyricOffsetSeconds] = useState(0);
  const [queue, setQueue] = useState<Song[]>(loadStoredQueue);
  const [playMode, setPlayMode] = useState<PlayMode>(loadStoredPlayMode);
  const [audioQuality, setAudioQuality] = useState<AudioQuality>(loadStoredAudioQuality);
  const [playerNotice, setPlayerNotice] = useState<PlayerNotice | null>(null);
  const [unplayableSongKeys, setUnplayableSongKeys] = useState<ReadonlySet<string>>(() => new Set());
  const unplayableSongKeysRef = useRef(unplayableSongKeys);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

  const [refs] = useState<PlayerRefs>(
    () => createPlayerRefs(currentSong, queue, playMode, audioQuality),
  );
  const {
    queue: queueRef, currentSong: currentSongRef, playMode: playModeRef,
    audioQuality: audioQualityRef,
  } = refs;

  // 队列与当前歌曲的唯一写入口：ref 先于 state 落地，
  // 因此 updater 内部不再需要（也不允许）写 ref。
  const commitQueue = useCallback((next: Song[] | ((previous: Song[]) => Song[])) => {
    const nextQueue = typeof next === "function" ? next(queueRef.current) : next;
    if (nextQueue === queueRef.current) return;
    queueRef.current = nextQueue;
    setQueue(nextQueue);
  }, [queueRef]);

  const commitCurrentSong = useCallback((next: Song | null) => {
    if (next === currentSongRef.current) return;
    currentSongRef.current = next;
    setCurrentSong(next);
  }, [currentSongRef]);

  // 播放进度回调里会高频调用，先比对 ref，状态真的变化时才触发渲染。
  const markSongUnplayable = useCallback((song: Song, unplayable: boolean) => {
    const key = getSongKey(song);
    const current = unplayableSongKeysRef.current;
    if (current.has(key) === unplayable) return;
    const next = new Set(current);
    if (unplayable) next.add(key); else next.delete(key);
    unplayableSongKeysRef.current = next;
    setUnplayableSongKeys(next);
  }, []);

  // 大队列每次变动都全量 JSON 序列化会卡顿，防抖 500ms 并在 pagehide/卸载时立刻落盘。
  const queuePersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPersistedQueueRef = useRef<Song[]>(queue);

  const flushQueuePersist = useCallback(() => {
    if (queuePersistTimerRef.current !== null) {
      clearTimeout(queuePersistTimerRef.current);
      queuePersistTimerRef.current = null;
    }
    if (queueRef.current === lastPersistedQueueRef.current) return;
    if (persistQueue(queueRef.current)) {
      lastPersistedQueueRef.current = queueRef.current;
    }
  }, [queueRef]);

  useEffect(() => {
    if (queue === lastPersistedQueueRef.current) return;
    if (queuePersistTimerRef.current !== null) {
      clearTimeout(queuePersistTimerRef.current);
    }
    queuePersistTimerRef.current = setTimeout(flushQueuePersist, QUEUE_PERSIST_DEBOUNCE_MS);
  }, [queue, flushQueuePersist]);

  useEffect(() => {
    window.addEventListener("pagehide", flushQueuePersist);
    return () => {
      window.removeEventListener("pagehide", flushQueuePersist);
      flushQueuePersist();
    };
  }, [flushQueuePersist]);

  useEffect(() => { persistCurrentSong(currentSong); }, [currentSong]);
  useEffect(() => {
    persistPlayMode(playMode);
    playModeRef.current = playMode;
  }, [playMode, playModeRef]);
  useEffect(() => {
    persistAudioQuality(audioQuality);
    audioQualityRef.current = audioQuality;
  }, [audioQuality, audioQualityRef]);

  return {
    currentSong, isPlaying, isLoading, playbackOrigin, currentTime, duration,
    lyricOffsetSeconds, queue, playMode, audioQuality,
    playerNotice, unplayableSongKeys, analyser, refs,
    commitQueue, commitCurrentSong, markSongUnplayable,
    setIsPlaying, setIsLoading, setPlaybackOrigin, setCurrentTime,
    setDuration, setLyricOffsetSeconds, setPlayMode,
    setAudioQuality, setPlayerNotice, setAnalyser,
  };
};

export type PlayerRuntime = ReturnType<typeof usePlayerRuntime>;
