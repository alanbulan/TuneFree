import { useCallback, useEffect, useRef, useState } from 'react';
import { listenEvent } from '../../../core/ipc/events';
import { isTauri } from '../../../core/ipc/env';
import { IpcError } from '../../../core/ipc/error';
import type { ListeningPortraitState } from '../../../core/ipc/types';
import { generateListeningPortrait, getListeningPortrait, LISTENING_EVIDENCE_CHANGED } from '../../../core/services/listeningPortrait';
import { RECOMMENDATION_CHANGED_EVENT } from '../../../core/services/recommendation';

export function useListeningPortrait() {
  const [state, setState] = useState<ListeningPortraitState | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const readVersion = useRef(0);
  const readingVersion = useRef<number | null>(null);
  const generatingRef = useRef(false);

  const refresh = useCallback(async () => {
    if (readingVersion.current === readVersion.current) return;
    const request = ++readVersion.current;
    readingVersion.current = request;
    try {
      const result = await getListeningPortrait();
      if (request !== readVersion.current) return;
      setState(result); setError('');
    } catch (cause) {
      if (request !== readVersion.current) return;
      setState((current) => current?.status === 'generating' ? { ...current, status: 'ready' } : current);
      setError(cause instanceof IpcError && cause.code === 'BUSY' ? '正在准备你的音乐数据，请稍后重试' : '暂时无法读取听歌画像，请重试');
    } finally {
      if (request === readVersion.current) {
        readingVersion.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    let timer = setTimeout(() => { void refresh(); }, 0);
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (!document.hidden && !generatingRef.current) void refresh(); }, 600);
    };
    const reset = () => {
      generation.current += 1; readVersion.current += 1; generatingRef.current = false;
      setState(null); setGenerating(false); setError(''); setLoading(true); void refresh();
    };
    window.addEventListener(RECOMMENDATION_CHANGED_EVENT, reset);
    window.addEventListener(LISTENING_EVIDENCE_CHANGED, schedule);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    const unlisten = isTauri() ? listenEvent('recommendation-ready', schedule).catch(() => () => {}) : null;
    return () => {
      generation.current += 1; readVersion.current += 1; clearTimeout(timer);
      window.removeEventListener(RECOMMENDATION_CHANGED_EVENT, reset);
      window.removeEventListener(LISTENING_EVIDENCE_CHANGED, schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
      void unlisten?.then((stop) => stop());
    };
  }, [refresh]);

  // A request can outlive the home view. Rejoin its backend state when returning
  // instead of offering a second generation or leaving the skeleton stuck.
  useEffect(() => {
    if (state?.status !== 'generating') return;
    const timer = setInterval(() => {
      if (!document.hidden && !generatingRef.current) void refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [state?.status, refresh]);

  const generate = useCallback(async () => {
    if (generatingRef.current) return;
    const request = ++generation.current;
    readVersion.current += 1; generatingRef.current = true;
    setGenerating(true); setLoading(false); setError('');
    try {
      const portrait = await generateListeningPortrait();
      if (request !== generation.current) return;
      setState({ status: 'ready', sampleTracks: portrait.basis.trackCount, includesRecentPlays: portrait.basis.includesRecentPlays, portrait });
    } catch (cause) {
      if (request !== generation.current) return;
      if (cause instanceof IpcError && ['BUSY', 'LLM_CONFIG_INVALID', 'RECOMMENDATION_DISABLED'].includes(cause.code)) {
        await refresh();
      } else {
        setError(cause instanceof Error ? cause.message : '生成暂未完成，请重试');
      }
    } finally {
      if (request === generation.current) { generatingRef.current = false; setGenerating(false); }
    }
  }, [refresh]);

  return { state, loading, generating: generating || state?.status === 'generating', error, refresh, generate };
}
