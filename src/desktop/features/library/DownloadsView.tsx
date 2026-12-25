import { useEffect, useMemo, useState } from 'react';
import { FolderOpen, Link2, Undo2 } from 'lucide-react';
import { PlayIcon, TrashIcon } from '../../../core/components/Icons';
import { invokeCommand } from '../../../core/ipc';
import { isAndroid } from '../../../core/ipc/env';
import { saveDownloadMatch } from '../../../core/services/downloadMatch';
import { usePlayerActions } from '../../../core/contexts/PlayerContext';
import { getMusicSourceLabel } from '../../../core/utils/musicSource';
import { useDesktopDialog } from '../../components/DialogHost';
import { useToast } from '../../components/ToastHost';
import MotionPanel from '../../components/MotionPanel';
import Tooltip from '../../components/Tooltip';
import LibraryPagination from './components/LibraryPagination';
import PlayAllButtons from './PlayAllButtons';
import {
  listOfflineDownloads,
  deleteOfflineDownload,
  notifyOfflineChanged,
  formatOfflineSize,
  type OfflineDownloadMeta,
} from '../../../core/services/offlineDownloads';
import { changeDownloadDirectory, useDownloadDirectory } from '../../hooks/useDownloadDirectory';
import { describeIpcFailure } from './ipcErrorFeedback';
import DownloadSongMatcher from './DownloadSongMatcher';

const itemsPerPage = 10;
const emptyDownloads: OfflineDownloadMeta[] = [];

const losslessQualities = new Set(['flac', 'flac24bit']);
const isLosslessQuality = (quality: string) => losslessQualities.has(quality);

export default function DownloadsView() {
  const { playSong } = usePlayerActions();
  const { confirmDialog } = useDesktopDialog();
  const { showToast } = useToast();
  const { downloadPath, snapshot, error: scanError, revision } = useDownloadDirectory(listOfflineDownloads);
  const offlineDownloads = snapshot ?? emptyDownloads;
  const [page, setDownloadsPage] = useState(1);
  const [matchingItems, setMatchingItems] = useState<OfflineDownloadMeta[]>([]);
  const localItems = useMemo(() => offlineDownloads.filter((item) =>
    item.song.source === 'local' && !item.originalSong), [offlineDownloads]);
  const downloadsPage = Math.min(page, Math.max(1, Math.ceil(offlineDownloads.length / itemsPerPage)));

  const paginatedDownloads = useMemo(() => {
    const start = (downloadsPage - 1) * itemsPerPage;
    return offlineDownloads.slice(start, start + itemsPerPage);
  }, [offlineDownloads, downloadsPage]);
  const downloadSongs = useMemo(() => offlineDownloads.map((item) => item.song), [offlineDownloads]);
  const totalBytes = useMemo(
    () => offlineDownloads.reduce((sum, item) => sum + Math.max(0, item.size || 0), 0),
    [offlineDownloads],
  );

  useEffect(() => {
    if (!scanError) return;
    const { message, tone } = describeIpcFailure(scanError, '读取下载记录失败');
    if (message) showToast(message, tone);
  }, [scanError, showToast]);

  // 目录重选自身失败时不再挂「重新选择」动作，避免用户被弹窗循环困住。
  const reselectDownloadDir = async () => {
    try {
      await changeDownloadDirectory('select');
    } catch (error) {
      const { message, tone } = describeIpcFailure(error, '选择下载目录失败');
      if (message) showToast(message, tone);
    }
  };

  const reportFailure = (error: unknown, fallback: string) => {
    const { message, tone, needsDirectoryReselect } = describeIpcFailure(error, fallback);
    if (!message) return;
    showToast(
      message,
      tone,
      needsDirectoryReselect ? { label: '重新选择', onClick: () => void reselectDownloadDir() } : undefined,
    );
  };

  const handleOpenDownloadDir = async () => {
    if (!downloadPath) return;
    try {
      await invokeCommand('open_download_dir');
    } catch (error) {
      reportFailure(error, '打开下载目录失败');
    }
  };

  const handleUndoMatch = async (item: OfflineDownloadMeta) => {
    const confirmedRevision = revision.current;
    const confirmed = await confirmDialog({
      title: '撤销歌曲匹配',
      message: `将 ${item.filename} 恢复为本地曲目《${item.originalSong?.name}》？原音频不变，平台歌曲自己的播放记录会保留。`,
      confirmLabel: '撤销匹配',
    });
    if (!confirmed) return;
    if (confirmedRevision !== revision.current) {
      showToast('下载列表已更新，请重新确认', 'warning');
      return;
    }
    try {
      await saveDownloadMatch(item, null);
      showToast('已撤销歌曲匹配', 'success');
    } catch (error) {
      reportFailure(error, '撤销匹配失败，请重新扫描后重试');
    }
  };

  const handleDeleteOfflineDownload = async (item: OfflineDownloadMeta) => {
    const confirmedRevision = revision.current;
    const confirmed = await confirmDialog({
      title: '删除本地文件',
      message: `确定从磁盘删除《${item.song.name}》的文件 ${item.filename}？此操作不可撤销。`,
      confirmLabel: '删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (confirmedRevision !== revision.current) {
      showToast('下载列表已更新，请重新确认', 'warning');
      return;
    }
    try {
      await deleteOfflineDownload(item);
      showToast('已删除本地文件', 'success');
    } catch (error) {
      notifyOfflineChanged();
      reportFailure(error, '删除失败，请稍后再试');
    }
  };

  return (
    <section className="downloads-view">
      <div className="page-header library-page-header">
        <div className="downloads-header-copy">
          <h1 className="page-title">下载</h1>
          <p className="page-description">
            {offlineDownloads.length} 首离线歌曲
            {offlineDownloads.length > 0 && ` · 共 ${formatOfflineSize(totalBytes)}`}
          </p>
          {!isAndroid && downloadPath && (
            <p className="download-path-text">
              目录：<strong>{downloadPath}</strong>
            </p>
          )}
        </div>
        <div className="inline-actions library-header-actions">
          <button type="button" className="soft-button" disabled={!localItems.length}
            title={localItems.length ? '逐首匹配平台歌曲' : '当前目录没有待匹配的本地歌曲'}
            onClick={() => setMatchingItems(localItems)}>
            <Link2 size={15} aria-hidden="true" /> 回填歌曲信息（{localItems.length}）
          </button>
          {!isAndroid && downloadPath && (
            <button
              type="button"
              className="soft-button"
              onClick={handleOpenDownloadDir}
            >
              <FolderOpen size={15} aria-hidden="true" /> 打开文件夹
            </button>
          )}
          <PlayAllButtons songs={downloadSongs} />
        </div>
      </div>
      {offlineDownloads.length === 0 ? (
        <div className="empty-state">
          <div><p>{snapshot || scanError ? '暂无离线条目' : '正在读取下载记录…'}</p>
            {snapshot && <p className="muted-text">当前目录有本地歌曲记录后，即可回填平台歌曲信息。</p>}</div>
        </div>
      ) : (
        <>
          <MotionPanel transitionKey={String(downloadsPage)} className="content-card glass-panel downloads-table-card">
            <div className="song-table-container" role="region" aria-label="离线下载列表" tabIndex={0}>
              <table className="song-table offline-download-table">
                <thead>
                  <tr>
                    <th>歌曲</th>
                    <th>歌手</th>
                    <th>音质</th>
                    <th>大小</th>
                    <th>下载时间</th>
                    <th className="is-actions">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedDownloads.map((item) => (
                    <tr key={item.entryId} className="offline-download-row">
                      <td>
                        <div className="offline-download-title">
                          <span className="source-badge" data-source={item.song.source}>{getMusicSourceLabel(item.song.source)}</span>
                          <strong>{item.song.name}</strong>
                        </div>
                      </td>
                      <td className="offline-download-artist">{item.song.artist}</td>
                      <td>
                        <span className={`offline-quality-badge ${isLosslessQuality(item.quality) ? 'is-lossless' : ''}`}>
                          {item.quality === 'flac24bit' ? 'Hi-Res' : item.quality.toUpperCase()}
                        </span>
                      </td>
                      <td className="offline-download-size">{formatOfflineSize(item.size)}</td>
                      <td className="offline-download-time">{new Date(item.createTime).toLocaleString()}</td>
                      <td className="is-actions">
                        <div className="offline-download-actions">
                          <Tooltip label="立即播放">
                            <button
                              type="button"
                              className="table-action"
                              aria-label={`播放 ${item.song.name}`}
                              onClick={() => void playSong(item.song)}
                            >
                              <PlayIcon size={16} />
                            </button>
                          </Tooltip>
                          {item.song.source === 'local' && !item.originalSong && (
                            <Tooltip label="匹配平台歌曲">
                              <button type="button" className="table-action" aria-label={`匹配平台歌曲 ${item.song.name}`}
                                onClick={() => setMatchingItems([item])}>
                                <Link2 size={16} aria-hidden="true" />
                              </button>
                            </Tooltip>
                          )}
                          {item.originalSong && (
                            <Tooltip label="撤销平台匹配">
                              <button type="button" className="table-action" aria-label={`撤销匹配 ${item.song.name}`}
                                onClick={() => void handleUndoMatch(item)}>
                                <Undo2 size={16} aria-hidden="true" />
                              </button>
                            </Tooltip>
                          )}
                          <Tooltip label="删除本地文件">
                            <button
                              type="button"
                              className="table-action table-action-danger"
                              aria-label={`删除 ${item.song.name}`}
                              onClick={() => void handleDeleteOfflineDownload(item)}
                            >
                              <TrashIcon size={16} />
                            </button>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </MotionPanel>

          <LibraryPagination
            label="离线条目"
            page={downloadsPage}
            total={offlineDownloads.length}
            pageSize={itemsPerPage}
            onChange={setDownloadsPage}
          />
        </>
      )}
      {matchingItems.length > 0 && <DownloadSongMatcher items={matchingItems} onClose={() => setMatchingItems([])} />}
    </section>
  );
}
