import { deflateSync } from 'node:zlib';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLibraryStore } from '../useLibraryStore';
import { parseLibraryImport } from '../libraryData';
import { getLibraryStorageBytes, LIBRARY_KEY, OVERFLOW_KEY } from '../libraryStorage';

vi.mock('../../services/recommendation', () => ({ logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));

const song = { id: 'a', name: '旧收藏', artist: '歌手', album: '', source: 'qq' };
const original = JSON.stringify({ version: 1, favorites: [song], playlists: [] });
const imported = { ...song, id: 'b', name: '新歌曲', durationSeconds: 62, pic: 'https://example.invalid/a.jpg' };
const playlist = { id: 'p1', name: '新歌单', createTime: 1, songs: [song, imported] };

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LIBRARY_KEY, original);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

function storageWithQuota() {
  const store = localStorage;
  const write = vi.fn((key: string, value: string) => {
    if (key === LIBRARY_KEY) throw new DOMException('已满', 'QuotaExceededError');
    store.setItem(key, value);
  });
  vi.stubGlobal('localStorage', {
    getItem: store.getItem.bind(store), setItem: write, removeItem: store.removeItem.bind(store),
  });
  return { store, write };
}

it('单次压缩提交后可重开、编辑、导出和撤销，不覆盖旧版曲库', async () => {
  const { store, write } = storageWithQuota();
  const { result } = renderHook(useLibraryStore);
  const actions = result.current.actionsValue;
  const parsed = actions.parseImportData(JSON.stringify({ favorites: [], playlists: [playlist] }));
  if (!parsed.ok) throw new Error(parsed.error);
  let undo!: () => boolean;
  act(() => {
    const applied = actions.applyImportData(parsed.data);
    if (!applied.ok) throw new Error(applied.error);
    undo = applied.undo;
  });
  expect(write.mock.calls.map(([key]) => key)).toEqual([LIBRARY_KEY, OVERFLOW_KEY]);
  expect(store.getItem(LIBRARY_KEY)).toBe(original);
  expect(getLibraryStorageBytes()).toBe(new TextEncoder().encode(original + store.getItem(OVERFLOW_KEY)).length);
  const reopened = renderHook(useLibraryStore);
  expect(reopened.result.current.dataValue.playlists[1]).toEqual(playlist);
  expect(reopened.result.current.dataValue.favorites).toEqual([]);
  act(() => { expect(undo()).toBe(true); });
  expect(renderHook(useLibraryStore).result.current.dataValue.favorites).toEqual([song]);
  expect(store.getItem(LIBRARY_KEY)).toBe(original);
  act(() => { expect(reopened.result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(reopened.result.current.dataValue.saveError?.message).toContain('更改');
  const active = renderHook(useLibraryStore);
  write.mockClear();
  act(() => { expect(active.result.current.actionsValue.toggleFavorite(imported)).toBe(true); });
  expect(write.mock.calls.map(([key]) => key)).toEqual([OVERFLOW_KEY]);
  const exported = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  expect(active.result.current.actionsValue.exportData().ok).toBe(true);
  expect(exported).toHaveBeenCalledOnce();
  const exportedFile = exported.mock.calls[0][0] as Blob;
  expect(parseLibraryImport(await exportedFile.text())).toMatchObject({
    ok: true, version: 4, data: { favorites: [imported, song], playlists: [] },
  });
  expect(renderHook(useLibraryStore).result.current.dataValue.favorites).toEqual([imported, song]);
});

it('压缩后写入仍然失败时保留前值，不推进推荐版本', () => {
  const { store, write } = storageWithQuota();
  const { result } = renderHook(useLibraryStore);
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(true); });
  const before = store.getItem(OVERFLOW_KEY);
  const change = result.current.dataValue.change;
  write.mockImplementationOnce(() => { throw new DOMException('已满', 'QuotaExceededError'); });
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(store.getItem(OVERFLOW_KEY)).toBe(before);
  expect(store.getItem(LIBRARY_KEY)).toBe(original);
  expect(result.current.dataValue.change).toBe(change);
  expect(result.current.dataValue.favorites).toEqual([imported, song]);
});

it('旧版另有修改时保留两份快照，以只读方式打开压缩曲库', () => {
  const { store } = storageWithQuota();
  const current = renderHook(useLibraryStore).result;
  act(() => { expect(current.current.actionsValue.toggleFavorite(imported)).toBe(true); });
  const before = store.getItem(OVERFLOW_KEY);
  const changed = original.replace('旧收藏', '新收藏');
  store.setItem(LIBRARY_KEY, changed);
  act(() => { expect(current.current.actionsValue.toggleFavorite(song)).toBe(false); });
  const { result } = renderHook(useLibraryStore);
  expect(result.current.dataValue.saveError?.message).toContain('旧版');
  expect(result.current.dataValue.syncBlocked).toBe(true);
  expect(result.current.dataValue.favorites).toEqual([imported, song]);
  act(() => { expect(result.current.actionsValue.toggleFavorite(song)).toBe(false); });
  expect(store.getItem(OVERFLOW_KEY)).toBe(before);
  expect(store.getItem(LIBRARY_KEY)).toBe(changed);
});

it.each(['{', '{}', '{"version":3}', '', 'broken-block', 'bad-base64', 'bad-list', 'oversize'])(
  '损坏的压缩快照 %s 不静默切回旧版、不导出空库、不允许覆盖', kind => {
    const { store } = storageWithQuota();
    const first = renderHook(useLibraryStore).result;
    act(() => { expect(first.current.actionsValue.toggleFavorite(imported)).toBe(true); });
    const stored = JSON.parse(store.getItem(OVERFLOW_KEY)!);
    let raw = kind;
    if (kind === 'broken-block') raw = JSON.stringify({ ...stored, favorites: btoa('bad') });
    if (kind === 'bad-base64') raw = JSON.stringify({ ...stored, favorites: false });
    if (kind === 'bad-list') raw = JSON.stringify({ ...stored, playlists: [playlist] });
    if (kind === 'oversize') {
      const oversizedList = '[]'.padEnd(32 * 1024 * 1024 + 1, ' ');
      const favorites = deflateSync(oversizedList, { level: 1 }).toString('base64');
      raw = JSON.stringify({ ...stored, favorites });
    }
    store.setItem(OVERFLOW_KEY, raw);
    const { result } = renderHook(useLibraryStore);
    expect(result.current.dataValue.saveError?.message).toContain('读取');
    expect(result.current.dataValue.syncBlocked).toBe(true);
    expect(result.current.dataValue.favorites).toEqual([]);
    expect(result.current.actionsValue.exportData().ok).toBe(false);
    act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
    expect(store.getItem(LIBRARY_KEY)).toBe(original);
    expect(store.getItem(OVERFLOW_KEY)).toBe(raw);
  },
);

it('存储访问被拒绝不尝试创建压缩副本', () => {
  const { write } = storageWithQuota();
  write.mockImplementationOnce(() => { throw new DOMException('权限', 'SecurityError'); });
  const { result } = renderHook(useLibraryStore);
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(write).toHaveBeenCalledOnce();
  expect(localStorage.getItem(OVERFLOW_KEY)).toBeNull();
});

it('旧快照读取短暂失败后，不允许用空库覆盖已保存的收藏', () => {
  const store = localStorage;
  let interrupted = false;
  vi.stubGlobal('localStorage', {
    getItem(key: string) {
      if (key === LIBRARY_KEY && !interrupted) {
        interrupted = true;
        throw new DOMException('暂不可用', 'SecurityError');
      }
      return store.getItem(key);
    },
    setItem: store.setItem.bind(store),
  });
  const { result } = renderHook(useLibraryStore);
  expect(result.current.dataValue.syncBlocked).toBe(true);
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(store.getItem(LIBRARY_KEY)).toBe(original);
  expect(renderHook(useLibraryStore).result.current.dataValue.favorites).toEqual([song]);
});

it('损坏的旧快照无法备份时不允许后续写入或同步', () => {
  localStorage.setItem(LIBRARY_KEY, '{broken');
  const { write, store } = storageWithQuota();
  write.mockImplementationOnce(() => { throw new DOMException('已满', 'QuotaExceededError'); });
  const { result } = renderHook(useLibraryStore);
  expect(result.current.dataValue.syncBlocked).toBe(true);
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(store.getItem(LIBRARY_KEY)).toBe('{broken');
  expect(write).toHaveBeenCalledOnce();
});

it('宽松恢复的旧歌曲不满足新格式时拒绝写入不可重开的压缩副本', () => {
  const broken = JSON.stringify({ favorites: [{ ...song, durationSeconds: 1, qualityHashes: 'broken' }], playlists: [] });
  localStorage.setItem(LIBRARY_KEY, broken);
  const { store } = storageWithQuota();
  const { result } = renderHook(useLibraryStore);
  act(() => { expect(result.current.actionsValue.toggleFavorite(imported)).toBe(false); });
  expect(store.getItem(OVERFLOW_KEY)).toBeNull();
  expect(store.getItem(LIBRARY_KEY)).toBe(broken);
});

it('旧库含异常音质字段时指出损坏行，不下载无法重新导入的备份', () => {
  const broken = JSON.stringify({ favorites: [song, { ...imported, qualityHashes: 'broken' }], playlists: [] });
  localStorage.setItem(LIBRARY_KEY, broken);
  const exported = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const { result } = renderHook(useLibraryStore);
  expect(result.current.actionsValue.exportData()).toEqual({ ok: false, error: expect.stringContaining('收藏第 2 首歌曲格式不正确') });
  expect(exported).not.toHaveBeenCalled();
  expect(localStorage.getItem(LIBRARY_KEY)).toBe(broken);
});

it('确认时发现另一窗口已经写入，明确提示用户重开而不覆盖', () => {
  const { result } = renderHook(useLibraryStore);
  const actions = result.current.actionsValue;
  const parsed = actions.parseImportData(JSON.stringify({ favorites: [], playlists: [] }));
  if (!parsed.ok) throw new Error(parsed.error);
  const changed = original.replace('旧收藏', '新收藏');
  localStorage.setItem(LIBRARY_KEY, changed);
  act(() => {
    expect(actions.applyImportData(parsed.data)).toEqual({ ok: false, error: expect.stringContaining('重新打开') });
  });
  expect(localStorage.getItem(LIBRARY_KEY)).toBe(changed);
});
