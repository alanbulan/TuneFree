// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as playbackMedia from '../../services/playbackMedia';
import type { Song } from "../../types";
import { executeSongPlayback, type SongPlaybackDependencies } from "../songPlaybackController";
import type { ParsedSongData, ParsedSongResolution } from "../types";
import {
  abortError,
  createRuntimeDouble,
  deferred,
  song,
  type Deferred,
  type RuntimeDouble,
} from "./playerTestDoubles";

vi.mock("../../services/api", () => ({
  getLyrics: vi.fn(() => Promise.resolve("")),
}));

const parsedFor = (id: string, patch: Partial<ParsedSongData> = {}): ParsedSongData => ({
  url: `https://cdn.example.com/${id}.mp3`,
  lrc: "[00:01.00]句子",
  pic: "",
  resolvedSource: "netease",
  resolvedId: id,
  resolvedLyricId: id,
  ...patch,
});

describe('音频播放失败的收敛', () => {
  it('只有实际开始播放后才显示账号来源和实际音质，解析失败保留账号原因', async () => {
    const h = createHarness(); const first = startPlayback(h, song('account')); await flushMicrotasks();
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith(null);
    h.pending[0].resolve({ parsed: parsedFor('account', { playbackAccount: 'qq', playbackQuality: '128k' }), cacheKey: 'netease:account:320k' });
    await first.done;
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith({ source: 'qq', kind: 'account', quality: '128k' });
    expect(h.double.refs.activeQuality.current).toBe('128k');
    expect(h.double.refs.activeRequestQuality.current).toBe('320k');
    expect(h.double.refs.audioQuality.current).toBe('320k');
    expect(h.dependencies.recommendation.logPlaybackEvent).toHaveBeenCalledWith('play_start',
      expect.objectContaining({ id: 'account' }), 0, 180, '128k');
    const second = startPlayback(h, song('expired')); await flushMicrotasks();
    h.pending[1].resolve({ parsed: parsedFor('expired', { url: null, playbackNotice: '账号登录已失效' }), cacheKey: 'netease:expired:320k' });
    await second.done; h.runRecovery.mock.calls[0][0].onGiveUp();
    expect(h.showPlayerNotice).toHaveBeenCalledWith('账号登录已失效', 'error', 'playbackFailed');
  });

  it('异步起播晚于下一首返回时不能覆盖新歌的音质', async () => {
    const h = createHarness();
    const started = deferred<void>();
    h.double.audio.play.mockReturnValueOnce(started.promise);
    const first = startPlayback(h, song('first'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('first', { playbackQuality: '128k' }), cacheKey: 'netease:first:320k' });
    await flushMicrotasks();
    expect(h.double.audio.play).toHaveBeenCalledOnce();
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith(null);
    const next = startPlayback(h, song('next'));
    await flushMicrotasks();
    h.pending[1].resolve({ parsed: parsedFor('next', { playbackQuality: '320k' }), cacheKey: 'netease:next:320k' });
    await next.done;
    started.resolve();
    await first.done;
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith({ source: 'netease', kind: 'source', quality: '320k' });
    expect(h.double.runtime.setPlaybackOrigin).not.toHaveBeenCalledWith(expect.objectContaining({ quality: '128k' }));
  });

  it('当前歌曲降档后再次手选首选音质会重新解析并保留进度', async () => {
    const target = song('retry');
    const h = createHarness({ currentSong: target });
    h.double.refs.activeQuality.current = '128k';
    h.double.refs.pendingQualityChange.current = true;
    h.double.audio.currentTime = 42;
    h.double.audio.load.mockImplementation(() => { h.double.audio.currentTime = 0; });
    const retry = executeSongPlayback(h.dependencies, target, '320k');
    await flushMicrotasks();
    expect(h.resolveParsedSong).toHaveBeenCalledWith(target, '320k', expect.objectContaining({ forceRefresh: true }));
    expect(h.double.refs.pendingQualityChange.current).toBe(true);
    h.pending[0].resolve({ parsed: parsedFor('retry'), cacheKey: 'netease:retry:320k' });
    await retry;
    expect(h.double.audio.currentTime).toBe(42);
    expect(h.double.refs.pendingQualityChange.current).toBe(false);
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith(expect.objectContaining({ quality: '320k' }));
  });

  it('重试高档失败后回到原档，在媒体可跳转时接着原进度播放', async () => {
    const target = song('retry');
    const h = createHarness({ currentSong: target });
    h.double.refs.activeQuality.current = '128k';
    let position = 42;
    let canSeek = false;
    Object.defineProperty(h.double.audio, 'currentTime', {
      get: () => position,
      set: (value: number) => {
        if (!canSeek) throw new DOMException('metadata pending', 'InvalidStateError');
        position = value;
      },
    });
    const events = new EventTarget();
    Object.assign(h.double.audio, { addEventListener: events.addEventListener.bind(events) });
    h.double.audio.load.mockImplementation(() => { position = 0; });
    const fallback = executeSongPlayback(h.dependencies, target, '128k');
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('retry'), cacheKey: 'netease:retry:128k' });
    await fallback;
    expect(h.double.audio.currentTime).toBe(0);
    canSeek = true;
    events.dispatchEvent(new Event('loadedmetadata'));
    expect(h.double.audio.currentTime).toBe(42);
    expect(h.double.runtime.setPlaybackOrigin).toHaveBeenLastCalledWith(expect.objectContaining({ quality: '128k' }));
  });
  it.each(['AbortError', 'NotAllowedError', 'NotSupportedError', '普通失败'])('%s 走对应恢复路径', async (kind) => {
    const h = createHarness(); h.double.audio.play.mockRejectedValueOnce(new DOMException('source failed', kind));
    const playback = startPlayback(h, song('a')); await flushMicrotasks(); h.pending[0].resolve({ parsed: parsedFor('a'), cacheKey: 'netease:a:320k' }); await playback.done;
    if (kind === 'AbortError') { expect(h.runRecovery).not.toHaveBeenCalled(); expect(h.showPlayerNotice).not.toHaveBeenCalled(); }
    else if (kind === 'NotAllowedError') { expect(h.showPlayerNotice).toHaveBeenCalledWith(expect.stringContaining('再次点击'), 'warning'); expect(h.runRecovery).not.toHaveBeenCalled(); }
    else { expect(h.runRecovery).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'playRejected', canRetryWithoutCors: true })); h.runRecovery.mock.calls[0][0].onGiveUp(); expect(h.clearActiveAudioSource).toHaveBeenCalled(); expect(h.showPlayerNotice).toHaveBeenCalledWith('播放失败，请稍后再试', 'error', 'playbackFailed'); h.runRecovery.mock.calls[0][0].onGiveUp('连续失败'); expect(h.showPlayerNotice).toHaveBeenLastCalledWith('连续失败', 'error', 'playbackFailed'); }
  });
  it('CORS 策略变化重建元素，上下文恢复失败不产生未处理拒绝', async () => {
    const h = createHarness(); h.double.audio.crossOrigin = 'anonymous'; h.double.refs.isIOS.current = true;
    h.double.refs.audioContext.current = { state: 'suspended', resume: vi.fn().mockRejectedValue(new Error('resume')) } as unknown as AudioContext;
    const playback = startPlayback(h, song('a')); await flushMicrotasks(); h.pending[0].resolve({ parsed: parsedFor('a'), cacheKey: 'netease:a:320k' }); await playback.done;
    expect(h.dependencies.audio.createAudioElement).toHaveBeenCalledWith(false);
    expect(h.dependencies.audio.resumeAudioContext).toHaveBeenCalledOnce();
  });
  it('没有可用地址且恢复耗尽时清理状态并给出提示', async () => {
    const h = createHarness(); const playback = startPlayback(h, song('a')); await flushMicrotasks();
    h.pending[0].resolve({ parsed: null, cacheKey: 'netease:a:320k' }); await playback.done; h.runRecovery.mock.calls[0][0].onGiveUp();
    expect(h.clearActiveAudioSource).toHaveBeenCalled(); expect(h.double.setIsPlaying).toHaveBeenLastCalledWith(false); expect(h.showPlayerNotice).toHaveBeenCalledWith('未获取到可用播放地址，请检查账号连接或音源状态', 'error', 'playbackFailed');
    h.runRecovery.mock.calls[0][0].onGiveUp('连续失败'); expect(h.showPlayerNotice).toHaveBeenLastCalledWith('连续失败', 'error', 'playbackFailed');
  });
});

interface Harness {
  double: RuntimeDouble;
  dependencies: SongPlaybackDependencies;
  pending: Array<Deferred<ParsedSongResolution>>;
  signals: Array<AbortSignal | undefined>;
  resolveParsedSong: ReturnType<typeof vi.fn>;
  preloadNextSong: ReturnType<typeof vi.fn>;
  runRecovery: ReturnType<typeof vi.fn>;
  clearActiveAudioSource: ReturnType<typeof vi.fn>;
  resetPlaybackState: ReturnType<typeof vi.fn>;
  showPlayerNotice: ReturnType<typeof vi.fn>;
}

const createHarness = (options: Parameters<typeof createRuntimeDouble>[0] = {}): Harness => {
  const double = createRuntimeDouble(options);
  const pending: Array<Deferred<ParsedSongResolution>> = [];
  const signals: Array<AbortSignal | undefined> = [];

  const resolveParsedSong = vi.fn((
    _song: Song,
    _quality: string,
    resolveOptions?: { signal?: AbortSignal },
  ) => {
    signals.push(resolveOptions?.signal);
    const slot = deferred<ParsedSongResolution>();
    pending.push(slot);
    return slot.promise;
  });
  const preloadNextSong = vi.fn();
  const runRecovery = vi.fn();
  const clearActiveAudioSource = vi.fn();
  const resetPlaybackState = vi.fn();
  const showPlayerNotice = vi.fn();

  const dependencies = {
    runtime: double.runtime,
    audio: {
      updateMediaSession: vi.fn(),
      updateCurrentTimeState: vi.fn(),
      updatePositionState: vi.fn(),
      syncPlaybackTime: vi.fn(),
      createAudioElement: vi.fn(),
      initAudioContext: vi.fn(),
      resumeAudioContext: vi.fn(async () => double.refs.audio.current),
      clearActiveAudioSource,
      replacePreparedMedia: vi.fn(),
    },
    controls: { resumePlayback: vi.fn(() => Promise.resolve()) },
    recovery: { runRecovery },
    recommendation: {
      startPlaybackSession: vi.fn(),
      resetPlaybackState,
      logPlaybackEvent: vi.fn(),
      logEarlySkipIfNeeded: vi.fn(),
      showPlayerNotice,
    },
    resolver: {
      resolveParsedSong,
      preloadNextSong,
      getParsedSongCacheKey: (target: Pick<Song, "id" | "source">, quality: string) =>
        `${target.source}:${target.id}:${quality}`,
    },
  } as unknown as SongPlaybackDependencies;

  return {
    double, dependencies, pending, signals, resolveParsedSong, preloadNextSong,
    runRecovery, clearActiveAudioSource, resetPlaybackState, showPlayerNotice,
  };
};

/** `executeSongPlayback` 在调用解析器前有若干个 await，先把微任务放空再操作 deferred。 */
const flushMicrotasks = async (times = 4) => {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
};

/** 启动播放但不等它结束，只把微任务放空到解析器已被调用。 */
const startPlayback = (harness: Harness, target: Song): { done: Promise<void> } => ({
  done: executeSongPlayback(harness.dependencies, target),
});

describe("executeSongPlayback 竞态与取消", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it('macOS 设置主音源后再初始化独立频谱分析', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15');
    const h = createHarness();
    const initializeSpectrum = vi.fn(() => {
      expect(h.double.refs.audio.current?.src).toBe('blob:mac-playback');
    });
    h.dependencies.audio.initAudioContext = initializeSpectrum;
    vi.spyOn(playbackMedia, 'preparePlaybackMedia').mockResolvedValue({
      url: 'blob:mac-playback', dispose: vi.fn(),
    });
    const playback = startPlayback(h, song('mac'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('mac'), cacheKey: 'netease:mac:320k' });
    await playback.done;
    expect(initializeSpectrum).toHaveBeenCalledOnce();
    expect(h.double.audio.src).toBe('blob:mac-playback');
    expect(h.double.audio.play).toHaveBeenCalledOnce();
  });

  it('换歌后才完成的媒体准备被释放，不能覆盖新歌或再次起播', async () => {
    const h = createHarness();
    const prepared = deferred<playbackMedia.PreparedPlaybackMedia>();
    vi.spyOn(playbackMedia, 'preparePlaybackMedia').mockReturnValueOnce(prepared.promise);
    const first = startPlayback(h, song('first'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('first'), cacheKey: 'netease:first:320k' });
    await flushMicrotasks();
    const next = startPlayback(h, song('next'));
    await flushMicrotasks();
    h.pending[1].resolve({ parsed: parsedFor('next'), cacheKey: 'netease:next:320k' });
    await next.done;
    const dispose = vi.fn();
    prepared.resolve({ url: 'blob:stale', dispose });
    await first.done;
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.double.audio.src).toBe('https://cdn.example.com/next.mp3');
    expect(h.double.audio.play).toHaveBeenCalledOnce();
    expect(h.runRecovery).not.toHaveBeenCalled();
  });

  it('准备期间播放器卸载时释放媒体，不触发恢复或播放', async () => {
    const h = createHarness();
    const prepared = deferred<playbackMedia.PreparedPlaybackMedia>();
    vi.spyOn(playbackMedia, 'preparePlaybackMedia').mockReturnValueOnce(prepared.promise);
    const playback = startPlayback(h, song('a'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('a'), cacheKey: 'netease:a:320k' });
    await flushMicrotasks();
    h.double.refs.audio.current = null;
    const dispose = vi.fn();
    prepared.resolve({ url: 'blob:unmounted', dispose });
    await playback.done;
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.double.audio.play).not.toHaveBeenCalled();
    expect(h.runRecovery).not.toHaveBeenCalled();
  });

  it('取消媒体准备不会错误降音质，真正失败仍走既有恢复流程', async () => {
    const h = createHarness();
    const prepare = vi.spyOn(playbackMedia, 'preparePlaybackMedia');
    prepare.mockRejectedValueOnce(abortError());
    const first = startPlayback(h, song('a'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('a'), cacheKey: 'netease:a:320k' });
    await first.done;
    expect(h.runRecovery).not.toHaveBeenCalled();
    prepare.mockRejectedValueOnce(new Error('unreadable FLAC'));
    const next = startPlayback(h, song('b'));
    await flushMicrotasks();
    h.pending[1].resolve({ parsed: parsedFor('b'), cacheKey: 'netease:b:320k' });
    await next.done;
    expect(h.runRecovery).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'playRejected' }));
    expect(h.double.audio.play).not.toHaveBeenCalled();
  });

  it('配置媒体抛错时仍释放尚未移交给播放器的临时 URL', async () => {
    const h = createHarness();
    const dispose = vi.fn();
    vi.spyOn(playbackMedia, 'preparePlaybackMedia').mockResolvedValueOnce({ url: 'blob:prepared', dispose });
    h.double.audio.load.mockImplementationOnce(() => { throw new Error('load failed'); });
    const playback = startPlayback(h, song('a'));
    await flushMicrotasks();
    h.pending[0].resolve({ parsed: parsedFor('a'), cacheKey: 'netease:a:320k' });
    await playback.done;
    expect(dispose).toHaveBeenCalledOnce();
    expect(h.double.audio.play).not.toHaveBeenCalled();
    expect(h.runRecovery).toHaveBeenCalledOnce();
  });

  it("丢弃被新请求取代的旧解析结果", async () => {
    const first = song("a");
    const second = song("b");
    const harness = createHarness({ queue: [first, second] });

    const firstPlay = startPlayback(harness, first);
    await flushMicrotasks();
    const secondPlay = startPlayback(harness, second);
    await flushMicrotasks();

    // 旧请求后完成：它的解析结果必须被完全丢弃，不能覆盖新歌的音频源。
    harness.pending[1].resolve({ parsed: parsedFor("b"), cacheKey: "netease:b:320k" });
    await secondPlay.done;
    harness.pending[0].resolve({ parsed: parsedFor("a"), cacheKey: "netease:a:320k" });
    await firstPlay.done;

    expect(harness.double.audio.src).toBe("https://cdn.example.com/b.mp3");
    expect(harness.double.audio.play).toHaveBeenCalledTimes(1);
    expect(harness.resetPlaybackState).toHaveBeenCalledTimes(1);
    expect(harness.resetPlaybackState.mock.calls[0][0]).toMatchObject({ id: "b" });
    expect(harness.double.refs.currentSong.current).toMatchObject({ id: "b" });
  });

  it("快速切歌时前一个 AbortController 被真正 abort", async () => {
    const first = song("a");
    const second = song("b");
    const harness = createHarness({ queue: [first, second] });

    const firstPlay = startPlayback(harness, first);
    await flushMicrotasks();
    expect(harness.signals[0]?.aborted).toBe(false);

    const secondPlay = startPlayback(harness, second);
    await flushMicrotasks();
    expect(harness.signals[0]?.aborted).toBe(true);
    expect(harness.signals[1]?.aborted).toBe(false);
    expect(harness.signals[0]).not.toBe(harness.signals[1]);

    harness.pending[0].reject(abortError());
    harness.pending[1].resolve({ parsed: parsedFor("b"), cacheKey: 'netease:b:320k' });
    await Promise.all([firstPlay.done, secondPlay.done]);
  });

  it("解析被取消时不走失败恢复，也不清空音频源", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target] });

    const playback = startPlayback(harness, target);
    await flushMicrotasks();
    harness.pending[0].reject(abortError());
    await playback.done;

    expect(harness.runRecovery).not.toHaveBeenCalled();
    expect(harness.clearActiveAudioSource).not.toHaveBeenCalled();
    expect(harness.double.setIsPlaying).not.toHaveBeenCalledWith(true);
  });

  it("解析真正失败时交给 missingUrl 恢复分支，继续降音质或跳到下一首", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target] });

    const playback = startPlayback(harness, target);
    await flushMicrotasks();
    harness.pending[0].reject(new Error("解析失败"));
    await playback.done;

    expect(harness.runRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      song: target, quality: "320k", trigger: "missingUrl", canRetryWithoutCors: false,
    }));
    expect(harness.clearActiveAudioSource).not.toHaveBeenCalled();
  });

  it("被新请求取代后才抛出的解析错误不再触发恢复", async () => {
    const harness = createHarness({ queue: [song("a"), song("b")] });

    const firstPlay = startPlayback(harness, song("a"));
    await flushMicrotasks();
    const secondPlay = startPlayback(harness, song("b"));
    await flushMicrotasks();
    harness.pending[0].reject(new Error("旧请求失败"));
    harness.pending[1].resolve({ parsed: parsedFor("b"), cacheKey: 'netease:b:320k' });
    await Promise.all([firstPlay.done, secondPlay.done]);

    expect(harness.runRecovery).not.toHaveBeenCalled();
  });

  it("解析成功但没有播放地址时交给 missingUrl 恢复分支", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target] });

    const playback = startPlayback(harness, target);
    await flushMicrotasks();
    harness.pending[0].resolve({
      parsed: parsedFor("a", { url: "" }), cacheKey: "netease:a:320k",
    });
    await playback.done;

    expect(harness.double.audio.play).not.toHaveBeenCalled();
    expect(harness.runRecovery).toHaveBeenCalledTimes(1);
    expect(harness.runRecovery.mock.calls[0][0]).toMatchObject({ trigger: "missingUrl" });
  });

  it("成功播放后只对当前录音发布解析结果，不用临时地址和歌词重写队列", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target, song("b")] });

    const playback = startPlayback(harness, target);
    await flushMicrotasks();
    harness.pending[0].resolve({ parsed: parsedFor("a"), cacheKey: "netease:a:320k" });
    await playback.done;

    expect(harness.double.audio.src).toBe("https://cdn.example.com/a.mp3");
    expect(harness.double.setIsPlaying).toHaveBeenCalledWith(true);
    expect(harness.double.setIsLoading).toHaveBeenLastCalledWith(false);
    expect(harness.double.refs.attempt.current.candidate?.cacheKey).toBe("netease:a:320k");
    expect(harness.double.refs.currentSong.current).toMatchObject({
      id: "a", url: "https://cdn.example.com/a.mp3",
    });
    expect(harness.double.refs.queue.current[0]).toEqual(target);
    expect(harness.double.queueWrites()).toBe(0);
  });

  it("恢复链路的刷新跳过缓存，并把刚播放失败的地址交给解析器排除", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target], currentSong: target });
    const normal = executeSongPlayback(harness.dependencies, target);
    await flushMicrotasks();
    expect(harness.resolveParsedSong.mock.calls[0][2]).not.toHaveProperty("forceRefresh");
    harness.pending[0].resolve({ parsed: parsedFor("a"), cacheKey: 'netease:a:320k' });
    await normal;

    harness.double.refs.attempt.current.rejectedUrls.push("https://cdn.example.com/dead.mp3", "https://cdn.example.com/403.mp3");
    const refresh = executeSongPlayback(harness.dependencies, target, "320k", 'retryRefresh');
    await flushMicrotasks();
    expect(harness.resolveParsedSong).toHaveBeenLastCalledWith(target, "320k", expect.objectContaining({
      forceRefresh: true, rejectedUrls: ["https://cdn.example.com/dead.mp3", "https://cdn.example.com/403.mp3"],
    }));
    harness.pending[1].resolve({ parsed: parsedFor("a"), cacheKey: 'netease:a:320k' });
    await refresh;

    const downgrade = executeSongPlayback(harness.dependencies, target, "128k", 'downgradeQuality');
    await flushMicrotasks();
    expect(harness.resolveParsedSong).toHaveBeenLastCalledWith(target, "128k", expect.objectContaining({
      forceRefresh: true, rejectedUrls: ["https://cdn.example.com/dead.mp3", "https://cdn.example.com/403.mp3"],
    }));
    harness.pending[2].resolve({ parsed: parsedFor("a"), cacheKey: 'netease:a:128k' });
    await downgrade;
  });

  it('同曲换音质由跨源录音回到原平台ID时清掉旧逐字歌词，延后元数据期间不串词', async () => {
    const target = song('original', { url: 'https://cdn.example.com/qq.mp3',
      lrc: '[1000,1000](1000,1000,0)前一录音' });
    const h = createHarness({ queue: [song('original')], currentSong: target });
    h.double.audio.src = target.url!;
    const previousBinding = { source: 'qq', id: 'cross-source', lyricId: 'qq-lyric' };
    h.double.refs.lyricBindings.current.set('netease:original', previousBinding);
    const done = executeSongPlayback(h.dependencies, target, '128k');
    await flushMicrotasks();
    expect(h.double.refs.lyricBindings.current.get('netease:original')).toBe(previousBinding);
    h.pending[0].resolve({ parsed: parsedFor('original', { lrc: '' }), cacheKey: 'netease:original:128k' });
    await done;
    expect(h.double.refs.currentSong.current?.lrc).toBe('');
    expect(h.double.refs.queue.current[0].lrc).toBeUndefined();
    expect(h.double.refs.lyricBindings.current.get('netease:original')).toMatchObject({
      source: 'netease', id: 'original', lyricId: 'original',
    });
  });

  it("重复播放当前正在放的歌不会新开解析请求", async () => {
    const target = song("a");
    const harness = createHarness({ queue: [target], currentSong: target });
    harness.double.audio.src = "https://cdn.example.com/a.mp3";
    harness.double.audio.paused = false;

    await executeSongPlayback(harness.dependencies, target);

    expect(harness.resolveParsedSong).not.toHaveBeenCalled();
    expect(harness.double.audio.load).not.toHaveBeenCalled();
  });
});
