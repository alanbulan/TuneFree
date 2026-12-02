// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Song } from "../../types";
import { usePlayerRuntime } from "../usePlayerRuntime";

const song = (id: string): Song => ({
  id, source: "netease", name: `Song ${id}`, artist: "Artist", album: "Album",
});

describe("usePlayerRuntime commit entry points", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the queue ref and the queue state in sync through commitQueue", () => {
    const { result } = renderHook(() => usePlayerRuntime());
    const next = [song("1"), song("2")];

    act(() => {
      result.current.commitQueue(next);
      // ref 必须在同一个 tick 内就是最新值，后续调用方才能安全地读它。
      expect(result.current.refs.queue.current).toBe(next);
    });

    expect(result.current.queue).toBe(next);
    expect(result.current.refs.queue.current).toBe(next);
  });

  it("feeds the updater with the ref value so chained commits compose", () => {
    const { result } = renderHook(() => usePlayerRuntime());

    act(() => {
      result.current.commitQueue([song("1")]);
      result.current.commitQueue((previous) => [...previous, song("2")]);
      result.current.commitQueue((previous) => [...previous, song("3")]);
    });

    expect(result.current.queue.map((item) => item.id)).toEqual(["1", "2", "3"]);
    expect(result.current.refs.queue.current).toBe(result.current.queue);
  });

  it("ignores a commit that returns the identical reference", () => {
    const { result } = renderHook(() => usePlayerRuntime());
    const next = [song("1")];

    act(() => { result.current.commitQueue(next); });
    const committed = result.current.queue;

    act(() => { result.current.commitQueue((previous) => previous); });
    expect(result.current.queue).toBe(committed);
  });

  it("keeps the current song ref and state in sync through commitCurrentSong", () => {
    const { result } = renderHook(() => usePlayerRuntime());
    const target = song("42");

    act(() => {
      result.current.commitCurrentSong(target);
      expect(result.current.refs.currentSong.current).toBe(target);
    });
    expect(result.current.currentSong).toBe(target);

    act(() => { result.current.commitCurrentSong(null); });
    expect(result.current.currentSong).toBeNull();
    expect(result.current.refs.currentSong.current).toBeNull();
  });

  it("debounces queue persistence by 500ms and strips runtime-only fields", () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(localStorage, "setItem");
    const { result } = renderHook(() => usePlayerRuntime());
    setItemSpy.mockClear();

    act(() => {
      result.current.commitQueue([{ ...song("1"), url: "http://127.0.0.1:1/x", lrc: "[00:01]a" }]);
    });
    expect(localStorage.getItem("tunefree_queue")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(300);
      result.current.commitQueue([{ ...song("1"), url: "http://127.0.0.1:1/x", lrc: "[00:01]a" }, song("2")]);
    });
    act(() => { vi.advanceTimersByTime(499); });
    expect(localStorage.getItem("tunefree_queue")).toBeNull();

    act(() => { vi.advanceTimersByTime(1); });
    const queueWrites = setItemSpy.mock.calls.filter(([key]) => key === "tunefree_queue");
    expect(queueWrites).toHaveLength(1);
    const raw = localStorage.getItem("tunefree_queue") || "";
    expect(raw).toContain("netease");
    expect(raw).toContain("Song 2");
    expect(raw).not.toContain("127.0.0.1");
    expect(raw).not.toContain("00:01");
  });

  it("flushes pending queue persistence immediately on pagehide and unmount", () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(localStorage, "setItem");
    const { result, unmount } = renderHook(() => usePlayerRuntime());
    setItemSpy.mockClear();

    act(() => { result.current.commitQueue([song("10")]); });
    expect(localStorage.getItem("tunefree_queue")).toBeNull();

    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(localStorage.getItem("tunefree_queue")).toContain("Song 10");

    // 已在 pagehide 落盘，后续定时器到期和再次 pagehide 不重复写入。
    act(() => { vi.advanceTimersByTime(600); });
    expect(setItemSpy.mock.calls.filter(([key]) => key === "tunefree_queue")).toHaveLength(1);

    act(() => { result.current.commitQueue([song("10"), song("20")]); });
    expect(localStorage.getItem("tunefree_queue")).not.toContain("Song 20");
    unmount();
    expect(localStorage.getItem("tunefree_queue")).toContain("Song 20");
  });

  it("retries queue persistence on pagehide/unmount after an earlier storage write failure", () => {
    vi.useFakeTimers();
    const originalSetItem = Storage.prototype.setItem;
    let failOnce = true;
    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === "tunefree_queue" && failOnce) {
        failOnce = false;
        throw new DOMException("quota", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { result, unmount } = renderHook(() => usePlayerRuntime());
    act(() => { result.current.commitQueue([song("99")]); });
    // 防抖落盘失败后，不得把当前队列标为已落盘。
    act(() => { vi.advanceTimersByTime(500); });
    expect(localStorage.getItem("tunefree_queue")).toBeNull();

    // 窗口关闭（pagehide）时应重试落盘并成功写入。
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(localStorage.getItem("tunefree_queue")).toContain("Song 99");

    // 成功后再次卸载不重复写入。
    const writesAfterRetry = setItemSpy.mock.calls.filter(([key]) => key === "tunefree_queue").length;
    expect(writesAfterRetry).toBe(2);
    unmount();
    expect(setItemSpy.mock.calls.filter(([key]) => key === "tunefree_queue")).toHaveLength(2);
  });
  it("marks songs unplayable and only re-renders when the set actually changes", () => {
    const { result } = renderHook(() => usePlayerRuntime());
    const initial = result.current.unplayableSongKeys;
    act(() => { result.current.markSongUnplayable(song("1"), false); });
    expect(result.current.unplayableSongKeys).toBe(initial);
    act(() => { result.current.markSongUnplayable(song("1"), true); });
    const marked = result.current.unplayableSongKeys;
    expect([...marked]).toEqual(["netease:1"]);
    act(() => { result.current.markSongUnplayable(song("1"), true); });
    expect(result.current.unplayableSongKeys).toBe(marked);
    act(() => { result.current.markSongUnplayable(song("1"), false); });
    expect(result.current.unplayableSongKeys.size).toBe(0);
  });
});
