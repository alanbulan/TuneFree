import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RecommendationSettingsCard from '../RecommendationSettingsCard';
import type { SettingsViewModel } from '../useSettingsViewModel';

afterEach(() => { cleanup(); });

function buildModel(overrides: Partial<SettingsViewModel['recommendation']> = {}): SettingsViewModel['recommendation'] {
  return {
    localRecommendationEnabled: true,
    setLocalRecommendationEnabled: vi.fn(),
    llmConfig: {
      localRecommendationEnabled: true,
      enabled: true,
      baseUrl: 'https://service-b.example/v1',
      model: '',
      timeoutMs: 60_000,
      maxCandidates: 80,
      maxResults: 30,
      cacheTtlSeconds: 86_400,
      uploadRecentEvents: false,
      hasApiKey: true,
      databaseSizeBytes: 0,
      llmCacheEntries: 0,
      lastError: null,
    },
    setLlmConfig: vi.fn(),
    apiKey: '',
    setApiKey: vi.fn(),
    clearApiKey: false,
    setClearApiKey: vi.fn(),
    modelList: {
      models: [],
      loading: false,
      error: '',
      requiresApiKey: false,
      fetchModels: vi.fn(),
    },
    testingLlm: false,
    savingLlm: false,
    maintainingRecommendation: false,
    initializing: false,
    saveRecommendationSettings: vi.fn(),
    testProvider: vi.fn(),
    maintainRecommendation: vi.fn(),
    ...overrides,
  };
}

describe('RecommendationSettingsCard', () => {
  it('来源变更需要重新输入 API Key 时展示错误并高亮密钥输入框', () => {
    const model = buildModel({
      modelList: {
        models: [],
        loading: false,
        error: 'API 根地址已更换，为保护密钥安全，请重新输入新地址对应的 API Key',
        requiresApiKey: true,
        fetchModels: vi.fn(),
      },
    });
    render(<RecommendationSettingsCard model={model} />);
    const keyInput = screen.getByLabelText('API Key');
    expect(keyInput.getAttribute('aria-invalid')).toBe('true');
    expect(keyInput.getAttribute('placeholder')).toContain('重新输入');
    expect(screen.getByRole('alert').textContent).toContain('重新输入新地址对应的 API Key');
  });

  it('未更换来源时保持已保存密钥占位提示且不标记无效', () => {
    render(<RecommendationSettingsCard model={buildModel()} />);
    const keyInput = screen.getByLabelText('API Key');
    expect(keyInput.getAttribute('aria-invalid')).toBeNull();
    expect(keyInput.getAttribute('placeholder')).toBe('已保存，留空保持不变');
  });
});
