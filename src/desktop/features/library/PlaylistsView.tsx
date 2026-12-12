import { useMemo, useState } from 'react';
import { ExternalLinkIcon, PlusIcon } from '../../../core/components/Icons';
import { useLibraryActions, useLibraryData } from '../../../core/contexts/LibraryContext';
import { usePlayerActions, usePlayerNowPlaying } from '../../../core/contexts/PlayerContext';
import type { Playlist } from '../../../core/types';
import { useFavoriteAction } from '../../hooks/useFavoriteAction';
import { useDesktopDialog } from '../../components/DialogHost';
import { useToast } from '../../components/ToastHost';
import { PlaylistCard, PlaylistDetail, PlaylistImportModal } from './PlaylistViewParts';
import MotionPanel from '../../components/MotionPanel';

export default function PlaylistsView() {
  const { playlists } = useLibraryData();
  const { createPlaylist, deletePlaylist, renamePlaylist, removeFromPlaylist, reorderPlaylistSongs } = useLibraryActions();
  const { handleFavorite, isFavorite } = useFavoriteAction();
  const { playQueue } = usePlayerActions();
  const { currentSong, isPlaying } = usePlayerNowPlaying();
  const { confirmDialog, promptDialog } = useDesktopDialog();
  const { showToast } = useToast();
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const selectedPlaylist = useMemo(
    () => playlists.find((playlist) => playlist.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId],
  );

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
          isFavorite={isFavorite}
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
      {importOpen && <PlaylistImportModal onSave={createPlaylist} onClose={() => setImportOpen(false)} />}
    </MotionPanel>
  );
}
