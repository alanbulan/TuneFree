import { useCallback, useEffect, useRef, useState } from 'react';
import { changeDownloadDirectory } from '../../../hooks/useDownloadDirectory';
import { useLibraryActions, useLibraryData, useLibraryProxy, type LibraryImportMode, type LibraryImportPreview } from '../../../../core/contexts/LibraryContext';
import { useDesktopPreferences } from '../../../../core/contexts/DesktopPreferencesContext';
import { useTheme } from '../../../../core/contexts/ThemeContext';
import { readLyricDisplayMode, saveLyricDisplayMode, type LyricDisplayMode } from '../../../../core/utils/lyricDisplayMode';
import {
  clearRecommendationData,
  defaultLlmConfig,
  getLlmConfig,
  rebuildRecommendationIndex,
  saveLlmConfig,
  testLlmProvider,
  type LlmConfigView,
} from '../../../../core/services/recommendation';
import { useDesktopDialog } from '../../../components/DialogHost';
import { useToast } from '../../../components/ToastHost';
import { describeIpcFailure, retryWhileBusy } from '../ipcErrorFeedback';
import { useStorageOverview } from './useStorageOverview';
import { useLlmModelList } from './useLlmModelList';

export function useSettingsViewModel() {
  const preferences = useDesktopPreferences();
  const theme = useTheme();
  const library = useLibraryData();
  const { exportData, parseImportData, applyImportData } = useLibraryActions();
  const { corsProxy, setCorsProxy } = useLibraryProxy();
  const { confirmDialog } = useDesktopDialog();
  const { showToast } = useToast();
  const [tempProxy, setTempProxy] = useState(corsProxy);
  const [tempShowPet, setTempShowPet] = useState(() => localStorage.getItem('tunefree_desktop_show_pet') !== 'false');
  const [lyricDisplayMode, setLyricDisplayMode] = useState<LyricDisplayMode>(() => readLyricDisplayMode(localStorage));
  const [pendingImport, setPendingImport] = useState<LibraryImportPreview | null>(null);
  const importRequest = useRef(0);
  const configRequest = useRef(0);
  const [llmConfig, setLlmConfig] = useState<LlmConfigView>(defaultLlmConfig);
  const { localRecommendationEnabled } = llmConfig;
  const setLocalRecommendationEnabled = (enabled: boolean) =>
    setLlmConfig((current) => ({ ...current, localRecommendationEnabled: enabled }));
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [testingLlm, setTestingLlm] = useState(false);
  const [savingLlm, setSavingLlm] = useState(false);
  const [maintainingRecommendation, setMaintainingRecommendation] = useState(false);
  const [recommendationInitializing, setRecommendationInitializing] = useState(false);
  const modelList = useLlmModelList(llmConfig, apiKey, clearApiKey);

  // 推荐服务在后台线程初始化，未就绪时命令返回 BUSY，这里统一退避重试（契约 §7.7）。
  const runRecommendationCommand = useCallback(
    <T,>(run: () => Promise<T>): Promise<T> =>
      retryWhileBusy(run, () => setRecommendationInitializing(true)).finally(() =>
        setRecommendationInitializing(false),
      ),
    [],
  );

  /** 结构化错误按 code 分流；CANCELLED 静默，其余按语气展示后端中文文案。 */
  const reportFailure = useCallback(
    (error: unknown, fallback: string) => {
      const { message, tone } = describeIpcFailure(error, fallback);
      if (message) showToast(message, tone);
    },
    [showToast],
  );

  const refreshLlmConfig = useCallback((draft: LlmConfigView) => {
    const request = ++configRequest.current;
    return runRecommendationCommand(getLlmConfig).then((saved) => {
      if (request !== configRequest.current) return;
      setLlmConfig((current) => current === draft ? saved : {
        ...current,
        hasApiKey: saved.hasApiKey,
        databaseSizeBytes: saved.databaseSizeBytes,
        llmCacheEntries: saved.llmCacheEntries,
      });
    }).catch((error: unknown) => {
      if (request === configRequest.current) reportFailure(error, '读取推荐配置失败');
    });
  }, [reportFailure, runRecommendationCommand]);

  useEffect(() => {
    void refreshLlmConfig(defaultLlmConfig);
    return () => { configRequest.current += 1; importRequest.current += 1; };
  }, [refreshLlmConfig]);

  const selectDownloadDir = async () => {
    try {
      if (!await changeDownloadDirectory('select')) return;
      showToast('下载路径已成功更改', 'success');
    } catch (error: unknown) {
      reportFailure(error, '选择目录失败');
    }
  };

  const resetDownloadDir = async () => {
    try {
      await changeDownloadDirectory('reset');
      showToast('下载路径已恢复为默认目录', 'success');
    } catch (error: unknown) {
      reportFailure(error, '恢复默认路径失败');
    }
  };

  const updateShowPet = (visible: boolean) => {
    setTempShowPet(visible);
    try {
      localStorage.setItem('tunefree_desktop_show_pet', visible ? 'true' : 'false');
    } catch {
      return;
    }
    window.dispatchEvent(new Event('tunefree_pet_toggle'));
  };

  const saveCoreSettings = () => {
    if (!setCorsProxy(tempProxy)) return;
    localStorage.setItem('tunefree_desktop_show_pet', tempShowPet ? 'true' : 'false');
    window.dispatchEvent(new Event('tunefree_pet_toggle'));
    showToast('设置已保存', 'success');
  };

  const changeLyricDisplayMode = (mode: LyricDisplayMode, label: string) => {
    setLyricDisplayMode(mode);
    saveLyricDisplayMode(mode);
    showToast(`歌词显示方式已切换为：${label}`, 'success');
  };

  const exportLibrary = () => {
    const result = exportData();
    showToast(result.ok ? `已导出 ${result.filename}` : result.error, result.ok ? 'success' : 'error');
  };

  const cancelImport = () => {
    importRequest.current += 1;
    setPendingImport(null);
  };

  const importFile = (file?: File) => {
    if (!file) return;
    cancelImport();
    const request = importRequest.current;
    const reader = new FileReader();
    reader.onload = (event) => {
      if (request !== importRequest.current) return;
      const text = event.target?.result;
      const result = typeof text === 'string' && text ? parseImportData(text) : { ok: false as const, error: '文件读取失败' };
      if (!result.ok) {
        showToast(result.error, 'error');
        return;
      }
      setPendingImport(result.data);
      showToast('已读取导入文件，请先确认预览', 'info');
    };
    reader.onerror = () => {
      if (request === importRequest.current) showToast('文件读取失败', 'error');
    };
    reader.readAsText(file);
  };

  const applyPendingImport = async (mode: LibraryImportMode) => {
    if (!pendingImport) return;
    const request = importRequest.current;
    const isReplace = mode === 'replace';
    const confirmed = await confirmDialog({
      title: isReplace ? '覆盖导入资料库' : '合并导入资料库',
      message: isReplace
        ? '覆盖导入会替换当前收藏和歌单，操作后可通过提示撤销。是否继续？'
        : '合并导入会把文件内容加入当前资料库，重复歌曲会按现有规则处理。是否继续？',
      confirmLabel: isReplace ? '覆盖导入' : '合并导入',
      tone: isReplace ? 'danger' : 'default',
    });
    if (!confirmed || request !== importRequest.current) return;
    const result = applyImportData(pendingImport, mode);
    if (!result.ok) {
      showToast(result.error, 'error');
      return;
    }
    cancelImport();
    showToast(isReplace ? '数据已覆盖导入' : '数据已合并导入', 'success', {
      label: '撤销',
      onClick: () => {
        if (!result.undo()) return;
        showToast('已撤销导入', 'success');
      },
    });
  };

  const getLlmInput = () => ({
    localRecommendationEnabled,
    enabled: llmConfig.enabled,
    baseUrl: llmConfig.baseUrl,
    model: llmConfig.model,
    timeoutMs: llmConfig.timeoutMs,
    maxCandidates: llmConfig.maxCandidates,
    maxResults: llmConfig.maxResults,
    cacheTtlSeconds: llmConfig.cacheTtlSeconds,
    uploadRecentEvents: llmConfig.uploadRecentEvents,
    apiKey: apiKey.trim() || undefined,
    clearApiKey,
  });

  const saveRecommendationSettings = async () => {
    setSavingLlm(true);
    try {
      await runRecommendationCommand(() => saveLlmConfig(getLlmInput()));
      setApiKey((current) => current === apiKey ? '' : current);
      setClearApiKey((current) => current === clearApiKey ? false : current);
      await refreshLlmConfig(llmConfig);
      showToast('推荐系统配置已保存', 'success');
    } catch (error: unknown) {
      reportFailure(error, '保存推荐配置失败');
    } finally {
      setSavingLlm(false);
    }
  };

  const testProvider = async () => {
    setTestingLlm(true);
    try {
      const result = await runRecommendationCommand(() => testLlmProvider(getLlmInput()));
      const message = result.ok
        ? `模型连接成功${result.latencyMs ? `，${result.latencyMs}ms` : ''}`
        : result.error || '模型连接失败';
      showToast(message, result.ok ? 'success' : 'error');
      setLlmConfig((previous) => ({ ...previous, lastError: result.error ?? null }));
    } catch (error: unknown) {
      reportFailure(error, '模型连接失败');
    } finally {
      setTestingLlm(false);
    }
  };

  const maintainRecommendation = async (action: 'rebuild' | 'clear') => {
    if (action === 'clear') {
      const confirmed = await confirmDialog({
        title: '清空推荐数据',
        message: '这会删除推荐事件、画像、缓存、历史云端结果和反馈，不会删除收藏、歌单或下载文件。是否继续？',
        confirmLabel: '清空',
        tone: 'danger',
      });
      if (!confirmed) return;
    }
    setMaintainingRecommendation(true);
    try {
      if (action === 'rebuild') {
        await runRecommendationCommand(rebuildRecommendationIndex);
      } else {
        const stats = await runRecommendationCommand(clearRecommendationData);
        setLlmConfig((draft) => ({ ...draft, ...stats }));
      }
      showToast(action === 'rebuild' ? '推荐索引已重建' : '推荐数据已清空', 'success');
    } catch (error: unknown) {
      reportFailure(error, action === 'rebuild' ? '重建推荐索引失败' : '清空推荐数据失败');
    } finally {
      setMaintainingRecommendation(false);
    }
  };

  const { storageOverview, downloadPath } = useStorageOverview(library.favorites, library.playlists, llmConfig);

  return {
    core: { tempProxy, setTempProxy, tempShowPet, setTempShowPet: updateShowPet, downloadPath, selectDownloadDir, resetDownloadDir, saveCoreSettings, ...preferences, showToast },
    appearance: { ...theme, lyricDisplayMode, changeLyricDisplayMode, showToast },
    recommendation: { localRecommendationEnabled, setLocalRecommendationEnabled, llmConfig, setLlmConfig, apiKey, setApiKey, clearApiKey, setClearApiKey, modelList, testingLlm, savingLlm, maintainingRecommendation, initializing: recommendationInitializing, saveRecommendationSettings, testProvider, maintainRecommendation },
    backup: { pendingImport, cancelImport, favorites: library.favorites, playlists: library.playlists.filter(({ id }) => id !== 'favorites'), exportLibrary, importFile, applyPendingImport, storageOverview },
  };
}

export type SettingsViewModel = ReturnType<typeof useSettingsViewModel>;
