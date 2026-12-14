import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryProvider } from '../../../../core/contexts/LibraryContext';
import { LIBRARY_KEY } from '../../../../core/contexts/libraryStorage';
import { IpcError } from '../../../../core/ipc';
import { importPlaylist } from '../../../../core/services/playlistImport';
import { deferred } from '../../../../core/__tests__/deferred';
import type { PlayMode, Song } from '../../../../core/types';
import type { OfflineDownloadMeta } from '../../../../core/services/offlineDownloads';
import FavoritesView from '../FavoritesView';
import DownloadsView from '../DownloadsView';
import DesktopLibrary from '../DesktopLibrary';

const mocks = vi.hoisted(() => ({ play: vi.fn(), toast: vi.fn(), prompt: vi.fn(), confirm: vi.fn(), list: vi.fn(),
  remove: vi.fn(), invoke: vi.fn(), tauri: true, changed: null as null | ((path?: string) => void), unsubscribe: vi.fn(),
  toggleMode: vi.fn(), playMode: 'sequence' as PlayMode, saveMatch: vi.fn() }));
vi.mock('../../../../core/contexts/PlayerContext', () => ({
  usePlayerActions: () => ({ playQueue: mocks.play, playSong: mocks.play, togglePlayMode: mocks.toggleMode }),
  usePlayerNowPlaying: () => ({ currentSong: null, isPlaying: false }),
  usePlayerQueueState: () => ({ queue: [], playMode: mocks.playMode }),
  usePlayerPlayMode: () => ({ playMode: mocks.playMode }) }));
vi.mock('../../../../core/ipc', async (original) => ({ ...await original<typeof import('../../../../core/ipc')>(), isTauri: () => mocks.tauri, invokeCommand: mocks.invoke }));
vi.mock('../../../../core/services/recommendation', async (original) => ({ ...await original<typeof import('../../../../core/services/recommendation')>(), logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../core/services/playlistImport', async (original) => ({ ...await original<typeof import('../../../../core/services/playlistImport')>(), importPlaylist: vi.fn() }));
vi.mock('../../../../core/services/offlineDownloads', async (original) => ({ ...await original<typeof import('../../../../core/services/offlineDownloads')>(),
  listOfflineDownloads: mocks.list, deleteOfflineDownload: mocks.remove,
  notifyOfflineChanged: (path?: string) => mocks.changed?.(path),
  subscribeOfflineDownloads: (callback: (path?: string) => void) => { mocks.changed = callback; return mocks.unsubscribe; } }));
vi.mock('../../../../core/services/downloadMatch', () => ({ saveDownloadMatch: mocks.saveMatch }));
vi.mock('../DownloadSongMatcher', () => ({ default: ({ items, onClose }: { items: OfflineDownloadMeta[]; onClose: () => void }) =>
  <div role="dialog"><span>{items.length} 条待匹配</span><button onClick={onClose}>关闭模拟匹配</button></div> }));
vi.mock('../../../components/ToastHost', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('../../../components/DialogHost', () => ({ useDesktopDialog: () => ({ confirmDialog: mocks.confirm, promptDialog: mocks.prompt }) }));

const song: Song = { id: '1', name: '夜曲', artist: '歌手', album: '', source: 'qq', pic: 'https://img.test/a.jpg' };
const ready = async () => { await act(async () => {}); };
const renderPlaylists = () => render(<DesktopLibrary activeView="playlists" />, { wrapper: LibraryProvider });
const setLibrary = () => localStorage.setItem(LIBRARY_KEY, JSON.stringify({ favorites: [song],
  playlists: [{ id: 'p1', name: '夜晚', createTime: 1, songs: [song] }, { id: 'p2', name: '', createTime: 2, songs: [] }] }));
const second: Song = { ...song, id: '2', name: '告白气球' };
/** 两首收藏 + 含两首的歌单，用于验证拖拽排序确实改动了曲库顺序。 */
const setSortableLibrary = () => localStorage.setItem(LIBRARY_KEY, JSON.stringify({
  favorites: [song, second],
  playlists: [{ id: 'p1', name: '夜晚', createTime: 1, songs: [song, second] }],
}));
const songNames = (scope: ParentNode = document) =>
  [...scope.querySelectorAll('.song-row .song-title')].map((node) => node.textContent);
/** 模拟一次从第 from 行拖到第 to 行的完整手势。 */
const dragRow = (from: number, to: number) => {
  const rows = [...document.querySelectorAll('.song-row')];
  const data = new Map<string, string>();
  const dataTransfer = {
    effectAllowed: '', dropEffect: '',
    setData: (key: string, value: string) => data.set(key, value),
    getData: (key: string) => data.get(key) ?? '',
  };
  fireEvent.dragStart(rows[from], { dataTransfer });
  fireEvent.dragOver(rows[to], { dataTransfer });
  fireEvent.drop(rows[to], { dataTransfer });
};
const failWrites = () => {
  const storage = localStorage; vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage),
    setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
};
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); mocks.tauri = true; mocks.changed = null; mocks.playMode = 'sequence';
  mocks.invoke.mockReset().mockResolvedValue('C:/Music'); mocks.list.mockReset().mockResolvedValue([]);
  mocks.remove.mockReset().mockResolvedValue(undefined); mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.saveMatch.mockReset().mockResolvedValue(undefined);
  mocks.prompt.mockReset().mockResolvedValue('新名字');
  vi.mocked(importPlaylist).mockReset().mockResolvedValue({ name: '导入歌单', songs: [song] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('歌单与收藏页面', () => {
  it('空目录保留回填入口并说明需要本地记录', async () => {
    render(<DownloadsView />); await ready();
    expect(screen.getByRole('button', { name: '回填歌曲信息（0）' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('当前目录有本地歌曲记录后，即可回填平台歌曲信息。')).toBeTruthy();
  });

  it('创建、打开、播放、收藏、移除歌曲和返回列表都更新真实曲库', async () => {
    setLibrary(); renderPlaylists();
    mocks.prompt.mockResolvedValueOnce(null).mockResolvedValueOnce('   ');
    fireEvent.click(screen.getByRole('button', { name: '新建歌单' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '新建歌单' })); await ready();
    expect(mocks.toast).not.toHaveBeenCalled();
    mocks.prompt.mockResolvedValueOnce(' 新歌单 ');
    fireEvent.click(screen.getByRole('button', { name: '新建歌单' })); await ready();
    expect(screen.getByRole('button', { name: /新歌单.*打开/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /夜晚.*打开/ }));
    fireEvent.click(screen.getByRole('button', { name: '立即播放 夜曲' })); expect(mocks.play).toHaveBeenCalledWith([song], song);
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' }));
    expect(mocks.toast).toHaveBeenLastCalledWith('已取消收藏', 'success', expect.anything());
    act(() => mocks.toast.mock.lastCall![2].onClick());
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' }));
    fireEvent.click(screen.getByRole('button', { name: '收藏歌曲 夜曲' }));
    fireEvent.click(screen.getByRole('button', { name: '从歌单移除 夜曲' }));
    expect(screen.getByText('这个歌单还没有歌曲')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '← 返回歌单列表' }));
    expect(screen.getByRole('button', { name: /夜晚.*0 首/ })).toBeTruthy();
  });

  it('重命名和删除经过确认，取消和同名不修改数据', async () => {
    setLibrary(); renderPlaylists(); fireEvent.click(screen.getByRole('button', { name: /夜晚.*打开/ }));
    mocks.prompt.mockResolvedValueOnce(null).mockResolvedValueOnce('夜晚');
    for (let i = 0; i < 2; i++) { fireEvent.click(screen.getByRole('button', { name: '重命名' })); await ready(); }
    expect(mocks.toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重命名' })); await ready();
    expect(screen.getByRole('heading', { name: '新名字' })).toBeTruthy();
    mocks.confirm.mockResolvedValueOnce(false); fireEvent.click(screen.getByRole('button', { name: '删除歌单' })); await ready();
    expect(screen.getByRole('heading', { name: '新名字' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除歌单' })); await ready();
    expect(screen.queryByRole('button', { name: /新名字.*打开/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /未命名歌单.*打开/ }));
    fireEvent.click(screen.getByRole('button', { name: '重命名' })); await ready();
    expect(mocks.prompt).toHaveBeenLastCalledWith(expect.objectContaining({ message: '为「未命名歌单」输入新的名称。' }));
  });

  it('打开导入弹窗后输入法合成不导入，导入中阻止重复提交与关闭，失败保留用户输入', async () => {
    renderPlaylists();
    fireEvent.click(screen.getByRole('button', { name: '导入在线歌单' }));
    const input = screen.getByPlaceholderText('歌单链接或 ID');
    fireEvent.keyDown(input, { key: 'Enter' }); expect(importPlaylist).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '123' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true }); expect(importPlaylist).not.toHaveBeenCalled();
    const pending = deferred<{ name: string; songs: Song[] }>(); vi.mocked(importPlaylist).mockReturnValueOnce(pending.promise);
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.keyDown(input, { key: 'Enter' }); expect(importPlaylist).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '导入中…' }).hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '导入在线歌单' })).toBeTruthy();
    await act(async () => pending.resolve({ name: '在线歌单', songs: [song] }));
    expect(screen.queryByRole('dialog', { name: '导入在线歌单' })).toBeNull();
    expect(screen.getByRole('button', { name: /在线歌单.*打开/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '导入在线歌单' }));
    const retryInput = screen.getByPlaceholderText('歌单链接或 ID');
    fireEvent.change(retryInput, { target: { value: 'bad' } }); vi.mocked(importPlaylist).mockRejectedValueOnce(new Error('歌曲不可用'));
    fireEvent.click(screen.getByRole('button', { name: '导入' })); await ready();
    expect((retryInput as HTMLInputElement).value).toBe('bad'); expect(mocks.toast.mock.lastCall![1]).toBe('error');
    fireEvent.click(screen.getByLabelText('音乐平台')); fireEvent.click(screen.getByRole('option', { name: 'QQ音乐' }));
    fireEvent.click(screen.getByRole('button', { name: '导入' })); await ready(); expect(importPlaylist).toHaveBeenLastCalledWith('qq', 'bad');
    fireEvent.click(screen.getByRole('button', { name: '导入在线歌单' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '导入在线歌单' })).toBeNull();
  });

  it('写入失败时创建、导入、重命名、删除和收藏不报告成功', async () => {
    setLibrary(); renderPlaylists(); failWrites();
    mocks.prompt.mockResolvedValueOnce('失败');
    fireEvent.click(screen.getByRole('button', { name: '新建歌单' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '导入在线歌单' }));
    fireEvent.change(screen.getByPlaceholderText('歌单链接或 ID'), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: '导入' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /夜晚.*打开/ }));
    fireEvent.click(screen.getByRole('button', { name: '重命名' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '删除歌单' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' })); expect(mocks.toast).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: '夜晚' })).toBeTruthy();
  });

  it('收藏页点歌把整份收藏放进队列，撤销可用，存储失败保留当前收藏', () => {
    setLibrary(); render(<FavoritesView />, { wrapper: LibraryProvider });
    // 与歌单详情一致：点一首歌 = 以整份列表为队列，并从这首开始播。
    fireEvent.click(screen.getByRole('button', { name: '立即播放 夜曲' }));
    expect(mocks.play).toHaveBeenCalledWith([expect.objectContaining({ name: '夜曲' })], song);
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' })); expect(screen.getByText('暂无收藏歌曲')).toBeTruthy();
    act(() => mocks.toast.mock.lastCall![2].onClick()); expect(screen.getByText('夜曲')).toBeTruthy();
    mocks.toast.mockClear(); failWrites(); fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' }));
    expect(mocks.toast).not.toHaveBeenCalled(); expect(screen.getByText('夜曲')).toBeTruthy();
  });

  it('收藏列表可拖拽调整顺序，改完的顺序会落盘', () => {
    setSortableLibrary(); render(<FavoritesView />, { wrapper: LibraryProvider });
    expect(songNames()).toEqual(['夜曲', '告白气球']);

    dragRow(0, 1);

    expect(songNames()).toEqual(['告白气球', '夜曲']);
    expect(JSON.parse(localStorage.getItem(LIBRARY_KEY)!).favorites.map((item: Song) => item.name))
      .toEqual(['告白气球', '夜曲']);
  });

  it('收藏页播放全部从第一首开始，随机播放先切到随机模式再从随机一首开始', () => {
    setSortableLibrary(); vi.spyOn(Math, 'random').mockReturnValue(0.75);
    const view = render(<FavoritesView />, { wrapper: LibraryProvider });
    expect(screen.getByText('2 首歌曲')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '播放全部' }));
    expect(mocks.play).toHaveBeenLastCalledWith([song, second], song);
    // 顺序 → 单曲循环 → 随机：从顺序模式需要轮换两次。
    fireEvent.click(screen.getByRole('button', { name: '随机播放' }));
    expect(mocks.toggleMode).toHaveBeenCalledTimes(2); expect(mocks.play).toHaveBeenLastCalledWith([song, second], second);
    mocks.toggleMode.mockClear(); mocks.playMode = 'loop'; view.rerender(<FavoritesView />);
    fireEvent.click(screen.getByRole('button', { name: '随机播放' })); expect(mocks.toggleMode).toHaveBeenCalledTimes(1);
    mocks.toggleMode.mockClear(); mocks.playMode = 'shuffle'; view.rerender(<FavoritesView />);
    fireEvent.click(screen.getByRole('button', { name: '随机播放' })); expect(mocks.toggleMode).not.toHaveBeenCalled();
    expect(mocks.play).toHaveBeenCalledTimes(4);
  });

  it('空列表禁用播放全部与随机播放，歌单详情（含我喜欢）同样提供两个按钮', () => {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify({ favorites: [], playlists: [] }));
    const view = render(<FavoritesView />, { wrapper: LibraryProvider });
    expect(screen.getByRole('button', { name: '播放全部' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '随机播放' }).hasAttribute('disabled')).toBe(true);
    view.unmount(); setLibrary(); renderPlaylists();
    fireEvent.click(screen.getByRole('button', { name: /夜晚.*打开/ }));
    fireEvent.click(screen.getByRole('button', { name: '播放全部' })); expect(mocks.play).toHaveBeenLastCalledWith([song], song);
    fireEvent.click(screen.getByRole('button', { name: '← 返回歌单列表' }));
    fireEvent.click(screen.getByRole('button', { name: /未命名歌单.*打开/ }));
    expect(screen.getByRole('button', { name: '随机播放' }).hasAttribute('disabled')).toBe(true);
  });

  it('歌单详情同样可拖拽排序', () => {
    setSortableLibrary(); renderPlaylists();
    fireEvent.click(screen.getByText('夜晚'));
    expect(songNames()).toEqual(['夜曲', '告白气球']);

    dragRow(1, 0);

    expect(songNames()).toEqual(['告白气球', '夜曲']);
    expect(JSON.parse(localStorage.getItem(LIBRARY_KEY)!).playlists[0].songs.map((item: Song) => item.name))
      .toEqual(['告白气球', '夜曲']);
  });
});

const download = (i: number): OfflineDownloadMeta => ({ filename: `${i}.mp3`, entryId: `A:${i}`, song: { ...song, id: String(i), name: `下载 ${i}`, source: i === 1 ? 'unknown' : 'qq' },
  quality: i === 1 ? 'flac24bit' : i === 2 ? 'flac' : '320k', createTime: 1000, size: 1024 * i });

describe('下载页面', () => {
  it('从批量或单曲入口匹配，并保护撤销确认与列表版本', async () => {
    const local: OfflineDownloadMeta = { ...download(20), song: { ...song, id: 'local-20', name: '本地测试', source: 'local' } };
    const matched: OfflineDownloadMeta = { ...download(21), song: { ...song, id: 'platform-21', name: '平台测试', source: 'netease' },
      originalSong: { ...song, id: 'local-21', name: '平台测试', source: 'local' } };
    mocks.list.mockResolvedValue([local, matched]);
    render(<DownloadsView />); await ready();

    fireEvent.click(screen.getByRole('button', { name: '回填歌曲信息（1）' }));
    expect(screen.getByText('1 条待匹配')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭模拟匹配' }));
    fireEvent.click(screen.getByRole('button', { name: '匹配平台歌曲 本地测试' }));
    expect(screen.getByText('1 条待匹配')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭模拟匹配' }));

    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: '撤销匹配 平台测试' })); await ready();
    expect(mocks.saveMatch).not.toHaveBeenCalled();

    const pending = deferred<boolean>(); mocks.confirm.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '撤销匹配 平台测试' }));
    act(() => mocks.changed?.()); await ready();
    await act(async () => pending.resolve(true));
    expect(mocks.saveMatch).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenLastCalledWith('下载列表已更新，请重新确认', 'warning');

    fireEvent.click(screen.getByRole('button', { name: '撤销匹配 平台测试' })); await ready();
    expect(mocks.saveMatch).toHaveBeenCalledWith(matched, null);
    expect(mocks.toast).toHaveBeenLastCalledWith('已撤销歌曲匹配', 'success');

    mocks.saveMatch.mockRejectedValueOnce(new IpcError('IO', '撤销失败'));
    fireEvent.click(screen.getByRole('button', { name: '撤销匹配 平台测试' })); await ready();
    expect(mocks.toast).toHaveBeenLastCalledWith('撤销失败', 'error', undefined);
  });

  it('分页、播放和确认删除后收敛页码，目录以后端读取结果为准', async () => {
    const items = Array.from({ length: 11 }, (_, i) => download(i)); mocks.list.mockResolvedValue(items);
    render(<DownloadsView />); await ready();
    expect(screen.getByText('C:/Music')).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: '打开文件夹' })); await ready();
    expect(mocks.invoke).toHaveBeenCalledWith('open_download_dir');
    fireEvent.click(screen.getByRole('button', { name: '播放全部' })); expect(mocks.play).toHaveBeenCalledWith(items.map((item) => item.song), items[0].song);
    fireEvent.click(screen.getByRole('button', { name: '播放 下载 0' })); expect(mocks.play).toHaveBeenCalledWith(items[0].song);
    fireEvent.click(screen.getByRole('button', { name: '离线条目下一页' })); expect(screen.getByText('第 2 / 2 页')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '离线条目上一页' })); expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '离线条目下一页' }));
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 10' })); await ready();
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 10' })); await ready();
    expect(mocks.remove).toHaveBeenCalledWith(items[10]); expect(mocks.toast).toHaveBeenLastCalledWith('已删除本地文件', 'success');
    mocks.list.mockResolvedValueOnce(items.slice(0, 10)); await act(async () => mocks.changed?.());
    expect(screen.getByRole('button', { name: '离线条目下一页' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('下载 0')).toBeTruthy();
  });

  it('更改目录后必须重新确认同名文件，旧目录和扫描结果晚到不覆盖新目录', async () => {
    const oldPath = deferred<string>(); const oldScan = deferred<OfflineDownloadMeta[]>();
    const replacement = { ...download(1), filename: '0.mp3', entryId: 'B:0' };
    mocks.invoke.mockReturnValueOnce(oldPath.promise);
    mocks.list.mockResolvedValueOnce([download(0)]).mockReturnValueOnce(oldScan.promise);
    const confirm = deferred<boolean>(); mocks.confirm.mockReturnValueOnce(confirm.promise);
    render(<DownloadsView />); await ready();
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 0' }));
    act(() => mocks.changed?.('D:/New'));
    expect(screen.queryByText('下载 0')).toBeNull();
    mocks.list.mockResolvedValueOnce([replacement]); await act(async () => mocks.changed?.());
    await act(async () => { oldScan.resolve([download(0)]); oldPath.resolve('C:/Music'); confirm.resolve(true); });
    expect(mocks.remove).not.toHaveBeenCalled(); expect(screen.getByText('D:/New')).toBeTruthy();
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('重新确认'), 'warning');
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 1' })); await ready();
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(replacement);
  });

  it('目录失效提供重新选择，取消静默，选目录失败不重复嵌套弹窗', async () => {
    mocks.list.mockResolvedValue([download(0)]); render(<DownloadsView />); await ready();
    mocks.invoke.mockRejectedValueOnce(new IpcError('DOWNLOAD_DIR_INVALID', '目录失效'));
    fireEvent.click(screen.getByRole('button', { name: '打开文件夹' })); await ready();
    const select = mocks.toast.mock.lastCall![2].onClick;
    mocks.invoke.mockResolvedValueOnce(null); await act(async () => select()); expect(screen.getByText('C:/Music')).toBeTruthy();
    mocks.invoke.mockResolvedValueOnce('D:/New'); await act(async () => select()); expect(screen.getByText('D:/New')).toBeTruthy();
    expect(mocks.list).toHaveBeenCalledTimes(2);
    mocks.invoke.mockRejectedValueOnce(new IpcError('IO', '选择失败')); await act(async () => select());
    expect(mocks.toast).toHaveBeenLastCalledWith('选择失败', 'error');
    mocks.remove.mockRejectedValueOnce(new IpcError('CANCELLED', '取消')); mocks.toast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 0' })); await ready(); expect(mocks.toast).not.toHaveBeenCalled();
    mocks.remove.mockRejectedValueOnce(new IpcError('IO', '文件占用'));
    fireEvent.click(screen.getByRole('button', { name: '删除 下载 0' })); await ready(); expect(mocks.toast).toHaveBeenLastCalledWith('文件占用', 'error', undefined);
  });

  it('扫描失败显示错误，卸载后迟到结果或事件不改变页面', async () => {
    mocks.tauri = false; mocks.list.mockRejectedValueOnce(new IpcError('IO', '扫描失败'));
    const view = render(<DownloadsView />); await ready();
    expect(screen.getByText('暂无离线条目')).toBeTruthy(); expect(mocks.toast).toHaveBeenLastCalledWith('扫描失败', 'error');
    view.unmount(); expect(mocks.unsubscribe).toHaveBeenCalled();
    mocks.tauri = true; const pending = deferred<OfflineDownloadMeta[]>(); const directory = deferred<string>();
    mocks.list.mockReturnValueOnce(pending.promise); mocks.invoke.mockReturnValueOnce(directory.promise);
    const next = render(<DownloadsView />); next.unmount();
    await act(async () => { pending.resolve([download(1)]); directory.resolve('late'); });
    const rejected = deferred<OfflineDownloadMeta[]>(); mocks.list.mockReturnValueOnce(rejected.promise);
    mocks.invoke.mockRejectedValueOnce(new Error('dir')); const last = render(<DownloadsView />); last.unmount();
    mocks.toast.mockClear(); await act(async () => rejected.reject(new Error('late'))); expect(mocks.toast).not.toHaveBeenCalled();
  });
});
