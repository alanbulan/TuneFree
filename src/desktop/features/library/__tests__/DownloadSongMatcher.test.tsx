import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineDownloadMeta } from '../../../../core/ipc/types';
import type { Song } from '../../../../core/types';
import DownloadSongMatcher from '../DownloadSongMatcher';

const mocks = vi.hoisted(() => ({ search: vi.fn(), enrich: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock('../../../../core/services/api', async (load) => ({ ...await load<typeof import('../../../../core/services/api')>(), searchSongs: mocks.search }));
vi.mock('../../../../core/services/downloadMatch', () => ({ enrichMatch: mocks.enrich, saveDownloadMatch: mocks.save }));
vi.mock('../../../components/ToastHost', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

const local: Song = {
  id: 'local-1', source: 'local', name: '星空', artist: '歌手甲', album: '现场专辑', durationSeconds: 199,
};
const candidate: Song = {
  id: '123', source: 'netease', name: '星空', artist: '歌手甲', album: '现场专辑', durationSeconds: 200,
};
const item: OfflineDownloadMeta = {
  entryId: 'entry-1', filename: 'album-track.flac', song: local, quality: 'flac', createTime: 1, size: 50,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.search.mockResolvedValue([candidate]);
  mocks.enrich.mockResolvedValue({ ...candidate, lrc: '[00:00]本地匹配的歌词' });
  mocks.save.mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('DownloadSongMatcher', () => {
  it('搜索平台，确认前取同源歌词并仅在用户确认后写入', async () => {
    const onClose = vi.fn();
    render(<DownloadSongMatcher items={[item]} onClose={onClose} />);
    expect((screen.getByRole('textbox', { name: '歌曲搜索关键词' }) as HTMLInputElement).value).toBe('星空 歌手甲');
    await screen.findByRole('button', { name: '匹配 星空 歌手甲' });
    expect(mocks.search).toHaveBeenCalledWith('星空 歌手甲', 'netease', 1, expect.any(AbortSignal));
    expect(screen.getByText(/专辑与时长吻合/).textContent).toBe(' · 专辑与时长吻合');
    fireEvent.click(screen.getByRole('button', { name: '匹配 星空 歌手甲' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(item, { ...candidate, lrc: '[00:00]本地匹配的歌词' }));
    expect(mocks.enrich).toHaveBeenCalledWith(candidate, 'flac', expect.any(AbortSignal));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('跳过按顺序进入下一首，不触碰当前文件', async () => {
    const onClose = vi.fn();
    const next: OfflineDownloadMeta = { ...item, entryId: 'entry-2', filename: 'second.mp3' };
    render(<DownloadSongMatcher items={[item, next]} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));
    expect(await screen.findByText(/第 2 \/ 2 首/)).toBeTruthy();
    expect(screen.getByText('second.mp3')).toBeTruthy();
    expect(mocks.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('搜索失败后允许用相同关键词和音源重试', async () => {
    mocks.search.mockRejectedValueOnce(new Error('暂时不可用'));
    render(<DownloadSongMatcher items={[item]} onClose={vi.fn()} />);
    await screen.findByText('搜索暂不可用，请重试或切换音源');
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByRole('button', { name: '匹配 星空 歌手甲' })).toBeTruthy();
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });

  it('允许修改关键词与音源，处理搜索和匹配失败并支持关闭', async () => {
    const onClose = vi.fn();
    const first: Song = { ...candidate, id: 'qq-1', source: 'qq' };
    const second: Song = { ...candidate, id: 'qq-2', name: '星空现场', source: 'qq' };
    mocks.search.mockRejectedValueOnce(new Error('上游不可用')).mockResolvedValue([second, first]);
    mocks.enrich.mockRejectedValueOnce(new Error('元数据不可用'));
    render(<DownloadSongMatcher items={[item]} onClose={onClose} />);
    expect(await screen.findByText('搜索暂不可用，请重试或切换音源')).toBeTruthy();

    const input = screen.getByRole('textbox', { name: '歌曲搜索关键词' });
    fireEvent.change(input, { target: { value: '人工关键词' } });
    fireEvent.change(screen.getByRole('combobox', { name: '匹配搜索音源' }), { target: { value: 'qq' } });
    expect(await screen.findByRole('button', { name: '匹配 星空 歌手甲' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '匹配 星空现场 歌手甲' })).toBeTruthy();
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(mocks.search).toHaveBeenCalledTimes(3));
    expect(mocks.search).toHaveBeenLastCalledWith('人工关键词', 'qq', 1, expect.any(AbortSignal));

    fireEvent.click(await screen.findByRole('button', { name: '匹配 星空 歌手甲' }));
    expect(await screen.findByText('元数据不可用')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
