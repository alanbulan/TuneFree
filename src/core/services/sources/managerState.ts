import { BUILTIN_SCRIPTS, type BuiltinScriptDefinition } from './builtin/builtinScripts';
import { createLxProvider } from './lxProvider';
import { declarationPlatform } from './platformMap';
import type { LxSourceDeclaration } from './protocol';
import { setBuiltinScriptProviders, setCustomProviders, setSourceOrder, type RegisteredProvider } from './registry';
import { buildProviderSignatures } from './registryBudget';
import { parseScriptMeta } from './scriptMeta';
import { buildSourceEntry, type MusicSourceEntry } from './sourceEntry';
import type { SourceUpdateState } from './sourceUpdates';
import {
  cachedSourcesFor,
  decompressScript,
  persistSourceRecords,
  type MusicSourceRecord,
} from './store';
import { LxSandbox } from './workerHost';

export interface MusicSourcesSnapshot {
  entries: MusicSourceEntry[];
  readyCount: number;
}

/** 首次发现未缓存脚本与并发检查更新时的并发度上限。 */
export const START_CONCURRENCY = 3;

export const appVersion = (): string => __TUNEFREE_BUILD_INFO__.appVersion;

export const state = {
  sourceOrder: [] as string[],
  records: [] as MusicSourceRecord[],
  sandboxes: new Map<string, LxSandbox>(),
  /** 内置脚本沙箱（与用户脚本同一实现，但不落盘、不可删除）。 */
  builtinSandboxes: new Map<string, LxSandbox>(),
  builtinMetas: new Map<string, ReturnType<typeof parseScriptMeta>>(),
  /** 无法启动的脚本（例如内容损坏无法解压）的原因。 */
  startErrors: new Map<string, string>(),
  updates: new Map<string, SourceUpdateState>(),
  listeners: new Set<() => void>(),
  cachedSnapshot: null as MusicSourcesSnapshot | null,
  initialization: null as Promise<void> | null,
  lifecycle: 0,
  lastCustomSignature: '',
  lastBuiltinSignature: '',
};

export const orderedIds = (): string[] => {
  const available = [...state.records.map((record) => record.id), ...BUILTIN_SCRIPTS.map((item) => item.id)];
  return [
    ...state.sourceOrder.filter((id) => available.includes(id)),
    ...available.filter((id) => !state.sourceOrder.includes(id)),
  ];
};

export const notify = (): void => {
  state.cachedSnapshot = null;
  for (const listener of state.listeners) listener();
};

export const subscribeMusicSources = (listener: () => void): (() => void) => {
  state.listeners.add(listener);
  return () => { state.listeners.delete(listener); };
};

/** 按音源 id 取沙箱句柄（含待机态与内置脚本），供「一键检测」直接调用单个音源。 */
export const getMusicSourceSandbox = (id: string): LxSandbox | undefined =>
  state.sandboxes.get(id) ?? state.builtinSandboxes.get(id);

const isSandboxActive = (sandbox: LxSandbox): boolean => {
  const snapshot = sandbox.getSnapshot();
  if (snapshot.status === 'ready' || snapshot.status === 'standby') return true;
  if (snapshot.status === 'loading') return Object.keys(snapshot.sources).length > 0;
  return snapshot.status === 'failed' && typeof sandbox.canRecover === 'function' && sandbox.canRecover();
};

const signatureOf = (entries: readonly RegisteredProvider[]): string => {
  const map = buildProviderSignatures(entries);
  return JSON.stringify([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
};

const buildBuiltinEntries = (): MusicSourceEntry[] =>
  BUILTIN_SCRIPTS.filter((definition) => state.builtinSandboxes.has(definition.id)).map<MusicSourceEntry>((definition) => {
    const sandbox = state.builtinSandboxes.get(definition.id);
    const snapshot = sandbox?.getSnapshot();
    const meta = state.builtinMetas.get(definition.id) ?? parseScriptMeta(definition.code, definition.id);
    return buildSourceEntry({
      id: definition.id,
      name: meta.name,
      version: meta.version,
      author: meta.author,
      description: meta.description,
      homepage: meta.homepage,
      fileName: '内置脚本',
      content: '',
      enabled: true,
      nameMatchFallback: false,
      importedAt: 0,
      bytes: 0,
      builtin: true,
    }, snapshot);
  });

const buildSnapshot = (): MusicSourcesSnapshot => {
  const entries = [...buildBuiltinEntries(), ...state.records.map<MusicSourceEntry>((record) => {
    const sandbox = state.sandboxes.get(record.id);
    const snapshot = sandbox?.getSnapshot();
    const failed = state.startErrors.get(record.id);
    return buildSourceEntry(record, snapshot, failed, state.updates.get(record.id));
  })];
  const ids = orderedIds();
  return {
    entries: entries.sort((a, b) => ids.indexOf(a.record.id) - ids.indexOf(b.record.id)),
    readyCount: entries.filter((entry) => entry.status === 'ready' || entry.status === 'standby').length,
  };
};

export const getMusicSourcesSnapshot = (): MusicSourcesSnapshot =>
  (state.cachedSnapshot ??= buildSnapshot());

/** 仅当能力集合签名真正变化时才更新注册表，避免状态切换引发无谓重建与熔断清空。 */
export const rebuildProviders = (): void => {
  const entries: RegisteredProvider[] = [];
  for (const record of state.records) {
    if (!record.enabled) continue;
    const sandbox = state.sandboxes.get(record.id);
    if (!sandbox || !isSandboxActive(sandbox)) continue;
    const snapshot = sandbox.getSnapshot();
    for (const [lxPlatform, declaration] of Object.entries(snapshot.sources)) {
      const mapped = declarationPlatform(lxPlatform, declaration);
      if (!mapped) continue;
      entries.push({
        platform: mapped.appPlatform,
        provider: createLxProvider({
          scriptId: record.id,
          scriptName: record.name,
          appPlatform: mapped.appPlatform,
          lxPlatform,
          declaration,
          sandbox,
          nameMatchFallback: record.nameMatchFallback,
        }),
      });
    }
  }
  const nextSignature = signatureOf(entries);
  if (nextSignature === state.lastCustomSignature) return;
  state.lastCustomSignature = nextSignature;
  setCustomProviders(entries);
};

export const rebuildBuiltinScriptProviders = (): void => {
  const entries: RegisteredProvider[] = [];
  for (const definition of BUILTIN_SCRIPTS) {
    const sandbox = state.builtinSandboxes.get(definition.id);
    if (!sandbox || !isSandboxActive(sandbox)) continue;
    const snapshot = sandbox.getSnapshot();
    const meta = state.builtinMetas.get(definition.id);
    for (const [lxPlatform, declaration] of Object.entries(snapshot.sources)) {
      const mapped = declarationPlatform(lxPlatform, declaration);
      if (!mapped) continue;
      // 仅声明搜索/歌词而无可用播放能力的内置平台（如 JOOX）不主动参与跨源自动换源，
      // 只有在用户另行安装了覆盖该平台的自定义音源时才参与。
      const supportsPlayback = (declaration.actions ?? ['musicUrl']).includes('musicUrl')
        && (declaration.qualitys === undefined || declaration.qualitys.length > 0);
      entries.push({
        platform: mapped.appPlatform,
        provider: createLxProvider({
          scriptId: definition.id,
          scriptName: meta?.name || definition.id,
          appPlatform: mapped.appPlatform,
          lxPlatform,
          declaration,
          sandbox,
          nameMatchFallback: false,
          priority: definition.priority,
          lyricsPriority: definition.lyricsPriority,
          fallback: supportsPlayback ? true : 'with-custom',
          searchTier: 'extended',
          gdStudioQuota: definition.gdStudioQuota,
          metadataRequiresUrl: definition.metadataRequiresUrl,
          builtin: true,
        }),
      });
    }
  }
  const nextSignature = signatureOf(entries);
  if (nextSignature === state.lastBuiltinSignature) return;
  state.lastBuiltinSignature = nextSignature;
  setBuiltinScriptProviders(entries);
};

/** 脚本首次运行后把声明能力缓存到记录，供下次启动直接待机注册。 */
export const cacheDeclaredSources = (id: string, sources: Record<string, LxSourceDeclaration>): void => {
  if (Object.keys(sources).length === 0) return;
  const index = state.records.findIndex((item) => item.id === id);
  if (index < 0) return;
  const current = state.records[index];
  if (current.declaredSourcesHash === current.id
    && JSON.stringify(current.declaredSources) === JSON.stringify(sources)) return;
  const updated: MusicSourceRecord = { ...current, declaredSources: sources, declaredSourcesHash: current.id };
  const next = state.records.map((item, idx) => (idx === index ? updated : item));
  if (persistSourceRecords(next, state.sourceOrder).ok) {
    state.records = next;
  }
};

export const attachSandbox = (id: string, sandbox: LxSandbox): void => {
  state.sandboxes.set(id, sandbox);
  sandbox.subscribe(() => {
    if (state.sandboxes.get(id) !== sandbox) return;
    const snapshot = sandbox.getSnapshot();
    if (snapshot.status === 'ready') cacheDeclaredSources(id, snapshot.sources);
    rebuildProviders();
    notify();
  });
};

export const mountBuiltinScript = (definition: BuiltinScriptDefinition, eager: boolean): Promise<void> => {
  if (state.builtinSandboxes.has(definition.id)) return Promise.resolve();
  const meta = parseScriptMeta(definition.code, definition.id);
  state.builtinMetas.set(definition.id, meta);
  const sandbox = new LxSandbox(
    { code: definition.code, meta, ...(eager ? {} : { initialSources: definition.declaredSources }) },
    { appVersion: appVersion() },
  );
  state.builtinSandboxes.set(definition.id, sandbox);
  sandbox.subscribe(() => {
    if (state.builtinSandboxes.get(definition.id) !== sandbox) return;
    rebuildBuiltinScriptProviders();
    notify();
  });
  rebuildBuiltinScriptProviders();
  return eager ? sandbox.initialize() : Promise.resolve();
};

export const startSandbox = async (
  record: MusicSourceRecord,
  options: { prepared?: LxSandbox; lazy?: boolean } = {},
): Promise<void> => {
  if (state.sandboxes.has(record.id) || state.startErrors.has(record.id)) return;
  if (!state.records.some((item) => item.id === record.id && item.enabled)) return;
  let code: string;
  try {
    code = decompressScript(record.content);
  } catch {
    state.startErrors.set(record.id, '脚本内容已损坏，无法解压，请重新导入');
    notify();
    return;
  }
  const cached = options.lazy ? cachedSourcesFor(record) : null;
  const sandbox = options.prepared ?? new LxSandbox(
    {
      code,
      meta: {
        name: record.name,
        description: record.description,
        version: record.version,
        author: record.author,
        homepage: record.homepage,
      },
      ...(cached ? { initialSources: cached } : {}),
    },
    { appVersion: appVersion() },
  );
  attachSandbox(record.id, sandbox);
  if (options.prepared) {
    const snapshot = sandbox.getSnapshot();
    if (snapshot.status === 'ready') cacheDeclaredSources(record.id, snapshot.sources);
    rebuildProviders();
    notify();
    return;
  }
  if (cached) {
    rebuildProviders();
    notify();
    return;
  }
  await sandbox.initialize();
};

export const stopSandbox = (id: string): void => {
  const sandbox = state.sandboxes.get(id);
  if (!sandbox) return;
  state.sandboxes.delete(id);
  sandbox.dispose();
};

/** 先保存再发布，失败时保留当前记录、开关和运行中的沙箱。 */
export const applyRecords = (next: MusicSourceRecord[], order = state.sourceOrder): string | null => {
  const saved = persistSourceRecords(next, order);
  if (!saved.ok) return saved.error;
  state.records = next;
  state.sourceOrder = order;
  setSourceOrder(orderedIds());
  rebuildProviders();
  notify();
  return null;
};

export const runWithConcurrency = async (tasks: Array<() => Promise<void>>, limit: number): Promise<void> => {
  const queue = [...tasks];
  const started = state.lifecycle;
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0 && started === state.lifecycle) {
      const task = queue.shift();
      await task?.();
    }
  });
  await Promise.all(workers);
};
