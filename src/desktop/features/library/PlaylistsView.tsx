import { useMemo, useState } from 'react';
import { ExternalLinkIcon, PlusIcon } from '../../../core/components/Icons';
import { useLibrary } from '../../../core/contexts/LibraryContext';
import { usePlayerActions, usePlayerNowPlaying } from '../../../core/contexts/PlayerContext';
import { importPlaylist, getPlaylistImportErrorMessage,
  PLAYLIST_IMPORT_SOURCES } from '../../../core/services/playlistImport';
import type { Playlist, Song } from '../../../core/types';
import { useDesktopDialog } from '../../components/DialogHost';
import { useToast } from '../../components/ToastHost';
import { PlaylistCard, PlaylistDetail, PlaylistImportModal } from './PlaylistViewParts';
import MotionPanel from '../../components/MotionPanel';

export default function PlaylistsView() {
  const { playlists, createPlaylist, deletePlaylist, renamePlaylist, removeFromPlaylist,
    reorderPlaylistSongs, isFavorite, toggleFavorite } = useLibrary();
  const { playQueue } = usePlayerActions();
  const { currentSong, isPlaying } = usePlayerNowPlaying();
  const { confirmDialog, promptDialog } = useDesktopDialog();
  const { showToast } = useToast();
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importSource, setImportSource] = useState<string>(PLAYLIST_IMPORT_SOURCES[0].value);
  const [importInput, setImportInput] = useState('');
  const [isImportingPlaylist, setIsImportingPlaylist] = useState(false);
  const selectedPlaylist = useMemo(
    () => playlists.find((playlist) => playlist.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId],
  );

  const handleFavorite = (song: Song) => {
    const wasFavorite = isFavorite(song.id, song.source);
    if (!toggleFavorite(song)) return;
    showToast(wasFavorite ? '已取消收藏' : '已收藏歌曲', 'success', {
      label: '撤销', onClick: () => toggleFavorite(song),
    });
  };
  const handleCreatePlaylist = async () => {
    const input = await promptDialog({
      title: '新建歌单',
      message: '为新歌单起个名字，按心情或场景整理喜欢的音乐。',
      placeholder: '歌单名称',
      confirmLabel: '创建',
    });
    const name = input?.trim();
    if (!name) return;
    if (!createPlaylist(name)) return;
    showToast(`已创建「${name}」`, 'success');
  };
  const handleImportPlaylist = async () => {
    if (isImportingPlaylist || !importInput.trim()) return;
    setIsImportingPlaylist(true);
    try {
      const payload = await importPlaylist(importSource, importInput);
      if (!createPlaylist(payload.name, payload.songs)) return;
      setImportInput('');
      setImportOpen(false);
      showToast(`已导入「${payload.name}」共 ${payload.songs.length} 首`, 'success');
    } catch (error) {
      showToast(getPlaylistImportErrorMessage(error), 'error');
    } finally { setIsImportingPlaylist(false); }
  };
  const handleRenamePlaylist = async (playlist: Playlist) => {
    const nextName = await promptDialog({ title: '重命名歌单',
      message: `为「${playlist.name || '未命名歌单'}」输入新的名称。`, defaultValue: playlist.name,
      placeholder: '歌单名称', confirmLabel: '保存' });
    const name = nextName?.trim();
    if (!name || name === playlist.name) return;
    if (!renamePlaylist(playlist.id, name)) return;
    showToast(`已重命名为「${name}」`, 'success');
  };
  const handleDeletePlaylist = async (playlist: Playlist) => {
    const confirmed = await confirmDialog({ title: '删除歌单',
      message: `确定删除「${playlist.name || '未命名歌单'}」？歌单内歌曲不会从收藏或本地下载中删除。`,
      confirmLabel: '删除', tone: 'danger' });
    if (!confirmed) return;
    if (!deletePlaylist(playlist.id)) return;
    setSelectedPlaylistId(null); showToast('歌单已删除', 'success');
  };

  return (
    <MotionPanel className="playlists-motion-panel" transitionKey={selectedPlaylist?.id ?? 'grid'}>
      {selectedPlaylist ? (
        <PlaylistDetail playlist={selectedPlaylist} currentSong={currentSong} isPlaying={isPlaying}
          onBack={() => setSelectedPlaylistId(null)} onRename={(playlist) => void handleRenamePlaylist(playlist)}
          onDelete={(playlist) => void handleDeletePlaylist(playlist)}
          onPlay={(song) => void playQueue(selectedPlaylist.songs, song)} onFavorite={handleFavorite}
          isFavorite={(song) => isFavorite(song.id, song.source)}
          onRemove={(song) => removeFromPlaylist(selectedPlaylist.id, song.id, song.source)}
          onReorder={(from, to) => { reorderPlaylistSongs(selectedPlaylist.id, from, to); }} />
      ) : (
        <section className="playlists-view">
          <div className="page-header library-page-header">
            <div>
              <h1 className="page-title">我的歌单</h1>
              <p className="page-description">
                为不同的心情，收藏不同的声音 · <span>{playlists.length} 个歌单</span>
              </p>
            </div>
            <div className="inline-actions library-header-actions">
              <button type="button" className="primary-button" onClick={() => void handleCreatePlaylist()}>
                <PlusIcon size={15} /> 新建歌单
              </button>
              <button type="button" className="soft-button" onClick={() => setImportOpen(true)}>
                <ExternalLinkIcon size={15} /> 导入在线歌单
              </button>
            </div>
          </div>
          <div className="playlist-grid">
            {playlists.map((playlist) => (
              <PlaylistCard key={playlist.id} playlist={playlist} onOpen={() => setSelectedPlaylistId(playlist.id)} />
            ))}
          </div>
        </section>
      )}
      {importOpen && (
        <PlaylistImportModal
          importSource={importSource}
          onImportSourceChange={setImportSource}
          importInput={importInput}
          onImportInputChange={setImportInput}
          isImporting={isImportingPlaylist}
          onImport={() => void handleImportPlaylist()}
          onClose={() => { if (!isImportingPlaylist) setImportOpen(false); }}
        />
      )}
    </MotionPanel>
  );
}
