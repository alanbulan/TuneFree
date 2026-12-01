import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../core/__tests__/deferred';
import { getListeningPortrait, generateListeningPortrait, LISTENING_EVIDENCE_CHANGED } from '../../../../core/services/listeningPortrait';
import { RECOMMENDATION_CHANGED_EVENT } from '../../../../core/services/recommendation';
import type { ListeningPortrait, ListeningPortraitState } from '../../../../core/ipc/types';
import { IpcError } from '../../../../core/ipc/error';
import ListeningPortraitCard from '../ListeningPortraitCard';
import { useListeningPortrait } from '../useListeningPortrait';

vi.mock('../../../../core/services/listeningPortrait', async (original) => ({
  ...await original<typeof import('../../../../core/services/listeningPortrait')>(),
  getListeningPortrait: vi.fn(), generateListeningPortrait: vi.fn(),
}));
vi.mock('../ListeningRadar', () => ({ default: () => <div /> }));

const portrait: ListeningPortrait = {
  personality: '旋律收藏型', tagline: '让熟悉的旋律陪你走远', summary: '来自曲库的音乐解读', tags: ['旋律优先', '多元尝试', '温柔氛围'],
  dimensions: ['melody', 'rhythm', 'emotion', 'variety', 'discovery'].map((key) => ({ key, score: 60, reason: '歌曲样本提供的依据', evidenceSongs: ['歌曲'] })),
  generatedAt: 1000, model: 'fixture-model', basis: { trackCount: 12, libraryTrackCount: 12, artistCount: 3,
    recentPlayCount: null, recentTrackCount: null, includesRecentPlays: false },
};
const ready: ListeningPortraitState = { status: 'ready', sampleTracks: 12, includesRecentPlays: false, portrait: null };
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  vi.mocked(getListeningPortrait).mockReset().mockResolvedValue(ready);
  vi.mocked(generateListeningPortrait).mockReset().mockResolvedValue(portrait);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('listening portrait lifecycle', () => {
  it('reads the saved portrait without automatically making an AI request', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, portrait });
    const { result } = renderHook(useListeningPortrait); await flush();
    expect(result.current.state?.portrait).toEqual(portrait);
    expect(generateListeningPortrait).not.toHaveBeenCalled();
  });

  it('keeps one generation in flight and displays a successful result', async () => {
    const pending = deferred<ListeningPortrait>(); vi.mocked(generateListeningPortrait).mockReturnValue(pending.promise);
    const { result } = renderHook(useListeningPortrait); await flush();
    act(() => { void result.current.generate(); void result.current.generate(); });
    expect(generateListeningPortrait).toHaveBeenCalledOnce(); expect(result.current.generating).toBe(true);
    await act(async () => pending.resolve(portrait));
    expect(result.current.state?.portrait).toEqual(portrait); expect(result.current.generating).toBe(false);
  });

  it('does not resurrect a late result after clearing data or disabling AI', async () => {
    const pending = deferred<ListeningPortrait>(); vi.mocked(generateListeningPortrait).mockReturnValue(pending.promise);
    const { result } = renderHook(useListeningPortrait); await flush();
    act(() => { void result.current.generate(); });
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status: 'disabled' });
    await act(async () => window.dispatchEvent(new CustomEvent(RECOMMENDATION_CHANGED_EVENT)));
    await act(async () => pending.resolve(portrait));
    expect(result.current.state?.status).toBe('disabled'); expect(result.current.state?.portrait).toBeNull();
  });

  it('retains the previous portrait after an upstream failure and permits retry', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, portrait });
    vi.mocked(generateListeningPortrait).mockRejectedValueOnce(new Error('模型服务请求超时'));
    const { result } = renderHook(useListeningPortrait); await flush();
    await act(async () => result.current.generate());
    expect(result.current.error).toBe('模型服务请求超时'); expect(result.current.state?.portrait).toEqual(portrait);
    await act(async () => result.current.generate()); expect(result.current.error).toBe('');
  });

  it('debounces library changes and stops listening after unmount', async () => {
    const { unmount } = renderHook(useListeningPortrait); await flush();
    act(() => { for (let i = 0; i < 5; i++) window.dispatchEvent(new Event(LISTENING_EVIDENCE_CHANGED)); });
    await flush(600); expect(getListeningPortrait).toHaveBeenCalledTimes(2);
    unmount(); window.dispatchEvent(new Event(LISTENING_EVIDENCE_CHANGED)); await flush(600);
    expect(getListeningPortrait).toHaveBeenCalledTimes(2);
  });

  it('rejoins an existing backend generation after returning to the homepage', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValueOnce({ ...ready, status: 'generating' }).mockResolvedValue({ ...ready, portrait });
    const { result } = renderHook(useListeningPortrait); await flush();
    expect(result.current.generating).toBe(true);
    await flush(3000);
    expect(result.current.state?.portrait).toEqual(portrait); expect(result.current.generating).toBe(false);
    expect(generateListeningPortrait).not.toHaveBeenCalled();
  });

  it('coalesces slow state reads and ignores an older read after settings change', async () => {
    const pending = deferred<ListeningPortraitState>(); vi.mocked(getListeningPortrait).mockReturnValueOnce(pending.promise);
    const { result } = renderHook(useListeningPortrait); await flush();
    await act(async () => { await result.current.refresh(); await result.current.refresh(); });
    expect(getListeningPortrait).toHaveBeenCalledOnce();
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status: 'disabled' });
    await act(async () => window.dispatchEvent(new CustomEvent(RECOMMENDATION_CHANGED_EVENT)));
    await act(async () => pending.resolve({ ...ready, portrait }));
    expect(result.current.state?.status).toBe('disabled');
    expect(result.current.state?.portrait).toBeNull();
  });

  it.each(['LLM_CONFIG_INVALID', 'RECOMMENDATION_DISABLED', 'BUSY'] as const)('refreshes the backend state after %s', async (code) => {
    const { result } = renderHook(useListeningPortrait); await flush();
    const status = code === 'BUSY' ? 'generating' : code === 'LLM_CONFIG_INVALID' ? 'unconfigured' : 'disabled';
    vi.mocked(generateListeningPortrait).mockRejectedValueOnce(new IpcError(code, '状态已变更'));
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status });
    await act(async () => result.current.generate());
    expect(result.current.state?.status).toBe(status);
    expect(result.current.error).toBe('');
  });

  it('skips polling while the page is hidden and refreshes on return', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status: 'generating' });
    const { result } = renderHook(useListeningPortrait); await flush();
    hidden.mockReturnValue(true); await flush(6000);
    expect(getListeningPortrait).toHaveBeenCalledOnce();
    hidden.mockReturnValue(false); vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, portrait });
    act(() => document.dispatchEvent(new Event('visibilitychange'))); await flush(600);
    expect(result.current.state?.portrait).toEqual(portrait);
    hidden.mockRestore();
  });

  it('leaves the loading state when polling fails and retains the cached portrait', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValueOnce({ ...ready, status: 'generating', portrait }).mockRejectedValue(new Error('offline'));
    const { result } = renderHook(useListeningPortrait); await flush();
    expect(result.current.generating).toBe(true);
    await flush(3000);
    expect(result.current.generating).toBe(false);
    expect(result.current.state?.portrait).toEqual(portrait);
    expect(result.current.error).toContain('暂时无法读取');
    await flush(6000);
    expect(getListeningPortrait).toHaveBeenCalledTimes(2);
  });
});

describe('listening portrait empty states', () => {
  it('shows a static skeleton and settings entry when AI is unconfigured', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status: 'unconfigured' });
    const onOpenSettings = vi.fn(); render(<ListeningPortraitCard onOpenSettings={onOpenSettings} />); await flush();
    expect(screen.getByRole('heading', { name: '解锁你的听歌人格' })).toBeTruthy();
    expect(document.querySelector('.portrait-skeleton')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '配置 AI' })); expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: '生成我的画像' })).toBeNull();
  });

  it('does not invent an identity when there is insufficient evidence', async () => {
    vi.mocked(getListeningPortrait).mockResolvedValue({ ...ready, status: 'insufficient', sampleTracks: 2 });
    render(<ListeningPortraitCard onOpenSettings={() => {}} />); await flush();
    expect(screen.getByText('已积累 2 首，再收藏或加入歌单')).toBeTruthy();
    expect(screen.queryByText('旋律收藏型')).toBeNull(); expect(generateListeningPortrait).not.toHaveBeenCalled();
  });

  it('recovers from an initial read error through retry', async () => {
    vi.mocked(getListeningPortrait).mockRejectedValueOnce(new Error('database unavailable'));
    render(<ListeningPortraitCard onOpenSettings={() => {}} />); await flush();
    expect(screen.getByRole('heading', { name: '画像暂时没有准备好' })).toBeTruthy();
    expect(screen.getByRole('article').getAttribute('aria-busy')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '重试' })); await flush();
    expect(screen.getByRole('button', { name: '生成我的画像' })).toBeTruthy();
    expect(generateListeningPortrait).not.toHaveBeenCalled();
  });

  it('stops loading after the first generation fails and permits a successful retry', async () => {
    vi.mocked(generateListeningPortrait).mockRejectedValueOnce(new Error('模型服务请求超时'));
    render(<ListeningPortraitCard onOpenSettings={() => {}} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: '生成我的画像' })); await flush();
    expect(screen.getByRole('article').getAttribute('aria-busy')).toBe('false');
    expect(screen.getByRole('status').textContent).toBe('模型服务请求超时');
    fireEvent.click(screen.getByRole('button', { name: '重试' })); await flush();
    expect(screen.getByRole('heading', { name: '旋律收藏型' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
