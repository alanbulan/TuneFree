import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportLibraryData, getStoredJson, getStoredValue, normalizeSongArray, parseLibraryImport, removeStoredValue } from '../libraryData';
import { LIBRARY_KEY, LIBRARY_SAVE_ERROR, loadLibrary } from '../libraryStorage';
import { loadStoredCurrentSong, persistCurrentSong } from '../playerPersistence';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('存储边界失败', () => {
  it('权限拒绝时读取采用默认值，删除失败不会抛出', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new DOMException('访问被拒绝', 'SecurityError');
    vi.stubGlobal('localStorage', { getItem: () => { throw error; }, removeItem: () => { throw error; } });
    expect(getStoredValue('text', '默认')).toBe('默认');
    expect(getStoredJson('songs', [], normalizeSongArray)).toEqual([]);
    expect(loadStoredCurrentSong()).toBeNull();
    expect(() => removeStoredValue('text')).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('损坏数据无法备份时保留原始数据，返回可用的默认值', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem('songs', '{}');
    const storage = localStorage;
    vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage),
      setItem: () => { throw new DOMException('已满', 'QuotaExceededError'); } });
    expect(getStoredJson('songs', [], normalizeSongArray)).toEqual([]);
    expect(storage.getItem('songs')).toBe('{}');
  });

  it('序列化失败不覆盖已有曲库和播放记录', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = '{"favorites":[],"playlists":[]}';
    localStorage.setItem(LIBRARY_KEY, before);
    const library = loadLibrary();
    const song = { id: '1', source: 'qq', name: '歌', artist: '', album: '' };
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementationOnce(() => { throw new TypeError('循环引用'); });
    expect(library.save({ favorites: [song], playlists: [] })).toBe(LIBRARY_SAVE_ERROR);
    expect(localStorage.getItem(LIBRARY_KEY)).toBe(before);
    stringify.mockImplementationOnce(() => { throw new TypeError('循环引用'); });
    expect(() => persistCurrentSong(song)).not.toThrow();
    expect(localStorage.getItem('tunefree_current_song')).toBeNull();
    expect(parseLibraryImport('{"version":4}')).toEqual({ ok: false, error: '导入文件缺少收藏或歌单数据' });
  });

  it('导出曲库时延迟释放对象 URL，点击异常时立即释放', () => {
    vi.useFakeTimers();
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export-1');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const result = exportLibraryData([], []);
    expect(result.ok).toBe(true);
    expect(click).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();

    vi.advanceTimersByTime(999);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revoke).toHaveBeenCalledWith('blob:export-1');

    create.mockReturnValueOnce('blob:export-2');
    click.mockImplementationOnce(() => { throw new Error('click blocked'); });
    expect(exportLibraryData([], [])).toEqual({ ok: false, error: '导出失败，请稍后再试' });
    expect(revoke).toHaveBeenCalledWith('blob:export-2');
  });
});
