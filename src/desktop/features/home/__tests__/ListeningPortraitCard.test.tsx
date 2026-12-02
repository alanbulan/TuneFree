import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListeningPortrait } from '../../../../core/ipc/types';
import { deferred } from '../../../../core/__tests__/deferred';
import ListeningPortraitCard from '../ListeningPortraitCard';
import ListeningRadar from '../ListeningRadar';
import { useListeningPortrait } from '../useListeningPortrait';

vi.mock('../useListeningPortrait', () => ({ useListeningPortrait: vi.fn() }));
vi.mock('framer-motion', () => ({ useReducedMotion: () => true }));

const portrait: ListeningPortrait = {
  personality: '旋律收藏型', tagline: '让熟悉的旋律陪你走远', summary: '来自曲库的音乐解读', tags: ['旋律优先', '多元尝试', '温柔氛围'],
  dimensions: ['melody', 'rhythm', 'emotion', 'variety', 'discovery'].map((key, i) => ({ key, score: 50 + i * 10, reason: '歌曲样本提供的依据', evidenceSongs: ['歌曲'] })),
  generatedAt: 1000, model: 'fixture-model', basis: { trackCount: 12, libraryTrackCount: 12, artistCount: 3,
    recentPlayCount: null, recentTrackCount: null, includesRecentPlays: false },
};
const state = (value: ListeningPortrait | null = portrait) => ({ status: 'ready', sampleTracks: 12, includesRecentPlays: false, portrait: value });
const generate = vi.fn(), refresh = vi.fn();
function snapshot(overrides: Partial<ReturnType<typeof useListeningPortrait>> = {}) {
  vi.mocked(useListeningPortrait).mockReturnValue({ state: state(), loading: false, generating: false, error: '', refresh, generate, ...overrides });
}
async function openDetails() {
  fireEvent.click(screen.getByRole('button', { name: '查看解读' }));
  const dialog = screen.getByRole('dialog', { name: portrait.personality });
  // happy-dom does not composite CSS animations; browser regressions cover the real transitions.
  Object.defineProperty(dialog, 'getAnimations', { configurable: true, value: vi.fn(() => []) });
  return dialog;
}
beforeEach(() => { vi.clearAllMocks(); snapshot(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('听歌画像卡片与解读', () => {
  it('展示五维和证据，默认不展示近期播放次数，关闭后可重新打开', async () => {
    render(<ListeningPortraitCard onOpenSettings={vi.fn()} />);
    expect(await screen.findByText('旋律')).toBeTruthy();
    const dialog = await openDetails();
    expect((dialog as HTMLDialogElement).open).toBe(true);
    expect(within(dialog).getAllByRole('row')).toHaveLength(6);
    expect(within(dialog).getAllByText('《歌曲》')).toHaveLength(5);
    expect(within(dialog).queryByText('近 30 天播放')).toBeNull();
    expect(within(dialog).getByText(/未上传近期播放事件/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭听歌画像' }));
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    await openDetails();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('允许近期播放时显示真实次数，Esc 等待动画结束且重复关闭无效', async () => {
    snapshot({ state: state({ ...portrait, basis: { ...portrait.basis, includesRecentPlays: true, recentPlayCount: 23, recentTrackCount: 8 } }) });
    render(<ListeningPortraitCard onOpenSettings={vi.fn()} />);
    const dialog = await openDetails();
    expect(within(dialog).getByText('23 次')).toBeTruthy();
    expect(within(dialog).getByText(/播放进度不计作实际听歌时长/)).toBeTruthy();
    const animation = deferred<void>();
    const getAnimations = vi.fn(() => [{ finished: animation.promise }]);
    Object.defineProperty(dialog, 'getAnimations', { value: getAnimations });
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭听歌画像' }));
    expect(getAnimations).toHaveBeenCalledOnce();
    expect(dialog.hasAttribute('data-closing')).toBe(true);
    expect(screen.getByRole('dialog')).toBe(dialog);
    await act(async () => animation.resolve());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('动画不结束时安全退出，卸载后迟到的动画完成不操作旧弹窗', async () => {
    const view = render(<ListeningPortraitCard onOpenSettings={vi.fn()} />);
    let dialog = await openDetails();
    vi.useFakeTimers();
    const animation = deferred<void>();
    Object.defineProperty(dialog, 'getAnimations', { value: () => [{ finished: animation.promise }] });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭听歌画像' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByRole('dialog')).toBeNull();
    dialog = await openDetails();
    Object.defineProperty(dialog, 'getAnimations', { value: () => [{ finished: animation.promise }] });
    const close = vi.spyOn(dialog as HTMLDialogElement, 'close');
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭听歌画像' }));
    view.unmount();
    await act(async () => animation.resolve());
    expect(close).not.toHaveBeenCalled();
  });

  it('加载阻止旧结果交互，失败保留解读并提供重新生成入口', () => {
    snapshot({ generating: true });
    const view = render(<ListeningPortraitCard onOpenSettings={vi.fn()} />);
    expect(screen.getByRole('article').getAttribute('aria-busy')).toBe('true');
    expect(document.querySelector('.portrait-content')?.hasAttribute('inert')).toBe(true);
    expect(screen.queryByRole('button', { name: '查看解读' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('AI 正在分析');
    snapshot({ error: '模型服务请求超时' });
    view.rerender(<ListeningPortraitCard onOpenSettings={vi.fn()} />);
    expect(screen.getByRole('heading', { name: portrait.personality })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新解读' }));
    expect(generate).toHaveBeenCalledOnce();
  });

  it('未配置进入设置，数据不足无生成入口，状态读取失败可以重试', () => {
    const settings = vi.fn();
    snapshot({ state: { ...state(null), status: 'unconfigured' } });
    const view = render(<ListeningPortraitCard onOpenSettings={settings} />);
    fireEvent.click(screen.getByRole('button', { name: '配置 AI' }));
    expect(settings).toHaveBeenCalledOnce();
    snapshot({ state: { ...state(null), status: 'insufficient', sampleTracks: 3, includesRecentPlays: true } });
    view.rerender(<ListeningPortraitCard onOpenSettings={settings} />);
    expect(screen.getByText(/已积累 3 首/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    snapshot({ state: null, error: '暂时无法读取听歌画像，请重试' });
    view.rerender(<ListeningPortraitCard onOpenSettings={settings} />);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refresh).toHaveBeenCalledOnce();
    expect(generate).not.toHaveBeenCalled();
  });

  it('空雷达保留五个维度，补充画像后绘制分值', async () => {
    const view = render(<ListeningRadar />);
    for (const label of ['旋律', '律动', '情绪', '多元', '探索']) expect(screen.getByText(label)).toBeTruthy();
    expect(document.querySelectorAll('.listening-radar-grid polygon')).toHaveLength(4);
    expect(document.querySelector('svg title')?.textContent).toContain('五维听歌画像');
    expect(document.querySelector('.listening-radar-polygon')).toBeNull();
    view.rerender(<ListeningRadar dimensions={portrait.dimensions} />);
    await act(async () => {});
    expect(document.querySelector('.listening-radar-polygon')).toBeTruthy();
    expect(document.querySelectorAll('.listening-radar-series circle')).toHaveLength(5);
    view.rerender(<ListeningRadar dimensions={[{ key: 'melody', score: 150, reason: '', evidenceSongs: [] }]} />);
    expect(document.querySelector('.listening-radar-polygon')).toBeTruthy();
  });
});
