import { useCallback, useMemo, useRef, useState } from 'react';

import { logRecommendationEvent, type LibraryDelta } from '../services/recommendation';
import { getSongKey, type Playlist, type Song } from '../types';
import {
  CORS_PROXY_KEY, DEFAULT_PROXY, FAVORITES_PLAYLIST_ID, createLibraryId, exportLibraryData, getStoredValue,
  mergePlaylists, mergeSongLists, normalizeSong, parseLibraryImport, setStoredValue, uniqueSongs,
  type LibraryActions, type LibraryApplyImportResult, type LibraryBackup,
  type LibraryData, type LibraryExportResult, type LibraryImportMode,
  type LibraryImportPreview, type LibraryImportResult, type LibraryProxy,
} from './libraryData';
import { loadLibrary } from './libraryStorage';

export interface LibraryStore {
  dataValue: LibraryData;
  actionsValue: LibraryActions;
  proxyValue: LibraryProxy;
}

const matchesSong = (song: Song, songId: number | string, source?: string) =>
  String(song.id) === String(songId) && (!source || song.source === source);

function membershipDelta(containerId: string, songs: Song[], action: 'add' | 'remove'): LibraryDelta | undefined {
  if (!songs.length) return undefined;
  const containerType = containerId === FAVORITES_PLAYLIST_ID ? 'favorite' as const : 'playlist' as const;
  const memberships = songs.map(song => ({ containerId, containerType, trackKey: getSongKey(song) }));
  return action === 'add'
    ? { upsertSongs: songs, addedMemberships: memberships, removedMemberships: [] }
    : { upsertSongs: [], addedMemberships: [], removedMemberships: memberships };
}

export const useLibraryStore = (): LibraryStore => {
  const [{ snapshot, change, save, blocked, exportError }, setLibrary] = useState(() => ({
    ...loadLibrary(), change: { baseVersion: 0, version: 0 } as LibraryData['change'],
  }));
  const snapshotRef = useRef(snapshot);
  const revision = useRef(0);
  const previews = useRef(new WeakMap<LibraryImportPreview, { revision: number; data: LibraryBackup }>());
  const { favorites, playlists: playlistsState } = snapshot;
  const [saveError, setSaveError] = useState<{ message: string } | null>(blocked ? { message: blocked } : null);
  const [corsProxy, setCorsProxyInternal] = useState(
    () => getStoredValue(CORS_PROXY_KEY, DEFAULT_PROXY),
  );

  const commit = useCallback((next: LibraryBackup, update?: LibraryDelta | 'import' | 'undo') => {
    const failure = save(next);
    if (failure) {
      if (update !== 'import') setSaveError({ message: failure });
      return failure;
    }
    // 同步推进引用，连续操作不依赖 React 的下一次渲染。
    revision.current += 1;
    snapshotRef.current = next;
    setLibrary(previous => {
      const baseVersion = previous.change.version;
      const change = update ? {
        baseVersion, version: baseVersion + 1, delta: typeof update === 'string' ? undefined : update,
      } : previous.change;
      return { ...previous, snapshot: next, change };
    });
    setSaveError(null);
    return null;
  }, [save]);

  const playlists = useMemo<Playlist[]>(() => [
    { id: FAVORITES_PLAYLIST_ID, name: '我喜欢', createTime: 0, songs: favorites },
    ...playlistsState,
  ], [favorites, playlistsState]);
  const favoriteKeys = useMemo(() => new Set(favorites.map(getSongKey)), [favorites]);
  const favoriteIds = useMemo(() => new Set(favorites.map((song) => String(song.id))), [favorites]);
  const isFavorite = useCallback(
    (songId: number | string, source?: string) => source
      ? favoriteKeys.has(getSongKey({ id: songId, source })) : favoriteIds.has(String(songId)),
    [favoriteIds, favoriteKeys],
  );

  const setCorsProxy = useCallback((url: string) => {
    if (!setStoredValue(CORS_PROXY_KEY, url)) {
      setSaveError({ message: '代理设置保存失败，请检查可用存储空间' });
      return false;
    }
    setCorsProxyInternal(url);
    return true;
  }, []);

  const toggleFavorite = useCallback((song: Song) => {
    const normalized = normalizeSong(song);
    if (!normalized) return false;
    const current = snapshotRef.current;
    const key = getSongKey(normalized);
    const exists = current.favorites.some((item) => getSongKey(item) === key);
    const next = exists ? current.favorites.filter((item) => getSongKey(item) !== key)
      : [normalized, ...current.favorites];
    const delta = membershipDelta(FAVORITES_PLAYLIST_ID, [normalized], exists ? 'remove' : 'add');
    if (commit({ ...current, favorites: next }, delta)) return false;
    void logRecommendationEvent({
      eventType: exists ? 'favorite_remove' : 'favorite_add', song: normalized, context: 'library',
    }).catch(() => {});
    return true;
  }, [commit]);

  const createPlaylist = useCallback((name: string, initialSongs: Song[] = []) => {
    const playlist: Playlist = {
      id: createLibraryId(), name: String(name), createTime: Date.now(),
      songs: uniqueSongs(initialSongs.map(normalizeSong).filter((song): song is Song => Boolean(song))),
    };
    const current = snapshotRef.current;
    const delta = membershipDelta(playlist.id, playlist.songs, 'add');
    return commit({ ...current, playlists: [playlist, ...current.playlists] }, delta) === null;
  }, [commit]);

  const renamePlaylist = useCallback((id: string, name: string) => {
    if (id === FAVORITES_PLAYLIST_ID) return false;
    const current = snapshotRef.current;
    return commit({ ...current, playlists: current.playlists.map((playlist) =>
      playlist.id === id ? { ...playlist, name: String(name) } : playlist) }) === null;
  }, [commit]);

  const deletePlaylist = useCallback((id: string) => {
    if (id === FAVORITES_PLAYLIST_ID) return false;
    const current = snapshotRef.current;
    const target = current.playlists.find(playlist => playlist.id === id);
    if (!target) return false;
    return commit({ ...current, playlists: current.playlists.filter(playlist => playlist !== target) },
      membershipDelta(id, target.songs, 'remove')) === null;
  }, [commit]);

  const addToPlaylist = useCallback((playlistId: string, song: Song) => {
    const normalized = normalizeSong(song);
    if (!normalized) return false;
    const current = snapshotRef.current;
    const key = getSongKey(normalized);
    const target = playlistId === FAVORITES_PLAYLIST_ID ? current.favorites
      : current.playlists.find((playlist) => playlist.id === playlistId)?.songs;
    if (!target) return false;
    if (target.some((item) => getSongKey(item) === key)) return true;
    const next = playlistId === FAVORITES_PLAYLIST_ID
      ? { ...current, favorites: [normalized, ...current.favorites] }
      : { ...current, playlists: current.playlists.map((playlist) => playlist.id === playlistId
        ? { ...playlist, songs: [...playlist.songs, normalized] } : playlist) };
    if (commit(next, membershipDelta(playlistId, [normalized], 'add'))) return false;
    void logRecommendationEvent({ eventType: playlistId === FAVORITES_PLAYLIST_ID
      ? 'favorite_add' : 'playlist_add', song: normalized, context: `playlist:${playlistId}`,
    }).catch(() => {});
    return true;
  }, [commit]);

  const removeFromPlaylist = useCallback((playlistId: string, songId: number | string, source?: string) => {
    const current = snapshotRef.current;
    const removed: Song[] = [];
    const keep = (song: Song) => {
      if (!matchesSong(song, songId, source)) return true;
      removed.push(song);
      return false;
    };
    const next = playlistId === FAVORITES_PLAYLIST_ID
      ? { ...current, favorites: current.favorites.filter(keep) }
      : { ...current, playlists: current.playlists.map(playlist => playlist.id !== playlistId
        ? playlist : { ...playlist, songs: playlist.songs.filter(keep) }) };
    return removed.length > 0 && commit(next, membershipDelta(playlistId, removed, 'remove')) === null;
  }, [commit]);

  const reorderPlaylistSongs = useCallback((
    playlistId: string, fromIndex: number, toIndex: number,
  ) => {
    const current = snapshotRef.current;
    const songs = playlistId === FAVORITES_PLAYLIST_ID
      ? current.favorites
      : current.playlists.find((playlist) => playlist.id === playlistId)?.songs;
    if (!songs) return false;
    // 越界或原地不动都不落盘：拖拽会高频触发，无谓写入会刷掉撤销体验。
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return false;
    if (fromIndex === toIndex) return false;
    if (fromIndex < 0 || fromIndex >= songs.length) return false;
    if (toIndex < 0 || toIndex >= songs.length) return false;
    const next = [...songs];
    // fromIndex 已由上文校验满足 0 <= fromIndex < songs.length，splice 必返回 1 项。
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved!);
    return commit(playlistId === FAVORITES_PLAYLIST_ID
      ? { ...current, favorites: next }
      : { ...current, playlists: current.playlists.map((playlist) =>
        playlist.id === playlistId ? { ...playlist, songs: next } : playlist) }) === null;
  }, [commit]);

  const exportData = useCallback((): LibraryExportResult => exportError
    ? { ok: false, error: exportError }
    : exportLibraryData(snapshotRef.current.favorites, snapshotRef.current.playlists), [exportError]);
  const parseImportData = useCallback((jsonData: string): LibraryImportResult => {
    const parsed = parseLibraryImport(jsonData);
    if (!parsed.ok) return parsed;
    const { favorites, playlists } = parsed.data;
    const preview = Object.freeze({
      version: parsed.version,
      favoriteCount: favorites.length,
      playlistCount: playlists.length,
      playlistSongCount: playlists.reduce((total, playlist) => total + playlist.songs.length, 0),
    });
    previews.current.set(preview, { revision: revision.current, data: parsed.data });
    return { ok: true, data: preview };
  }, []);
  const applyImportData = useCallback((
    preview: LibraryImportPreview, mode: LibraryImportMode = 'replace',
  ): LibraryApplyImportResult => {
    const pending = previews.current.get(preview);
    if (pending?.revision !== revision.current) {
      return { ok: false, error: '曲库已更改或预览已失效，请重新选择备份文件' };
    }
    const backup = snapshotRef.current;
    const next = mode === 'merge' ? {
      favorites: mergeSongLists(backup.favorites, pending.data.favorites),
      playlists: mergePlaylists(backup.playlists, pending.data.playlists),
    } : pending.data;
    const failure = commit(next, 'import');
    if (failure) return { ok: false, error: failure };
    const applied = revision.current;
    return { ok: true, undo: () => {
      if (revision.current === applied) return commit(backup, 'undo') === null;
      setSaveError({ message: '导入后曲库已有新更改，无法撤销' });
      return false;
    } };
  }, [commit]);

  const dataValue = useMemo<LibraryData>(
    () => ({ favorites, playlists, change, isFavorite, saveError, syncBlocked: Boolean(blocked) }),
    [blocked, change, favorites, isFavorite, playlists, saveError],
  );
  const actionsValue = useMemo<LibraryActions>(() => ({
    toggleFavorite, createPlaylist, renamePlaylist, deletePlaylist,
    addToPlaylist, removeFromPlaylist, reorderPlaylistSongs, exportData, parseImportData,
    applyImportData,
  }), [addToPlaylist, applyImportData, createPlaylist, deletePlaylist, exportData,
    parseImportData, removeFromPlaylist, renamePlaylist, reorderPlaylistSongs, toggleFavorite]);
  const proxyValue = useMemo<LibraryProxy>(
    () => ({ corsProxy, setCorsProxy }), [corsProxy, setCorsProxy],
  );
  return { dataValue, actionsValue, proxyValue };
};
