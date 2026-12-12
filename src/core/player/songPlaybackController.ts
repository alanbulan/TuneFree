import { getSongKey, isSameSong } from "../types";
import type { AudioQuality, Song } from "../types";
import {
  getFiniteAudioDuration,
  isAbortError,
  isUnsupportedSourcePlayError,
  restoreAudioPosition,
  shouldUseCors,
} from "./playerUtils";
import { applyParsedMetadata, queueEntry } from "./songMetadata";
import { beginAttempt, createPlaybackAttempt, pauseAttempt, type PlaybackRetry } from './playbackAttempt';
import { readReportedQuality } from '../services/playbackQuality';
import { normalizeProxyPlayableUrl, canAnalyseMediaUrl } from '../services/playbackMediaUrl';
import { isMacWebKit, preparePlaybackMedia, type PreparedPlaybackMedia } from '../services/playbackMedia';
import type { AudioLifecycle } from "./useAudioLifecycle";
import type { PlaybackControls } from "./usePlaybackControls";
import type { PlaybackRecovery } from "./usePlaybackRecovery";
import type { PlayerRuntime } from "./usePlayerRuntime";
import type { RecommendationPlayback } from "./useRecommendationPlayback";
import type { SongResolver } from "./useSongResolver";
import type { ParsedSongResolution, PlaybackOrigin } from './types';

export interface SongPlaybackDependencies {
  runtime: PlayerRuntime;
  audio: AudioLifecycle;
  controls: PlaybackControls;
  recovery: PlaybackRecovery;
  recommendation: RecommendationPlayback;
  resolver: SongResolver;
}

interface PlaybackRequest {
  targetQuality: AudioQuality;
  isDifferentQuality: boolean;
  fullSong: Song;
  signal: AbortSignal;
}

const reuseCurrentPlayback = (
  dependencies: SongPlaybackDependencies,
  song: Song,
  forceQuality?: AudioQuality,
): Promise<void> | null => {
  const { runtime, audio, controls, resolver } = dependencies;
  const isCurrent = isSameSong(runtime.refs.currentSong.current, song);
  if (!isCurrent || runtime.refs.pendingQualityChange.current || forceQuality) return null;
  const targetQuality = runtime.refs.activeRequestQuality.current;
  const previousKey = runtime.refs.attempt.current.candidate?.cacheKey;
  if (previousKey && previousKey !== resolver.getParsedSongCacheKey(song, targetQuality)) return null;
  const activeAudio = runtime.refs.audio.current;
  if (!activeAudio?.src || activeAudio.src === window.location.href) return null;
  if (activeAudio.paused) return controls.resumePlayback();
  runtime.setIsPlaying(true);
  runtime.setIsLoading(false);
  audio.updateMediaSession(runtime.refs.currentSong.current, "playing");
  return Promise.resolve();
};

const beginPlaybackRequest = (
  dependencies: SongPlaybackDependencies,
  song: Song,
  forceQuality?: AudioQuality,
  retry?: PlaybackRetry,
): PlaybackRequest => {
  const { runtime, audio, recommendation } = dependencies;
  const { refs } = runtime;
  const targetQuality = forceQuality || refs.audioQuality.current;
  const isCurrentSong = isSameSong(refs.currentSong.current, song);
  const media = refs.audio.current;
  const resumeTime = isCurrentSong && !media?.ended
    ? media?.currentTime || refs.attempt.current.resumeTime : 0;
  if (!isCurrentSong) refs.pendingQualityChange.current = false;
  pauseAttempt(refs.attempt.current);
  if (!retry) {
    refs.attempt.current = createPlaybackAttempt();
    refs.forceNoCorsPlayback.current = false;
    refs.recoveryStage.current = 'initial';
  }
  if (!forceQuality) {
    recommendation.startPlaybackSession();
    if (refs.failedRecommendationRequestId.current !== song.recommendationRequestId) {
      refs.failedRecommendationRequestId.current = song.recommendationRequestId || null;
      refs.failedRecommendationSongKeys.current.clear();
    }
    refs.failedRecommendationSongKeys.current.delete(getSongKey(song));
  }
  if (refs.audio.current?.src || refs.mediaOrigin.current) audio.clearActiveAudioSource();
  refs.attempt.current.resumeTime = resumeTime;
  refs.attempt.current.candidate = null;
  const signal = beginAttempt(refs.attempt.current);
  if (!isCurrentSong) refs.lyricBindings.current.clear();
  runtime.setIsLoading(true);
  runtime.setIsPlaying(false);
  runtime.setPlaybackOrigin(null);
  const fullSong = isCurrentSong ? refs.currentSong.current! : queueEntry(song);
  runtime.commitCurrentSong(fullSong);
  runtime.commitQueue((previous) => previous.some((queued) => isSameSong(queued, song))
    ? previous : [...previous, queueEntry(song)]);
  return { targetQuality, signal,
    isDifferentQuality: isCurrentSong && targetQuality !== refs.activeQuality.current, fullSong };
};

const configureAudioSource = (
  dependencies: SongPlaybackDependencies,
  request: PlaybackRequest,
  prepared: PreparedPlaybackMedia,
  origin: PlaybackOrigin & { quality: AudioQuality },
): HTMLAudioElement | null => {
  const { runtime, audio } = dependencies;
  const { refs } = runtime;
  const mediaUrl = prepared.url;
  const needsCors = !refs.forceNoCorsPlayback.current &&
    (canAnalyseMediaUrl(mediaUrl) || shouldUseCors(mediaUrl));
  const useMacWebKitSpectrum = isMacWebKit() && !refs.isIOS.current;
  if (refs.isIOS.current || !needsCors) {
    if (refs.audioContextConnected.current || refs.audio.current?.crossOrigin) {
      audio.createAudioElement(false);
    }
  } else {
    if (!refs.audio.current?.crossOrigin) audio.createAudioElement(true);
    if (!useMacWebKitSpectrum) audio.initAudioContext();
  }
  const activeAudio = refs.audio.current;
  if (!activeAudio) return null;
  refs.activeRequestQuality.current = request.targetQuality;
  refs.activeQuality.current = origin.quality;
  refs.pendingQualityChange.current = false;
  refs.mediaOrigin.current = origin;
  runtime.setPlaybackOrigin(null);
  activeAudio.src = mediaUrl;
  activeAudio.load();
  if (useMacWebKitSpectrum) audio.initAudioContext(prepared.spectrum);
  restoreAudioPosition(activeAudio, refs.attempt.current.resumeTime, () =>
    refs.audio.current === activeAudio && refs.mediaOrigin.current === origin);
  refs.attempt.current.resumeTime = 0;
  return activeAudio;
};

const handlePlayError = (
  dependencies: SongPlaybackDependencies,
  song: Song,
  quality: AudioQuality,
  error: unknown,
): void => {
  const { runtime, audio, recovery, recommendation } = dependencies;
  const { refs } = runtime;
  if (isAbortError(error)) {
    pauseAttempt(refs.attempt.current);
    runtime.setIsLoading(false);
    return;
  }
  if (error instanceof Error && error.name === "NotAllowedError") {
    pauseAttempt(refs.attempt.current);
    recommendation.showPlayerNotice("播放被浏览器阻止，请再次点击播放", "warning");
    runtime.setIsPlaying(false);
    runtime.setIsLoading(false);
    return;
  }
  recovery.runRecovery({
    song, quality, trigger: "playRejected",
    canRetryWithoutCors: isUnsupportedSourcePlayError(error) && !refs.forceNoCorsPlayback.current &&
      !!refs.audio.current?.src,
    onGiveUp: (notice) => {
      audio.clearActiveAudioSource();
      recommendation.showPlayerNotice(notice ?? "播放失败，请稍后再试", "error", "playbackFailed");
      runtime.setIsPlaying(false);
      runtime.setIsLoading(false);
    },
  });
};

const startResolvedAudio = async (
  dependencies: SongPlaybackDependencies,
  request: PlaybackRequest,
  resolution: ParsedSongResolution,
): Promise<void> => {
  const { runtime, audio, recommendation, resolver } = dependencies;
  const { refs } = runtime;
  const { parsed } = resolution;
  if (!parsed?.url) return;
  const { url } = parsed;
  refs.attempt.current.candidate = resolution.cacheKey === null
    ? { cacheKey: null, filepath: resolution.filepath } : { cacheKey: resolution.cacheKey, url };
  const interrupted = () => {
    if (request.signal.aborted) return true;
    if (!resolution.cacheKey || resolution.cacheKey === resolver.getParsedSongCacheKey(request.fullSong, request.targetQuality)) return false;
    void refs.playSong.current(request.fullSong, request.targetQuality);
    return true;
  };
  const origin = {
    source: parsed.playbackAccount || parsed.resolvedSource,
    kind: parsed.playbackAccount ? 'account' : resolution.cacheKey === null ? 'offline' : 'source',
    quality: readReportedQuality({ quality: parsed.playbackQuality }) ?? request.targetQuality,
  } satisfies PlaybackOrigin;
  let prepared: PreparedPlaybackMedia | null = null;
  try {
    const mediaUrl = refs.forceNoCorsPlayback.current ? url : normalizeProxyPlayableUrl(url);
    prepared = await preparePlaybackMedia(mediaUrl, origin.quality, request.signal);
    if (interrupted() || !configureAudioSource(dependencies, request, prepared, origin)) return;
    audio.replacePreparedMedia(prepared);
    prepared = null;
    request.fullSong = applyParsedMetadata(runtime, request.fullSong, refs.currentSong.current!, parsed);
    const activeAudio = await audio.resumeAudioContext();
    if (!activeAudio || interrupted()) return;
    await activeAudio.play();
    if (interrupted()) return;
    runtime.setPlaybackOrigin(origin);
    recommendation.resetPlaybackState(request.fullSong);
    audio.syncPlaybackTime(true);
    runtime.setIsPlaying(true);
    runtime.setIsLoading(false);
    audio.updateMediaSession(request.fullSong, "playing");
    recommendation.logPlaybackEvent(
      "play_start", request.fullSong, 0,
      getFiniteAudioDuration(activeAudio), refs.activeQuality.current,
    );
  } catch (error: unknown) {
    if (!interrupted()) {
      handlePlayError(dependencies, request.fullSong, request.targetQuality, error);
    }
  } finally {
    prepared?.dispose();
  }
};

const handleMissingUrl = (
  dependencies: SongPlaybackDependencies,
  song: Song,
  quality: AudioQuality,
  reason?: string,
): void => {
  const { runtime, audio, recovery, recommendation } = dependencies;
  console.error(`No valid URL for ${song.name} [${quality}]`);
  recovery.runRecovery({
    song, quality, trigger: "missingUrl", canRetryWithoutCors: false,
    onGiveUp: (notice) => {
      audio.clearActiveAudioSource();
      recommendation.showPlayerNotice(notice ?? reason ?? "未获取到可用播放地址，请检查账号连接或音源状态", "error",
        "playbackFailed");
      runtime.setIsLoading(false);
      runtime.setIsPlaying(false);
    },
  });
};

export const executeSongPlayback = async (
  dependencies: SongPlaybackDependencies,
  song: Song,
  forceQuality?: AudioQuality,
  retry?: PlaybackRetry,
): Promise<void> => {
  const { refs } = dependencies.runtime;
  if (!refs.audio.current) return;
  const reused = reuseCurrentPlayback(dependencies, song, forceQuality);
  if (reused) return reused;
  const request = beginPlaybackRequest(dependencies, song, forceQuality, retry);
  const { rejectedUrls, excludedPaths } = refs.attempt.current;
  try {
    const resolution = await dependencies.resolver.resolveParsedSong(
      queueEntry(song), request.targetQuality, {
        signal: request.signal,
        ...(forceQuality === refs.audioQuality.current && request.isDifferentQuality
          ? { forceRefresh: true } : {}),
        ...(rejectedUrls.length ? { forceRefresh: true, rejectedUrls } : {}),
        ...(excludedPaths.length ? { excludedPaths } : {}),
      },
    );
    if (request.signal.aborted || !isSameSong(refs.currentSong.current, song)) return;
    if (resolution.parsed?.url) {
      await startResolvedAudio(dependencies, request, resolution);
    } else {
      handleMissingUrl(dependencies, song, request.targetQuality, resolution.parsed?.playbackNotice);
    }
  } catch (error) {
    if (request.signal.aborted) return;
    if (isAbortError(error)) {
      pauseAttempt(refs.attempt.current);
      dependencies.runtime.setIsLoading(false);
      return;
    }
    console.error("Error in playSong", error);
    // 解析链路意外抛错与「没拿到地址」同样处理：降音质、跳到下一首，最后才停下。
    handleMissingUrl(dependencies, song, request.targetQuality);
  }
};
