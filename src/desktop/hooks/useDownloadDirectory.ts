import { useEffect, useRef, useState } from 'react';
import { invokeCommand, isTauri } from '../../core/ipc';
import { notifyOfflineChanged, subscribeOfflineDownloads } from '../../core/services/offlineDownloads';

export async function changeDownloadDirectory(action: 'select' | 'reset') {
  const path = action === 'select'
    ? await invokeCommand('select_download_dir')
    : await invokeCommand('reset_download_dir');
  if (path) notifyOfflineChanged(path);
  return path;
}

export function useDownloadDirectory<Data>(read: () => Promise<Data>) {
  const [downloadPath, setDownloadPath] = useState('');
  const [snapshot, setSnapshot] = useState<Data | null>(null);
  const [error, setError] = useState<unknown>();
  const revision = useRef(0);

  useEffect(() => {
    let readInitialPath = true;
    if (isTauri()) {
      void invokeCommand('get_download_dir').then((path) => {
        if (readInitialPath) setDownloadPath(path);
      }).catch(() => {});
    }
    const invalidate = () => ++revision.current;
    const refresh = (path?: string) => {
      const request = invalidate();
      if (path) {
        readInitialPath = false;
        setDownloadPath(path);
      }
      setSnapshot(null);
      setError(undefined);
      void read().then((data) => {
        if (request === revision.current) setSnapshot(data);
      }).catch((reason: unknown) => {
        if (request === revision.current) setError(reason);
      });
    };
    refresh();
    const unsubscribe = subscribeOfflineDownloads(refresh);
    return () => {
      readInitialPath = false;
      invalidate();
      unsubscribe();
    };
  }, [read]);

  return { downloadPath, snapshot, error, revision };
}
