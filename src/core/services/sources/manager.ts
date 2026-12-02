import { BUILTIN_SCRIPTS } from './builtin/builtinScripts';
import { resetCircuits } from './circuitBreaker';
import {
  applyRecords,
  getMusicSourceSandbox,
  getMusicSourcesSnapshot,
  mountBuiltinScript,
  notify,
  orderedIds,
  rebuildBuiltinScriptProviders,
  rebuildProviders,
  runWithConcurrency,
  START_CONCURRENCY,
  startSandbox,
  state,
  stopSandbox,
  subscribeMusicSources,
  type MusicSourcesSnapshot,
} from './managerState';
import { applyMusicSourceUpdate, checkMusicSourceUpdates } from './managerUpdates';
import { relaySourceRequest } from './relay';
import { setBuiltinScriptProviders, setCustomProviders, setSourceOrder } from './registry';
import { parseHttpsSourceUrl } from './sourceUpdates';
import {
  cachedSourcesFor,
  createSourceRecord,
  loadSourceOrder,
  loadSourceRecords,
  persistSourceRecords,
  totalScriptBytes,
  TOTAL_SCRIPT_BYTES_LIMIT,
} from './store';

export type { MusicSourceEntry, MusicSourcePlatform } from './sourceEntry';
export type { MusicSourcesSnapshot };
export {
  applyMusicSourceUpdate,
  checkMusicSourceUpdates,
  getMusicSourceSandbox,
  getMusicSourcesSnapshot,
  subscribeMusicSources,
};

export interface ImportOutcome {
  fileName: string;
  ok: boolean;
  message: string;
}

export const moveMusicSource = (id: string, targetId: string): string | null => {
  const ids = orderedIds();
  const from = ids.indexOf(id), to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return null;
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  const saved = persistSourceRecords(state.records, ids);
  if (!saved.ok) return saved.error;
  state.sourceOrder = ids;
  setSourceOrder(ids);
  notify();
  return null;
};

/**
 * 启动初始化（幂等）：
 * - 已缓存能力的脚本与内置脚本直接进入待机态（standby），不常驻 Worker，首次调用再按需启动；
 * - 尚未缓存能力的历史启用脚本仅运行一次以发现并缓存能力；
 * - 启动时只做更新检查并通知「有可用更新」，绝不静默替换或执行候选脚本。
 */
export const ensureMusicSourcesInitialized = (): Promise<void> => {
  state.initialization ??= (async () => {
    state.records = loadSourceRecords();
    state.sourceOrder = loadSourceOrder();
    setSourceOrder(orderedIds());
    for (const definition of BUILTIN_SCRIPTS) {
      void mountBuiltinScript(definition, false);
    }
    const uncachedTasks: Array<() => Promise<void>> = [];
    for (const record of state.records) {
      if (!record.enabled) continue;
      if (cachedSourcesFor(record)) {
        await startSandbox(record, { lazy: true });
      } else {
        uncachedTasks.push(() => startSandbox(record));
      }
    }
    rebuildProviders();
    rebuildBuiltinScriptProviders();
    notify();
    if (uncachedTasks.length > 0) {
      await runWithConcurrency(uncachedTasks, START_CONCURRENCY);
    }
    void checkMusicSourceUpdates(true);
  })();
  return state.initialization;
};

/** 导入若干脚本文本：校验 → 去重 → 落盘 → 运行一次以验证并缓存能力声明。 */
export const importMusicSourceFiles = async (
  inputs: Array<{ fileName: string; text: string; sourceUrl?: string }>,
): Promise<ImportOutcome[]> => {
  const outcomes: ImportOutcome[] = [];
  const importedIds: string[] = [];
  const prepared = await Promise.all(inputs.map(async (input) => ({
    input, created: await createSourceRecord(input.fileName, input.text),
  })));
  const next = [...state.records];

  for (const { input, created } of prepared) {
    if (!created.ok) {
      outcomes.push({ fileName: input.fileName, ok: false, message: created.reason });
      continue;
    }
    const trustedUrl = parseHttpsSourceUrl(input.sourceUrl)?.href;
    if (trustedUrl) created.record.sourceUrl = trustedUrl;
    const duplicateIndex = next.findIndex((record) => record.id === created.record.id);
    const record =
      duplicateIndex >= 0
        ? {
            ...created.record,
            enabled: next[duplicateIndex].enabled,
            nameMatchFallback: next[duplicateIndex].nameMatchFallback,
            importedAt: next[duplicateIndex].importedAt,
            sourceUrl: created.record.sourceUrl ?? next[duplicateIndex].sourceUrl,
            declaredSources: next[duplicateIndex].declaredSources,
            declaredSourcesHash: next[duplicateIndex].declaredSourcesHash,
          }
        : created.record;
    if (duplicateIndex >= 0) {
      next[duplicateIndex] = record;
      outcomes.push({ fileName: input.fileName, ok: true, message: '内容相同，已更新原有音源' });
    } else {
      next.push(record);
      outcomes.push({ fileName: input.fileName, ok: true, message: '已导入' });
    }
    importedIds.push(record.id);
  }

  if (outcomes.every((outcome) => !outcome.ok)) return outcomes;

  if (totalScriptBytes(next) > TOTAL_SCRIPT_BYTES_LIMIT) {
    const limitMessage = `音源总量超过 ${Math.round(TOTAL_SCRIPT_BYTES_LIMIT / 1024 / 1024)} MB 上限，请先删除部分音源`;
    return outcomes.map((outcome) => (outcome.ok ? { ...outcome, ok: false, message: limitMessage } : outcome));
  }

  const persistError = applyRecords(next);
  if (persistError) {
    return outcomes.map((outcome) => (outcome.ok ? { ...outcome, ok: false, message: persistError } : outcome));
  }
  // 导入仍运行脚本一次，以便立即验证并缓存声明能力。
  void runWithConcurrency(importedIds.map((id) => async () => {
    const record = state.records.find((item) => item.id === id && item.enabled);
    if (!record) return;
    state.startErrors.delete(id);
    if (state.sandboxes.get(id)?.getSnapshot().status === 'failed') stopSandbox(id);
    await startSandbox(record);
  }), START_CONCURRENCY);
  return outcomes;
};

const fileNameFromUrl = (url: string): string => {
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last && /\.(js|txt)$/i.test(last)) return decodeURIComponent(last);
  } catch {
    /* 落到默认名 */
  }
  return `在线音源-${Date.now()}.js`;
};

/** 从链接导入：仅接受 HTTPS 链接，经源代理下载后再走本地导入流程。 */
export const importMusicSourceFromUrl = async (url: string): Promise<ImportOutcome> => {
  const fileName = fileNameFromUrl(url);
  const parsed = parseHttpsSourceUrl(url);
  if (!parsed) return { fileName, ok: false, message: '仅支持导入 HTTPS 脚本链接' };
  const result = await relaySourceRequest({
    url: parsed.href,
    method: 'GET',
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    bodyBase64: '',
    requireHttps: true,
  });
  if ('error' in result) return { fileName, ok: false, message: result.error };
  if (result.envelope.status < 200 || result.envelope.status >= 300) {
    return { fileName, ok: false, message: `脚本下载失败（HTTP ${result.envelope.status}）` };
  }
  const text = new TextDecoder('utf-8').decode(
    Uint8Array.from(atob(result.envelope.bodyBase64), (character) => character.charCodeAt(0)),
  );
  const [outcome] = await importMusicSourceFiles([{ fileName, text, sourceUrl: parsed.href }]);
  return outcome ?? { fileName, ok: false, message: '导入失败' };
};

export const removeMusicSource = (id: string): string | null => {
  if (!state.records.some((record) => record.id === id)) return null;
  const error = applyRecords(state.records.filter((record) => record.id !== id));
  if (error) return error;
  stopSandbox(id);
  state.startErrors.delete(id);
  state.updates.delete(id);
  rebuildProviders();
  notify();
  return null;
};

export const setMusicSourceEnabled = (id: string, enabled: boolean): string | null => {
  const target = state.records.find((record) => record.id === id);
  if (!target || target.enabled === enabled) return null;
  const error = applyRecords(state.records.map((record) => (record.id === id ? { ...record, enabled } : record)));
  if (error) return error;
  state.updates.delete(id);
  if (enabled) {
    state.startErrors.delete(id);
    void startSandbox({ ...target, enabled: true }, { lazy: Boolean(cachedSourcesFor(target)) });
  } else {
    stopSandbox(id);
  }
  rebuildProviders();
  notify();
  return null;
};

export const setMusicSourceNameMatchFallback = (id: string, value: boolean): string | null => {
  if (!state.records.some((record) => record.id === id && record.nameMatchFallback !== value)) return null;
  return applyRecords(
    state.records.map((record) => (record.id === id ? { ...record, nameMatchFallback: value } : record)),
  );
};

/** 重新加载全部已启用音源（手动排查时重置熔断并重启沙箱）。 */
export const reloadMusicSources = async (): Promise<void> => {
  state.lifecycle += 1;
  const builtins = BUILTIN_SCRIPTS.filter((definition) => state.builtinSandboxes.has(definition.id));
  for (const id of state.sandboxes.keys()) stopSandbox(id);
  const previousBuiltins = [...state.builtinSandboxes.values()];
  state.builtinSandboxes.clear();
  for (const sandbox of previousBuiltins) sandbox.dispose();
  state.startErrors.clear();
  for (const [id, update] of state.updates) if (update.status === 'checking') state.updates.delete(id);
  resetCircuits();
  rebuildProviders();
  rebuildBuiltinScriptProviders();
  notify();
  await runWithConcurrency(
    [
      ...builtins.map((definition) => () => mountBuiltinScript(definition, true)),
      ...state.records.filter((record) => record.enabled).map((record) => () => startSandbox(record)),
    ],
    START_CONCURRENCY,
  );
};

/** 释放全部沙箱与状态（应用退出、测试清理用）。 */
export const disposeMusicSources = (): void => {
  state.lifecycle += 1;
  for (const id of state.sandboxes.keys()) stopSandbox(id);
  const previousBuiltins = [...state.builtinSandboxes.values()];
  state.builtinSandboxes.clear();
  for (const sandbox of previousBuiltins) sandbox.dispose();
  state.builtinMetas.clear();
  state.updates.clear();
  state.startErrors.clear();
  state.records = [];
  state.sourceOrder = [];
  state.lastCustomSignature = '';
  state.lastBuiltinSignature = '';
  setSourceOrder([]);
  state.initialization = null;
  setCustomProviders([]);
  setBuiltinScriptProviders([]);
  notify();
};
