import { type PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LibraryProvider } from '../../../../core/contexts/LibraryContext';
import { DesktopPreferencesProvider } from '../../../../core/contexts/DesktopPreferencesContext';
import { ThemeProvider } from '../../../../core/contexts/ThemeContext';
import { IpcError } from '../../../../core/ipc';
import { deferred } from '../../../../core/__tests__/deferred';
import { getLlmConfig, listLlmModels, saveLlmConfig, testLlmProvider, clearRecommendationData, rebuildRecommendationIndex, type LlmConfigView } from '../../../../core/services/recommendation';
import { useSettingsViewModel } from '../settings/useSettingsViewModel';
import { formatOfflineSize as formatBytes } from '../../../../core/services/offlineDownloads';
import SettingsView from '../SettingsView';
import StorageOverviewCard from '../components/StorageOverviewCard';
import { updateRecommendationTaskProgress } from '../../../../core/services/recommendationTaskProgress';
import { requestSettingsTab } from '../../../utils/settingsTarget';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), toast: vi.fn(), confirm: vi.fn(), list: vi.fn(),
  tauri: true, offlineChanged: null as null | ((path?: string) => void), unsubscribe: vi.fn() }));
vi.mock('../../../../core/ipc', async (original) => ({ ...await original<typeof import('../../../../core/ipc')>(),
  isTauri: () => mocks.tauri, invokeCommand: mocks.invoke, emitEventTo: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../core/services/recommendation', async (original) => ({ ...await original<typeof import('../../../../core/services/recommendation')>(),
  getLlmConfig: vi.fn(), listLlmModels: vi.fn(), saveLlmConfig: vi.fn(), testLlmProvider: vi.fn(), rebuildRecommendationIndex: vi.fn(), clearRecommendationData: vi.fn() }));
vi.mock('../../../../core/services/offlineDownloads', async (original) => ({ ...await original<typeof import('../../../../core/services/offlineDownloads')>(),
  getDownloadSummary: mocks.list, notifyOfflineChanged: (path?: string) => mocks.offlineChanged?.(path),
  subscribeOfflineDownloads: (callback: (path?: string) => void) => { mocks.offlineChanged = callback; return mocks.unsubscribe; } }));
vi.mock('../../../components/ToastHost', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('../../../components/DialogHost', () => ({ useDesktopDialog: () => ({ confirmDialog: mocks.confirm }) }));

const config: LlmConfigView = { localRecommendationEnabled: true, enabled: false, baseUrl: '', model: '',
  timeoutMs: 8000, maxCandidates: 80, maxResults: 30, cacheTtlSeconds: 86400, uploadRecentEvents: false,
  hasApiKey: false, databaseSizeBytes: 2048, llmCacheEntries: 2, lastError: null };
const song = { id: '1', name: '夜曲', artist: '歌手', album: '', source: 'qq' };
const importJson = JSON.stringify({ version: 4, favorites: [song], playlists: [{ id: 'p1', name: '歌单', createTime: 1, songs: [song] }] });
function Wrapper({ children }: PropsWithChildren) {
  return <ThemeProvider><DesktopPreferencesProvider><LibraryProvider>{children}</LibraryProvider></DesktopPreferencesProvider></ThemeProvider>;
}
const mountModel = () => renderHook(useSettingsViewModel, { wrapper: Wrapper });
const ready = async () => { await act(async () => {}); };
const failStorageWrites = () => {
  const original = localStorage;
  vi.stubGlobal('localStorage', { getItem: original.getItem.bind(original), removeItem: original.removeItem.bind(original),
    setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); } });
  return () => vi.stubGlobal('localStorage', original);
};
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear(); mocks.tauri = true; mocks.offlineChanged = null;
  mocks.invoke.mockReset().mockImplementation((command: string) => Promise.resolve(command.endsWith('download_dir') ? 'C:/Music' : undefined));
  mocks.list.mockReset().mockResolvedValue({ count: 0, size: 0, indexSize: 0 }); mocks.confirm.mockReset().mockResolvedValue(true);
  vi.mocked(getLlmConfig).mockReset().mockResolvedValue({ ...config });
  vi.mocked(listLlmModels).mockReset().mockResolvedValue(['test-model', 'another-model']);
  vi.mocked(saveLlmConfig).mockReset().mockResolvedValue(undefined);
  vi.mocked(testLlmProvider).mockReset().mockResolvedValue({ ok: true, latencyMs: 35, status: 'ok', supportsJsonObject: true });
  vi.mocked(clearRecommendationData).mockReset().mockResolvedValue({ databaseSizeBytes: 0, llmCacheEntries: 0 });
  vi.mocked(rebuildRecommendationIndex).mockReset().mockResolvedValue(undefined);
  updateRecommendationTaskProgress({ local: { status: 'idle', detail: '等待推荐任务', updatedAt: 0 }, cloud: { status: 'idle', detail: '等待推荐任务', updatedAt: 0 } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('设置持久化与备份', () => {
  it('读取后端配置并保存代理、伙伴和歌词偏好，目录选择取消不改变路径', async () => {
    const { result } = mountModel(); await ready();
    expect(result.current.core.downloadPath).toBe('C:/Music');
    expect(result.current.recommendation.llmConfig.databaseSizeBytes).toBe(2048);
    const toggle = vi.fn(); window.addEventListener('tunefree_pet_toggle', toggle);
    act(() => { result.current.core.setTempProxy('https://proxy.test/?url='); result.current.core.setTempShowPet(false); });
    expect(localStorage.getItem('tunefree_desktop_show_pet')).toBe('false'); expect(toggle).toHaveBeenCalledTimes(1);
    act(() => result.current.core.saveCoreSettings());
    expect(toggle).toHaveBeenCalledTimes(2);
    window.removeEventListener('tunefree_pet_toggle', toggle);
    act(() => result.current.appearance.changeLyricDisplayMode('karaoke', '逐字动态'));
    expect(result.current.appearance.lyricDisplayMode).toBe('karaoke');
    mocks.invoke.mockResolvedValueOnce(null);
    await act(() => result.current.core.selectDownloadDir());
    expect(result.current.core.downloadPath).toBe('C:/Music');
    expect(mocks.list).toHaveBeenCalledTimes(1);
    mocks.list.mockResolvedValueOnce({ count: 24, size: 1024, indexSize: 987 });
    mocks.invoke.mockResolvedValueOnce('D:/Music'); await act(() => result.current.core.selectDownloadDir());
    expect(result.current.core.downloadPath).toBe('D:/Music');
    expect(result.current.backup.storageOverview.stats[0].value).toBe('24 首');
    mocks.invoke.mockResolvedValueOnce('C:/Default'); await act(() => result.current.core.resetDownloadDir());
    expect(result.current.core.downloadPath).toBe('C:/Default');
    expect(result.current.backup.storageOverview.stats[0].value).toBe('0 首');
    expect(mocks.list).toHaveBeenCalledTimes(3);
  });

  it('目录错误按 IPC 类型反馈，取消静默，存储不足时不报告配置保存成功', async () => {
    const { result } = mountModel(); await ready(); mocks.toast.mockClear();
    mocks.invoke.mockRejectedValueOnce(new IpcError('CANCELLED', '取消'));
    await act(() => result.current.core.selectDownloadDir()); expect(mocks.toast).not.toHaveBeenCalled();
    mocks.invoke.mockRejectedValueOnce(new IpcError('IO', '目录不可写'));
    await act(() => result.current.core.resetDownloadDir()); expect(mocks.toast).toHaveBeenLastCalledWith('目录不可写', 'error');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    failStorageWrites();
    const toggle = vi.fn(); window.addEventListener('tunefree_pet_toggle', toggle);
    act(() => result.current.core.setTempShowPet(false));
    expect(toggle).not.toHaveBeenCalled();
    window.removeEventListener('tunefree_pet_toggle', toggle);
    mocks.toast.mockClear(); act(() => result.current.core.saveCoreSettings());
    expect(mocks.toast).not.toHaveBeenCalled(); expect(warning).toHaveBeenCalled();
  });

  it('真实 JSON 文件先预览，再确认合并/覆盖，撤销恢复原曲库', async () => {
    const { result } = mountModel(); await ready();
    await act(() => result.current.backup.applyPendingImport('replace'));
    expect(mocks.confirm).not.toHaveBeenCalled();
    act(() => result.current.backup.importFile(new File([importJson], 'backup.json')));
    await waitFor(() => expect(result.current.backup.pendingImport?.favoriteCount).toBe(1));
    expect(result.current.backup.favorites).toEqual([]);
    mocks.confirm.mockResolvedValueOnce(false);
    await act(() => result.current.backup.applyPendingImport('replace'));
    expect(result.current.backup.pendingImport).not.toBeNull();
    await act(() => result.current.backup.applyPendingImport('merge'));
    expect(result.current.backup.favorites).toEqual([song]);
    expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: '合并导入资料库' }));
    const undo = mocks.toast.mock.lastCall![2].onClick;
    act(undo); expect(result.current.backup.favorites).toEqual([]);
    act(() => result.current.backup.importFile(new File([importJson], 'backup.json')));
    await waitFor(() => expect(result.current.backup.pendingImport).not.toBeNull());
    await act(() => result.current.backup.applyPendingImport('replace'));
    expect(result.current.backup.favorites).toHaveLength(1);
    expect(mocks.toast).toHaveBeenLastCalledWith('数据已覆盖导入', 'success', expect.anything());
  });

  it('导入写入失败保留预览和原数据，撤销写入失败不误报成功', async () => {
    const { result } = mountModel(); await ready();
    act(() => result.current.backup.importFile(new File([importJson], 'backup.json')));
    await waitFor(() => expect(result.current.backup.pendingImport).not.toBeNull());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const restoreStorage = failStorageWrites();
    await act(() => result.current.backup.applyPendingImport('replace'));
    expect(result.current.backup.favorites).toEqual([]); expect(result.current.backup.pendingImport).not.toBeNull();
    expect(mocks.toast).toHaveBeenLastCalledWith(expect.stringContaining('曲库保存失败'), 'error');
    restoreStorage(); await act(() => result.current.backup.applyPendingImport('replace'));
    const undo = mocks.toast.mock.lastCall![2].onClick;
    failStorageWrites();
    mocks.toast.mockClear(); act(undo); expect(mocks.toast).not.toHaveBeenCalled();
    expect(result.current.backup.favorites).toHaveLength(1);
  });

  it('新文件使旧确认失效，坏行不生成预览，也不改写曲库', async () => {
    const { result } = mountModel(); await ready();
    act(() => result.current.backup.importFile(new File([importJson], 'valid.json')));
    await waitFor(() => expect(result.current.backup.pendingImport?.favoriteCount).toBe(1));
    const answer = deferred<boolean>();
    mocks.confirm.mockReturnValueOnce(answer.promise);
    const applying = result.current.backup.applyPendingImport('replace');
    const broken = JSON.stringify({ favorites: [song, { id: '' }], playlists: [] });
    act(() => result.current.backup.importFile(new File([broken], 'invalid.json')));
    await waitFor(() => expect(mocks.toast).toHaveBeenLastCalledWith(expect.stringContaining('收藏'), 'error'));
    await act(async () => { answer.resolve(true); await applying; });
    expect(result.current.backup.pendingImport).toBeNull();
    expect(result.current.backup.favorites).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalledWith('数据已覆盖导入', 'success', expect.anything());
  });

  it('损坏、空文件和读取失败不会应用数据，导出释放临时 URL', async () => {
    const { result } = mountModel(); await ready();
    act(() => result.current.backup.importFile());
    act(() => result.current.backup.importFile(new File(['{broken'], 'bad.json')));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('JSON 解析失败'), 'error'));
    act(() => result.current.backup.importFile(new File([''], 'empty.json')));
    await waitFor(() => expect(mocks.toast).toHaveBeenLastCalledWith('文件读取失败', 'error'));
    vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (this: FileReader) { this.dispatchEvent(new ProgressEvent('error')); });
    mocks.toast.mockClear(); act(() => result.current.backup.importFile(new File(['{}'], 'io.json')));
    expect(mocks.toast).toHaveBeenCalledWith('文件读取失败', 'error');
    vi.useFakeTimers();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    act(() => result.current.backup.exportLibrary());
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledWith('blob:backup');
    expect(mocks.toast).toHaveBeenLastCalledWith(expect.stringContaining('已导出'), 'success');
    create.mockImplementation(() => { throw new Error('no blob'); });
    act(() => result.current.backup.exportLibrary());
    expect(mocks.toast).toHaveBeenLastCalledWith('导出失败，请稍后再试', 'error');
  });
});

describe('推荐配置与统计', () => {
  it('维护只合并返回的统计，保留草稿、密钥和开关，不额外读取配置', async () => {
    const { result } = mountModel(); await ready();
    act(() => {
      result.current.recommendation.setLlmConfig((current) => ({ ...current, model: 'draft' }));
      result.current.recommendation.setLocalRecommendationEnabled(false);
      result.current.recommendation.setApiKey('unsaved');
    });
    await act(() => result.current.recommendation.maintainRecommendation('rebuild'));
    expect(result.current.recommendation.llmConfig).toMatchObject({ model: 'draft', llmCacheEntries: 2 });
    await act(() => result.current.recommendation.maintainRecommendation('clear'));
    expect(result.current.recommendation.llmConfig).toMatchObject({ model: 'draft', databaseSizeBytes: 0, llmCacheEntries: 0 });
    expect(result.current.recommendation.localRecommendationEnabled).toBe(false);
    expect(result.current.recommendation.apiKey).toBe('unsaved');
    expect(getLlmConfig).toHaveBeenCalledOnce();
  });

  it('迟到的初始化和保存回读不能覆盖新编辑，保存后只回读一次', async () => {
    const initial = deferred<LlmConfigView>();
    const saved = deferred<LlmConfigView>();
    vi.mocked(getLlmConfig).mockReturnValueOnce(initial.promise).mockReturnValueOnce(saved.promise);
    const { result } = mountModel();
    act(() => result.current.recommendation.setLocalRecommendationEnabled(false));
    let saving!: Promise<void>;
    await act(async () => { saving = result.current.recommendation.saveRecommendationSettings(); });
    act(() => result.current.recommendation.setLlmConfig((current) => ({ ...current, model: 'changed' })));
    await act(async () => { initial.resolve(config); saved.resolve({ ...config, hasApiKey: true }); await saving; });
    expect(result.current.recommendation.llmConfig).toMatchObject({ model: 'changed', localRecommendationEnabled: false, hasApiKey: true });
    expect(getLlmConfig).toHaveBeenCalledTimes(2);
  });

  it('初始化 BUSY 期间显示状态，500ms 后读取成功，非 BUSY 错误使用初始配置', async () => {
    vi.useFakeTimers();
    vi.mocked(getLlmConfig).mockRejectedValueOnce(new IpcError('BUSY', '初始化'));
    const { result, unmount } = mountModel(); await ready();
    expect(result.current.recommendation.initializing).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(result.current.recommendation.initializing).toBe(false);
    expect(result.current.recommendation.llmConfig.llmCacheEntries).toBe(2); unmount();
    mocks.tauri = false; vi.mocked(getLlmConfig).mockRejectedValueOnce(new Error('offline'));
    const failed = mountModel(); await ready();
    expect(failed.result.current.recommendation.llmConfig.databaseSizeBytes).toBe(0);
  });

  it('保存配置去除密钥空白并刷新状态，模型连接和维护均正确报告成功/失败', async () => {
    const { result } = mountModel(); await ready();
    act(() => { result.current.recommendation.setApiKey(' test-only '); result.current.recommendation.setClearApiKey(true);
      result.current.recommendation.setLocalRecommendationEnabled(false); });
    await act(() => result.current.recommendation.saveRecommendationSettings());
    expect(saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'test-only', clearApiKey: true, localRecommendationEnabled: false }));
    expect(result.current.recommendation.apiKey).toBe(''); expect(result.current.recommendation.clearApiKey).toBe(false);
    vi.mocked(saveLlmConfig).mockRejectedValueOnce(new IpcError('IO', '配置未保存'));
    await act(() => result.current.recommendation.saveRecommendationSettings());
    expect(mocks.toast).toHaveBeenLastCalledWith('配置未保存', 'error'); expect(result.current.recommendation.savingLlm).toBe(false);
    await act(() => result.current.recommendation.testProvider());
    expect(mocks.toast).toHaveBeenLastCalledWith('模型连接成功，35ms', 'success');
    vi.mocked(testLlmProvider).mockResolvedValueOnce({ ok: true, latencyMs: 0, status: 'ok', supportsJsonObject: true });
    await act(() => result.current.recommendation.testProvider()); expect(mocks.toast).toHaveBeenLastCalledWith('模型连接成功', 'success');
    vi.mocked(testLlmProvider).mockResolvedValueOnce({ ok: false, error: '模型不存在', status: 'error', supportsJsonObject: false });
    await act(() => result.current.recommendation.testProvider()); expect(mocks.toast).toHaveBeenLastCalledWith('模型不存在', 'error');
    vi.mocked(testLlmProvider).mockResolvedValueOnce({ ok: false, status: 'error', supportsJsonObject: false }); await act(() => result.current.recommendation.testProvider());
    expect(mocks.toast).toHaveBeenLastCalledWith('模型连接失败', 'error');
    vi.mocked(testLlmProvider).mockRejectedValueOnce(new IpcError('NETWORK', '离线'));
    await act(() => result.current.recommendation.testProvider());
    expect(mocks.toast).toHaveBeenLastCalledWith('离线，请检查网络后重试', 'warning');
    expect(result.current.recommendation.testingLlm).toBe(false);
    await act(() => result.current.recommendation.maintainRecommendation('rebuild'));
    expect(rebuildRecommendationIndex).toHaveBeenCalledOnce();
    mocks.confirm.mockResolvedValueOnce(false); await act(() => result.current.recommendation.maintainRecommendation('clear'));
    expect(clearRecommendationData).not.toHaveBeenCalled();
    await act(() => result.current.recommendation.maintainRecommendation('clear'));
    expect(mocks.toast).toHaveBeenLastCalledWith('推荐数据已清空', 'success');
    vi.mocked(rebuildRecommendationIndex).mockRejectedValueOnce(new Error('rebuild failed'));
    await act(() => result.current.recommendation.maintainRecommendation('rebuild'));
    vi.mocked(clearRecommendationData).mockRejectedValueOnce(new Error('clear failed'));
    await act(() => result.current.recommendation.maintainRecommendation('clear'));
    expect(result.current.recommendation.maintainingRecommendation).toBe(false);
    expect(mocks.toast).toHaveBeenLastCalledWith('clear failed', 'error');
  });

  it('统计快照读取失败时不把未知占用算成已确认的零字节', async () => {
    const store = localStorage;
    vi.stubGlobal('localStorage', {
      getItem(key: string) {
        if (key === 'tunefree_library') throw new DOMException('访问被拒绝', 'SecurityError');
        return store.getItem(key);
      },
      setItem: store.setItem.bind(store),
    });
    try {
      const { result } = mountModel(); await ready();
      const overview = result.current.backup.storageOverview;
      expect(overview.error).toContain('曲库占用暂时无法读取');
      expect(overview.segments[2].formattedValue).toBe('未知');
      expect(overview.totalLabel).toBe('已统计占用');
    } finally { vi.unstubAllGlobals(); }
  });

  it('统计真实下载大小、排除虚拟收藏歌单，失败提示并在通知后恢复', async () => {
    const saved = JSON.stringify({ favorites: [{ id: '1', source: 'qq', name: '歌曲' }], playlists: [] });
    localStorage.setItem('tunefree_library', saved);
    mocks.list.mockResolvedValue({ count: 1, size: 1048576, indexSize: 521 });
    const { result, unmount } = mountModel(); await ready();
    expect(result.current.backup.storageOverview.segments[0].formattedValue).toBe('1.0 MB');
    expect(result.current.backup.storageOverview.segments[2].value).toBe(new TextEncoder().encode(saved).length);
    expect(result.current.backup.storageOverview.segments[3].formattedValue).toBe('521 B');
    expect(result.current.backup.storageOverview.stats[2].value).toBe('0 个');
    mocks.list.mockRejectedValueOnce(new Error('disk'));
    await act(async () => mocks.offlineChanged?.());
    expect(result.current.backup.storageOverview.error).toContain('暂时无法读取');
    expect(result.current.backup.storageOverview.totalLabel).toBe('已统计占用');
    mocks.list.mockResolvedValueOnce({ count: 0, size: 0, indexSize: 0 }); await act(async () => mocks.offlineChanged?.());
    expect(result.current.backup.storageOverview.error).toBe('');
    expect(formatBytes(1)).toBe('1 B'); expect(formatBytes(1024)).toBe('1 KB'); unmount();
    expect(mocks.unsubscribe).toHaveBeenCalled();
  });
});

describe('设置页面真实控件', () => {
  const selectTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

  it('模型目录请求失败显示原因，重新获取后清除错误', async () => {
    vi.mocked(getLlmConfig).mockResolvedValue({ ...config, baseUrl: 'https://model.test/v1', hasApiKey: true });
    vi.mocked(listLlmModels).mockRejectedValueOnce(new Error('目录服务暂不可用'));
    render(<SettingsView />, { wrapper: Wrapper });
    selectTab('推荐与 AI');
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '目录服务暂不可用');
    fireEvent.click(screen.getByRole('button', { name: '获取列表' }));
    await screen.findByText('已从服务商获取 2 个模型');
    expect(listLlmModels).toHaveBeenLastCalledWith(expect.anything(), true);
    fireEvent.click(screen.getByLabelText('模型'));
    await screen.findByRole('option', { name: 'test-model' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('保存过密钥时自动获取目录，连接测试保留尚未保存的模型选择', async () => {
    vi.mocked(getLlmConfig).mockResolvedValue({ ...config, baseUrl: 'https://model.test/v1', hasApiKey: true, model: 'old-model' });
    render(<SettingsView />, { wrapper: Wrapper });
    selectTab('推荐与 AI');
    await screen.findByText('已从服务商获取 2 个模型');
    fireEvent.click(screen.getByLabelText('模型'));
    await screen.findByRole('option', { name: 'test-model' });
    expect(listLlmModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://model.test/v1', apiKey: undefined }), false);
    fireEvent.click(screen.getByRole('option', { name: 'test-model' }));
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(testLlmProvider).toHaveBeenCalled());
    expect(screen.getByLabelText('模型').textContent).toBe('test-model');
  });

  it('更换服务地址后迟到的模型列表不能覆盖当前目录', async () => {
    let finishModels!: (models: string[]) => void;
    vi.mocked(listLlmModels).mockReturnValueOnce(new Promise((resolve) => { finishModels = resolve; }));
    const { result } = mountModel(); await ready();
    act(() => {
      result.current.recommendation.setLlmConfig((previous) => ({ ...previous, baseUrl: 'https://old.test/v1' }));
      result.current.recommendation.setApiKey('test-key');
    });
    let request!: Promise<void>;
    act(() => { request = result.current.recommendation.modelList.fetchModels(); });
    act(() => result.current.recommendation.setLlmConfig((previous) => ({ ...previous, baseUrl: 'https://new.test/v1' })));
    await act(async () => { finishModels(['stale-model']); await request; });
    expect(result.current.recommendation.modelList.models).toEqual([]);
    await act(() => result.current.recommendation.modelList.fetchModels());
    expect(result.current.recommendation.modelList.models).toEqual(['test-model', 'another-model']);
  });

  it('主题、歌词、行为、推荐输入和备份操作均与视图模型连接', async () => {
    render(<SettingsView />, { wrapper: Wrapper }); await ready();
    // 通用分组
    for (const name of ['后台运行', '退出应用', '每次询问']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    fireEvent.click(screen.getByRole('checkbox', { name: '显示音乐伙伴' }));
    expect(localStorage.getItem('tunefree_desktop_show_pet')).toBe('false');

    // 外观与歌词分组
    selectTab('外观与歌词');
    for (const name of ['深色模式', '浅色模式', '跟随系统']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    fireEvent.change(screen.getByRole('slider'), { target: { value: '30' } });
    expect(localStorage.getItem('tunefree_lyric_size')).toBe('30');
    const swatches = document.querySelectorAll('.color-swatch'); fireEvent.click(swatches[2]);
    fireEvent.change(document.querySelector('input[type=color]')!, { target: { value: '#123456' } });
    fireEvent.click(screen.getByRole('button', { name: '系统默认' })); fireEvent.click(screen.getByRole('option', { name: '宋体' }));
    for (const name of ['启用桌面歌词', '锁定桌面歌词', '锁定桌面歌词', '歌词描边']) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
    }

    // 播放分组
    selectTab('播放');
    for (const name of ['逐字动态', '逐行显示', '更改目录', '恢复默认']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }

    // 推荐与 AI 分组
    selectTab('推荐与 AI');
    fireEvent.click(screen.getByRole('checkbox', { name: '根据播放与收藏发现好音乐' }));
    expect(screen.getByRole('checkbox', { name: '使用已配置的模型发现和精选音乐' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox', { name: '根据播放与收藏发现好音乐' }));
    for (const name of ['使用已配置的模型发现和精选音乐', '清除已保存密钥', '允许上传最近少量事件摘要']) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
    }
    fireEvent.change(screen.getByPlaceholderText('https://api.openai.com/v1'), { target: { value: 'https://model.test/v1' } });
    fireEvent.change(screen.getByPlaceholderText('输入服务商提供的 API Key'), { target: { value: 'test-key' } });
    fireEvent.click(screen.getByRole('button', { name: '获取列表' }));
    await screen.findByText('已从服务商获取 2 个模型');
    fireEvent.click(screen.getByLabelText('模型'));
    await screen.findByRole('option', { name: 'test-model' });
    fireEvent.click(screen.getByRole('option', { name: 'test-model' }));
    fireEvent.click(screen.getByRole('button', { name: '高级参数' }));
    for (const input of screen.getAllByRole('spinbutton')) fireEvent.change(input, { target: { value: '1000' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    fireEvent.click(screen.getByRole('button', { name: '测试连接' })); await ready();
    expect(testLlmProvider).toHaveBeenCalledWith(expect.objectContaining({ model: 'test-model', baseUrl: 'https://model.test/v1', timeoutMs: 1000 }));
    fireEvent.click(screen.getByRole('button', { name: '推荐数据管理' }));
    fireEvent.click(screen.getByRole('button', { name: '重建索引' })); await ready();
    fireEvent.click(screen.getByRole('button', { name: '清空推荐数据' })); await ready();
    act(() => updateRecommendationTaskProgress({ cloud: { status: 'done', detail: '精选完成', updatedAt: 1000 } }));
    expect(screen.getByText('精选完成')).toBeTruthy();

    // 高级分组
    selectTab('高级');
    fireEvent.change(screen.getByPlaceholderText('留空使用内置代理（推荐）'), { target: { value: 'https://proxy.test/' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File([importJson], 'backup.json')] } });
    await screen.findByText('导入预览');
    fireEvent.click(screen.getByRole('button', { name: '合并导入' })); await ready();
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File([importJson], 'backup.json')] } });
    await screen.findByText('导入预览'); fireEvent.click(screen.getByRole('button', { name: '覆盖导入' })); await ready();
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File([importJson], 'backup.json')] } });
    await screen.findByText('导入预览'); fireEvent.click(screen.getByRole('button', { name: '取消' }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON' }));
  });

  it('空存储图没有无效比例，统计失败提示可读', () => {
    const view = render(<StorageOverviewCard totalLabel="已统计占用" totalValue="0 B" error="统计失败"
      segments={[{ id: 'empty', label: '空', value: 0, formattedValue: '0 B', color: '#000000' }]} stats={[]} />);
    expect(within(view.container).getByRole('status').textContent).toBe('统计失败');
    expect(view.container.innerHTML).not.toMatch(/NaN|Infinity/);
  });

  it('低对比度主题色不再展示干扰横幅，分段标签支持键盘方向键与首尾跳转', async () => {
    localStorage.setItem('tunefree_theme_mode', 'light');
    localStorage.setItem('tunefree_theme_color', '#ffcc00');
    render(<SettingsView />, { wrapper: Wrapper }); await ready();

    const activeTab = () => screen.getByRole('tab', { selected: true });
    fireEvent.keyDown(activeTab(), { key: 'Tab' });
    expect(screen.getByRole('tab', { name: '通用' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(activeTab(), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: '外观与歌词' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText(/当前强调色与背景对比度偏低/)).toBeNull();

    fireEvent.keyDown(activeTab(), { key: 'End' });
    expect(screen.getByRole('tab', { name: '高级' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(activeTab(), { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: '推荐与 AI' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(activeTab(), { key: 'Home' });
    expect(screen.getByRole('tab', { name: '通用' }).getAttribute('aria-selected')).toBe('true');
  });

  it('跨页入口指定目标分组时直达对应页签且仅生效一次', async () => {
    requestSettingsTab('recommendation');
    const first = render(<SettingsView />, { wrapper: Wrapper }); await ready();
    expect(screen.getByRole('tab', { name: '推荐与 AI' }).getAttribute('aria-selected')).toBe('true');
    first.unmount();

    render(<SettingsView />, { wrapper: Wrapper }); await ready();
    expect(screen.getByRole('tab', { name: '通用' }).getAttribute('aria-selected')).toBe('true');
  });
});
