import {
  FAVORITES_KEY, PLAYLISTS_KEY, parseStoredJson, isRecord,
  normalizePlaylistArray, normalizeSongArray,
  type LibraryBackup,
} from './libraryData';
import { stripRuntimeSongFields } from '../services/songStorage';
import { backupCorruptStorage, safeRemoveItem } from '../utils/safeStorage';
import { packLibrary, unpackLibrary } from './libraryOverflow';

export const LIBRARY_KEY = 'tunefree_library';
export const OVERFLOW_KEY = 'tunefree_library_overflow';
export const LIBRARY_SAVE_ERROR = '曲库保存失败，请检查可用存储空间；本次更改未生效';
const READ_ERROR = '曲库读取失败，原数据已保留，已停止写入和推荐同步';
const VERSION_CONFLICT = '旧版曲库已有更改，压缩曲库已只读打开。请分别导出备份';
const KEYS = [LIBRARY_KEY, FAVORITES_KEY, PLAYLISTS_KEY] as const;

export function getLibraryStorageBytes(): number | null {
  try {
    return new Blob([...KEYS, OVERFLOW_KEY].map(key => localStorage.getItem(key) ?? '')).size;
  } catch {
    return null;
  }
}

const loadOriginal = (original: (string | null)[]): LibraryBackup => {
  function read<Data>(key: typeof KEYS[number], normalize: (value: unknown) => Data | null) {
    const index = KEYS.indexOf(key);
    const raw = original[index];
    if (raw === null) return null;
    const data = parseStoredJson(raw, normalize);
    if (data !== null) return data;
    if (!backupCorruptStorage(key, raw, localStorage)) throw new Error(READ_ERROR);
    original[index] = null;
    return null;
  }
  const snapshot = read(LIBRARY_KEY, (value) => {
    if (!isRecord(value)) return null;
    const favorites = normalizeSongArray(value.favorites);
    const playlists = normalizePlaylistArray(value.playlists);
    return favorites && playlists ? { favorites, playlists } : null;
  });
  return snapshot ?? {
    favorites: read(FAVORITES_KEY, normalizeSongArray) ?? [],
    playlists: read(PLAYLISTS_KEY, normalizePlaylistArray) ?? [],
  };
};

const baseSignature = (raw: (string | null)[]) => raw.map(value => {
  if (value === null) return '-';
  let hash = 2166136261;
  let reverse = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    reverse = Math.imul(reverse ^ value.charCodeAt(value.length - 1 - index), 16777619);
  }
  return `${value.length}:${hash}:${reverse}`;
}).join('|');

function makeWriter(original: (string | null)[], overflow: string | null, base?: string) {
  return (snapshot: LibraryBackup): string | null => {
    try {
      if (localStorage.getItem(OVERFLOW_KEY) !== overflow || KEYS.some((key, index) => localStorage.getItem(key) !== original[index])) {
        return '曲库已在其他窗口更改，请重新打开后再试';
      }
      if (overflow === null) {
        const payload = JSON.stringify({
          version: 1, favorites: snapshot.favorites.map(stripRuntimeSongFields),
          playlists: snapshot.playlists.map(playlist => ({ ...playlist, songs: playlist.songs.map(stripRuntimeSongFields) })),
        });
        try {
          localStorage.setItem(LIBRARY_KEY, payload);
          original[0] = payload;
          for (let index = 1; index < KEYS.length; index++) {
            if (original[index] === null) continue;
            if (safeRemoveItem(KEYS[index], localStorage)) original[index] = null;
          }
          return null;
        } catch (error) {
          if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error;
        }
      }
      base ??= baseSignature(original);
      const packed = packLibrary(snapshot, base);
      localStorage.setItem(OVERFLOW_KEY, packed);
      overflow = packed;
      return null;
    } catch (error) {
      console.warn('保存曲库失败', error);
      return LIBRARY_SAVE_ERROR;
    }
  };
}

interface LoadedLibrary {
  snapshot: LibraryBackup;
  blocked: string | null;
  exportError: string | null;
  save: (snapshot: LibraryBackup) => string | null;
}

export function loadLibrary(): LoadedLibrary {
  try {
    const overflow = localStorage.getItem(OVERFLOW_KEY);
    const original = KEYS.map(key => localStorage.getItem(key));
    const loaded = overflow === null ? { snapshot: loadOriginal(original), base: undefined } : unpackLibrary(overflow);
    const blocked = loaded.base !== undefined && loaded.base !== baseSignature(original) ? VERSION_CONFLICT : null;
    const save = blocked ? () => blocked : makeWriter(original, overflow, loaded.base);
    return { snapshot: loaded.snapshot, blocked, save, exportError: null };
  } catch (error) {
    console.warn('读取曲库失败', error);
    return { snapshot: { favorites: [], playlists: [] }, blocked: READ_ERROR, save: () => READ_ERROR, exportError: READ_ERROR };
  }
}
