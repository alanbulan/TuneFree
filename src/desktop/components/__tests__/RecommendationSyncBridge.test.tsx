import type { PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { propertyConfig } from '../../../core/__tests__/propertyConfig';
import { deferred } from '../../../core/__tests__/deferred';
import { LibraryProvider, useLibraryActions } from '../../../core/contexts/LibraryContext';
import { LIBRARY_KEY, OVERFLOW_KEY } from '../../../core/contexts/libraryStorage';
import type { Song } from '../../../core/types';
import { IpcError } from '../../../core/ipc';
import { RecommendationSyncBridge } from '../RecommendationSyncBridge';

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(), sync: vi.fn(), listen: vi.fn(), toast: vi.fn(),
}));
vi.mock('../../../core/ipc', async (original) => ({
  ...await original<typeof import('../../../core/ipc')>(), isTauri: () => true, listenEvent: mocks.listen,
}));
vi.mock('../../../core/services/recommendation', () => ({
  getLlmConfig: mocks.getConfig, syncRecommendationLibrary: mocks.sync,
  logRecommendationEvent: async () => {}, RECOMMENDATION_CHANGED_EVENT: 'tunefree:recommendation-changed',
}));
vi.mock('../ToastHost', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

const song: Song = { id: '1', source: 'qq', name: '歌曲', artist: '歌手', album: '' };
let ready: () => void;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getConfig.mockResolvedValue({ localRecommendationEnabled: true });
  mocks.sync.mockResolvedValue(true);
  mocks.listen.mockImplementation((_event, handler) => { ready = handler; return Promise.resolve(vi.fn()); });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers(); });
const changed = (detail: 'cleared' | { version: number; localRecommendationEnabled: boolean }) =>
  act(async () => { window.dispatchEvent(new CustomEvent('tunefree:recommendation-changed', { detail })); });
const mount = async (favorites = [song]) => {
  localStorage.setItem(LIBRARY_KEY, JSON.stringify({ favorites, playlists: [] }));
  const view = renderHook(useLibraryActions, {
    wrapper: ({ children }: PropsWithChildren) => <LibraryProvider><RecommendationSyncBridge />{children}</LibraryProvider>,
  });
  await act(async () => {});
  return view;
};
const last = () => mocks.sync.mock.lastCall![0];

describe('推荐曲库同步', () => {
  it('大库无法恢复时不把旧数据作为新快照提交，重新启用和清空也不能绕过', async () => {
    localStorage.setItem(OVERFLOW_KEY, 'damaged');
    await mount();
    await changed({ version: 1, localRecommendationEnabled: false });
    await changed({ version: 2, localRecommendationEnabled: true });
    await changed('cleared');
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(localStorage.getItem(OVERFLOW_KEY)).toBe('damaged');
  });

  it('分隔符碰撞的歌曲独立增删并完整上送元数据', async () => {
    const view = await mount([]);
    const session = last().session;
    expect(last()).toEqual({ session: expect.any(String), version: 0, snapshot: { favorites: [], playlists: [] } });
    const left = { ...song, source: 'qq', id: 'a:b' };
    const right = { ...song, source: 'qq:a', id: 'b' };
    await act(async () => { view.result.current.toggleFavorite(left); });
    expect(last()).toEqual({ session, version: 1, baseVersion: 0, snapshot: {
      favorites: [], playlists: [], delta: { upsertSongs: [left], removedMemberships: [],
        addedMemberships: [{ containerType: 'favorite', containerId: 'favorites', trackKey: 'qq:a%3Ab' }] },
    } });
    await act(async () => { view.result.current.toggleFavorite(right); });
    expect(last().snapshot.delta.addedMemberships).toEqual([
      { containerType: 'favorite', containerId: 'favorites', trackKey: 'qq%3Aa:b' },
    ]);
    await act(async () => { view.result.current.toggleFavorite(right); });
    expect(last().snapshot.delta.removedMemberships).toEqual([
      { containerType: 'favorite', containerId: 'favorites', trackKey: 'qq%3Aa:b' },
    ]);
    expect(mocks.sync).toHaveBeenCalledTimes(4);
  });

  it('含分隔符的歌曲 ID 在全量同步与增量删除时使用同一个原生数据库键', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 30 }), fc.constantFrom(':', '%'),
      async (id, separator) => {
        mocks.sync.mockClear();
        const value = { ...song, id: `${id}${separator}end` };
        const view = await mount([value]);
        try {
          expect(mocks.sync).toHaveBeenCalledOnce();
          const stored = last().snapshot.favorites[0];
          const nativeKey = [stored.source, stored.id].map(part => String(part)
            .split('').map(char => char === ':' ? '%3A' : char === '%' ? '%25' : char).join('')).join(':');
          await act(async () => { view.result.current.toggleFavorite(value); });
          expect(last().snapshot.delta.removedMemberships).toEqual([
            { containerType: 'favorite', containerId: 'favorites', trackKey: nativeKey },
          ]);
          await act(async () => { view.result.current.toggleFavorite(value); });
          expect(last().snapshot.delta.addedMemberships).toEqual([
            { containerType: 'favorite', containerId: 'favorites', trackKey: nativeKey },
          ]);
        } finally { view.unmount(); }
      }), propertyConfig);
  });

  it('新增歌单只传成员，重命名不重发，导入修改元数据和撤销都发送完整校准', async () => {
    const view = await mount();
    expect(last().snapshot.playlists).toEqual([]);
    const second = { ...song, id: '2' };
    await act(async () => { view.result.current.createPlaylist('夜晚', [second]); });
    const playlistId = last().snapshot.delta.addedMemberships[0].containerId;
    expect(last().snapshot.delta).toEqual({
      upsertSongs: [second], addedMemberships: [{ containerType: 'playlist', containerId: playlistId, trackKey: 'qq:2' }],
      removedMemberships: [],
    });
    await act(async () => { view.result.current.renamePlaylist(playlistId, '夜晚 2'); });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    const updated = { ...second, name: '修正后的歌曲' };
    const file = { favorites: [song], playlists: [{ id: playlistId, name: '夜晚 2', createTime: 1, songs: [updated] }] };
    const preview = view.result.current.parseImportData(JSON.stringify(file));
    if (!preview.ok) throw new Error(preview.error);
    const applied = await act(async () => view.result.current.applyImportData(preview.data, 'replace'));
    if (!applied.ok) throw new Error(applied.error);
    expect(last().snapshot).toEqual(file);
    await act(async () => { applied.undo(); });
    expect(last().snapshot.playlists[0].songs).toEqual([second]);
    expect(mocks.sync).toHaveBeenCalledTimes(4);
  });

  it('同一批内连续两次编辑出现版本跳跃时，只校准一次最新曲库', async () => {
    const view = await mount([]);
    const second = { ...song, id: '2' };
    await act(async () => { view.result.current.toggleFavorite(song); view.result.current.toggleFavorite(second); });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(last()).toMatchObject({ version: 2, snapshot: { favorites: [second, song] } });
    expect(last().baseVersion).toBeUndefined();
  });

  it('原生基线不匹配时，只重发一次全量并沿用原版本', async () => {
    const view = await mount([]);
    mocks.sync.mockResolvedValueOnce(false);
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(mocks.sync).toHaveBeenCalledTimes(3);
    expect(mocks.sync.mock.calls[1][0]).toMatchObject({ version: 1, baseVersion: 0 });
    expect(last()).toEqual({ session: mocks.sync.mock.calls[1][0].session, version: 1, snapshot: { favorites: [song], playlists: [] } });
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(last()).toMatchObject({ version: 2, baseVersion: 1 });
  });

  it('全量返回 false 时不推进基线，下一次编辑补做校准', async () => {
    mocks.sync.mockResolvedValueOnce(false);
    const view = await mount([]);
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(last().snapshot).toEqual({ favorites: [song], playlists: [] });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
  });

  it('并发修改再撤销时，等前次提交确认后发送相反增量', async () => {
    const view = await mount();
    const first = deferred<boolean>();
    mocks.sync.mockReturnValueOnce(first.promise);
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(last().snapshot.delta.removedMemberships).toHaveLength(1);
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve(true));
    expect(mocks.sync).toHaveBeenCalledTimes(3);
    expect(last()).toMatchObject({ version: 2, baseVersion: 1, snapshot: { delta: { upsertSongs: [song] } } });
  });

  it('初始化 BUSY 后收到 ready 会自动补做全量同步，重复通知不重复初始化', async () => {
    mocks.getConfig.mockRejectedValueOnce(new IpcError('BUSY', '初始化'));
    await mount();
    expect(mocks.sync).not.toHaveBeenCalled();
    await act(async () => ready());
    await act(async () => ready());
    expect(mocks.getConfig).toHaveBeenCalledTimes(2);
    expect(mocks.sync).toHaveBeenCalledOnce();
  });

  it('订阅尚未完成时卸载会解除监听并丢弃后续事件', async () => {
    const listener = deferred<() => void>();
    const dispose = vi.fn();
    mocks.listen.mockReturnValueOnce(listener.promise);
    const view = await mount();
    view.unmount();
    await act(async () => listener.resolve(dispose));
    await changed({ version: 1, localRecommendationEnabled: true });
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.getConfig).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('停用时丢弃在途增量失败和排队编辑，重开后只发一次最新快照', async () => {
    const view = await mount([]);
    const first = deferred<boolean>();
    mocks.sync.mockReturnValueOnce(first.promise);
    await act(async () => { view.result.current.toggleFavorite(song); });
    await act(async () => { view.result.current.toggleFavorite(song); });
    await changed({ version: 1, localRecommendationEnabled: false });
    await act(async () => first.reject(new Error('任务已停止')));
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(mocks.toast).not.toHaveBeenCalled();
    await changed({ version: 2, localRecommendationEnabled: true });
    expect(mocks.sync).toHaveBeenCalledTimes(3);
    expect(last().snapshot).toEqual({ favorites: [], playlists: [] });
  });

  it('旧配置晚到不改变已保存的开关，仅启用和清空后重建基线', async () => {
    const initial = deferred<{ localRecommendationEnabled: boolean }>();
    mocks.getConfig.mockReturnValueOnce(initial.promise);
    const view = await mount();
    await changed({ version: 2, localRecommendationEnabled: false });
    await changed({ version: 1, localRecommendationEnabled: true });
    await changed('cleared');
    await act(async () => initial.resolve({ localRecommendationEnabled: true }));
    await act(async () => { view.result.current.toggleFavorite(song); });
    expect(mocks.sync).not.toHaveBeenCalled();
    await changed({ version: 3, localRecommendationEnabled: true });
    const firstSession = last().session;
    await changed({ version: 4, localRecommendationEnabled: true });
    expect(mocks.sync).toHaveBeenCalledOnce();
    await changed('cleared');
    expect(last().session).not.toBe(firstSession);
    expect(last().snapshot).toEqual({ favorites: [], playlists: [] });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(mocks.getConfig).toHaveBeenCalledOnce();
  });

  it('订阅失败仍读取配置，预热失败可手动重试同一版本', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.listen.mockRejectedValueOnce(new Error('事件不可用'));
    mocks.sync.mockRejectedValueOnce(new IpcError('INTERNAL', '预热失败'));
    await mount();
    expect(warn).toHaveBeenCalledWith('订阅推荐就绪事件失败', expect.any(Error));
    expect(warn).toHaveBeenCalledWith('曲库推荐同步失败', expect.anything());
    expect(mocks.toast).toHaveBeenCalledWith('曲库未能同步到推荐服务', 'warning', expect.objectContaining({ label: '重试' }));
    await act(async () => mocks.toast.mock.lastCall![2].onClick());
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(last()).toEqual(mocks.sync.mock.calls[0][0]);
  });

  it('首次同步遇到 BUSY/DATABASE/IO 会按指数退避重试，成功后停止', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.sync.mockRejectedValueOnce(new IpcError('BUSY', '数据正忙'))
      .mockRejectedValueOnce(new IpcError('DATABASE', '读写失败'))
      .mockRejectedValueOnce(new IpcError('IO', '磁盘忙'));
    await mount();
    expect(warn).not.toHaveBeenCalled();
    for (const delay of [2000, 4000, 8000]) await act(() => vi.advanceTimersByTimeAsync(delay));
    expect(mocks.sync).toHaveBeenCalledTimes(4);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.sync).toHaveBeenCalledTimes(4);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('达到重试上限后提供手动重试，卸载取消挂起重试', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.sync.mockRejectedValue(new IpcError('DATABASE', '持续失败'));
    const view = await mount();
    await act(() => vi.advanceTimersByTimeAsync(240_000));
    expect(mocks.sync).toHaveBeenCalledTimes(7);
    expect(mocks.toast).toHaveBeenCalledOnce();
    await act(async () => mocks.toast.mock.lastCall![2].onClick());
    expect(mocks.sync).toHaveBeenCalledTimes(8);
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.sync).toHaveBeenCalledTimes(8);
  });

  it('读取配置 BUSY 到上限停止，手动重试恢复同步，非 BUSY 错误不轮询', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.getConfig.mockRejectedValue(new IpcError('BUSY', '正忙'));
    const view = await mount();
    await act(() => vi.advanceTimersByTimeAsync(240_000));
    expect(mocks.getConfig).toHaveBeenCalledTimes(7);
    expect(warn).not.toHaveBeenCalled();
    mocks.getConfig.mockResolvedValue({ localRecommendationEnabled: true });
    await act(async () => mocks.toast.mock.lastCall![2].onClick());
    expect(mocks.sync).toHaveBeenCalledOnce();
    view.unmount();
    mocks.getConfig.mockReset().mockRejectedValueOnce(new IpcError('INTERNAL', '读取配置失败'));
    await mount();
    expect(warn).toHaveBeenCalledWith('读取推荐同步状态失败', expect.any(IpcError));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(mocks.getConfig).toHaveBeenCalledOnce();
  });
});
