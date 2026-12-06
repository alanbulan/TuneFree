import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerProvider, usePlayerActions, usePlayerAnalyser, usePlayerNotice, usePlayerNowPlaying,
  usePlayerPlayMode, usePlayerProgress, usePlayerQueueState, usePlayerSettings } from '../PlayerContext';
import { useLibrary } from '../LibraryContext';
import { useDesktopPreferences } from '../DesktopPreferencesContext';
import { useTheme } from '../ThemeContext';
import { createPlaybackSessionId, evictParsedCacheForSong, isUnsupportedSourcePlayError, shouldFetchBetterLyrics, shouldUseLyricCandidate } from '../../player/playerUtils';
import type { ParsedSongCacheEntry } from '../../player/types';
import { mergeLyricTracks } from '../../utils/lyrics';

vi.mock('../../services/api', () => ({ parseSongFull: vi.fn().mockResolvedValue({ url: 'https://audio.test/song.mp3', lrc: '[00:01]歌词', pic: '' }), getLyrics: vi.fn().mockResolvedValue('[00:01]歌词') }));
vi.mock('../../services/offlineDownloads', () => ({ resolveOfflinePlayback: vi.fn().mockResolvedValue(null) }));
vi.mock('../../services/recommendation', () => ({ logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));
const instances: TestAudio[] = [];
class TestAudio extends EventTarget {
  src = ''; paused = true; currentTime = 0; duration = 100; playbackRate = 1; preload = ''; crossOrigin: string | null = null;
  play = vi.fn(async () => { this.paused = false; }); pause = vi.fn(() => { this.paused = true; });
  load = vi.fn(); removeAttribute = vi.fn(() => { this.src = ''; });
  constructor() { super(); instances.push(this); }
}
beforeEach(() => { localStorage.clear(); instances.length = 0; vi.stubGlobal('Audio', TestAudio); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe('播放器 Provider 完整链路', () => {
  it('歌词校准只作用于当前歌曲，切回和重启后恢复，复位后不再保留偏移', async () => {
    const first = { id: 'calibration', source: 'qq', name: '第一首', artist: '测试', album: '' };
    const second = { ...first, id: 'another', name: '第二首' };
    const renderPlayer = () => renderHook(() => ({ actions: usePlayerActions(), progress: usePlayerProgress() }), { wrapper: PlayerProvider });
    let view = renderPlayer();
    await act(() => view.result.current.actions.playSong(first));
    act(() => view.result.current.actions.setLyricOffsetSeconds(0.7));
    await act(() => view.result.current.actions.playSong(second));
    expect(view.result.current.progress.lyricOffsetSeconds).toBe(0);
    act(() => view.result.current.actions.setLyricOffsetSeconds(-1.2));
    await act(() => view.result.current.actions.playSong(first));
    expect(view.result.current.progress.lyricOffsetSeconds).toBe(0.7);
    view.unmount();
    view = renderPlayer();
    expect(view.result.current.progress.lyricOffsetSeconds).toBe(0.7);
    act(() => view.result.current.actions.setLyricOffsetSeconds(0));
    view.unmount();
    view = renderPlayer();
    expect(view.result.current.progress.lyricOffsetSeconds).toBe(0);
  });
  it('音频、解析、队列与上下文联动，普通进度刷新不改变低频状态引用', async () => {
    const view = renderHook(() => ({ actions: usePlayerActions(), now: usePlayerNowPlaying(), progress: usePlayerProgress(),
      queue: usePlayerQueueState(), mode: usePlayerPlayMode(), settings: usePlayerSettings(), analyser: usePlayerAnalyser(), notice: usePlayerNotice() }), { wrapper: PlayerProvider });
    expect(view.result.current.now.currentSong).toBeNull();
    expect(view.result.current.mode.playMode).toBe('sequence');
    await act(() => view.result.current.actions.playSong({ id: '1', source: 'qq', name: '歌', artist: '歌手', album: '' }));
    expect(view.result.current.now.isPlaying).toBe(true); expect(view.result.current.queue.queue).toHaveLength(1);
    const audio = instances[instances.length - 1]; act(() => audio.dispatchEvent(new Event('loadedmetadata')));
    const now = view.result.current.now; act(() => view.result.current.actions.seek(50)); expect(view.result.current.progress.currentTime).toBe(50); expect(view.result.current.now).toBe(now);
    act(() => view.result.current.actions.seek(94)); expect(view.result.current.now.isNearEnd).toBe(true);
    act(() => view.result.current.actions.pausePlayback()); expect(view.result.current.now.isPlaying).toBe(false);
    await act(() => view.result.current.actions.playSong(view.result.current.now.currentSong!)); expect(view.result.current.now.isPlaying).toBe(true);
    act(() => view.result.current.actions.setLyricOffsetSeconds(0.5)); expect(view.result.current.progress.lyricOffsetSeconds).toBe(0.5);
    expect(view.result.current.analyser.analyser).toBeNull(); expect(view.result.current.notice.playerNotice).toBeNull();
    view.unmount(); expect(audio.pause).toHaveBeenCalled();
  });
  it('仅订阅播放模式的组件在队列变化时不重渲染，切换播放模式时才更新', () => {
    let playModeRenders = 0;
    let queueRenders = 0;
    let capturedActions!: ReturnType<typeof usePlayerActions>;
    let latestMode = '';
    const PlayModeConsumer = () => {
      playModeRenders += 1;
      usePlayerNowPlaying();
      usePlayerSettings();
      capturedActions = usePlayerActions();
      latestMode = usePlayerPlayMode().playMode;
      return null;
    };
    const QueueConsumer = () => {
      queueRenders += 1;
      usePlayerQueueState();
      return null;
    };
    render(<PlayerProvider><PlayModeConsumer /><QueueConsumer /></PlayerProvider>);
    expect(playModeRenders).toBe(1);
    expect(queueRenders).toBe(1);

    act(() => {
      capturedActions.addToQueue({ id: '1', source: 'qq', name: '歌1', artist: '歌手', album: '' });
      capturedActions.addToQueue({ id: '2', source: 'qq', name: '歌2', artist: '歌手', album: '' });
    });
    expect(queueRenders).toBeGreaterThan(1);
    expect(playModeRenders).toBe(1);

    act(() => { capturedActions.clearQueue(); });
    expect(playModeRenders).toBe(1);

    act(() => { capturedActions.togglePlayMode(); });
    expect(playModeRenders).toBe(2);
    expect(latestMode).toBe('loop');
  });
  it('缺少各自 Provider 时直接报告错误', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const hook of [usePlayerActions, usePlayerNowPlaying, usePlayerProgress, usePlayerQueueState, usePlayerPlayMode, usePlayerSettings, usePlayerAnalyser, usePlayerNotice, useLibrary, useDesktopPreferences, useTheme]) {
      expect(() => renderHook(hook as () => unknown)).toThrow(/Provider/);
    }
  });
  it('缓存清理仅影响目标歌曲，歌词候选只采用更完整的版本', () => {
    const cache = new Map<string, ParsedSongCacheEntry>(['qq:1:flac', 'qq:1:320k', 'qq:2:320k'].map((key) => [key, { parsed: { url: key, lrc: '', pic: '' }, cachedAt: 1 } as unknown as ParsedSongCacheEntry]));
    evictParsedCacheForSong(cache, { id: '1', source: 'qq' }); expect([...cache.keys()]).toEqual(['qq:2:320k']);
    vi.stubGlobal('crypto', undefined); expect(createPlaybackSessionId()).toMatch(/^playback:\d+-/);
    expect(isUnsupportedSourcePlayError('string error')).toBe(false); expect(isUnsupportedSourcePlayError(new Error('source unavailable'))).toBe(true);
    const line = '[00:01]你好', karaoke = '[1000,1000](1000,500,0)你(1500,500,0)好';
    expect(shouldUseLyricCandidate(line, karaoke)).toBe(true);
    expect(shouldUseLyricCandidate(line, mergeLyricTracks({ main: line, translation: '[00:01]hello', source: 'qq' }))).toBe(true);
    expect(shouldFetchBetterLyrics({ source: 'qq' }, line)).toBe(true); expect(shouldFetchBetterLyrics({ source: 'unknown' }, line)).toBe(true);
  });
});
