import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../services/api', () => ({ getLyrics: vi.fn() }));
vi.mock('../../services/sources/registry', () => ({ resolvePic: vi.fn() }));
vi.mock('../../services/lyricsFallback', () => ({ resolveLyricFallback: vi.fn() }));
import { getLyrics } from '../../services/api';
import { resolveLyricFallback } from '../../services/lyricsFallback';
import { resolvePic } from '../../services/sources/registry';
import { beginAttempt, pauseAttempt } from '../playbackAttempt';
import { useLyricRefresh } from '../useLyricRefresh';
import { createRuntimeDouble, deferred, song } from './playerTestDoubles';
import { LYRIC_DISPLAY_MODE_CHANGE_EVENT, LYRIC_DISPLAY_MODE_STORAGE_KEY } from '../../utils/lyricDisplayMode';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getLyrics).mockResolvedValue('');
  vi.mocked(resolveLyricFallback).mockResolvedValue('');
  vi.mocked(resolvePic).mockResolvedValue('');
});
afterEach(cleanup);

describe('播放后的歌词和封面补充', () => {
  it('跨窗口歌词模式变更和清空存储会重新请求，其它存储键不影响播放', async () => {
    const { runtime } = createRuntimeDouble({ currentSong: song('1', { url: 'https://example.com/audio.mp3' }) });
    renderHook(() => useLyricRefresh(runtime)); await act(async () => {});
    expect(getLyrics).toHaveBeenCalledOnce();
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' })));
    expect(getLyrics).toHaveBeenCalledOnce();
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: LYRIC_DISPLAY_MODE_STORAGE_KEY })));
    await act(async () => {}); expect(getLyrics).toHaveBeenCalledTimes(2);
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: null })));
    await act(async () => {}); expect(getLyrics).toHaveBeenCalledTimes(3);
    expect(vi.mocked(getLyrics).mock.lastCall?.[3]?.forceRefresh).toBe(true);
  });

  it('播放地址尚未就绪时不占用歌词和封面请求', () => {
    const { runtime } = createRuntimeDouble({ currentSong: song('1') });
    renderHook(() => useLyricRefresh(runtime));
    expect(getLyrics).not.toHaveBeenCalled();
    expect(resolvePic).not.toHaveBeenCalled();
  });

  it('跨源解析后使用实际音源身份并保持曲库原始身份', async () => {
    const current = song('original', { url: 'https://example.com/audio.mp3', picId: 'old-pic' });
    const { runtime, refs } = createRuntimeDouble({ currentSong: current, queue: [current] });
    refs.lyricBindings.current.set('netease:original', {
      source: 'qq', id: 'actual-song', lyricId: 'actual-lyric', picId: 'actual-pic',
    });
    vi.mocked(getLyrics).mockResolvedValue('[00:01.00]歌词');
    vi.mocked(resolvePic).mockResolvedValue('https://example.com/cover.jpg');
    renderHook(() => useLyricRefresh(runtime));
    await waitFor(() => expect(refs.currentSong.current?.pic).toContain('cover.jpg'));
    expect(getLyrics).toHaveBeenCalledWith('actual-song', 'qq', expect.objectContaining({
      lyricId: 'actual-lyric', picId: 'actual-pic',
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(resolvePic).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'qq', id: 'actual-song', picId: 'actual-pic' }),
    );
    expect(refs.currentSong.current).toMatchObject({ id: 'original', source: 'netease', lrc: '[00:01.00]歌词' });
  });

  it('切歌取消旧请求，迟到的歌词和封面不能写入新歌曲', async () => {
    let finishLyrics: (value: string) => void = () => {};
    let finishCover: (value: string) => void = () => {};
    vi.mocked(getLyrics).mockImplementationOnce(() => new Promise((resolve) => { finishLyrics = resolve; }));
    vi.mocked(resolvePic).mockImplementationOnce(() => new Promise((resolve) => { finishCover = resolve; }));
    const original = song('old', { url: 'https://example.com/old.mp3' });
    const { runtime, refs, commitCurrentSong } = createRuntimeDouble({ currentSong: original });
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    const signal = vi.mocked(getLyrics).mock.calls[0][3]?.signal;
    const next = song('new');
    refs.currentSong.current = next;
    view.rerender({ value: { ...runtime, currentSong: next } });
    expect(signal?.aborted).toBe(true);
    await act(async () => { finishLyrics('[00:01.00]旧歌词'); finishCover('https://example.com/old.jpg'); });
    expect(commitCurrentSong).not.toHaveBeenCalled();
    expect(refs.currentSong.current).toEqual(next);
  });

  it('原元素暂停再恢复保留录音请求，慢封面不会阻止歌词更新', async () => {
    const original = song('same', { url: 'https://example.com/audio.mp3' });
    const { runtime, refs } = createRuntimeDouble({ currentSong: original });
    const lyrics = deferred<string>();
    const cover = deferred<string>();
    vi.mocked(getLyrics).mockReturnValueOnce(lyrics.promise);
    vi.mocked(resolvePic).mockReturnValueOnce(cover.promise);
    const playing = beginAttempt(refs.attempt.current);
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: { ...runtime, isPlaying: true } } });
    pauseAttempt(refs.attempt.current);
    view.rerender({ value: runtime });
    expect(playing.aborted).toBe(true);
    expect(vi.mocked(getLyrics).mock.calls[0][3]?.signal?.aborted).toBe(false);
    beginAttempt(refs.attempt.current);
    view.rerender({ value: { ...runtime, isPlaying: true } });
    await act(async () => lyrics.resolve('[00:01]歌词先到'));
    expect(refs.currentSong.current?.lrc).toBe('[00:01]歌词先到');
    view.rerender({ value: { ...runtime, currentSong: refs.currentSong.current } });
    await act(async () => cover.resolve('https://example.com/slow.jpg'));
    expect(refs.currentSong.current?.pic).toContain('slow.jpg');
    expect(getLyrics).toHaveBeenCalledOnce();
    expect(resolvePic).toHaveBeenCalledOnce();
  });

  it('同曲切换到另一录音时取消旧结果，返回原版后不会显示迟到的替代版歌词', async () => {
    const original = song('same', { url: 'https://example.com/audio.mp3' });
    const { runtime, refs } = createRuntimeDouble({ currentSong: original });
    const late = deferred<string>();
    vi.mocked(getLyrics).mockReturnValueOnce(late.promise);
    refs.lyricBindings.current.set('netease:same', { source: 'qq', id: 'other' });
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    const oldSignal = vi.mocked(getLyrics).mock.calls[0][3]?.signal;
    refs.lyricBindings.current.set('netease:same', { source: 'netease', id: 'same' });
    vi.mocked(getLyrics).mockResolvedValue('[00:01.00]新歌词');
    view.rerender({ value: { ...runtime, currentSong: { ...original } } });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => late.resolve('[00:03]来自替代版'));
    await waitFor(() => expect(refs.currentSong.current?.lrc).toContain('新歌词'));
    expect(getLyrics).toHaveBeenCalledTimes(2);
  });

  it('替代版 A 切到 B 再回到原版 A 时，队列不污染原版的逐字歌词', async () => {
    const original = song('original', { pic: 'cover' });
    const { runtime, refs, queueWrites } = createRuntimeDouble({ currentSong: { ...original, url: 'a' }, queue: [original] });
    refs.lyricBindings.current.set('netease:original', { source: 'qq', id: 'alternate' });
    vi.mocked(getLyrics).mockResolvedValueOnce('[8000,1000]替代版(8000,1000)')
      .mockResolvedValueOnce('[00:01]另一首').mockResolvedValueOnce('[1000,1000]原版(1000,1000)');
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    await act(async () => {});
    expect(refs.currentSong.current?.lrc).toContain('替代版');
    refs.lyricBindings.current.clear();
    refs.currentSong.current = song('another', { url: 'b' });
    view.rerender({ value: { ...runtime, currentSong: refs.currentSong.current } });
    await act(async () => {});
    expect(refs.currentSong.current?.lrc).toContain('另一首');
    refs.currentSong.current = { ...refs.queue.current[0], url: 'original' };
    expect(refs.currentSong.current.lrc).toBeUndefined();
    view.rerender({ value: { ...runtime, currentSong: refs.currentSong.current } });
    await act(async () => {});
    expect(refs.currentSong.current?.lrc).toBe('[1000,1000]原版(1000,1000)');
    expect(queueWrites()).toBe(0);
    expect(vi.mocked(getLyrics).mock.calls.map(([id]) => id)).toEqual(['alternate', 'another', 'original']);
  });

  it('显示模式的强刷只作用于当前录音，封面和下一曲不强刷', async () => {
    const { runtime, refs } = createRuntimeDouble({ currentSong: song('one', { url: 'a' }) });
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    await act(async () => { window.dispatchEvent(new Event(LYRIC_DISPLAY_MODE_CHANGE_EVENT)); });
    expect(resolvePic).toHaveBeenCalledOnce();
    const next = song('two', { url: 'b' });
    refs.currentSong.current = next;
    view.rerender({ value: { ...runtime, currentSong: next } });
    await act(async () => {});
    expect(vi.mocked(getLyrics).mock.calls.map(([id, , , options]) => [id, !!options?.forceRefresh]))
      .toEqual([['one', false], ['one', true], ['two', false]]);
  });

  it('FE-4：媒体时长到达不触发重复拉取，时长仅用于过滤匹配；歌词与封面传递当前播放音质', async () => {
    const current = song('duration', { source: 'kuwo', url: 'https://audio.test/a.mp3', pic: '' });
    const { runtime, refs } = createRuntimeDouble({ currentSong: current });
    refs.activeQuality.current = 'flac';
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    await act(async () => {});
    expect(getLyrics).toHaveBeenCalledTimes(1);
    expect(getLyrics).toHaveBeenCalledWith(
      'duration',
      'kuwo',
      expect.anything(),
      expect.objectContaining({ quality: 'flac' }),
    );
    expect(resolvePic).toHaveBeenCalledWith(expect.objectContaining({ quality: 'flac' }));

    // 时长元数据到达或微调时，不中止也不重拉歌词与封面
    view.rerender({ value: { ...runtime, duration: 120 } });
    await act(async () => {});
    view.rerender({ value: { ...runtime, duration: 121.4 } });
    await act(async () => {});
    expect(getLyrics).toHaveBeenCalledTimes(1);
    expect(resolvePic).toHaveBeenCalledTimes(1);
    expect(resolveLyricFallback).toHaveBeenCalledOnce();
    expect(resolveLyricFallback).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 120, quality: 'flac', id: 'duration', platform: 'kuwo' }), '',
    );

    // 已知时长在首次挂载时仍用于越界检测与匹配透传
    vi.mocked(getLyrics).mockClear();
    const overrun = song('overrun', {
      source: 'kuwo', url: 'https://audio.test/b.mp3', pic: 'cover',
      durationSeconds: 120, lrc: '[1000,150000](1000,150000,0)异常整行',
    });
    const { runtime: rt2 } = createRuntimeDouble({ currentSong: overrun });
    renderHook(() => useLyricRefresh(rt2));
    await act(async () => {});
    expect(getLyrics).toHaveBeenCalledWith(
      'overrun', 'kuwo', expect.objectContaining({ durationSeconds: 120 }), expect.anything(),
    );
  });

  it('时长先于原生歌词抵达时，先展示原词，再仅补查一次逐字版', async () => {
    const current = song('late', { url: 'a', pic: 'cover' });
    const { runtime, refs } = createRuntimeDouble({ currentSong: current });
    const lyrics = deferred<string>();
    const fallback = deferred<string>();
    vi.mocked(getLyrics).mockReturnValueOnce(lyrics.promise);
    vi.mocked(resolveLyricFallback).mockReturnValueOnce(fallback.promise);
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    view.rerender({ value: { ...runtime, duration: 120 } });
    expect(resolveLyricFallback).not.toHaveBeenCalled();
    await act(async () => lyrics.resolve('[00:01]你好'));
    expect(refs.currentSong.current?.lrc).toBe('[00:01]你好');
    expect(resolveLyricFallback).toHaveBeenCalledWith(expect.objectContaining({ durationSeconds: 120 }), '[00:01]你好');
    await act(async () => fallback.resolve('[1000,1000]你(1000,500)好(1500,500)'));
    expect(refs.currentSong.current?.lrc).toContain('好(1500,500)');
    expect(getLyrics).toHaveBeenCalledOnce();
  });

  it('歌词、封面或延后补查失败不会清空现有歌词', async () => {
    const current = song('failed', { url: 'a', lrc: '[00:01]已有原词' });
    const { runtime, refs, commitCurrentSong } = createRuntimeDouble({ currentSong: current });
    vi.mocked(getLyrics).mockRejectedValueOnce(new Error('歌词不可用'));
    vi.mocked(resolvePic).mockRejectedValueOnce(new Error('封面不可用'));
    vi.mocked(resolveLyricFallback).mockRejectedValueOnce(new Error('补查失败'));
    const view = renderHook(({ value }) => useLyricRefresh(value), { initialProps: { value: runtime } });
    await act(async () => {});
    view.rerender({ value: { ...runtime, duration: 120 } });
    await act(async () => {});
    expect(resolveLyricFallback).toHaveBeenCalledWith(expect.objectContaining({ durationSeconds: 120 }), current.lrc);
    expect(commitCurrentSong).not.toHaveBeenCalled();
    expect(refs.currentSong.current?.lrc).toBe(current.lrc);
  });

  it('跨源没有解析ID仍可按真实姓名及录音时长兜底，空ID不查平台封面', async () => {
    const current = song('anonymous', { source: 'embeat', url: 'https://audio.test/a.mp3', durationSeconds: 120 });
    const { runtime, refs } = createRuntimeDouble({ currentSong: current });
    refs.lyricBindings.current.set('embeat:anonymous', { source: 'netease' });
    vi.mocked(getLyrics).mockResolvedValue('[00:01]姓名兜底');
    renderHook(() => useLyricRefresh(runtime)); await act(async () => {});
    expect(getLyrics).toHaveBeenCalledWith('', 'netease', expect.objectContaining({ name: current.name, artist: current.artist, durationSeconds: 120 }), expect.anything());
    expect(resolvePic).not.toHaveBeenCalled();
    expect(refs.currentSong.current?.lrc).toBe('[00:01]姓名兜底');
  });
});
