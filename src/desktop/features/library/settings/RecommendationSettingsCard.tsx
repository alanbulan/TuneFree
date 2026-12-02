import { BrainCircuit, RefreshCw } from 'lucide-react';
import type { SettingsViewModel } from './useSettingsViewModel';
import MotionDisclosure from '../../../components/MotionDisclosure';
import CustomSelect from '../components/CustomSelect';

export default function RecommendationSettingsCard({ model }: { model: SettingsViewModel['recommendation'] }) {
  const updateConfig = (values: Partial<typeof model.llmConfig>) => {
    model.setLlmConfig((previous) => ({ ...previous, ...values }));
  };

  return (
    <div className="settings-card settings-core-card glass-panel">
      <h3><BrainCircuit size={18} /> 音乐推荐</h3>
      <div className="settings-inline-switches">
        <div className="settings-row is-compact">
          <div className="settings-row-info">
            <label htmlFor="local-recommendation-toggle" className="settings-row-title">根据播放与收藏发现好音乐</label>
            <p className="settings-row-desc">基于本地播放与收藏行为生成个性推荐。</p>
          </div>
          <input
            type="checkbox"
            id="local-recommendation-toggle"
            className="settings-switch"
            checked={model.localRecommendationEnabled}
            onChange={(event) => model.setLocalRecommendationEnabled(event.target.checked)}
          />
        </div>
        <div className="settings-row is-compact">
          <div className="settings-row-info">
            <label htmlFor="llm-recommendation-toggle" className="settings-row-title">使用已配置的模型发现和精选音乐</label>
            <p className="settings-row-desc">结合下方大模型服务做语义发现与歌单精选。</p>
          </div>
          <input
            type="checkbox"
            id="llm-recommendation-toggle"
            className="settings-switch"
            checked={model.llmConfig.enabled}
            disabled={!model.localRecommendationEnabled}
            onChange={(event) => updateConfig({ enabled: event.target.checked })}
          />
        </div>
      </div>
      <div className="panel-field settings-field-block">
        <label htmlFor="llm-base-url">API 根地址</label>
        <input id="llm-base-url" className="panel-input" placeholder="https://api.openai.com/v1" value={model.llmConfig.baseUrl} onChange={(event) => updateConfig({ baseUrl: event.target.value })} />
      </div>
      <div className="panel-field">
        <label htmlFor="llm-api-key">API Key</label>
        <input
          id="llm-api-key"
          className="panel-input"
          type="password"
          aria-invalid={model.modelList.requiresApiKey || undefined}
          placeholder={
            model.modelList.requiresApiKey
              ? '服务地址已更换，请重新输入新地址对应的 API Key'
              : model.llmConfig.hasApiKey
                ? '已保存，留空保持不变'
                : '输入服务商提供的 API Key'
          }
          value={model.apiKey}
          onChange={(event) => model.setApiKey(event.target.value)}
        />
        <div className="settings-row is-compact is-flush">
          <label htmlFor="clear-llm-key" className="settings-row-sublabel">清除已保存密钥</label>
          <input
            type="checkbox"
            id="clear-llm-key"
            className="settings-switch is-small"
            checked={model.clearApiKey}
            onChange={(event) => model.setClearApiKey(event.target.checked)}
          />
        </div>
      </div>
      <div className="panel-field">
        <label htmlFor="llm-model">模型</label>
        <div className="settings-model-picker">
          <CustomSelect id="llm-model" value={model.llmConfig.model}
            disabled={!model.llmConfig.model && model.modelList.models.length === 0}
            onChange={(value) => updateConfig({ model: value })}
            options={[
              { value: '', label: model.modelList.models.length ? '选择模型' : '先获取模型列表', disabled: true },
              ...(model.llmConfig.model && !model.modelList.models.includes(model.llmConfig.model)
                ? [{ value: model.llmConfig.model, label: `${model.llmConfig.model}（当前配置）` }] : []),
              ...model.modelList.models.map((name) => ({ label: name, value: name })),
            ]} />
          <button type="button" className="soft-button" onClick={() => void model.modelList.fetchModels()}
            disabled={model.modelList.loading || !model.llmConfig.baseUrl.trim()
              || (!model.apiKey.trim() && (!model.llmConfig.hasApiKey || model.clearApiKey))}>
            <RefreshCw size={14} aria-hidden="true" />
            {model.modelList.loading ? '获取中…' : model.modelList.models.length ? '刷新列表' : '获取列表'}
          </button>
        </div>
        <p className="settings-note" role="status">
          {model.modelList.models.length
            ? `已从服务商获取 ${model.modelList.models.length} 个模型`
            : '填写服务地址和密钥后，从服务商的模型列表中选择。'}
        </p>
        {model.modelList.error && <p className="settings-error-text" role="alert">{model.modelList.error}</p>}
      </div>
      <MotionDisclosure label="高级参数">
        <div className="settings-number-grid">
          <div className="panel-field">
            <label htmlFor="llm-timeout">超时（毫秒）</label>
            <input id="llm-timeout" aria-describedby="llm-timeout-note" className="panel-input" type="number" min={1000} max={180000} value={model.llmConfig.timeoutMs} onChange={(event) => updateConfig({ timeoutMs: Number(event.target.value) })} />
          </div>
          <div className="panel-field">
            <label htmlFor="llm-candidate-limit">候选上限</label>
            <input id="llm-candidate-limit" className="panel-input" type="number" min={1} max={120} value={model.llmConfig.maxCandidates} onChange={(event) => updateConfig({ maxCandidates: Number(event.target.value) })} />
          </div>
          <div className="panel-field">
            <label htmlFor="llm-cache-ttl">缓存（秒）</label>
            <input id="llm-cache-ttl" className="panel-input" type="number" min={60} value={model.llmConfig.cacheTtlSeconds} onChange={(event) => updateConfig({ cacheTtlSeconds: Number(event.target.value) })} />
          </div>
        </div>
        <p id="llm-timeout-note" className="settings-note">超时默认 60 秒，最长 180 秒。生成完整歌单通常比连接测试耗时更长。</p>
      </MotionDisclosure>
      <div className="settings-row is-compact is-privacy">
        <div className="settings-row-info">
          <label htmlFor="upload-recent-events" className="settings-row-title">允许上传最近少量事件摘要</label>
          <p className="settings-row-desc">
            云端发现与重排始终会发送候选歌曲元数据和画像摘要；关闭后仅不附带最近事件摘要。
          </p>
        </div>
        <input
          type="checkbox"
          id="upload-recent-events"
          className="settings-switch is-small"
          checked={model.llmConfig.uploadRecentEvents}
          onChange={(event) => updateConfig({ uploadRecentEvents: event.target.checked })}
        />
      </div>
      {model.initializing && (
        <p className="settings-note">推荐服务正在初始化，稍后会自动重试。</p>
      )}
      {model.llmConfig.lastError && (
        <p className="settings-error-text">{model.llmConfig.lastError}</p>
      )}
      <div className="panel-actions backup-actions">
        <button type="button" className="primary-button" onClick={() => void model.saveRecommendationSettings()} disabled={model.savingLlm}>
          {model.savingLlm ? '保存中…' : '保存配置'}
        </button>
        <button type="button" className="soft-button" onClick={() => void model.testProvider()} disabled={model.testingLlm}>
          {model.testingLlm ? '测试中' : '测试连接'}
        </button>
      </div>
      <MotionDisclosure label="推荐数据管理" className="settings-maintenance">
        <div className="panel-actions">
          <button type="button" className="soft-button" onClick={() => void model.maintainRecommendation('rebuild')} disabled={model.maintainingRecommendation}>重建索引</button>
          <button type="button" className="danger-button" onClick={() => void model.maintainRecommendation('clear')} disabled={model.maintainingRecommendation}>清空推荐数据</button>
        </div>
      </MotionDisclosure>
    </div>
  );
}
