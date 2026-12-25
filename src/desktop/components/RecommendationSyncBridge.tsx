import { useEffect, useRef, useState } from 'react';
import { useLibraryData } from '../../core/contexts/LibraryContext';
import { createLibraryId } from '../../core/contexts/libraryData';
import { isTauri, listenEvent, toIpcError, type IpcErrorCode } from '../../core/ipc';
import {
  getLlmConfig, syncRecommendationLibrary, RECOMMENDATION_CHANGED_EVENT, type RecommendationChange,
} from '../../core/services/recommendation';
import { useToast } from './ToastHost';

const RETRY_DELAYS = [2000, 4000, 8000, 16_000, 32_000, 60_000];
const RETRYABLE_SYNC_CODES = new Set<IpcErrorCode>(['BUSY', 'DATABASE', 'IO']);

export function RecommendationSyncBridge() {
  const { favorites, playlists, change, syncBlocked } = useLibraryData();
  const { showToast } = useToast();
  const [session, setSession] = useState<string | null>(null);
  const committed = useRef<{ session: string; version: number } | null>(null);
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let initialized = false;
    let request = 0;
    let lastVersion = 0;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const activate = (enabled: boolean) => {
      initialized = true;
      clearTimeout(timer);
      setSession((current) => enabled ? current ?? createLibraryId() : null);
    };
    const initialize = (attempt = 0) => {
      if (disposed || initialized) return;
      clearTimeout(timer);
      const current = ++request;
      void getLlmConfig().then((config) => {
        if (!disposed && !initialized && current === request) activate(config.localRecommendationEnabled);
      }).catch((error: unknown) => {
        if (disposed || initialized || current !== request) return;
        const busy = toIpcError(error).code === 'BUSY';
        if (!busy) console.warn('读取推荐同步状态失败', error);
        if (busy && attempt < RETRY_DELAYS.length) {
          timer = setTimeout(() => initialize(attempt + 1), RETRY_DELAYS[attempt]);
        } else {
          showToast('推荐设置读取失败', 'warning', { label: '重试', onClick: () => initialize() });
        }
      });
    };
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<RecommendationChange>).detail;
      if (detail === 'cleared') {
        setSession((current) => current && createLibraryId());
      } else if (detail && detail.version > lastVersion) {
        lastVersion = detail.version;
        activate(detail.localRecommendationEnabled);
      }
    };
    window.addEventListener(RECOMMENDATION_CHANGED_EVENT, changed);
    void listenEvent('recommendation-ready', () => initialize()).then((dispose) => {
      if (disposed) { dispose(); return; }
      unlisten = dispose;
      if (!request) initialize();
    }).catch((error: unknown) => { console.warn('订阅推荐就绪事件失败', error); initialize(); });
    return () => {
      disposed = true;
      clearTimeout(timer);
      unlisten?.();
      window.removeEventListener(RECOMMENDATION_CHANGED_EVENT, changed);
    };
  }, [showToast]);

  useEffect(() => {
    if (!session || syncBlocked) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { version, baseVersion, delta } = change;
    const schedule = (attempt = 0) => {
      queue.current = queue.current.then(async () => {
        if (cancelled) return;
        const previous = committed.current?.session === session ? committed.current.version : undefined;
        if (previous === version) return;
        const applied = delta && previous === baseVersion && await syncRecommendationLibrary({
          session, version, baseVersion, snapshot: { favorites: [], playlists: [], delta },
        });
        if (!applied) {
          if (cancelled) return;
          const synced = await syncRecommendationLibrary({
            session, version,
            snapshot: { favorites, playlists: playlists.filter(({ id }) => id !== 'favorites') },
          });
          if (!synced) return;
        }
        committed.current = { session, version };
      }).catch((error: unknown) => {
        if (cancelled) return;
        const code = toIpcError(error).code;
        if (code !== 'BUSY') console.warn('曲库推荐同步失败', error);
        if (RETRYABLE_SYNC_CODES.has(code) && attempt < RETRY_DELAYS.length) {
          timer = setTimeout(() => schedule(attempt + 1), RETRY_DELAYS[attempt]);
        } else {
          showToast('曲库未能同步到推荐服务', 'warning', { label: '重试', onClick: () => schedule() });
        }
      });
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [session, change, favorites, playlists, showToast, syncBlocked]);

  return null;
}
