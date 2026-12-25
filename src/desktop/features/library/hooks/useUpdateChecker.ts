import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getVersion, invokeCommand, isTauri, listenEvent } from '../../../../core/ipc';
import { isAndroid } from '../../../../core/ipc/env';
import { useToast } from '../../../components/ToastHost';
import { describeIpcFailure } from '../ipcErrorFeedback';

const RELEASES_PAGE_URL = 'https://github.com/alanbulan/TuneFree/releases';

type Stage = 'idle' | 'checking' | number;
type ShowToast = ReturnType<typeof useToast>['showToast'];
const listeners = new Set<() => void>();
let stage: Stage = 'idle';
let active: Promise<void> | undefined;
let manualVersion: string | undefined;

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

function publish(next: Stage) {
  stage = next;
  for (const notify of listeners) notify();
}

async function openReleasePage() {
  try {
    await invokeCommand('open_external_url', { url: RELEASES_PAGE_URL });
  } catch {
    window.open(RELEASES_PAGE_URL, '_blank', 'noopener,noreferrer');
  }
}

async function runUpdate(showToast: ShowToast) {
  publish('checking');
  let update;
  try {
    update = await invokeCommand('check_for_update');
  } catch (error) {
    const { message, tone } = describeIpcFailure(error, '检查更新失败，请稍后再试');
    if (manualVersion !== undefined && message) showToast(message, tone);
    return;
  }
  if (!update) {
    if (manualVersion !== undefined) {
      showToast(manualVersion ? `当前已是最新版本 (v${manualVersion})` : '当前已是最新版本', 'info');
    }
    return;
  }

  showToast(`正在更新至 v${update.version}…`, 'info');
  publish(0);
  const unlisten = await listenEvent('update-progress', ({ progress }) => {
    if (typeof stage === 'number' && progress > stage) publish(progress);
  }).catch((error: unknown) => { console.warn('订阅更新进度失败', error); });
  try {
    await invokeCommand('download_and_install_update', { version: update.version });
  } catch (error) {
    const { message, tone } = describeIpcFailure(error, '签名更新安装失败');
    if (!message) return;
    showToast(`${message}，已为您打开官方发布页`, tone);
    await openReleasePage();
  } finally {
    unlisten?.();
  }
}

function checkUpdate(showToast: ShowToast, version?: string) {
  if (version !== undefined) manualVersion = version;
  active ??= runUpdate(showToast).finally(() => {
    active = undefined;
    manualVersion = undefined;
    publish('idle');
  });
  return active;
}

export function useUpdateChecker() {
  const { showToast } = useToast();
  const [appVersion, setAppVersion] = useState('');
  const current = useSyncExternalStore(subscribe, () => stage);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!isTauri()) return;
    void getVersion().then(setAppVersion).catch(() => {});
    if (isAndroid || active) return;
    timer.current = window.setTimeout(() => { void checkUpdate(showToast); }, 2000);
    return () => window.clearTimeout(timer.current);
  }, [showToast]);

  const handleCheckUpdate = () => {
    if (!isTauri()) return openReleasePage();
    window.clearTimeout(timer.current);
    return checkUpdate(showToast, appVersion);
  };

  return { appVersion, stage: current, handleCheckUpdate };
}
