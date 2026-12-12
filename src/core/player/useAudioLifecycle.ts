import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from "react";
import type { Song } from "../types";
import { createManagedAudioElement, detachAudioHandlers } from "./audioElement";
import { getFiniteAudioDuration, restoreAudioPosition } from "./playerUtils";
import type { PlaybackRecovery } from "./usePlaybackRecovery";
import type { PlayerRuntime } from "./usePlayerRuntime";
import type { RecommendationPlayback } from "./useRecommendationPlayback";
import type { PlayerRefs } from "./types";
import { canAnalyseMediaUrl } from '../services/playbackMediaUrl';
import { isMacWebKit, type PreparedPlaybackMedia } from '../services/playbackMedia';
import { pauseAttempt } from './playbackAttempt';
import { followSpectrum } from './segmentedSpectrum';

const cancelProgressFrame = (refs: PlayerRefs): void => {
  if (refs.progressFrame.current === null) return;
  window.cancelAnimationFrame(refs.progressFrame.current);
  refs.progressFrame.current = null;
};

const disposeAudio = (refs: PlayerRefs, detach: boolean): void => {
  pauseAttempt(refs.attempt.current);
  refs.attempt.current.candidate = null;
  refs.preloadAbort.current?.abort();
  refs.preloadAbort.current = null;
  refs.preloadedResolutionKey.current = null;
  refs.mediaOrigin.current = null;
  const audio = refs.audio.current;
  if (audio) {
    if (detach) {
      detachAudioHandlers(audio, refs.handlers.current);
      refs.audio.current = null;
      refs.handlers.current = null;
    }
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
};

const startProgressFrames = (refs: PlayerRefs, syncPlaybackTime: () => void): (() => void) => {
  const tick = () => {
    syncPlaybackTime();
    refs.progressFrame.current = window.requestAnimationFrame(tick);
  };
  refs.progressFrame.current = window.requestAnimationFrame(tick);
  return () => cancelProgressFrame(refs);
};

const recordPlaybackTime = (refs: PlayerRefs, setCurrentTime: (time: number) => void, time: number): void => {
  const nextTime = Number.isFinite(time) ? Math.max(0, time) : 0;
  refs.lastProgressTime.current = nextTime;
  setCurrentTime(nextTime);
};

const connectAudioAnalyser = (
  refs: PlayerRefs,
  setAnalyser: (analyser: AnalyserNode) => void,
  restorePlainAudio: (media: HTMLAudioElement) => HTMLAudioElement,
): void => {
  const media = refs.audio.current;
  // WebKit's MediaElementAudioSource can retain pre-seek audio for over a second.
  // Keep the audible path on the media element until that engine supports aligned seeking.
  if (refs.isIOS.current || isMacWebKit() || refs.audioContext.current || !media) return;
  // 没有 CORS 的跨域媒体接入 Web Audio 会被规范强制静音，不能为了频谱破坏播放。
  if (!media.crossOrigin && !canAnalyseMediaUrl(media.src)) return;
  let context: AudioContext | undefined;
  let boundToContext = false;
  try {
    const AudioContextClass = window.AudioContext ||
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    context = new AudioContextClass();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.7;
    const source = context.createMediaElementSource(media);
    boundToContext = true;
    source.connect(analyser);
    analyser.connect(context.destination);
    refs.audioContext.current = context;
    refs.sourceNode.current = source;
    refs.audioContextConnected.current = true;
    refs.analyser.current = analyser;
    setAnalyser(analyser);
  } catch (error) {
    // 已绑定 MediaElementSource 的元素不能从关闭的 context 脱离；更换元素恢复普通播放。
    void context?.close().catch(() => {});
    if (boundToContext) restorePlainAudio(media);
    console.warn("音频分析不可用，频谱已停止，普通播放仍可使用", error);
  }
};

interface MacAnalysisGraph {
  audio: HTMLAudioElement | null;
  sync: (() => void) | null;
  cleanup: (() => void) | null;
}

const disposeMacAnalysisGraph = (
  refs: PlayerRefs,
  graphRef: MutableRefObject<MacAnalysisGraph>,
  setAnalyser: (analyser: AnalyserNode | null) => void,
): void => {
  const graph = graphRef.current;
  const hadAnalysis = !!(graph.audio || refs.audioContext.current || refs.analyser.current);
  graph.cleanup?.();
  graph.cleanup = null;
  const analysisAudio = graph.audio;
  if (analysisAudio) {
    analysisAudio.pause();
    analysisAudio.removeAttribute("src");
    analysisAudio.load();
  }
  graph.audio = null;
  graph.sync = null;
  if (refs.audioContext.current) void refs.audioContext.current.close().catch(() => {});
  refs.audioContext.current = null;
  refs.sourceNode.current = null;
  refs.analyser.current = null;
  refs.audioContextConnected.current = false;
  if (hadAnalysis) setAnalyser(null);
};

const connectMacAudioAnalyser = (
  refs: PlayerRefs,
  graphRef: MutableRefObject<MacAnalysisGraph>,
  setAnalyser: (analyser: AnalyserNode) => void,
  spectrum: PreparedPlaybackMedia['spectrum'],
): void => {
  const media = refs.audio.current;
  const graph = graphRef.current;
  if (!media || !isMacWebKit()) return;
  if (refs.audioContext.current) {
    const analysisAudio = graph.audio;
    if (analysisAudio && analysisAudio.src !== media.src) {
      analysisAudio.src = media.src;
      analysisAudio.load();
    }
    graph.sync?.();
    return;
  }
  if (!media.crossOrigin && !canAnalyseMediaUrl(media.src)) return;
  let context: AudioContext | undefined;
  let analysisAudio: HTMLAudioElement | undefined;
  try {
    const AudioContextClass = window.AudioContext ||
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    context = new AudioContextClass();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.7;
    const silentGain = context.createGain();
    silentGain.gain.value = 0;
    analyser.connect(silentGain);
    silentGain.connect(context.destination);
    refs.audioContext.current = context;
    refs.audioContextConnected.current = true;
    refs.analyser.current = analyser;
    if (spectrum) {
      graph.cleanup = followSpectrum(media, context, analyser, spectrum);
      setAnalyser(analyser);
      return;
    }
    analysisAudio = new Audio();
    analysisAudio.preload = "auto";
    (analysisAudio as HTMLAudioElement & { playsInline: boolean }).playsInline = true;
    if (media.crossOrigin) analysisAudio.crossOrigin = media.crossOrigin;
    analysisAudio.src = media.src;
    analysisAudio.load();
    const source = context.createMediaElementSource(analysisAudio);
    source.connect(analyser);
    refs.sourceNode.current = source;
    graph.audio = analysisAudio;

    const syncAnalysisPlayback = () => {
      if (refs.audio.current !== media || graph.audio !== analysisAudio) return;
      if (analysisAudio!.readyState >= 1) {
        const targetTime = Number.isFinite(media.currentTime) ? Math.max(0, media.currentTime) : 0;
        if (media.seeking || Math.abs(analysisAudio!.currentTime - targetTime) > 0.35) {
          try { analysisAudio!.currentTime = targetTime; } catch { /* 元数据尚未就绪 */ }
        }
        if (analysisAudio!.playbackRate !== media.playbackRate) {
          analysisAudio!.playbackRate = media.playbackRate;
        }
      }
      if (media.paused || media.ended || media.seeking) {
        analysisAudio!.pause();
      } else if (analysisAudio!.paused) {
        void analysisAudio!.play().catch(() => {});
      }
    };
    const events = ["play", "pause", "seeking", "seeked", "ratechange", "timeupdate", "ended"] as const;
    events.forEach((event) => media.addEventListener(event, syncAnalysisPlayback));
    analysisAudio.addEventListener("loadedmetadata", syncAnalysisPlayback);
    graph.sync = syncAnalysisPlayback;
    graph.cleanup = () => {
      events.forEach((event) => media.removeEventListener(event, syncAnalysisPlayback));
      analysisAudio?.removeEventListener("loadedmetadata", syncAnalysisPlayback);
    };
    setAnalyser(analyser);
    syncAnalysisPlayback();
  } catch (error) {
    graph.cleanup?.();
    graph.cleanup = null;
    analysisAudio?.pause();
    analysisAudio?.removeAttribute("src");
    analysisAudio?.load();
    graph.audio = null;
    graph.sync = null;
    void context?.close().catch(() => {});
    refs.audioContext.current = null;
    refs.sourceNode.current = null;
    refs.analyser.current = null;
    refs.audioContextConnected.current = false;
    console.warn("音频分析不可用，频谱已停止，普通播放仍可使用", error);
  }
};

export const useAudioLifecycle = (
  runtime: PlayerRuntime,
  recommendation: RecommendationPlayback,
  recovery: PlaybackRecovery,
) => {
  const { refs, isPlaying, setAnalyser, setCurrentTime, setDuration, setPlaybackOrigin } = runtime;
  const analysisGraphRef = useRef<MacAnalysisGraph>({ audio: null, sync: null, cleanup: null });
  const preparedMediaRef = useRef<PreparedPlaybackMedia | null>(null);

  const disposeAnalysisGraph = useCallback(() => {
    disposeMacAnalysisGraph(refs, analysisGraphRef, setAnalyser);
  }, [refs, setAnalyser]);

  const replacePreparedMedia = useCallback((media: PreparedPlaybackMedia | null) => {
    preparedMediaRef.current?.dispose();
    preparedMediaRef.current = media;
  }, []);
  const dependenciesRef = useRef({ runtime, recommendation, recovery });
  useLayoutEffect(() => {
    dependenciesRef.current = { runtime, recommendation, recovery };
  }, [runtime, recommendation, recovery]);

  const updateCurrentTimeState = useCallback((time: number) => {
    recordPlaybackTime(refs, setCurrentTime, time);
  }, [refs, setCurrentTime]);

  const releaseMedia = useCallback((detach: boolean) => {
    disposeAudio(refs, detach);
    disposeAnalysisGraph();
    replacePreparedMedia(null);
  }, [disposeAnalysisGraph, refs, replacePreparedMedia]);

  const syncPlaybackTime = useCallback((force = false) => {
    const audio = refs.audio.current;
    if (!audio) return;
    const nextTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (force || Math.abs(nextTime - refs.lastProgressTime.current) >= 0.1) {
      updateCurrentTimeState(nextTime);
    }
  }, [refs, updateCurrentTimeState]);

  const getPlaybackClock = useCallback(() => {
    const audio = refs.audio.current;
    return {
      currentTime: audio && Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0,
      playbackRate: audio && Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1,
      advancing: !!audio && !audio.paused && !audio.ended && !audio.seeking && audio.readyState >= 3,
    };
  }, [refs]);

  const { createAudioElement, clearActiveAudioSource } = useMemo(() => {
    const createAudioElement = (withCors: boolean): HTMLAudioElement => {
      disposeAnalysisGraph();
      return createManagedAudioElement({
        withCors, ...dependenciesRef.current,
        clearActiveAudioSource, syncPlaybackTime,
      });
    };
    const clearActiveAudioSource = () => {
      const replace = refs.audioContextConnected.current && !analysisGraphRef.current.cleanup;
      releaseMedia(replace);
      if (replace) createAudioElement(true);
      updateCurrentTimeState(0);
      setDuration(0);
      setPlaybackOrigin(null);
    };
    return { createAudioElement, clearActiveAudioSource };
  }, [disposeAnalysisGraph, refs, releaseMedia, setDuration, setPlaybackOrigin, syncPlaybackTime, updateCurrentTimeState]);

  useEffect(() => {
    createAudioElement(false);
    return () => { cancelProgressFrame(refs); releaseMedia(true); };
  }, [createAudioElement, refs, releaseMedia]);

  const restorePlainAudio = useCallback((media: HTMLAudioElement): HTMLAudioElement => {
    const settings = { src: media.src, time: media.currentTime, volume: media.volume,
      muted: media.muted, playbackRate: media.playbackRate };
    const replacement = createAudioElement(false);
    replacement.volume = settings.volume;
    replacement.muted = settings.muted;
    if (settings.src && settings.src !== window.location.href) {
      replacement.src = settings.src;
      replacement.load();
      restoreAudioPosition(replacement, settings.time, () => refs.audio.current === replacement);
    }
    // HTMLMediaElement.load() 会复位 playbackRate；必须在载入源之后恢复真实倍速。
    replacement.playbackRate = settings.playbackRate;
    return replacement;
  }, [createAudioElement, refs]);

  const initAudioContext = useCallback((spectrum?: PreparedPlaybackMedia['spectrum']) => {
    if (isMacWebKit()) {
      if (spectrum || !analysisGraphRef.current.audio) disposeAnalysisGraph();
      connectMacAudioAnalyser(refs, analysisGraphRef, setAnalyser, spectrum);
      return;
    }
    connectAudioAnalyser(refs, setAnalyser, restorePlainAudio);
  }, [disposeAnalysisGraph, refs, restorePlainAudio, setAnalyser]);

  const resumeAudioContext = useCallback(async (): Promise<HTMLAudioElement | null> => {
    const media = refs.audio.current, context = refs.audioContext.current;
    if (!media || !context || context.state === 'running') return media;
    const request = refs.attempt.current.controller;
    let timer = 0;
    try {
      if (context.state !== 'closed') await Promise.race([
        context.resume(),
        new Promise<void>((resolve) => { timer = window.setTimeout(resolve, 1000); }),
      ]);
    } catch (error) {
      console.warn(isMacWebKit() ? '恢复频谱失败，保留当前音频输出' : '恢复音频分析失败，改用普通播放', error);
    }
    finally { window.clearTimeout(timer); }
    // 恢复期间切歌/关闭播放器的响应不可再替换新元素。
    if (refs.audio.current !== media || refs.audioContext.current !== context
      || refs.attempt.current.controller !== request) return null;
    if (String(context.state) === 'running') return media;
    if (isMacWebKit()) {
      disposeAnalysisGraph();
      return media;
    }
    console.warn('当前环境无法恢复音频分析，已停止频谱并保留普通播放');
    return restorePlainAudio(media);
  }, [disposeAnalysisGraph, refs, restorePlainAudio]);

  useEffect(() => {
    const handleVisibility = async () => {
      const context = refs.audioContext.current;
      if (document.visibilityState === "visible" && context && ['suspended', 'interrupted'].includes(context.state)) {
        const wasPlaying = refs.audio.current && !refs.audio.current.paused;
        const previous = refs.audio.current;
        const media = await resumeAudioContext();
        if (wasPlaying && media && media !== previous && refs.audio.current === media) {
          void media.play().catch((error: unknown) => console.warn('恢复普通播放失败', error));
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [refs, resumeAudioContext]);

  const updateMediaSession = useCallback((song: Song | null, state: "playing" | "paused") => {
    if (!("mediaSession" in navigator) || !song) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.name, artist: song.artist, album: song.album || "TuneFree Music",
      artwork: song.pic ? [96, 128, 192, 256, 384, 512].map((size) => ({
        src: song.pic as string, sizes: `${size}x${size}`, type: "image/jpeg",
      })) : [],
    });
    navigator.mediaSession.playbackState = state;
  }, []);

  const updatePositionState = useCallback(() => {
    const audio = refs.audio.current;
    if (!("mediaSession" in navigator) || !audio) return;
    const duration = getFiniteAudioDuration(audio);
    if (duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration, playbackRate: audio.playbackRate, position: audio.currentTime,
      });
    } catch {
      // 元数据未就绪时忽略位置同步。
    }
  }, [refs]);

  useEffect(() => {
    if (!isPlaying) {
      cancelProgressFrame(refs);
      syncPlaybackTime(true);
      return;
    }
    return startProgressFrames(refs, syncPlaybackTime);
  }, [isPlaying, refs, syncPlaybackTime]);

  return useMemo(() => ({
    clearActiveAudioSource, syncPlaybackTime, createAudioElement,
    replacePreparedMedia,
    initAudioContext, resumeAudioContext, updateCurrentTimeState, updateMediaSession, updatePositionState, getPlaybackClock,
  }), [clearActiveAudioSource, createAudioElement, initAudioContext, syncPlaybackTime, replacePreparedMedia,
    resumeAudioContext, updateCurrentTimeState, updateMediaSession, updatePositionState, getPlaybackClock]);
};

export type AudioLifecycle = ReturnType<typeof useAudioLifecycle>;
