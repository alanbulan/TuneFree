import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '../../../../core/__tests__/deferred';
import { importPlaylist, type ImportedPlaylistPayload } from '../../../../core/services/playlistImport';
import { PlaylistImportModal } from '../PlaylistViewParts';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../../components/ToastHost', () => ({ useToast: () => ({ showToast: toast }) }));
vi.mock('../../../../core/services/playlistImport', async (original) => ({
  ...await original<typeof import('../../../../core/services/playlistImport')>(), importPlaylist: vi.fn(),
}));

const song = { id: '1', source: 'netease', name: '短曲', artist: '歌手', album: '专辑', durationSeconds: 62 };
const complete = { name: '在线歌单', songs: [song, { ...song, id: '2' }] };
const partial = { name: '在线歌单', songs: [song], gaps: { missing: 1, unavailable: 1, duplicates: 2 } };
const open = () => {
  const save = vi.fn().mockReturnValue(true);
  const close = vi.fn();
  const { unmount } = render(<PlaylistImportModal onSave={save} onClose={close} />);
  const input = screen.getByPlaceholderText('歌单链接或 ID');
  fireEvent.change(input, { target: { value: '123' } });
  fireEvent.click(screen.getByRole('button', { name: '导入' }));
  return { save, close, input, unmount };
};

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

it('显示未读、不可用、重复数，回车不提交部分结果，明确选择后保存', async () => {
  vi.mocked(importPlaylist).mockResolvedValue(partial);
  const { input, save, close } = open();
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('缺失 1 首。1 首不可用。已排除 2 首重复歌曲。');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(save).not.toHaveBeenCalled();
  expect(importPlaylist).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '仅导入这 1 首' }));
  expect(save).toHaveBeenCalledWith(partial.name, [song]);
  expect(close).toHaveBeenCalledOnce();
});

it('重试期间不得确认旧结果，成功后只保存新结果', async () => {
  const pending = deferred<ImportedPlaylistPayload>();
  const retry = vi.fn(() => pending.promise);
  vi.mocked(importPlaylist).mockResolvedValue({ ...partial, gaps: { missing: 1, unavailable: 0, duplicates: 0, retry } });
  const { save, close } = open();
  fireEvent.click(await screen.findByRole('button', { name: '重试缺失曲目' }));
  expect(screen.getByRole('button', { name: '仅导入这 1 首' }).hasAttribute('disabled')).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await act(async () => pending.resolve(complete));
  expect(importPlaylist).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(complete.name, complete.songs);
  expect(save).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('未知总数不默认保存，修改来源或输入后移除旧结果', async () => {
  vi.mocked(importPlaylist).mockResolvedValue({ ...partial, gaps: { missing: null, unavailable: 0, duplicates: 0 } });
  const { input, save, close } = open();
  expect((await screen.findByRole('status')).textContent).toContain('无法核对总数');
  fireEvent.change(input, { target: { value: '456' } });
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '导入' }));
  await screen.findByRole('status');
  fireEvent.click(screen.getByLabelText('音乐平台'));
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'QQ音乐' })); });
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(close).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

it('关闭页面后不自动保存迟到的歌单', async () => {
  const pending = deferred<ImportedPlaylistPayload>();
  vi.mocked(importPlaylist).mockReturnValue(pending.promise);
  const { save, unmount } = open();
  unmount();
  await act(async () => pending.resolve(complete));
  expect(save).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});

it('全部缺失的结果只能重试或关闭，不能导入空歌单', async () => {
  vi.mocked(importPlaylist).mockResolvedValue({ ...partial, songs: [], gaps: { ...partial.gaps, retry: vi.fn() } });
  const { close, save } = open();
  await screen.findByRole('status');
  expect(screen.queryByRole('button', { name: /仅导入/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '关闭预览' }));
  expect(close).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});
