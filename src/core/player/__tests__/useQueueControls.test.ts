// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Song } from "../../types";
import { useQueueControls } from "../useQueueControls";
import { createRuntimeDouble, song, type RuntimeDouble } from "./playerTestDoubles";

interface Harness {
  double: RuntimeDouble;
  preloadNextSong: ReturnType<typeof vi.fn>;
  playSong: ReturnType<typeof vi.fn>;
  mount: () => { rerender: () => void; result: { current: ReturnType<typeof useQueueControls> } };
}

const createHarness = (queue: Song[], currentSong: Song | null): Harness => {
  const double = createRuntimeDouble({ queue, currentSong });
  double.runtime.currentSong = currentSong;
  double.runtime.queue = queue;
  double.runtime.isPlaying = true;

  const preloadNextSong = vi.fn();
  const playSong = vi.fn(() => Promise.resolve());
  double.refs.playSong.current = playSong;

  const audio = {
    updateMediaSession: vi.fn(),
    updateCurrentTimeState: vi.fn(),
    updatePositionState: vi.fn(),
  } as unknown as Parameters<typeof useQueueControls>[1];
  const playback = {
    resumePlayback: vi.fn(() => Promise.resolve()),
    pausePlayback: vi.fn(),
    seek: vi.fn(),
  } as unknown as Parameters<typeof useQueueControls>[2];
  const recommendation = {
    logEarlySkipIfNeeded: vi.fn(),
    startPlaybackSession: vi.fn(),
  } as unknown as Parameters<typeof useQueueControls>[3];
  const resolver = {
    preloadNextSong,
    resolveParsedSong: vi.fn(),
    getParsedSongCacheKey: vi.fn(() => 'current-account'),
  } as unknown as Parameters<typeof useQueueControls>[4];

  const mount = () => {
    const view = renderHook(() =>
      useQueueControls(double.runtime, audio, playback, recommendation, resolver));
    return { rerender: () => view.rerender(), result: view.result };
  };

  return { double, preloadNextSong, playSong, mount };
};

describe("useQueueControls 预加载副作用", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("队列变化重新核对预加载目标，歌词变化不触发", () => {
    const first = song("a");
    const second = song("b");
    const harness = createHarness([first, second], first);
    const { rerender } = harness.mount();

    expect(harness.preloadNextSong).toHaveBeenCalledTimes(1);

    harness.double.runtime.currentSong = { ...first, lrc: '歌词' };
    act(() => rerender());
    expect(harness.preloadNextSong).toHaveBeenCalledTimes(1);
    harness.double.runtime.queue = [first];
    act(() => rerender());
    expect(harness.preloadNextSong).toHaveBeenLastCalledWith(null, '320k');
  });

  it("换歌、音质与播放状态变化才重新预加载", () => {
    const first = song("a");
    const second = song("b");
    const harness = createHarness([first, second], first);
    const { rerender } = harness.mount();
    expect(harness.preloadNextSong).toHaveBeenCalledTimes(1);

    harness.double.runtime.currentSong = second;
    harness.double.refs.currentSong.current = second;
    act(() => rerender());
    expect(harness.preloadNextSong).toHaveBeenCalledTimes(2);
    expect(harness.preloadNextSong).toHaveBeenLastCalledWith(second, '320k');

    harness.double.runtime.audioQuality = "flac";
    act(() => rerender());
    expect(harness.preloadNextSong).toHaveBeenCalledTimes(3);

    harness.double.runtime.isPlaying = false;
    act(() => rerender());
    expect(harness.preloadNextSong).toHaveBeenLastCalledWith(null, 'flac');
  });
});

describe("useQueueControls 随机播放导航", () => {
  it('账号切换后换队列或单曲循环会重新解析当前歌曲', async () => {
    const first = song('account'); const harness = createHarness([first], first);
    harness.double.audio.src = 'https://audio.test/previous-account.mp3';
    harness.double.audio.paused = false;
    harness.double.refs.attempt.current.candidate = { cacheKey: 'previous-account', url: harness.double.audio.src };
    const { result } = harness.mount();
    await act(() => result.current.playQueue([first]));
    expect(harness.playSong).toHaveBeenCalledWith(first);
    harness.playSong.mockClear(); harness.double.refs.playMode.current = 'loop';
    act(() => result.current.playNext(false));
    expect(harness.playSong).toHaveBeenCalledWith(first);
    expect(harness.double.audio.play).not.toHaveBeenCalled();
  });
  it("随机模式下的上一首回到刚刚播过的那一首", () => {
    const queue = Array.from({ length: 8 }, (_, index) => song(String(index + 1)));
    const harness = createHarness(queue, queue[0]);
    harness.double.refs.playMode.current = "shuffle";
    harness.double.audio.currentTime = 0;
    const { result } = harness.mount();

    act(() => result.current.playNext(true));
    const calls = harness.playSong.mock.calls;
    const played = calls[calls.length - 1]?.[0] as Song;
    expect(played).toBeDefined();
    expect(played.id).not.toBe("1");

    harness.double.refs.currentSong.current = played;
    act(() => result.current.playPrev());
    const afterPrev = harness.playSong.mock.calls;
    expect(afterPrev[afterPrev.length - 1]?.[0]).toMatchObject({ id: "1" });
  });

  it("播放超过 3 秒时上一首只回到开头", () => {
    const queue = Array.from({ length: 4 }, (_, index) => song(String(index + 1)));
    const harness = createHarness(queue, queue[2]);
    harness.double.audio.currentTime = 12;
    const { result } = harness.mount();

    act(() => result.current.playPrev());
    expect(harness.playSong).not.toHaveBeenCalled();
    expect(harness.double.audio.currentTime).toBe(0);
  });

  it("addToQueue 去重且不产生多余的队列写入", () => {
    const first = song("a");
    const harness = createHarness([first], first);
    const { result } = harness.mount();
    const writesBefore = harness.double.queueWrites();

    act(() => result.current.addToQueue(first));
    expect(harness.double.queueWrites()).toBe(writesBefore);

    act(() => result.current.addToQueue(song("z")));
    expect(harness.double.queueWrites()).toBe(writesBefore + 1);
    expect(harness.double.refs.queue.current).toHaveLength(2);
  });
});
