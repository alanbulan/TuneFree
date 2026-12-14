import { invokeCommand } from '../ipc';
import type { OfflineDownloadMeta } from '../ipc/types';
import type { Song } from '../types';
import { notifyListeningEvidenceChanged } from './listeningPortrait';
import { notifyOfflineChanged } from './offlineDownloads';
import { createLinkedAbort, throwIfAborted } from './proxy';
import { stripRuntimeSongFields } from './songStorage';
import { resolveLyrics, resolvePic } from './sources/registry';
import { raceWithSignal } from './sources/registryBudget';
import { toSourceResolveRequest } from './sources/types';

export async function enrichMatch(candidate: Song, quality: string, signal: AbortSignal) {
  const linked = createLinkedAbort(signal, 6500);
  const request = toSourceResolveRequest(candidate, quality, { signal: linked.signal });
  try {
    const [pic, lrc] = await Promise.all([
      candidate.pic || raceWithSignal(() => resolvePic(request), linked.signal).catch(() => ''),
      candidate.lrc || raceWithSignal(() => resolveLyrics(request), linked.signal).catch(() => ''),
    ]);
    throwIfAborted(signal);
    return { ...stripRuntimeSongFields({ ...candidate, pic }), ...(lrc ? { lrc } : {}) };
  } finally {
    linked.cleanup();
  }
}

export async function saveDownloadMatch({ entryId, filename }: OfflineDownloadMeta, song: Song | null) {
  try {
    await invokeCommand('match_download_song', { entryId, filename, song });
    notifyListeningEvidenceChanged();
  } finally {
    notifyOfflineChanged();
  }
}
