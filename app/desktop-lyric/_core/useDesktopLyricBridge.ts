import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { findActiveLyricIndex, parseLyrics, type ParsedLyric } from '../../../src/core/utils/lyrics';
import { normalizeLyricDisplayMode, type LyricDisplayMode } from '../../../src/core/utils/lyricDisplayMode';
import { clampLyricSize, readThemePreferences } from '../../../src/core/utils/theme';
import { emitEventTo, invokeCommand, isTauri as detectTauri, listenEvent } from '../../../src/core/ipc';
import type { DesktopLyricCommand, DesktopLyricPlayerState, DesktopLyricSong, DesktopLyricStyleState } from './types';
import { readAndApplyDesktopLyricTheme } from './theme';

type TimingSnapshot = {
  trackKey: string;
  currentTime: number;
  isPlaying: boolean;
  advancing: boolean;
  playbackRate: number;
  lyricOffsetSeconds: number;
  lyricDisplayMode: LyricDisplayMode;
  receivedAt: number;
};

export const getDesktopLyricCurrentLine = (
  rows: ParsedLyric[],
  activeIndex: number,
): ParsedLyric | null => activeIndex >= 0 ? rows[activeIndex] ?? null : rows[0] ?? null;

const getNowSeconds = () => {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now() / 1000;
  }
  return Date.now() / 1000;
};

const INITIAL_TIMING: TimingSnapshot = {
  trackKey: '',
  currentTime: 0,
  isPlaying: false,
  advancing: false,
  playbackRate: 1,
  lyricOffsetSeconds: 0,
  lyricDisplayMode: 'line',
  receivedAt: 0,
};

const LINE_CLOCK_INTERVAL_MS = 100;
const KARAOKE_CLOCK_INTERVAL_MS = 1000 / 30;

export const useDesktopLyricBridge = () => {
  const [song, setSong] = useState<DesktopLyricSong | null>(null);
  const [trackKey, setTrackKey] = useState('');
  const [timing, setTiming] = useState<TimingSnapshot>(() => ({
    ...INITIAL_TIMING,
    receivedAt: getNowSeconds(),
  }));
  const [projectedTime, setProjectedTime] = useState(0);
  const isTauri = detectTauri();
  const [styleState, setStyleState] = useState<DesktopLyricStyleState>(() => {
    const preferences = readThemePreferences(localStorage);
    return {
      size: preferences.lyricSize,
      font: preferences.lyricFont,
      lock: preferences.lockDesktopLyric,
      stroke: preferences.desktopLyricStroke,
    };
  });

  useLayoutEffect(() => {
    readAndApplyDesktopLyricTheme();
  }, []);

  useEffect(() => {
    if (!isTauri) return;

    const disposers: Array<() => void> = [];
    const registrations: Array<Promise<void>> = [];
    let cancelled = false;

    const register = (pending: Promise<() => void>) => {
      registrations.push(pending
        .then((dispose) => {
          if (cancelled) dispose();
          else disposers.push(dispose);
        }));
    };

    // 曲目信息（含完整 LRC）只在换歌时到达。
    register(
      listenEvent('lyric-song', (payload) => {
        setTrackKey(payload.trackKey);
        setSong(
          payload.trackKey
            ? {
                id: payload.id,
                name: payload.title,
                artist: payload.artist,
                source: payload.source,
                pic: payload.pic,
                lrc: payload.lrc ?? undefined,
              }
            : null,
        );
      }),
    );

    // 进度心跳只带标量；trackKey 不匹配说明是上一首的过期 tick，直接丢弃。
    register(
      listenEvent('lyric-tick', (payload) => {
        const playbackRate = Number.isFinite(payload.playbackRate) && payload.playbackRate > 0 ? payload.playbackRate : 1;
        const advancing = payload.advancing ?? payload.isPlaying;
        const transportDelay = advancing && payload.sentAt
          ? Math.max(0, Date.now() - payload.sentAt) / 1000
          : 0;
        const baseTime = Math.max(0, Number.isFinite(payload.currentTime) ? payload.currentTime : 0)
          + Math.min(0.25, transportDelay) * playbackRate;
        setTiming({
          trackKey: payload.trackKey,
          currentTime: baseTime,
          isPlaying: payload.isPlaying,
          advancing,
          playbackRate,
          lyricOffsetSeconds: Number.isFinite(payload.lyricOffsetSeconds)
            ? payload.lyricOffsetSeconds || 0
            : 0,
          lyricDisplayMode: normalizeLyricDisplayMode(payload.lyricDisplayMode),
          receivedAt: getNowSeconds(),
        });
        setProjectedTime(baseTime);
      }),
    );

    register(
      listenEvent('lock-change', (locked) => {
        setStyleState((current) => ({ ...current, lock: locked }));
      }),
    );

    // React has committed and listeners must exist before requesting a state
    // snapshot. This works even while macOS suspends a hidden WebView's RAF.
    void Promise.all(registrations).then(async () => {
      if (cancelled) return;
      await invokeCommand('mark_desktop_lyric_ready');
      if (!cancelled) await emitEventTo('main', 'desktop-lyric-ready', undefined);
    }).catch((error) => console.error('Failed to setup desktop lyric bridge:', error));

    return () => {
      cancelled = true;
      disposers.forEach((dispose) => dispose());
    };
  }, [isTauri]);

  useEffect(() => {
    if (!timing.advancing) return;

    let frame = 0;
    let lastUpdate = timing.receivedAt;
    const intervalSeconds = (timing.lyricDisplayMode === 'karaoke' ? KARAOKE_CLOCK_INTERVAL_MS : LINE_CLOCK_INTERVAL_MS) / 1000;
    const tick = () => {
      const now = getNowSeconds();
      // 逐行无需每帧重建整棵歌词树，逐字仍保留30Hz渐进高亮；seek由事件立即同步。
      if (now - lastUpdate >= intervalSeconds - 0.001) {
        // 最多外推两拍；主窗口已关闭或心跳丢失时不能无限把歌词唱下去。
        const elapsed = Math.min(1, Math.max(0, now - timing.receivedAt));
        setProjectedTime(timing.currentTime + elapsed * timing.playbackRate);
        lastUpdate = now;
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [timing]);

  useEffect(() => {
    let cancelled = false;
    const syncStyle = () => setStyleState(readAndApplyDesktopLyricTheme());

    window.addEventListener('storage', syncStyle);
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    mediaQuery.addEventListener('change', syncStyle);

    let unlistenFn: (() => void) | null = null;
    if (detectTauri()) {
      void listenEvent('theme-changed', syncStyle)
        .then((unlisten) => {
          if (cancelled) unlisten();
          else unlistenFn = unlisten;
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      window.removeEventListener('storage', syncStyle);
      mediaQuery.removeEventListener('change', syncStyle);
      unlistenFn?.();
    };
  }, []);

  // tick 早于 lyric-song 到达时先不渲染上一首的歌词，避免串词。
  const rawLyrics = trackKey && timing.trackKey && trackKey !== timing.trackKey ? '' : song?.lrc || '';
  const rows = useMemo(() => parseLyrics(rawLyrics), [rawLyrics]);
  const activeIndex = useMemo(
    () => findActiveLyricIndex(
      rows,
      projectedTime,
      timing.lyricOffsetSeconds,
      timing.lyricDisplayMode,
    ),
    [rows, projectedTime, timing.lyricOffsetSeconds, timing.lyricDisplayMode],
  );
  const currentLine = getDesktopLyricCurrentLine(rows, activeIndex);

  const playerState: DesktopLyricPlayerState = {
    song,
    rows,
    activeIndex,
    currentLine,
    currentTime: projectedTime,
    lyricOffsetSeconds: timing.lyricOffsetSeconds,
    lyricDisplayMode: timing.lyricDisplayMode,
    isPlaying: timing.isPlaying,
  };

  const sendCommand = async (action: DesktopLyricCommand, value?: unknown) => {
    if (!isTauri) return;

    try {
      await invokeCommand('relay_player_control', { action, value });
    } catch (e) {
      console.error('Failed to send player-control:', e);
    }
  };

  const adjustLyricSize = (delta: number) => {
    setStyleState((current) => ({
      ...current,
      size: clampLyricSize(current.size + delta),
    }));
    void sendCommand('adjust-lyric-size', delta);
  };

  const lock = () => {
    setStyleState((current) => ({ ...current, lock: true }));
    void sendCommand('toggle-lock', true);
  };

  return {
    isTauri,
    playerState,
    styleState,
    controls: {
      playPause: () => void sendCommand('play-pause'),
      prev: () => void sendCommand('prev'),
      next: () => void sendCommand('next'),
      lock,
      close: () => void sendCommand('close-lyric'),
      adjustLyricSize,
    },
  };
};
