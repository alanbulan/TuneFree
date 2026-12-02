import { stripRuntimeSongFields } from '../services/songStorage';
import { normalizeMusicUrl } from '../services/musicUrl';
import { getSongKey, type Playlist, type Song } from '../types';
import { notifyStorageWriteFailure } from '../utils/safeStorage';

const EXPORT_URL_REVOKE_DELAY_MS = 1_000;

export interface LibraryBackup {
  favorites: Song[];
  playlists: Playlist[];
}

export interface LibraryImportPreview {
  version?: number;
  favorites: Song[];
  playlists: Playlist[];
  favoriteCount: number;
  playlistCount: number;
  playlistSongCount: number;
}

export type LibraryImportMode = 'replace' | 'merge';
export type LibraryImportResult =
  | { ok: true; data: LibraryImportPreview }
  | { ok: false; error: string };
export type LibraryExportResult =
  | { ok: true; filename: string }
  | { ok: false; error: string };
export type LibraryApplyImportResult =
  | { ok: true; backup: LibraryBackup }
  | { ok: false; error: string };

export const DEFAULT_PROXY = '';
export const FAVORITES_KEY = 'tunefree_favorites';
export const PLAYLISTS_KEY = 'tunefree_playlists';
export const CORS_PROXY_KEY = 'tunefree_cors_proxy';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const getString = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback;

export const normalizeSong = (value: unknown): Song | null => {
  if (!isRecord(value)) return null;
  const { id, source } = value;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof source !== 'string' || !source) {
    return null;
  }
  const song = {
    ...value,
    id,
    source,
    name: getString(value.name, '未知歌曲'),
    artist: getString(value.artist, '未知歌手'),
    album: getString(value.album, '未知专辑'),
  } as Song;
  for (const key of ['pic', 'picId', 'url', 'urlId', 'lrc', 'lyricId'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') delete song[key];
  }
  if (value.types !== undefined && !Array.isArray(value.types)) delete song.types;
  if (song.pic) song.pic = normalizeMusicUrl(song.pic);
  return song;
};

export const uniqueSongs = (songs: Song[]) => {
  const seen = new Set<string>();
  return songs.filter((song) => {
    const key = getSongKey(song);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const normalizeSongArray = (value: unknown): Song[] | null => {
  if (!Array.isArray(value)) return null;
  return uniqueSongs(value.map(normalizeSong).filter((song): song is Song => Boolean(song)));
};

const normalizePlaylist = (value: unknown): Playlist | null => {
  if (!isRecord(value)) return null;
  const songs = normalizeSongArray(value.songs);
  if (typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !songs) return null;
  return {
    id: value.id,
    name: value.name,
    createTime: typeof value.createTime === 'number' && Number.isFinite(value.createTime)
      ? value.createTime
      : Date.now(),
    songs,
  };
};

export const normalizePlaylistArray = (value: unknown): Playlist[] | null => {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  return value
    .map(normalizePlaylist)
    .filter((playlist): playlist is Playlist => Boolean(playlist))
    .filter((playlist) => !seen.has(playlist.id) && Boolean(seen.add(playlist.id)));
};

// 损坏数据备份后必须移除原键，否则每次启动都会重新备份一份，最终把配额撑爆。
const backupCorruptStorage = (key: string, rawValue: string) => {
  try {
    localStorage.setItem(`${key}_corrupt_${Date.now()}`, rawValue);
    removeStoredValue(key);
  } catch (error) {
    console.warn('备份损坏的本地数据失败', error);
  }
};

export const getStoredValue = (key: string, fallback: string) => {
  if (typeof window === 'undefined') return fallback;
  try {
    return localStorage.getItem(key) || fallback;
  } catch (error) {
    console.warn(`读取本地数据失败: ${key}`, error);
    return fallback;
  }
};

export const setStoredValue = (key: string, value: string) => {
  if (typeof window === 'undefined') return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn(`写入本地数据失败: ${key}`, error);
    notifyStorageWriteFailure();
    return false;
  }
};

export const removeStoredValue = (key: string) => {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch (error) {
    console.warn(`清除本地数据失败: ${key}`, error);
  }
};

export const getStoredJson = <T>(
  key: string,
  fallback: T,
  normalize: (value: unknown) => T | null,
): T => {
  if (typeof window === 'undefined') return fallback;
  let rawValue: string | null = null;
  try {
    rawValue = localStorage.getItem(key);
  } catch (error) {
    console.warn(`读取本地数据失败: ${key}`, error);
    return fallback;
  }
  if (!rawValue) return fallback;
  try {
    const normalized = normalize(JSON.parse(rawValue));
    if (normalized) return normalized;
  } catch (error) {
    console.warn(`读取本地数据失败: ${key}`, error);
  }
  backupCorruptStorage(key, rawValue);
  return fallback;
};

export const mergeSongLists = (base: Song[], incoming: Song[]) => uniqueSongs([...base, ...incoming]);

export const mergePlaylists = (base: Playlist[], incoming: Playlist[]) => {
  const byId = new Map(base.map((playlist) => [playlist.id, playlist]));
  for (const playlist of incoming) {
    const existing = byId.get(playlist.id);
    byId.set(playlist.id, existing
      ? { ...existing, songs: mergeSongLists(existing.songs, playlist.songs) }
      : playlist);
  }
  return Array.from(byId.values());
};

/** 随收藏 / 歌单变化而变化的数据切片。 */
export interface LibraryData {
  favorites: Song[];
  playlists: Playlist[];
  saveError?: { message: string } | null;
  isFavorite: (songId: number | string, source?: string) => boolean;
}

/** 身份恒定的操作切片：整个 Provider 生命周期内引用不变。 */
export interface LibraryActions {
  toggleFavorite: (song: Song) => boolean;
  createPlaylist: (name: string, initialSongs?: Song[]) => boolean;
  renamePlaylist: (id: string, name: string) => boolean;
  deletePlaylist: (id: string) => boolean;
  addToPlaylist: (playlistId: string, song: Song) => boolean;
  removeFromPlaylist: (playlistId: string, songId: number | string, source?: string) => boolean;
  /**
   * 把歌曲从 `fromIndex` 移到 `toIndex`（拖拽排序）。
   *
   * `playlistId` 传 'favorites' 即调整收藏顺序。顺序直接存在歌曲数组里，
   * 因此自动随备份 / 导出 / 导入走，不需要另一套顺序索引。
   */
  reorderPlaylistSongs: (playlistId: string, fromIndex: number, toIndex: number) => boolean;
  exportData: () => LibraryExportResult;
  parseImportData: (jsonData: string) => LibraryImportResult;
  applyImportData: (data: LibraryImportPreview, mode?: LibraryImportMode) => LibraryApplyImportResult;
  restoreData: (backup: LibraryBackup) => boolean;
  importData: (jsonData: string) => boolean;
}

/** 与曲库数据无关的代理设置，单独一路 context。 */
export interface LibraryProxy {
  corsProxy: string;
  setCorsProxy: (url: string) => boolean;
}

/** 过渡期聚合类型：供 useLibrary() 兼容 hook 使用。 */
export type LibraryContextValue = LibraryData & LibraryActions & LibraryProxy;

export const parseLibraryImport = (jsonData: string): LibraryImportResult => {
  try {
    const data: unknown = JSON.parse(jsonData);
    if (!isRecord(data)) return { ok: false, error: '导入文件不是有效的 TuneFree JSON' };
    if (!('favorites' in data) && !('playlists' in data)) {
      return { ok: false, error: '导入文件缺少收藏或歌单数据' };
    }
    const favorites = 'favorites' in data ? normalizeSongArray(data.favorites) : [];
    const playlists = 'playlists' in data ? normalizePlaylistArray(data.playlists) : [];
    if (!favorites || !playlists) return { ok: false, error: '导入文件结构不正确，未修改现有数据' };
    return {
      ok: true,
      data: {
        version: typeof data.version === 'number' ? data.version : undefined,
        favorites,
        playlists,
        favoriteCount: favorites.length,
        playlistCount: playlists.length,
        playlistSongCount: playlists.reduce((total, playlist) => total + playlist.songs.length, 0),
      },
    };
  } catch {
    return { ok: false, error: 'JSON 解析失败，未修改现有数据' };
  }
};

export const exportLibraryData = (favorites: Song[], playlists: Playlist[]): LibraryExportResult => {
  if (typeof document === 'undefined') return { ok: false, error: '当前环境不支持导出' };
  const filename = `tunefree_backup_${new Date().toISOString().slice(0, 10)}.json`;
  let url = '';
  try {
    const payload = {
      version: 4, favorites: favorites.map(stripRuntimeSongFields),
      playlists: playlists.map((playlist) => ({
        ...playlist, songs: playlist.songs.map(stripRuntimeSongFields),
      })), exportDate: new Date().toISOString(),
    };
    url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    // 立即 revoke 在部分引擎（尤其是 WKWebView）里会中断刚发起的下载，延迟释放。
    const objectUrl = url;
    setTimeout(() => URL.revokeObjectURL(objectUrl), EXPORT_URL_REVOKE_DELAY_MS);
    return { ok: true, filename };
  } catch {
    if (url) URL.revokeObjectURL(url);
    return { ok: false, error: '导出失败，请稍后再试' };
  }
};
