import { stripRuntimeSongFields } from '../services/songStorage';
import { normalizeMusicUrl } from '../services/musicUrl';
import type { LibraryDelta } from '../services/recommendation';
import { getSongKey, type Playlist, type Song } from '../types';
import { backupCorruptStorage, notifyStorageWriteFailure } from '../utils/safeStorage';

const EXPORT_URL_REVOKE_DELAY_MS = 1_000;

export interface LibraryBackup {
  favorites: Song[];
  playlists: Playlist[];
}

export interface LibraryImportPreview {
  readonly version?: number;
  readonly favoriteCount: number;
  readonly playlistCount: number;
  readonly playlistSongCount: number;
}

export type LibraryImportMode = 'replace' | 'merge';
export type LibraryImportResult =
  | { ok: true; data: LibraryImportPreview }
  | { ok: false; error: string };
export type LibraryExportResult =
  | { ok: true; filename: string }
  | { ok: false; error: string };
export type LibraryApplyImportResult =
  | { ok: true; undo: () => boolean }
  | { ok: false; error: string };

export const DEFAULT_PROXY = '';
export const FAVORITES_PLAYLIST_ID = 'favorites';
export const FAVORITES_KEY = 'tunefree_favorites';
export const PLAYLISTS_KEY = 'tunefree_playlists';
export const CORS_PROXY_KEY = 'tunefree_cors_proxy';

/** 歌单和曲库同步共用的标识。WebView 85–91 只有 getRandomValues。 */
export function createLibraryId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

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

export const parseStoredJson = <T>(rawValue: string, normalize: (value: unknown) => T | null) => {
  try {
    return normalize(JSON.parse(rawValue));
  } catch {
    return null;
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
  allowLegacyNull = false,
): T => {
  const rawValue = getStoredValue(key, '');
  if (!rawValue || (allowLegacyNull && rawValue === 'null')) return fallback;
  const normalized = parseStoredJson(rawValue, normalize);
  if (normalized !== null) return normalized;
  backupCorruptStorage(key, rawValue, localStorage);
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
  change: { baseVersion: number; version: number; delta?: LibraryDelta };
  syncBlocked?: boolean;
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
}

/** 与曲库数据无关的代理设置，单独一路 context。 */
export interface LibraryProxy {
  corsProxy: string;
  setCorsProxy: (url: string) => boolean;
}

const isBackupSong = (value: unknown): value is Song => {
  if (!isRecord(value)) return false;
  const { id, source, name, artist, album, durationSeconds, types, qualityHashes } = value;
  if (typeof id === 'string' ? !id.trim() : !Number.isSafeInteger(id)) return false;
  if (typeof source !== 'string' || !source.trim() || typeof name !== 'string' ||
    typeof artist !== 'string' || typeof album !== 'string') return false;
  if (durationSeconds !== undefined && (typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) || durationSeconds <= 0)) return false;
  if (types !== undefined && (!Array.isArray(types) || types.some(type => typeof type !== 'string'))) return false;
  if (qualityHashes !== undefined && (!isRecord(qualityHashes) || Array.isArray(qualityHashes) ||
    Object.values(qualityHashes).some(item => !isRecord(item) || Array.isArray(item) ||
      (item.hash !== undefined && typeof item.hash !== 'string') ||
      (item.size !== undefined && !Number.isFinite(item.size))))) return false;
  return ['pic', 'picId', 'urlId', 'lyricId', 'strMediaMid', 'hash', 'albumId']
    .every(key => value[key] === undefined || typeof value[key] === 'string');
};

export const readBackupSongs = (rows: unknown, label: string, normalizeCovers = true): Song[] => {
  if (!Array.isArray(rows)) throw new TypeError(`${label}的歌曲列表格式不正确`);
  const seen = new Set<string>();
  return rows.map((row, index) => {
    if (!isBackupSong(row)) throw new Error(`${label}第 ${index + 1} 首歌曲格式不正确`);
    const key = getSongKey(row);
    if (seen.has(key)) throw new Error(`${label}第 ${index + 1} 首歌曲 ID 重复`);
    seen.add(key);
    const song = stripRuntimeSongFields(row);
    if (normalizeCovers && song.pic) song.pic = normalizeMusicUrl(song.pic);
    return song;
  });
};

type ParsedBackup = { ok: true; version?: number; data: LibraryBackup } | { ok: false; error: string };

export function mapLibraryBackup<Rows>(data: unknown, readSongs: (rows: unknown, label: string) => Rows) {
  if (!isRecord(data) || Array.isArray(data)) throw new TypeError('导入文件不是有效的 TuneFree JSON');
  if (!('favorites' in data) || !('playlists' in data)) throw new TypeError('导入文件缺少收藏或歌单数据');
  if (!Array.isArray(data.playlists)) throw new TypeError('歌单列表格式不正确');
  const favorites = readSongs(data.favorites, '收藏');
  const seen = new Set<string>();
  const playlists = data.playlists.map((row, index) => {
    const label = `第 ${index + 1} 个歌单`;
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.name !== 'string' ||
      (row.createTime !== undefined && !Number.isFinite(row.createTime))) throw new TypeError(`${label}格式不正确`);
    if (row.id === FAVORITES_PLAYLIST_ID) throw new Error(`${label}使用了收藏的保留 ID`);
    if (seen.has(row.id)) throw new Error(`${label} ID 重复`);
    seen.add(row.id);
    return {
      id: row.id, name: row.name, createTime: typeof row.createTime === 'number' ? row.createTime : Date.now(),
      songs: readSongs(row.songs, label),
    };
  });
  return { favorites, playlists };
}

export const parseLibraryImport = (jsonData: string): ParsedBackup => {
  try {
    const data: unknown = JSON.parse(jsonData);
    const snapshot = mapLibraryBackup(data, readBackupSongs);
    const version = isRecord(data) && typeof data.version === 'number' ? data.version : undefined;
    return { ok: true, version, data: snapshot };
  } catch (error) {
    const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'JSON 解析失败，未修改现有数据';
    return { ok: false, error: reason };
  }
};

export const exportLibraryData = (favorites: Song[], playlists: Playlist[]): LibraryExportResult => {
  if (typeof document === 'undefined') return { ok: false, error: '当前环境不支持导出' };
  const filename = `tunefree_backup_${new Date().toISOString().slice(0, 10)}.json`;
  let snapshot: LibraryBackup;
  try {
    snapshot = mapLibraryBackup({ favorites, playlists }, (songs, label) => readBackupSongs(songs, label, false));
  } catch (error) {
    return { ok: false, error: `导出失败：${error instanceof Error ? error.message : '曲库格式不正确'}` };
  }
  let url = '';
  try {
    const payload = { version: 4, ...snapshot, exportDate: new Date().toISOString() };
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
