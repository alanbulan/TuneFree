import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IpcError } from '../../../../../core/ipc';
import { listLlmModels, type LlmConfigView } from '../../../../../core/services/recommendation';
import { useLlmModelList } from '../useLlmModelList';

vi.mock('../../../../../core/services/recommendation', async (original) => ({
  ...await original<typeof import('../../../../../core/services/recommendation')>(),
  listLlmModels: vi.fn(),
}));

const baseConfig: LlmConfigView = {
  localRecommendationEnabled: true,
  enabled: true,
  baseUrl: 'https://service-a.example/v1',
  model: 'gpt-4o-mini',
  timeoutMs: 60_000,
  maxCandidates: 80,
  maxResults: 30,
  cacheTtlSeconds: 86_400,
  uploadRecentEvents: false,
  hasApiKey: true,
  databaseSizeBytes: 0,
  llmCacheEntries: 0,
  lastError: null,
};

beforeEach(() => {
  vi.mocked(listLlmModels).mockReset().mockResolvedValue(['model-a', 'model-b']);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('useLlmModelList', () => {
  it('更换来源 origin 触发 INVALID_ARGUMENT 时保留后端提示并标记 requiresApiKey，输入新密钥后清除', async () => {
    vi.mocked(listLlmModels)
      .mockResolvedValueOnce(['model-a'])
      .mockRejectedValueOnce(new IpcError('INVALID_ARGUMENT', 'API 根地址已更换，为保护密钥安全，请重新输入新地址对应的 API Key'))
      .mockResolvedValueOnce(['model-b']);

    const { result, rerender } = renderHook(
      ({ cfg, key, clear }) => useLlmModelList(cfg, key, clear),
      { initialProps: { cfg: baseConfig, key: '', clear: false } },
    );
    await act(async () => {});
    expect(result.current.models).toEqual(['model-a']);
    expect(result.current.requiresApiKey).toBe(false);

    const movedConfig = { ...baseConfig, baseUrl: 'https://service-b.example/v1' };
    rerender({ cfg: movedConfig, key: '', clear: false });
    expect(result.current.models).toEqual([]);

    await act(async () => { await result.current.fetchModels(); });
    expect(result.current.requiresApiKey).toBe(true);
    expect(result.current.error).toContain('重新输入');

    rerender({ cfg: movedConfig, key: 'new-key-for-b', clear: false });
    expect(result.current.requiresApiKey).toBe(false);
    expect(result.current.error).toBe('');

    await act(async () => { await result.current.fetchModels(); });
    expect(result.current.models).toEqual(['model-b']);
    expect(result.current.requiresApiKey).toBe(false);
  });

  it('被新请求取消返回 CANCELLED 时静默清空错误且不标记 requiresApiKey', async () => {
    vi.mocked(listLlmModels).mockRejectedValueOnce(new IpcError('CANCELLED', '请求已取消'));
    const { result } = renderHook(() => useLlmModelList({ ...baseConfig, hasApiKey: false }, 'k', false));
    await act(async () => { await result.current.fetchModels(); });
    expect(result.current.error).toBe('');
    expect(result.current.requiresApiKey).toBe(false);
  });
});
