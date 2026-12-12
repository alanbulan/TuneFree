import { useMemo } from 'react';
import type { Playlist, Song } from '../../../../core/types';
import { getLibraryStorageBytes } from '../../../../core/contexts/libraryStorage';
import { getDownloadSummary, formatOfflineSize as formatBytes } from '../../../../core/services/offlineDownloads';
import { useDownloadDirectory } from '../../../hooks/useDownloadDirectory';
import type { LlmConfigView } from '../../../../core/services/recommendation';
import type {
  StorageOverviewSegment,
  StorageOverviewStat,
} from '../components/StorageOverviewCard';

export interface StorageOverview {
  error: string;
  totalLabel: string;
  totalValue: string;
  segments: StorageOverviewSegment[];
  stats: StorageOverviewStat[];
}

export function useStorageOverview(
  favorites: Song[],
  playlists: Playlist[],
  llmConfig: Pick<LlmConfigView, 'databaseSizeBytes' | 'llmCacheEntries'>,
): { downloadPath: string; storageOverview: StorageOverview } {
  const { downloadPath, snapshot, error: scanError } = useDownloadDirectory(getDownloadSummary);

  const libraryStats = useMemo(() => {
    const userPlaylists = playlists.filter((playlist) => playlist.id !== 'favorites');
    const playlistSongCount = userPlaylists.reduce((total, playlist) => total + playlist.songs.length, 0);
    return { playlistCount: userPlaylists.length, playlistSongCount, storedBytes: getLibraryStorageBytes() };
  }, [playlists]);

  const storageOverview = useMemo(() => {
    const { playlistCount, playlistSongCount, storedBytes } = libraryStats;
    const libraryBytes = storedBytes ?? 0;
    const librarySize = storedBytes === null ? '未知' : formatBytes(storedBytes);
    const error = [scanError && '离线歌曲占用暂时无法读取，下次下载记录更新时会重新统计。',
      storedBytes === null && '曲库占用暂时无法读取。'].filter(Boolean).join('');
    const offlineAudioBytes = snapshot?.size ?? 0;
    const downloadsJsonBytes = snapshot?.indexSize ?? 0;
    const recommendationDbBytes = Math.max(0, llmConfig.databaseSizeBytes || 0);
    const totalBytes = offlineAudioBytes + recommendationDbBytes + libraryBytes + downloadsJsonBytes;
    const segments: StorageOverviewSegment[] = [
      { id: 'offline-audio', label: '离线歌曲', value: offlineAudioBytes, formattedValue: formatBytes(offlineAudioBytes), color: '#2563eb' },
      { id: 'recommendation-db', label: '推荐数据库', value: recommendationDbBytes, formattedValue: formatBytes(recommendationDbBytes), color: '#10b981' },
      { id: 'library', label: '收藏与歌单', value: libraryBytes, formattedValue: librarySize, color: '#f59e0b' },
      { id: 'downloads-json', label: '下载索引 JSON', value: downloadsJsonBytes, formattedValue: formatBytes(downloadsJsonBytes), color: '#8b5cf6' },
    ];
    const stats: StorageOverviewStat[] = [
      { label: '离线歌曲', value: `${snapshot?.count ?? 0} 首`, detail: formatBytes(offlineAudioBytes) },
      { label: '收藏', value: `${favorites.length} 首`, detail: `曲库 ${librarySize}` },
      { label: '歌单', value: `${playlistCount} 个`, detail: `${playlistSongCount} 首歌` },
      { label: '模型缓存', value: `${llmConfig.llmCacheEntries} 条`, detail: `推荐库 ${formatBytes(recommendationDbBytes)}` },
    ];
    return { error, totalLabel: error ? '已统计占用' : '总占用', totalValue: formatBytes(totalBytes), segments, stats };
  }, [scanError, favorites.length, libraryStats, llmConfig.databaseSizeBytes, llmConfig.llmCacheEntries, snapshot]);
  return { downloadPath, storageOverview };
}
