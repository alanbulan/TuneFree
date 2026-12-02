import {
  applyRecords,
  appVersion,
  getMusicSourcesSnapshot,
  notify,
  rebuildProviders,
  runWithConcurrency,
  START_CONCURRENCY,
  startSandbox,
  state,
  stopSandbox,
} from './managerState';
import {
  initializeConfirmedUpdate,
  prepareSourceUpdate,
  sourceUpdateUrl,
  type SourceUpdateState,
} from './sourceUpdates';
import { totalScriptBytes, TOTAL_SCRIPT_BYTES_LIMIT } from './store';

/**
 * 检查音源更新：仅下载并完成静态信任校验与 SHA-256 计算，不执行候选脚本，也不静默替换。
 * 发现新版本后只标记 `available`（「有可用更新」），必须由用户在界面确认后再应用。
 */
export const checkMusicSourceUpdates = async (automatic = false): Promise<SourceUpdateState[]> => {
  const started = state.lifecycle;
  const results: SourceUpdateState[] = [];
  const entries = getMusicSourcesSnapshot().entries.filter((entry) => !entry.record.builtin && entry.record.enabled);
  await runWithConcurrency(entries.map((entry) => async () => {
    const id = entry.record.id;
    if (state.updates.get(id)?.status === 'checking') return;
    const url = sourceUpdateUrl(entry.record);
    if (!url && automatic) return;
    if (!url) {
      const result: SourceUpdateState = { status: 'unsupported', message: '未提供有效的 HTTPS 更新链接' };
      state.updates.set(id, result);
      results.push(result);
      notify();
      return;
    }
    const checking: SourceUpdateState = { status: 'checking', message: '正在检查更新…' };
    state.updates.set(id, checking);
    notify();
    const checked = await prepareSourceUpdate(entry.record, url);
    const current = state.records.find((record) => record.id === id);
    if (started !== state.lifecycle || !current || !current.enabled || state.updates.get(id) !== checking) return;
    state.updates.set(id, checked);
    results.push(checked);
    notify();
  }), START_CONCURRENCY);
  return results;
};

/**
 * 在用户于界面核对更新地址与 SHA-256 并明确确认后，复核信任条件、验证初始化并原位替换。
 */
export const applyMusicSourceUpdate = async (id: string): Promise<SourceUpdateState> => {
  const started = state.lifecycle;
  const pending = state.updates.get(id);
  const current = state.records.find((record) => record.id === id);
  if (!current || !pending || pending.status !== 'available' || !pending.candidate) {
    return { status: 'failed', message: '没有可确认应用的候选更新' };
  }
  const applying: SourceUpdateState = { status: 'checking', message: '正在验证并应用更新…', candidate: pending.candidate };
  state.updates.set(id, applying);
  notify();

  const initialized = await initializeConfirmedUpdate(current, pending.candidate, appVersion());
  const latest = state.records.find((record) => record.id === id);
  if (started !== state.lifecycle || !latest || !latest.enabled || state.updates.get(id) !== applying) {
    if (initialized.ok) initialized.sandbox.dispose();
    return { status: 'failed', message: '音源状态已变化，已取消更新' };
  }
  if (!initialized.ok) {
    const failed: SourceUpdateState = { status: 'failed', message: initialized.message, candidate: pending.candidate };
    state.updates.set(id, failed);
    notify();
    return failed;
  }

  const replacement = {
    ...initialized.record,
    enabled: latest.enabled,
    nameMatchFallback: latest.nameMatchFallback,
    importedAt: latest.importedAt,
  };
  const next = state.records.map((record) => (record.id === id ? replacement : record));
  const error = next.some((record) => record.id === replacement.id && record !== replacement)
    ? '列表中已存在该新版音源'
    : totalScriptBytes(next) > TOTAL_SCRIPT_BYTES_LIMIT
      ? '更新后音源总量超过存储上限'
      : applyRecords(next, state.sourceOrder.map((sourceId) => (sourceId === id ? replacement.id : sourceId)));
  if (error) {
    initialized.sandbox.dispose();
    const failed: SourceUpdateState = { status: 'failed', message: error, candidate: pending.candidate };
    state.updates.set(id, failed);
    notify();
    return failed;
  }

  stopSandbox(id);
  state.startErrors.delete(id);
  state.updates.delete(id);
  await startSandbox(replacement, { prepared: initialized.sandbox });
  rebuildProviders();
  const applied: SourceUpdateState = { status: 'updated', message: initialized.message };
  state.updates.set(replacement.id, applied);
  notify();
  return applied;
};
