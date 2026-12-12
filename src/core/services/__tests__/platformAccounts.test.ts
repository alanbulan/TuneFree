import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../__tests__/deferred';
import { platformAccounts, importedPlatformSongs, accountPlatformName } from '../platformAccounts';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('../../ipc', () => ({ invokeCommand: invoke }));
beforeEach(() => invoke.mockReset().mockResolvedValue({ state: 'waiting', account: null }));

describe('platform account service', () => {
  it('uses native IPC for every authenticated operation', async () => {
    await platformAccounts.list();
    await platformAccounts.retryAccess();
    await platformAccounts.start('netease');
    await platformAccounts.finish('netease', 'attempt');
    await platformAccounts.cancel('netease', 'attempt');
    await platformAccounts.refresh('qq');
    await platformAccounts.logout('qq');
    await platformAccounts.playlists('qq');
    const { signal } = new AbortController();
    await platformAccounts.import('qq', 'playlist', signal);
    await platformAccounts.preview('kuwo', 'playlist', 2, signal);
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      'list_platform_accounts', 'retry_platform_account_access', 'start_platform_login', 'finish_platform_login', 'cancel_platform_login',
      'refresh_platform_account', 'logout_platform_account', 'list_platform_playlists', 'import_platform_playlist', 'preview_platform_playlist',
    ]);
    expect(invoke.mock.lastCall).toEqual(['preview_platform_playlist', { platform: 'kuwo', playlistId: 'playlist', page: 2, taskId: expect.any(String) }]);
    expect(accountPlatformName('qq')).toBe('QQ 音乐');
  });

  it('invalidates playback on completed login but not while waiting', async () => {
    const { getPlaybackGeneration } = await import('../sources/generation');
    const before = getPlaybackGeneration();
    await platformAccounts.finish('netease', 'pending');
    expect(getPlaybackGeneration()).toBe(before);
    invoke.mockResolvedValueOnce({ state: 'connected', account: {} });
    await platformAccounts.finish('netease', 'complete');
    expect(getPlaybackGeneration()).toBe(before + 1);
  });

  it('cancels only the pending native read and discards a response racing with cancellation', async () => {
    const pending = deferred<unknown>();
    invoke.mockReturnValueOnce(pending.promise);
    const controller = new AbortController();
    const result = platformAccounts.import('qq', '42', controller.signal);
    const taskId = invoke.mock.calls[0][1].taskId;
    expect(taskId).toEqual(expect.any(String));
    controller.abort();
    expect(invoke.mock.lastCall).toEqual(['cancel_platform_playlist', { taskId }]);
    const retry = new AbortController();
    await platformAccounts.preview('qq', '42', 1, retry.signal);
    expect(invoke.mock.lastCall![1].taskId).not.toBe(taskId);
    retry.abort();
    pending.resolve({ songs: [] });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(platformAccounts.import('qq', '42', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('still rejects a stale preview when native cancellation fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    invoke.mockResolvedValueOnce({ songs: [] }).mockRejectedValueOnce(new Error('offline'));
    const result = platformAccounts.preview('netease', '42', 1, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('preserves QQ media identity and omits null song fields for the library', () => {
    const songs = importedPlatformSongs({ name: 'fixture', songs: [
      { id: 'mid', source: 'qq', name: 'fixture', artist: 'artist', album: 'album', pic: 'https://y.gtimg.cn/a.jpg', lyricId: '123', strMediaMid: 'media', durationSeconds: 62 },
      { id: '1', source: 'netease', name: 'empty', artist: '', album: '', pic: null, lyricId: null, strMediaMid: null, durationSeconds: null },
    ] });
    expect(songs[0]).toMatchObject({ id: 'mid', lyricId: '123', strMediaMid: 'media', durationSeconds: 62 });
    expect(songs[1]).not.toHaveProperty('durationSeconds');
    expect(songs[1]).not.toHaveProperty('pic');
    expect(JSON.stringify(songs)).not.toMatch(/cookie|session/);
  });
});
