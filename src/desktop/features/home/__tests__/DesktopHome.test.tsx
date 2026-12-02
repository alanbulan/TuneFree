import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryProvider } from '../../../../core/contexts/LibraryContext';
import { getTopListDetail, getTopLists } from '../../../../core/services/api';
import { searchSongsByContext } from '../../../../core/services/contextSearch';
import { saveRecommendationFeedback } from '../../../../core/services/recommendation';
import { IpcError } from '../../../../core/ipc';
import { deferred } from '../../../../core/__tests__/deferred';
import type { Song, TopList } from '../../../../core/types';
import DesktopHome from '../DesktopHome';
import { ContextSearchPanel } from '../HomePanels';
import { useRecommendationJob } from '../useRecommendationJob';

const mocks = vi.hoisted(() => ({ play: vi.fn(), toast: vi.fn(), remove: vi.fn(), refresh: vi.fn(), navigate: vi.fn(), busy: vi.fn() }));
vi.mock('../../../../core/contexts/PlayerContext', () => ({ usePlayerActions: () => ({ playQueue: mocks.play }),
  usePlayerNowPlaying: () => ({ currentSong: { id: 'playing', name: '灵感', artist: '歌手', album: '', source: 'qq' }, isPlaying: true }) }));
vi.mock('../../../../core/services/api', async (original) => ({ ...await original<typeof import('../../../../core/services/api')>(), getTopLists: vi.fn(), getTopListDetail: vi.fn() }));
vi.mock('../../../../core/services/contextSearch', async (original) => ({
  ...await original<typeof import('../../../../core/services/contextSearch')>(),
  searchSongsByContext: vi.fn(),
}));
vi.mock('../../../../core/services/recommendation', async (original) => ({ ...await original<typeof import('../../../../core/services/recommendation')>(),
  saveRecommendationFeedback: vi.fn(), logRecommendationEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../components/ToastHost', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('../useRecommendationJob', () => ({ useRecommendationJob: vi.fn() }));

const song: Song = { id: '1', name: '夜曲', artist: '歌手', album: '专辑', source: 'netease', pic: 'https://p.test/1.jpg' };
const chart: TopList = { id: 'chart', name: '热歌榜', coverImgUrl: 'https://p.test/chart.jpg', updateFrequency: '每日更新' };
const renderHome = () => render(<DesktopHome onViewChange={mocks.navigate} onAiBusyChange={mocks.busy} />, { wrapper: LibraryProvider });
const selectSource = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const ready = async () => { await act(async () => {}); };
let day = 0;
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); vi.setSystemTime(new Date(2030, 0, ++day, 20));
  vi.mocked(getTopLists).mockReset().mockResolvedValue([chart, { id: 'empty', name: '新歌榜' }]);
  vi.mocked(getTopListDetail).mockReset().mockResolvedValue([song]);
  vi.mocked(searchSongsByContext).mockReset().mockResolvedValue([song]);
  vi.mocked(saveRecommendationFeedback).mockReset().mockResolvedValue(undefined);
  vi.mocked(useRecommendationJob).mockReturnValue({ songs: [], loading: false, initializing: false, error: '', removeSong: mocks.remove,
    refresh: mocks.refresh, running: false, waiting: false, disabled: false });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('首页榜单与操作', () => {
  it('未配置画像的入口导航到 AI 设置，统计数字可点击直达收藏与歌单', async () => {
    renderHome();
    fireEvent.click(await screen.findByRole('button', { name: '配置 AI' }));
    expect(mocks.navigate).toHaveBeenCalledWith('settings');
    fireEvent.click(screen.getByRole('button', { name: /收藏歌曲/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('favorites');
    fireEvent.click(screen.getByRole('button', { name: /我的歌单/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('playlists');
  });

  it('榜单缓存复用，播放使用当前列表，收藏及撤销保留真实曲库状态', async () => {
    const view = renderHome(); await ready();
    expect(screen.getByText('我的歌单').nextElementSibling?.textContent).toBe('0');
    selectSource('网易云'); expect(getTopLists).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /热歌榜/ })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '播放当前歌单' }));
    expect(mocks.play).toHaveBeenCalledWith([song], song);
    fireEvent.click(screen.getByRole('button', { name: '收藏歌曲 夜曲' }));
    expect(screen.getByRole('button', { name: '取消收藏 夜曲' })).toBeTruthy();
    act(() => mocks.toast.mock.lastCall![2].onClick());
    fireEvent.click(screen.getByRole('button', { name: '收藏歌曲 夜曲' }));
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 夜曲' }));
    expect(mocks.toast).toHaveBeenLastCalledWith('已取消收藏', 'success', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: /热歌榜.*每日/ })); await ready();
    expect(getTopListDetail).toHaveBeenCalledTimes(1);
    selectSource('QQ'); await ready(); selectSource('网易云'); await ready();
    expect(getTopLists).toHaveBeenCalledTimes(2);
    view.unmount(); expect(mocks.busy).toHaveBeenLastCalledWith(false);
  });

  it('切换音源后旧榜单及歌曲请求不覆盖新结果，失败可见且能恢复', async () => {
    const lists = deferred<TopList[]>(); vi.mocked(getTopLists).mockReturnValueOnce(lists.promise);
    renderHome(); expect(document.querySelector('[aria-label="榜单加载中"]')).toBeTruthy();
    selectSource('QQ'); await ready();
    await act(async () => lists.resolve([{ id: 'old', name: '旧音源' }])); expect(screen.queryByText('旧音源')).toBeNull();
    const detail = deferred<Song[]>(); vi.mocked(getTopListDetail).mockReturnValueOnce(detail.promise);
    fireEvent.click(screen.getByRole('button', { name: /热歌榜/ })); await ready();
    expect(document.querySelector('[aria-label="歌曲加载中"]')).toBeTruthy();
    selectSource('酷我'); await ready(); await act(async () => detail.resolve([song]));
    expect(screen.queryByRole('button', { name: '立即播放 夜曲' })).toBeNull();
    vi.mocked(getTopListDetail).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: /热歌榜/ })); await ready();
    expect(screen.getByText('榜单歌曲暂时无法加载，请重新选择榜单或切换音源。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /热歌榜/ })); await ready();
    expect(screen.getByRole('button', { name: '立即播放 夜曲' })).toBeTruthy();
    vi.mocked(getTopLists).mockRejectedValueOnce(new Error('offline'));
    selectSource('网易云'); await ready();
    expect(screen.getByText('该音源暂不可用，请切换其他音源。')).toBeTruthy();
  });

  it('榜单返回空数组时不缓存并展示重试入口，点击后重新加载成功', async () => {
    vi.mocked(getTopLists).mockResolvedValueOnce([]).mockResolvedValueOnce([chart]);
    renderHome(); await ready();
    expect(screen.getByText(/暂无可用榜单/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' })); await ready();
    expect(getTopLists).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /热歌榜/ })).toBeTruthy();
  });

  it('榜单返回空数组时不缓存并展示重试入口，点击后重新加载成功', async () => {
    vi.mocked(getTopLists).mockResolvedValueOnce([]).mockResolvedValueOnce([chart]);
    renderHome(); await ready();
    expect(screen.getByText(/暂无可用榜单/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' })); await ready();
    expect(getTopLists).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: /热歌榜/ })).toBeTruthy();
  });

  it('浏览大量榜单时淘汰旧缓存，命中不会续期，三分钟后重新请求', async () => {
    const now = Date.now();
    vi.mocked(getTopLists).mockResolvedValue(Array.from({ length: 26 }, (_, index) => ({ id: `chart-${index}`, name: `榜单 ${index}` })));
    const selectChart = async (index: number) => {
      fireEvent.scroll(document.querySelector('.toplist-grid')!, { target: { scrollLeft: index * 180 } });
      fireEvent.click(screen.getByRole('button', { name: `榜单 ${index} 每日更新` })); await ready();
    };
    let view = renderHome(); await ready();
    for (let index = 0; index < 26; index += 1) {
      await selectChart(index);
    }
    expect(getTopListDetail).toHaveBeenCalledTimes(26);
    await selectChart(25);
    expect(getTopListDetail).toHaveBeenCalledTimes(26);
    await selectChart(0);
    expect(getTopListDetail).toHaveBeenCalledTimes(27);
    vi.setSystemTime(now + 179_000);
    await selectChart(25);
    expect(getTopListDetail).toHaveBeenCalledTimes(27);
    view.unmount(); vi.setSystemTime(now + 181_000);
    view = renderHome(); await ready();
    expect(getTopLists).toHaveBeenCalledTimes(2);
    await selectChart(25);
    expect(getTopListDetail).toHaveBeenCalledTimes(28);
    view.unmount();
  });

  it.each([[2, '夜深了'], [8, '早上好'], [12, '中午好'], [16, '下午好'], [21, '晚上好']] as const)('在 %i 时显示 %s', async (hour, greeting) => {
    vi.setSystemTime(new Date(2031, 0, ++day, hour)); renderHome(); await ready();
    expect(screen.getByRole('heading', { name: greeting })).toBeTruthy();
  });

  it('曲库保存失败时不发成功提示', async () => {
    renderHome(); await ready(); fireEvent.click(screen.getByRole('button', { name: /热歌榜/ })); await ready();
    const storage = localStorage; vi.stubGlobal('localStorage', { getItem: storage.getItem.bind(storage),
      setItem: () => { throw new Error('quota'); } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: '收藏歌曲 夜曲' })); expect(mocks.toast).not.toHaveBeenCalled();
  });
});

describe('AI 搜歌', () => {
  it('建议词只填充输入，提交后才生成；附带反馈元数据并响应播放', async () => {
    renderHome(); await ready(); selectSource('AI 搜歌');
    fireEvent.click(screen.getByRole('button', { name: '下雨天的咖啡馆' }));
    expect(searchSongsByContext).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '描述想听的音乐' }));
    expect(screen.queryByRole('button', { name: '从这首歌出发' })).toBeNull();
    const input = screen.getByRole('textbox', { name: '描述想听的音乐' });
    expect((input as HTMLInputElement).value).toBe('下雨天的咖啡馆');
    fireEvent.change(input, { target: { value: ' 雨天 ' } });
    fireEvent.submit(input.closest('form')!); await ready();
    expect(searchSongsByContext).toHaveBeenCalledWith('雨天', 12, expect.any(AbortSignal));
    expect(mocks.busy).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: '立即播放 夜曲' }));
    expect(saveRecommendationFeedback).toHaveBeenCalledWith(expect.objectContaining({ action: 'play' }));
    expect(mocks.play).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ recommendationRequestId: expect.stringMatching(/^embeat:/) }));
    expect(mocks.toast).toHaveBeenCalledWith('已生成 1 首语境歌曲', 'success');
  });

  it('取消和离开页面中断生成，迟到结果不改变新页面', async () => {
    const pending = deferred<Song[]>(); vi.mocked(searchSongsByContext).mockReturnValueOnce(pending.promise);
    renderHome(); await ready(); selectSource('AI 搜歌');
    fireEvent.click(screen.getByRole('button', { name: '夜晚散步' })); fireEvent.submit(document.querySelector('.context-search-form')!);
    const signal = vi.mocked(searchSongsByContext).mock.calls[0][2]!;
    fireEvent.click(screen.getByRole('button', { name: '停止生成' })); expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve([song])); expect(screen.queryByRole('button', { name: '立即播放 夜曲' })).toBeNull();
    const next = deferred<Song[]>(); vi.mocked(searchSongsByContext).mockReturnValueOnce(next.promise);
    fireEvent.submit(document.querySelector('.context-search-form')!); selectSource('QQ');
    await act(async () => next.reject(new Error('cancelled')));
    expect(screen.queryByText(/AI 搜歌失败/)).toBeNull();
    expect(mocks.busy).toHaveBeenLastCalledWith(false);
  });

  it('空结果与两类失败给出可行动反馈，输入法 Enter 不提交', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    renderHome(); await ready(); selectSource('AI 搜歌');
    fireEvent.click(screen.getByRole('button', { name: '夜晚散步' }));
    const input = screen.getByRole('textbox', { name: '描述想听的音乐' });
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false);
    vi.mocked(searchSongsByContext).mockResolvedValueOnce([]); fireEvent.submit(input.closest('form')!); await ready();
    expect(mocks.toast).toHaveBeenCalledWith('暂未找到符合意境的歌曲，换个词试试看', 'info');
    // 模型没配好：必须引导去设置页，而不是笼统地报「服务不可用」
    vi.mocked(searchSongsByContext).mockRejectedValueOnce(new Error('云端推荐未启用或配置不完整'));
    fireEvent.submit(input.closest('form')!); await ready();
    expect(screen.getByText(/在设置中填写 API 根地址/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开设置' })).toBeTruthy();    // 其余失败保留真实原因，便于排查
    vi.mocked(searchSongsByContext).mockRejectedValueOnce(new Error('模型服务请求超时'));
    fireEvent.submit(input.closest('form')!); await ready();
    expect(screen.getByText(/模型服务响应超时/)).toBeTruthy();
  });

  it('空输入和生成中的表单不能重复提交', () => {
    const handlers = { onSearch: vi.fn(), onCancel: vi.fn(), onQueryChange: vi.fn() };
    const view = render(<ContextSearchPanel query=" " loading={false} {...handlers} />);
    fireEvent.submit(document.querySelector('form')!); expect(handlers.onSearch).not.toHaveBeenCalled();
    view.rerender(<ContextSearchPanel query="雨天" loading {...handlers} />);
    fireEvent.submit(document.querySelector('form')!); expect(handlers.onSearch).not.toHaveBeenCalled();
  });
});

describe('推荐反馈', () => {
  it('等待时可主动刷新，运行中禁止重复启动，停用时显示停用状态', async () => {
    const snapshot = { songs: [], loading: false, initializing: false, error: '', removeSong: mocks.remove,
      refresh: mocks.refresh, running: false, waiting: true, disabled: false };
    vi.mocked(useRecommendationJob).mockReturnValue(snapshot);
    const view = renderHome(); await ready(); selectSource('为你推荐');
    expect(screen.getByText('等待刷新推荐')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新推荐' }));
    expect(mocks.refresh).toHaveBeenCalledOnce();
    vi.mocked(useRecommendationJob).mockReturnValue({ ...snapshot, waiting: false, running: true });
    view.rerender(<DesktopHome onViewChange={mocks.navigate} onAiBusyChange={mocks.busy} />);
    expect(screen.getByRole('button', { name: '刷新推荐' })).toHaveProperty('disabled', true);
    vi.mocked(useRecommendationJob).mockReturnValue({ ...snapshot, waiting: false, disabled: true });
    view.rerender(<DesktopHome onViewChange={mocks.navigate} onAiBusyChange={mocks.busy} />);
    expect(screen.getByText('音乐推荐未启用')).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新推荐' })).toHaveProperty('disabled', true);
  });

  it('正在初始化与失败可导航设置，反馈成功才从当前列表移除', async () => {
    const recommended: Song = { ...song, recommendationRequestId: 'request', recommendationSource: 'hybrid' };
    vi.mocked(useRecommendationJob).mockReturnValue({ songs: [recommended], loading: false, initializing: true, error: '推荐失败', removeSong: mocks.remove,
      refresh: mocks.refresh, running: false, waiting: false, disabled: false });
    renderHome(); await ready(); selectSource('为你推荐');
    expect(screen.getByText('推荐服务正在初始化，请稍候…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '打开设置' })); expect(mocks.navigate).toHaveBeenCalledWith('settings');
    fireEvent.click(screen.getByRole('button', { name: '不感兴趣 夜曲' })); await ready();
    expect(mocks.remove).toHaveBeenCalledWith(recommended);
    expect(saveRecommendationFeedback).toHaveBeenCalledOnce();
    expect(saveRecommendationFeedback).toHaveBeenCalledWith(expect.objectContaining({ action: 'dismiss', requestId: 'request' }));
    vi.mocked(saveRecommendationFeedback).mockRejectedValueOnce(new IpcError('BUSY', '启动'));
    fireEvent.click(screen.getByRole('button', { name: '不感兴趣 夜曲' })); await ready();
    expect(mocks.toast).toHaveBeenLastCalledWith('推荐服务正在初始化，请稍后再试', 'info');
    vi.mocked(saveRecommendationFeedback).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '不感兴趣 夜曲' })); await ready();
    expect(mocks.toast).toHaveBeenLastCalledWith('操作失败，请稍后再试', 'error'); expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
});
