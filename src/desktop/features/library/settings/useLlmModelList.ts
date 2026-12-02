import { useCallback, useEffect, useRef, useState } from 'react';
import { toIpcError } from '../../../../core/ipc';
import { listLlmModels, type LlmConfigView } from '../../../../core/services/recommendation';
import { describeIpcFailure } from '../ipcErrorFeedback';

interface ModelListResponse {
  connection: string;
  models: string[];
  loading: boolean;
  error: string;
  requiresApiKey: boolean;
}

export function useLlmModelList(config: LlmConfigView, apiKey: string, clearApiKey: boolean) {
  const [response, setResponse] = useState<ModelListResponse>({
    connection: '',
    models: [],
    loading: false,
    error: '',
    requiresApiKey: false,
  });
  const requestId = useRef(0);
  const initialFetch = useRef(false);
  const connection = `${config.baseUrl.trim()}\0${apiKey.trim()}\0${clearApiKey}`;

  const fetchModels = useCallback(async (retryAccess = true) => {
    const request = ++requestId.current;
    setResponse({ connection, models: [], loading: true, error: '', requiresApiKey: false });
    try {
      const fetched = await listLlmModels({
        enabled: config.enabled,
        baseUrl: config.baseUrl,
        model: '',
        timeoutMs: config.timeoutMs,
        apiKey: apiKey.trim() || undefined,
        clearApiKey,
      }, retryAccess);
      if (request === requestId.current) {
        setResponse({ connection, models: fetched, loading: false, error: '', requiresApiKey: false });
      }
    } catch (failure) {
      if (request === requestId.current) {
        setResponse({
          connection,
          models: [],
          loading: false,
          error: describeIpcFailure(failure, '获取模型列表失败').message ?? '',
          requiresApiKey: toIpcError(failure).code === 'INVALID_ARGUMENT',
        });
      }
    }
  }, [apiKey, clearApiKey, config.baseUrl, config.enabled, config.timeoutMs, connection]);

  useEffect(() => () => { requestId.current += 1; }, []);

  useEffect(() => {
    if (initialFetch.current || !config.baseUrl || !config.hasApiKey) return;
    initialFetch.current = true;
    void fetchModels(false);
  }, [config.baseUrl, config.hasApiKey, fetchModels]);

  const current = response.connection === connection;
  return {
    models: current ? response.models : [],
    loading: current && response.loading,
    error: current ? response.error : '',
    requiresApiKey: current && response.requiresApiKey,
    fetchModels,
  };
}
