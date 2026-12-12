import { invokeCommand, type AccountPlatform, type PlatformPlaylistImport } from '../ipc';
import type { Song } from '../types';
import { invalidatePlayback } from './sources/generation';

const accountChanged = <T>(result: T): T => { invalidatePlayback(); return result; };

export const ACCOUNT_PLATFORMS: readonly { id: AccountPlatform; name: string }[] = [
  { id: 'netease', name: '网易云音乐' },
  { id: 'qq', name: 'QQ 音乐' },
  { id: 'kuwo', name: '酷我音乐' },
];

export const accountPlatformName = (platform: AccountPlatform): string =>
  ACCOUNT_PLATFORMS.find((item) => item.id === platform)!.name;

async function readPlaylist<Result>(signal: AbortSignal, read: (taskId: string) => Promise<Result>): Promise<Result> {
  signal.throwIfAborted();
  const taskId = crypto.randomUUID();
  const cancel = () => {
    void invokeCommand('cancel_platform_playlist', { taskId }).catch(() => console.warn('未能通知桌面端停止读取歌单'));
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await read(taskId);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** No authenticated fetches in the renderer: all account operations use typed IPC. */
export const platformAccounts = {
  list: () => invokeCommand('list_platform_accounts'),
  retryAccess: () => invokeCommand('retry_platform_account_access'),
  start: (platform: AccountPlatform) => invokeCommand('start_platform_login', { platform }),
  finish: async (platform: AccountPlatform, attemptId: string) => {
    const result = await invokeCommand('finish_platform_login', { platform, attemptId });
    if (result.state === 'connected') accountChanged(result);
    return result;
  },
  cancel: (platform: AccountPlatform, attemptId: string) => invokeCommand('cancel_platform_login', { platform, attemptId }),
  refresh: (platform: AccountPlatform) => invokeCommand('refresh_platform_account', { platform }).then(accountChanged),
  logout: (platform: AccountPlatform) => invokeCommand('logout_platform_account', { platform }).then(accountChanged),
  playlists: (platform: AccountPlatform) => invokeCommand('list_platform_playlists', { platform }),
  import: (platform: AccountPlatform, playlistId: string, signal: AbortSignal) => readPlaylist(signal,
    (taskId) => invokeCommand('import_platform_playlist', { platform, playlistId, taskId })),
  preview: (platform: AccountPlatform, playlistId: string, page: number, signal: AbortSignal) => readPlaylist(signal,
    (taskId) => invokeCommand('preview_platform_playlist', { platform, playlistId, page, taskId })),
};

export const importedPlatformSongs = (payload: Pick<PlatformPlaylistImport, 'songs'> & { name?: string }): Song[] => payload.songs.map((song) => ({
  id: song.id, source: song.source, name: song.name, artist: song.artist, album: song.album,
  ...(song.durationSeconds ? { durationSeconds: song.durationSeconds } : {}),
  ...(song.pic ? { pic: song.pic } : {}),
  ...(song.lyricId ? { lyricId: song.lyricId } : {}),
  ...(song.strMediaMid ? { strMediaMid: song.strMediaMid } : {}),
}));
