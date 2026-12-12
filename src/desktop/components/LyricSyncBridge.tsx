import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { usePlayerNowPlaying, usePlayerProgress } from '../../core/contexts/PlayerContext';
import { useTheme } from '../../core/contexts/ThemeContext';
import { useLyricDisplayMode } from '../../core/hooks/useLyricDisplayMode';
import { getSongKey } from '../../core/types';
import {
  emitEventTo,
  isTauri,
  listenEvent,
  type LyricSongPayload,
  type LyricTickPayload,
} from '../../core/ipc';

const LYRIC_WINDOW = 'desktop-lyric';
const LYRIC_TICK_INTERVAL_MS = 500;
/** 进度跳变超过该秒数视为 seek，立即同步而不等心跳节流。 */
const SEEK_THRESHOLD_SECONDS = 1.5;

export default function LyricSyncBridge() {
  const { currentSong, isPlaying, recordingKey } = usePlayerNowPlaying();
  const { currentTime, duration, lyricOffsetSeconds, getPlaybackClock } = usePlayerProgress();
  const lyricDisplayMode = useLyricDisplayMode();
  const { showDesktopLyric } = useTheme();

  const trackKey = currentSong ? recordingKey ?? getSongKey(currentSong) : '';
  const lrc = currentSong?.lrc ?? null;

  const lastTickAtRef = useRef(0);
  const lastTickTimeRef = useRef(0);
  const lastSettingsRef = useRef('');

  const snapshotRef = useRef({
    trackKey,
    lrc,
    currentTime,
    duration,
    isPlaying,
    lyricOffsetSeconds,
    lyricDisplayMode,
    song: currentSong,
    getPlaybackClock,
  });
  useLayoutEffect(() => {
    snapshotRef.current = {
      trackKey, lrc, currentTime, duration, isPlaying,
      lyricOffsetSeconds, lyricDisplayMode, song: currentSong, getPlaybackClock,
    };
  }, [trackKey, lrc, currentTime, duration, isPlaying, lyricOffsetSeconds, lyricDisplayMode, currentSong, getPlaybackClock]);

  const emitTick = useCallback(async () => {
    const snapshot = snapshotRef.current;
    const clock = snapshot.getPlaybackClock?.();
    const payload: LyricTickPayload = {
      trackKey: snapshot.trackKey,
      currentTime: clock?.currentTime ?? snapshot.currentTime,
      isPlaying: snapshot.isPlaying,
      sentAt: Date.now(),
      playbackRate: clock?.playbackRate ?? 1,
      advancing: clock?.advancing ?? snapshot.isPlaying,
      lyricOffsetSeconds: snapshot.lyricOffsetSeconds,
      lyricDisplayMode: snapshot.lyricDisplayMode,
    };
    lastTickAtRef.current = payload.sentAt;
    lastTickTimeRef.current = payload.currentTime;
    try {
      await emitEventTo(LYRIC_WINDOW, 'lyric-tick', payload);
    } catch (error) {
      console.error('同步歌词进度失败:', error);
    }
  }, []);

  // 主 WebView 隐藏或 buffering 时进度 Context 可停止，歌词窗口仍需真实时钟心跳。
  useEffect(() => {
    if (!isTauri() || !showDesktopLyric || !getPlaybackClock) return;
    const timer = window.setInterval(() => {
      if (Date.now() - lastTickAtRef.current >= LYRIC_TICK_INTERVAL_MS) void emitTick();
    }, LYRIC_TICK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [showDesktopLyric, getPlaybackClock, emitTick]);

  const emitSong = useCallback(async () => {
    const snapshot = snapshotRef.current;
    const payload: LyricSongPayload = {
      trackKey: snapshot.trackKey,
      id: snapshot.song?.id ?? '',
      title: snapshot.song?.name ?? '',
      artist: snapshot.song?.artist ?? '',
      source: snapshot.song?.source ?? '',
      pic: snapshot.song?.pic,
      lrc: snapshot.lrc,
      duration: snapshot.duration,
    };
    lastTickAtRef.current = Date.now();
    lastTickTimeRef.current = snapshot.currentTime;
    lastSettingsRef.current = `${snapshot.isPlaying ? 1 : 0}|${snapshot.lyricOffsetSeconds}|${snapshot.lyricDisplayMode}`;
    try {
      await emitEventTo(LYRIC_WINDOW, 'lyric-song', payload);
    } catch (error) {
      console.error('同步歌词曲目信息失败:', error);
    }
  }, []);

  useEffect(() => {
    if (!isTauri() || !showDesktopLyric) return;
    let cancelled = false;
    void emitSong().then(() => {
      if (!cancelled && snapshotRef.current.trackKey === trackKey && snapshotRef.current.lrc === lrc) void emitTick();
    });
    return () => { cancelled = true; };
  }, [trackKey, lrc, showDesktopLyric, emitSong, emitTick]);

  // 进度心跳：节流到 500ms，但 seek、播放状态与歌词设置变化立即同步。
  useEffect(() => {
    if (!isTauri() || !showDesktopLyric) return;

    const settings = `${isPlaying ? 1 : 0}|${lyricOffsetSeconds}|${lyricDisplayMode}`;
    const settingsChanged = settings !== lastSettingsRef.current;
    const seeked = Math.abs(currentTime - lastTickTimeRef.current) > SEEK_THRESHOLD_SECONDS;
    const now = Date.now();
    const throttled = now - lastTickAtRef.current < LYRIC_TICK_INTERVAL_MS;

    if (!settingsChanged && !seeked && throttled) return;

    lastSettingsRef.current = settings;
    lastTickAtRef.current = now;
    lastTickTimeRef.current = currentTime;
    void emitTick();
  }, [currentTime, isPlaying, lyricOffsetSeconds, lyricDisplayMode, showDesktopLyric, emitTick]);

  // 歌词窗口挂载后主动索要一次全量，消除暂停时开窗错过首帧事件的空白。
  useEffect(() => {
    if (!isTauri() || !showDesktopLyric) return;

    let unlisten: (() => void) | null = null;
    let cancelled = false;

    void listenEvent('desktop-lyric-ready', () => {
      if (cancelled) return;
      void emitSong().then(() => { if (!cancelled) void emitTick(); });
    })
      .then((dispose) => {
        if (cancelled) dispose();
        else unlisten = dispose;
      })
      .catch((error) => console.error('监听歌词窗口就绪事件失败:', error));

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [showDesktopLyric, emitSong, emitTick]);

  return null;
}
