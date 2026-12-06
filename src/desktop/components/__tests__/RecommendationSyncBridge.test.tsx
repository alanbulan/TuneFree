import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { propertyConfig } from '../../../core/__tests__/propertyConfig';
import type { Song, Playlist } from '../../../core/types';

const mocks = vi.hoisted(() => ({
  library: { favorites: [] as Song[], playlists: [] as Playlist[] },
  getConfig: vi.fn(), sync: vi.fn(), listen: vi.fn(),
}));
vi.mock('../../../core/contexts/LibraryContext', () => ({ useLibraryData: () => mocks.library }));
vi.mock('../../../core/ipc', async (original) => ({
  ...await original<typeof import('../../../core/ipc')>(), isTauri: () => true, listenEvent: mocks.listen,
}));
vi.mock('../../../core/services/recommendation', () => ({
  getLlmConfig: mocks.getConfig, syncRecommendationLibrary: mocks.sync,
  RECOMMENDATION_CHANGED_EVENT: 'tunefree:recommendation-changed',
}));
import { RecommendationSyncBridge } from '../RecommendationSyncBridge';
import { IpcError } from '../../../core/ipc';

const song: Song = { id: '1', source: 'qq', name: '歌曲', artist: '歌手', album: '' };
let ready: () => void;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.library = { favorites: [song], playlists: [] };
  mocks.getConfig.mockResolvedValue({ localRecommendationEnabled: true });
  mocks.sync.mockResolvedValue(true);
  mocks.listen.mockImplementation((_event, handler) => { ready = handler; return Promise.resolve(vi.fn()); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const changed = () => act(() => { window.dispatchEvent(new Event('tunefree:recommendation-changed')); });

describe('推荐曲库同步', () => {
  it('分隔符碰撞的歌曲独立增删并完整上送元数据', async () => {
    mocks.library = { favorites: [], playlists: [] };
    const view = render(<RecommendationSyncBridge />);
    await act(async () => {});
    const left = { ...song, source: 'qq', id: 'a:b' };
    const right = { ...song, source: 'qq:a', id: 'b' };
    mocks.library = { favorites: [left, right], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await act(async () => {});
    expect(mocks.sync.mock.lastCall?.[0].delta.upsertSongs).toEqual([left, right]);
    expect(mocks.sync.mock.lastCall?.[0].delta.addedMemberships).toEqual([
      { containerType: 'favorite', containerId: 'favorites', trackKey: 'qq:a%3Ab' },
      { containerType: 'favorite', containerId: 'favorites', trackKey: 'qq%3Aa:b' },
    ]);
    mocks.library = { favorites: [left], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await act(async () => {});
    expect(mocks.sync.mock.lastCall?.[0].delta.removedMemberships).toEqual([
      { containerType: 'favorite', containerId: 'favorites', trackKey: 'qq%3Aa:b' },
    ]);
  });

  it('含分隔符的歌曲 ID 在全量同步与增量删除时使用同一个原生数据库键', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 30 }), fc.constantFrom(':', '%'),
      async (id, separator) => {
        mocks.sync.mockClear();
        const value = { ...song, id: `${id}${separator}end` };
        mocks.library = { favorites: [value], playlists: [] };
        const view = render(<RecommendationSyncBridge />);
        try {
          await act(async () => {});
          expect(mocks.sync).toHaveBeenCalledOnce();
          const stored = mocks.sync.mock.calls[0][0].favorites[0];
          const nativeKey = [stored.source, stored.id].map(part => String(part)
            .split('').map(char => char === ':' ? '%3A' : char === '%' ? '%25' : char).join('')).join(':');
          mocks.library = { favorites: [], playlists: [] };
          view.rerender(<RecommendationSyncBridge />);
          await act(async () => {});
          expect(mocks.sync.mock.lastCall?.[0].delta.removedMemberships).toEqual([
            { containerType: 'favorite', containerId: 'favorites', trackKey: nativeKey },
          ]);
          mocks.library = { favorites: [value], playlists: [] };
          view.rerender(<RecommendationSyncBridge />);
          await act(async () => {});
          expect(mocks.sync.mock.lastCall?.[0].delta.addedMemberships).toEqual([
            { containerType: 'favorite', containerId: 'favorites', trackKey: nativeKey },
          ]);
        } finally { view.unmount(); }
      }), propertyConfig);
  });

  it('订阅失败仍读取配置，同步失败后用全量重建基线', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.listen.mockRejectedValueOnce(new Error('事件不可用'));
    mocks.sync.mockRejectedValueOnce(new IpcError('BUSY', '初始化'));
    const view = render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(warn).toHaveBeenCalledWith('订阅推荐就绪事件失败', expect.any(Error));
    expect(warn).not.toHaveBeenCalledWith('曲库推荐同步失败', expect.anything());
    mocks.sync.mockRejectedValueOnce(new IpcError('INTERNAL', '写入失败'));
    mocks.library = { ...mocks.library, favorites: [...mocks.library.favorites] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(warn).toHaveBeenCalledWith('曲库推荐同步失败', expect.anything()));
    mocks.library = { ...mocks.library, favorites: [...mocks.library.favorites] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(3));
    expect(mocks.sync.mock.lastCall?.[0]).toMatchObject({ favorites: [song] });
    expect(mocks.sync.mock.lastCall?.[0].delta).toBeUndefined();
  });

  it('新增歌单成员及更新元数据仅发送必要增量，跳过虚拟收藏歌单', async () => {
    mocks.library.playlists = [{ id: 'favorites', name: '我喜欢', createTime: 0, songs: [song] }];
    const view = render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledOnce());
    expect(mocks.sync.mock.lastCall?.[0].playlists).toEqual([]);
    const second = { ...song, id: '2' };
    const playlist = { id: 'p1', name: '夜晚', createTime: 1, songs: [second] };
    mocks.library = { favorites: [song], playlists: [playlist] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
    expect(mocks.sync.mock.lastCall?.[0].delta).toEqual({
      upsertSongs: [second], addedMemberships: [{ containerType: 'playlist', containerId: 'p1', trackKey: 'qq:2' }],
      removedMemberships: [],
    });
    const updated = { ...second, name: '修正后的歌曲' };
    mocks.library = { favorites: [song], playlists: [{ ...playlist, songs: [updated] }] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(3));
    expect(mocks.sync.mock.lastCall?.[0].delta).toEqual({ upsertSongs: [updated], addedMemberships: [], removedMemberships: [] });
    mocks.library = { ...mocks.library, playlists: [...mocks.library.playlists] };
    view.rerender(<RecommendationSyncBridge />);
    await act(async () => {});
    expect(mocks.sync).toHaveBeenCalledTimes(3);
  });

  it('初始化 BUSY 后收到 ready 会自动补做全量同步', async () => {
    mocks.getConfig.mockRejectedValueOnce(new IpcError('BUSY', '初始化'));
    render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.getConfig).toHaveBeenCalledOnce());
    expect(mocks.sync).not.toHaveBeenCalled();
    act(() => ready());
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledWith(expect.objectContaining({ favorites: [song] })));
  });

  it('禁用后启用、清空后都重新同步完整曲库', async () => {
    mocks.getConfig.mockResolvedValueOnce({ localRecommendationEnabled: false });
    render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.getConfig).toHaveBeenCalledOnce());
    expect(mocks.sync).not.toHaveBeenCalled();
    changed();
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    changed();
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
    for (const [snapshot] of mocks.sync.mock.calls) {
      expect(snapshot.favorites).toEqual([song]);
      expect(snapshot.delta).toBeUndefined();
    }
  });

  it('并发修改再撤销时，不把过期的增量当作新基线', async () => {
    const view = render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledOnce());
    let complete: (synced: boolean) => void = () => {};
    mocks.sync.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    mocks.library = { favorites: [], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
    expect(mocks.sync.mock.calls[1][0].delta.removedMemberships).toHaveLength(1);
    mocks.library = { favorites: [song], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await act(async () => complete(true));
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(3));
    expect(mocks.sync.mock.calls[2][0]).toMatchObject({ favorites: [song] });
    expect(mocks.sync.mock.calls[2][0].delta).toBeUndefined();
  });

  it('后端禁用返回 false 时不推进同步基线', async () => {
    mocks.sync.mockResolvedValueOnce(false);
    const view = render(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledOnce());
    mocks.library = { favorites: [song, { ...song, id: '2' }], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(2));
    expect(mocks.sync.mock.calls[1][0].favorites).toHaveLength(2);
    expect(mocks.sync.mock.calls[1][0].delta).toBeUndefined();
  });

  it('首次同步遇到 BUSY/DATABASE/IO 会按指数退避重试，成功后停止并在上限后放弃', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.sync
      .mockRejectedValueOnce(new IpcError('BUSY', '数据正忙'))
      .mockRejectedValueOnce(new IpcError('DATABASE', '读写失败'))
      .mockRejectedValueOnce(new IpcError('IO', '磁盘忙'))
      .mockResolvedValueOnce(true);
    render(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(mocks.sync).toHaveBeenCalledTimes(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(mocks.sync).toHaveBeenCalledTimes(4);

    // 成功后不再继续退避重试
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.sync).toHaveBeenCalledTimes(4);
  });

  it('连续可重试错误达到最大重试次数后停止，卸载和依赖变化会取消挂起重试', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.sync.mockRejectedValue(new IpcError('DATABASE', '持续失败'));
    const view = render(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.sync).toHaveBeenCalledTimes(1);

    // 6 次退避延迟: 2s, 4s, 8s, 16s, 32s, 60s
    for (const delay of [2000, 4000, 8000, 16_000, 32_000, 60_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    }
    expect(mocks.sync).toHaveBeenCalledTimes(7);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(mocks.sync).toHaveBeenCalledTimes(7);

    // 依赖变化会取消上一轮定时器并重新开始计数，卸载也会取消定时器
    mocks.library = { favorites: [song, { ...song, id: '2' }], playlists: [] };
    view.rerender(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.sync).toHaveBeenCalledTimes(8);
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.sync).toHaveBeenCalledTimes(8);
    expect(warn).toHaveBeenCalled();
  });

  it('读取配置返回 BUSY 时按退避自动重试，非 BUSY 错误仅记告警不重试', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.getConfig
      .mockRejectedValueOnce(new IpcError('BUSY', '正忙'))
      .mockResolvedValueOnce({ localRecommendationEnabled: true });
    const view = render(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    expect(mocks.getConfig).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.getConfig).toHaveBeenCalledTimes(2);
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    view.unmount();

    mocks.getConfig.mockReset().mockRejectedValueOnce(new IpcError('INTERNAL', '读取配置失败'));
    render(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    expect(warn).toHaveBeenCalledWith('读取推荐同步状态失败', expect.any(IpcError));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(mocks.getConfig).toHaveBeenCalledTimes(1);
  });

  it('读取配置持续 BUSY 达到重试上限后停止，不会无限轮询', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.getConfig.mockRejectedValue(new IpcError('BUSY', '正忙'));
    render(<RecommendationSyncBridge />);
    await act(async () => { await Promise.resolve(); });
    for (const delay of [2000, 4000, 8000, 16_000, 32_000, 60_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    }
    expect(mocks.getConfig).toHaveBeenCalledTimes(7);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(mocks.getConfig).toHaveBeenCalledTimes(7);
    expect(warn).not.toHaveBeenCalled();
  });
});
