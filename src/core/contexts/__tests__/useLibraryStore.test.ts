// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLibraryStore } from '../useLibraryStore';
import { FAVORITES_KEY, PLAYLISTS_KEY, type LibraryActions } from '../libraryData';
import { LIBRARY_KEY } from '../libraryStorage';
import { logRecommendationEvent } from '../../services/recommendation';

vi.mock('../../services/recommendation', () => ({ logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));
const song = { id: 1, source: 'netease', name: '歌曲', artist: '歌手', album: '' };
const playlist = { id: 'p1', name: '歌单', createTime: 1, songs: [song] };

function preview(actions: LibraryActions, value: unknown) {
  const parsed = actions.parseImportData(JSON.stringify(value));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.data;
}

beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('拖拽排序', () => {
  const three = [
    { id: 1, source: 'netease', name: '甲', artist: '', album: '' },
    { id: 2, source: 'netease', name: '乙', artist: '', album: '' },
    { id: 3, source: 'netease', name: '丙', artist: '', album: '' },
  ];

  const seeded = () => {
    const hook = renderHook(useLibraryStore);
    act(() => {
      const actions = hook.result.current.actionsValue;
      actions.applyImportData(preview(actions, { favorites: three, playlists: [{ ...playlist, songs: three }] }));
    });
    return hook;
  };

  it('收藏与歌单都能把歌曲移到指定位置，并落盘', () => {
    const { result } = seeded();

    act(() => { expect(result.current.actionsValue.reorderPlaylistSongs('favorites', 0, 2)).toBe(true); });
    expect(result.current.dataValue.favorites.map((item) => item.id)).toEqual([2, 3, 1]);

    act(() => { expect(result.current.actionsValue.reorderPlaylistSongs('p1', 2, 0)).toBe(true); });
    // dataValue.playlists 的首项是虚拟的「我喜欢」，导入的歌单排在它后面
    expect(result.current.dataValue.playlists[1].songs.map((item) => item.id)).toEqual([3, 1, 2]);
    // 顺序直接写进曲库，刷新后仍是新顺序
    expect(JSON.parse(localStorage.getItem(LIBRARY_KEY)!).favorites.map((item: { id: number }) => item.id))
      .toEqual([2, 3, 1]);
  });

  it('原地不动、越界与未知歌单都不写盘', () => {
    const { result } = seeded();
    const before = localStorage.getItem(LIBRARY_KEY);

    act(() => {
      expect(result.current.actionsValue.reorderPlaylistSongs('favorites', 1, 1)).toBe(false);
      expect(result.current.actionsValue.reorderPlaylistSongs('favorites', -1, 1)).toBe(false);
      expect(result.current.actionsValue.reorderPlaylistSongs('favorites', 0, 3)).toBe(false);
      expect(result.current.actionsValue.reorderPlaylistSongs('favorites', 5, 0)).toBe(false);
      expect(result.current.actionsValue.reorderPlaylistSongs('不存在', 0, 1)).toBe(false);
    });

    expect(localStorage.getItem(LIBRARY_KEY)).toBe(before);
    expect(result.current.dataValue.favorites.map((item) => item.id)).toEqual([1, 2, 3]);
  });

  it('落盘失败时保持原顺序', () => {
    const { result } = seeded();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = localStorage;
    vi.stubGlobal('localStorage', {
      getItem: storage.getItem.bind(storage),
      setItem: () => { throw new DOMException('已满', 'QuotaExceededError'); },
      removeItem: storage.removeItem.bind(storage),
    });

    act(() => { expect(result.current.actionsValue.reorderPlaylistSongs('favorites', 0, 2)).toBe(false); });
    expect(result.current.dataValue.favorites.map((item) => item.id)).toEqual([1, 2, 3]);
  });
});

describe('曲库原子保存', () => {
  it('缺少 randomUUID 的安卓 WebView 可以创建并保存不同的歌单', () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const { result } = renderHook(useLibraryStore);
    act(() => {
      expect(result.current.actionsValue.createPlaylist('清晨')).toBe(true);
      expect(result.current.actionsValue.createPlaylist('傍晚')).toBe(true);
    });
    const ids = result.current.dataValue.playlists.slice(1).map(item => item.id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{32}$/);
  });

  it('歌单和虚拟收藏支持添加、去重、移除及预览后导入', () => {
    const { result } = renderHook(useLibraryStore);
    act(() => { result.current.actionsValue.createPlaylist('夜晚'); });
    const id = result.current.dataValue.playlists[1].id;
    act(() => {
      expect(result.current.actionsValue.addToPlaylist(id, song)).toBe(true);
      expect(result.current.actionsValue.addToPlaylist(id, song)).toBe(true);
      expect(result.current.actionsValue.addToPlaylist('favorites', song)).toBe(true);
    });
    expect(result.current.dataValue.playlists[1].songs).toEqual([song]);
    expect(result.current.dataValue.favorites).toEqual([song]);
    expect(logRecommendationEvent).toHaveBeenCalledTimes(2);
    act(() => { expect(result.current.actionsValue.removeFromPlaylist('favorites', song.id, song.source)).toBe(true); });
    expect(result.current.dataValue.favorites).toEqual([]);
    const before = localStorage.getItem(LIBRARY_KEY);
    const actions = result.current.actionsValue;
    const parsed = preview(actions, { favorites: [song], playlists: [] });
    expect(actions.applyImportData({ ...parsed }).ok).toBe(false);
    expect(actions.parseImportData('{}').ok).toBe(false);
    expect(localStorage.getItem(LIBRARY_KEY)).toBe(before);
    act(() => { expect(actions.applyImportData(parsed).ok).toBe(true); });
    expect(result.current.dataValue.favorites).toEqual([song]);
    expect(result.current.dataValue.playlists).toHaveLength(1);
  });

  it('读取旧曲库，连续操作不丢失数据，成功后迁移为单份快照', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([song]));
    localStorage.setItem(PLAYLISTS_KEY, '[]');
    const { result } = renderHook(useLibraryStore);
    act(() => {
      expect(result.current.actionsValue.createPlaylist('一', [song])).toBe(true);
      expect(result.current.actionsValue.createPlaylist('二')).toBe(true);
    });
    const saved = JSON.parse(localStorage.getItem(LIBRARY_KEY)!);
    expect(saved.favorites).toHaveLength(1);
    expect(saved.playlists).toHaveLength(2);
    expect(saved.playlists[0].id).not.toBe(saved.playlists[1].id);
    expect(localStorage.getItem(FAVORITES_KEY)).toBeNull();
  });

  it('配额不足时收藏和导入均失败，界面及持久数据都保持原样', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([song]));
    const original = localStorage;
    vi.stubGlobal('localStorage', {
      getItem: original.getItem.bind(original), removeItem: original.removeItem.bind(original),
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(useLibraryStore);
    act(() => {
      expect(result.current.actionsValue.toggleFavorite(song)).toBe(false);
      const parsed = result.current.actionsValue.parseImportData('{"favorites":[],"playlists":[]}');
      if (!parsed.ok) throw new Error(parsed.error);
      expect(result.current.actionsValue.applyImportData(parsed.data).ok).toBe(false);
    });
    expect(result.current.dataValue.favorites).toEqual([song]);
    expect(original.getItem(FAVORITES_KEY)).toBe(JSON.stringify([song]));
    expect(original.getItem(LIBRARY_KEY)).toBeNull();
    expect(logRecommendationEvent).not.toHaveBeenCalled();
    expect(result.current.dataValue.change).toEqual({ version: 0, baseVersion: 0 });
    expect(result.current.dataValue.saveError).toBeTruthy();
  });

  it('导入及撤销都落盘，并剔除大段歌词', () => {
    const { result } = renderHook(useLibraryStore);
    act(() => {
      const actions = result.current.actionsValue;
      const parsed = preview(actions, { favorites: [{ ...song, lrc: '歌词' }], playlists: [] });
      const imported = actions.applyImportData(parsed);
      expect(imported.ok).toBe(true);
      expect(localStorage.getItem(LIBRARY_KEY)).not.toContain('歌词');
      if (imported.ok) expect(imported.undo()).toBe(true);
    });
    expect(JSON.parse(localStorage.getItem(LIBRARY_KEY)!).favorites).toEqual([]);
  });
});

describe('推荐同步只读已提交的曲库变化', () => {
  it('收藏增删、连续操作与新建歌单使用已提交版本，空歌单和排序不增加版本', () => {
    const { result } = renderHook(useLibraryStore);
    const actions = result.current.actionsValue;
    const membership = { containerType: 'favorite', containerId: 'favorites', trackKey: 'netease:1' };
    act(() => { actions.toggleFavorite(song); });
    expect(result.current.dataValue.change).toEqual({ version: 1, baseVersion: 0,
      delta: { upsertSongs: [song], addedMemberships: [membership], removedMemberships: [] } });
    act(() => { actions.toggleFavorite(song); });
    expect(result.current.dataValue.change).toEqual({ version: 2, baseVersion: 1,
      delta: { upsertSongs: [], addedMemberships: [], removedMemberships: [membership] } });
    const other = { ...song, id: 'duplicate:%', source: 'qq' };
    act(() => {
      actions.addToPlaylist('favorites', song);
      actions.createPlaylist('测试', [song, song, other]);
    });
    const id = result.current.dataValue.playlists[1].id;
    const added = ['netease:1', 'qq:duplicate%3A%25'].map(trackKey => ({ containerType: 'playlist', containerId: id, trackKey }));
    const change = result.current.dataValue.change;
    expect(change).toEqual({ version: 4, baseVersion: 3,
      delta: { upsertSongs: [song, other], addedMemberships: added, removedMemberships: [] } });
    act(() => {
      actions.addToPlaylist(id, song);
      actions.renamePlaylist(id, '重命名');
      actions.reorderPlaylistSongs(id, 0, 1);
      actions.createPlaylist('空歌单');
    });
    expect(result.current.dataValue.change).toBe(change);
    act(() => { actions.deletePlaylist(result.current.dataValue.playlists[1].id); });
    expect(result.current.dataValue.change).toBe(change);
    act(() => { actions.deletePlaylist(id); });
    expect(result.current.dataValue.change).toEqual({ version: 5, baseVersion: 4,
      delta: { upsertSongs: [], addedMemberships: [], removedMemberships: [added[1], added[0]] } });
    expect(result.current.dataValue.favorites).toEqual([song]);
  });

  it('跨来源移除、覆盖元数据、撤销和重启不会丢失或复用过期增量', () => {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify({ favorites: [song], playlists: [playlist] }));
    const { result } = renderHook(useLibraryStore);
    const actions = result.current.actionsValue;
    const other = { ...song, source: 'qq' };
    const membership = { containerType: 'playlist', containerId: playlist.id, trackKey: 'qq:1' };
    act(() => { actions.addToPlaylist(playlist.id, other); });
    expect(result.current.dataValue.change.delta).toEqual({
      upsertSongs: [other], addedMemberships: [membership], removedMemberships: [],
    });
    act(() => { actions.removeFromPlaylist(playlist.id, 1); });
    expect(result.current.dataValue.change.delta).toEqual({
      upsertSongs: [], addedMemberships: [], removedMemberships: [{ ...membership, trackKey: 'netease:1' }, membership],
    });
    const updated = { ...song, name: '修订' };
    const parsed = preview(actions, { favorites: [updated], playlists: [] });
    let undo!: () => boolean;
    act(() => {
      const applied = actions.applyImportData(parsed);
      if (!applied.ok) throw new Error(applied.error);
      undo = applied.undo;
    });
    expect(result.current.dataValue.favorites).toEqual([updated]);
    expect(result.current.dataValue.change).toEqual({ version: 3, baseVersion: 2 });
    act(() => { expect(undo()).toBe(true); });
    expect(result.current.dataValue.change).toEqual({ version: 4, baseVersion: 3 });
    const restored = renderHook(useLibraryStore);
    expect(restored.result.current.dataValue.favorites).toEqual([song]);
    expect(restored.result.current.dataValue.change).toEqual({ version: 0, baseVersion: 0 });
  });
});

describe('外部备份与启动恢复', () => {
  it.each([
    [null, 'TuneFree'], [{ playlists: [] }, '缺少'], [{ favorites: [] }, '缺少'],
    [{ favorites: null, playlists: [] }, '收藏'], [{ favorites: [], playlists: {} }, '歌单'],
    [{ favorites: [song, 0], playlists: [] }, '收藏第 2 首'],
    [{ favorites: [song, { ...song, id: '1' }], playlists: [] }, '重复'],
    [{ favorites: [{ ...song, source: ' ' }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, id: '' }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, id: 1.5 }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, artist: 7 }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, durationSeconds: -1 }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, types: [true] }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, pic: 42 }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [{ ...song, qualityHashes: { flac: { hash: true } } }], playlists: [] }, '收藏第 1 首'],
    [{ favorites: [], playlists: [null] }, '第 1 个歌单'],
    [{ favorites: [], playlists: [{ ...playlist, id: 'favorites' }] }, '保留'],
    [{ favorites: [], playlists: [playlist, playlist] }, '重复'],
    [{ favorites: [], playlists: [{ ...playlist, songs: [song, {}] }] }, '第 1 个歌单第 2 首'],
    [{ favorites: [], playlists: [{ ...playlist, songs: [song, song] }] }, '重复'],
  ] as const)('拒绝损坏的备份 %j 并说明错误位置', (backup, expected) => {
    const before = JSON.stringify({ favorites: [song], playlists: [playlist] });
    localStorage.setItem(LIBRARY_KEY, before);
    const { result } = renderHook(useLibraryStore);
    expect(result.current.actionsValue.parseImportData(JSON.stringify(backup)))
      .toEqual({ ok: false, error: expect.stringContaining(expected) });
    expect(localStorage.getItem(LIBRARY_KEY)).toBe(before);
    expect(result.current.dataValue.favorites).toEqual([song]);
  });

  it('旧库中的有效行仍会恢复，启动不覆盖旧数据', () => {
    const legacy = { id: 'old', name: '旧歌单', songs: [{ id: 7, source: 'qq', types: null, pic: true }] };
    const before = JSON.stringify({ favorites: [song, null, song, {}], playlists: [null, playlist, playlist, {}, legacy] });
    localStorage.setItem(LIBRARY_KEY, before);
    const { result } = renderHook(useLibraryStore);
    expect(result.current.dataValue.favorites).toEqual([song]);
    expect(result.current.dataValue.playlists.slice(1)).toEqual([playlist, {
      ...legacy, createTime: expect.any(Number),
      songs: [{ id: 7, source: 'qq', name: '未知歌曲', artist: '未知歌手', album: '未知专辑' }],
    }]);
    expect(localStorage.getItem(LIBRARY_KEY)).toBe(before);
  });

  it.each(['{broken', 'null', '{"favorites":[],"playlists":null}'])('损坏的快照 %s 先备份再回退到旧收藏', raw => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(LIBRARY_KEY, raw);
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([song]));
    const { result } = renderHook(useLibraryStore);
    expect(result.current.dataValue.favorites).toEqual([song]);
    const key = Object.keys(localStorage).find(item => item.startsWith(`${LIBRARY_KEY}_corrupt_`));
    expect(localStorage.getItem(key!)).toBe(raw);
    expect(localStorage.getItem(LIBRARY_KEY)).toBeNull();
  });

  it('过期预览不能覆盖后续编辑，过期撤销也不会改写曲库', () => {
    const { result } = renderHook(useLibraryStore);
    const actions = result.current.actionsValue;
    const empty = { favorites: [], playlists: [] };
    const stale = preview(actions, empty);
    expect(Object.isFrozen(stale)).toBe(true);
    act(() => { actions.createPlaylist('后续编辑'); });
    const edited = localStorage.getItem(LIBRARY_KEY);
    expect(actions.applyImportData(stale)).toEqual({ ok: false, error: expect.stringContaining('重新') });
    expect(localStorage.getItem(LIBRARY_KEY)).toBe(edited);
    act(() => {
      const imported = actions.applyImportData(preview(actions, empty));
      if (!imported.ok) throw new Error(imported.error);
      expect(JSON.parse(localStorage.getItem(LIBRARY_KEY)!).playlists).toEqual([]);
      actions.toggleFavorite(song);
      expect(imported.undo()).toBe(false);
    });
    expect(result.current.dataValue.favorites).toEqual([song]);
    expect(result.current.dataValue.saveError?.message).toContain('撤销');
  });

  it('合并只对不同备份之间的相同歌曲去重，允许不同来源共用 ID', () => {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify({ favorites: [song], playlists: [playlist] }));
    const { result } = renderHook(useLibraryStore);
    const actions = result.current.actionsValue;
    const songs = [song, { ...song, source: 'qq', durationSeconds: 62, pic: 'https://example.invalid/cover.jpg',
      types: ['flac'], qualityHashes: { flac: { hash: 'a', size: 8 } } }];
    const parsed = preview(actions, { version: 4, favorites: songs, playlists: [{ ...playlist, songs }] });
    expect(parsed).toEqual({ version: 4, favoriteCount: 2, playlistCount: 1, playlistSongCount: 2 });
    act(() => { expect(actions.applyImportData(parsed, 'merge').ok).toBe(true); });
    const restored = renderHook(useLibraryStore);
    expect(restored.result.current.dataValue.favorites).toEqual(songs);
    expect(restored.result.current.dataValue.playlists[1].songs).toEqual(songs);
  });
});
