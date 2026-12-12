import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePlayerController } from '../usePlayerController';
import { invalidatePlayback } from '../../services/sources/generation';
import type { PreparedPlaybackMedia } from '../../services/playbackMedia';
import { deferred, song } from './playerTestDoubles';

const source = vi.hoisted(() => ({ parseSongFull: vi.fn(), getLyrics: vi.fn() }));
const local = vi.hoisted(() => vi.fn());
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => source);
vi.mock('../../services/offlineDownloads', () => ({ resolveOfflinePlayback: local }));
vi.mock('../../services/playbackMedia', () => ({ isMacWebKit: () => false, preparePlaybackMedia: prepare }));
vi.mock('../../services/recommendation', () => ({ logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));

const starts: string[] = [];
const attached = new Set<HTMLAudioElement>();
const closed = vi.fn().mockResolvedValue(undefined);
const disposers: ReturnType<typeof vi.fn>[] = [];
const track = (id: string) => song(id, { pic: `https://fixture.test/${id}.jpg` });
const stream = (id: string) => ({ url: `https://fixture.test/${id}`, resolvedSource: 'netease', resolvedId: id, pic: '', lrc: '' });
class Media extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 180;
  paused = true;
  crossOrigin: string | null = null;
  play = async () => { starts.push(this.src); this.paused = false; };
  pause = () => { this.paused = true; };
  load = () => { this.currentTime = 0; };
  removeAttribute = () => { this.src = ''; };
}

const beforePlayback = () => {
  localStorage.clear();
  starts.length = 0;
  attached.clear();
  disposers.length = 0;
  closed.mockClear();
  vi.stubGlobal('Audio', Media);
  vi.stubGlobal('AudioContext', class {
    state = 'running';
    close = closed;
    createMediaElementSource = (audio: HTMLAudioElement) => {
      if (attached.has(audio)) throw new Error('Media element already attached');
      attached.add(audio);
      return { connect: vi.fn() };
    };
    createAnalyser = () => ({ connect: vi.fn() });
  });
  source.parseSongFull.mockReset().mockImplementation(async (id: string) => stream(id));
  source.getLyrics.mockReset().mockResolvedValue('[00:01]本次播放的歌词');
  local.mockReset().mockResolvedValue(null);
  prepare.mockReset().mockImplementation(async (url: string) => {
    const dispose = vi.fn();
    disposers.push(dispose);
    return { url: `blob:${url}`, dispose };
  });
};

beforeEach(beforePlayback);
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('播放请求与录音资源', () => {
  it('准备过程中账号切换会丢弃旧 blob，只启动新账号音频', async () => {
    const previous = deferred<PreparedPlaybackMedia>();
    const preparing = deferred<void>();
    prepare.mockImplementationOnce(() => { preparing.resolve(); return previous.promise; });
    source.parseSongFull.mockResolvedValueOnce(stream('old')).mockResolvedValueOnce(stream('new'));
    const view = renderHook(usePlayerController);
    const dispose = vi.fn();
    await act(async () => {
      const playback = view.result.current.actionsValue.playSong(track('a'));
      await preparing.promise;
      invalidatePlayback();
      previous.resolve({ url: 'blob:old', dispose });
      await playback;
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(starts).toEqual(['blob:https://fixture.test/new']);
    expect(source.parseSongFull).toHaveBeenCalledTimes(2);
  });

  it('切换音质时解析落空，回到低档仍从原进度继续播放', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = renderHook(usePlayerController);
    await act(() => view.result.current.actionsValue.playSong(track('a')));
    act(() => view.result.current.actionsValue.seek(42));
    source.parseSongFull.mockResolvedValueOnce(null).mockResolvedValueOnce(stream('fallback'));
    await act(async () => view.result.current.actionsValue.setAudioQuality('flac'));
    expect(starts).toEqual(['blob:https://fixture.test/a', 'blob:https://fixture.test/fallback']);
    expect(view.result.current.progressValue.getPlaybackClock?.().currentTime).toBe(42);
    expect(view.result.current.settingsValue.audioQuality).toBe('flac');
  });

  it('准备中暂停后不会因切换账号或迟到的 blob 重新解析或起播', async () => {
    const previous = deferred<PreparedPlaybackMedia>();
    const preparing = deferred<AbortSignal>();
    prepare.mockImplementationOnce((_url, _quality, signal) => { preparing.resolve(signal); return previous.promise; });
    const view = renderHook(usePlayerController);
    const dispose = vi.fn();
    await act(async () => {
      const playback = view.result.current.actionsValue.playSong(track('a'));
      const signal = await preparing.promise;
      view.result.current.actionsValue.togglePlay();
      expect(signal.aborted).toBe(true);
      invalidatePlayback();
      previous.resolve({ url: 'blob:old', dispose });
      await playback;
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(starts).toEqual([]);
    expect(source.parseSongFull).toHaveBeenCalledOnce();
    expect(view.result.current.nowPlayingValue).toMatchObject({ isPlaying: false, isLoading: false });
  });

  it('恢复等待期间退出账号，也不会重新启动旧元素', async () => {
    const view = renderHook(usePlayerController);
    await act(() => view.result.current.actionsValue.playSong(track('a')));
    act(() => view.result.current.actionsValue.pausePlayback());
    source.parseSongFull.mockResolvedValueOnce(stream('new'));
    await act(async () => {
      const resuming = view.result.current.actionsValue.resumePlayback();
      invalidatePlayback();
      await resuming;
    });
    expect(starts).toEqual(['blob:https://fixture.test/a', 'blob:https://fixture.test/new']);
    expect(disposers[0]).toHaveBeenCalledOnce();
  });

  it('离线文件损坏后排除路径，改播第二份本地文件，不下载、不改偏好', async () => {
    const view = renderHook(usePlayerController);
    const offline = (id: string) => ({ url: `asset:///${id}`, filepath: `/${id}`, quality: '128k', pic: '', lrc: '' });
    local.mockResolvedValueOnce(offline('bad')).mockResolvedValueOnce(offline('valid'));
    prepare.mockRejectedValueOnce(new Error('read failed'));
    await act(() => view.result.current.actionsValue.playSong(track('a')));
    expect(local).toHaveBeenCalledTimes(2);
    expect(local).toHaveBeenLastCalledWith(track('a'), '320k', ['/bad']);
    expect(source.parseSongFull).not.toHaveBeenCalled();
    expect(starts).toEqual(['blob:asset:///valid']);
    expect(view.result.current.nowPlayingValue.playbackOrigin).toMatchObject({ kind: 'offline', quality: '128k' });
    expect(view.result.current.settingsValue.audioQuality).toBe('320k');
  });

  it('准备失败时排除上游签名，不用转换后的回环地址', async () => {
    const view = renderHook(usePlayerController);
    const upstream = 'https://cdn.music.126.net/song?signature=1%2B2';
    source.parseSongFull.mockResolvedValueOnce({ ...stream('a'), url: upstream });
    prepare.mockRejectedValueOnce(new Error('broken container'));
    await act(() => view.result.current.actionsValue.playSong(track('a')));
    expect(prepare.mock.calls[0][0]).toContain(encodeURIComponent(upstream));
    expect(source.parseSongFull.mock.calls[1][4]).toMatchObject({ forceRefresh: true, rejectedUrls: [upstream] });
    expect(starts).toEqual(['blob:https://fixture.test/a']);
  });

  it('五千首队列只在结构变化时落盘，跨源歌词和临时地址都不写回', async () => {
    const queue = Array.from({ length: 5000 }, (_, index) => track(`${index}`));
    localStorage.setItem('tunefree_queue', JSON.stringify(queue));
    const writes = vi.spyOn(localStorage, 'setItem');
    const view = renderHook(usePlayerController);
    source.parseSongFull.mockResolvedValueOnce({ ...stream('alt'), resolvedSource: 'qq' });
    await act(() => view.result.current.actionsValue.playSong(queue[0]));
    expect(view.result.current.nowPlayingValue.currentSong?.lrc).toContain('本次播放的歌词');
    expect(view.result.current.nowPlayingValue.recordingKey).toContain('qq');
    expect(view.result.current.queueStateValue.queue[0]).toEqual(queue[0]);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const queueWrites = () => writes.mock.calls.filter(([key]) => key === 'tunefree_queue');
    expect(queueWrites()).toHaveLength(0);
    act(() => {
      view.result.current.actionsValue.clearQueue();
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(queueWrites()).toHaveLength(1);
    expect(JSON.parse(queueWrites()[0][1])).toEqual([queue[0]]);
    expect(view.result.current.queueStateValue.queue).toEqual([queue[0]]);
    expect(view.result.current.nowPlayingValue.isPlaying).toBe(true);
  });

  it('删除下一首立即中止错位预加载，重排后只保留正确的请求', async () => {
    const view = renderHook(usePlayerController);
    const preloads: [string, AbortSignal][] = [];
    source.parseSongFull.mockImplementation((id, _source, _quality, _song, options) => {
      if (!options.isPreload) return Promise.resolve(stream(id));
      preloads.push([id, options.signal]);
      return new Promise(() => {});
    });
    await act(() => view.result.current.actionsValue.playQueue(['a', 'b', 'c', 'd'].map(track)));
    await act(async () => view.result.current.actionsValue.removeFromQueue('b'));
    await act(async () => view.result.current.actionsValue.reorderQueue(2, 1));
    expect(preloads.map(([id, signal]) => [id, signal.aborted])).toEqual([['b', true], ['c', true], ['d', false]]);
    act(() => view.result.current.actionsValue.clearQueue());
    expect(preloads[2][1].aborted).toBe(true);
    expect(starts).toHaveLength(1);
  });

  it('连续换歌、删除末曲和重新播放都能释放先前的临时媒体和分析图', async () => {
    const view = renderHook(usePlayerController);
    for (let index = 0; index < 20; index++) {
      await act(() => view.result.current.actionsValue.playSong(track(`${index}`)));
    }
    act(() => view.result.current.actionsValue.clearQueue());
    act(() => view.result.current.actionsValue.removeFromQueue('19'));
    expect(starts).toHaveLength(20);
    expect(attached.size).toBe(20);
    expect(closed).toHaveBeenCalledTimes(20);
    expect(disposers).toHaveLength(20);
    for (const dispose of disposers) expect(dispose).toHaveBeenCalledOnce();
    for (const media of attached) expect(media).toMatchObject({ src: '', paused: true });
    expect(view.result.current.analyserValue.analyser).toBeNull();
    await act(() => view.result.current.actionsValue.playSong(track('19')));
    expect(view.result.current.nowPlayingValue.isPlaying).toBe(true);
    expect(view.result.current.analyserValue.analyser).not.toBeNull();
    view.unmount();
    expect(closed).toHaveBeenCalledTimes(21);
  });
});
