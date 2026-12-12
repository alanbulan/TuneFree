import { useEffect, useRef, useState } from 'react';
import { FolderIcon } from '../../../core/components/Icons';
import { getImgReferrerPolicy } from '../../../core/services/utils';
import type { Playlist, Song } from '../../../core/types';
import CoverArt from '../../components/CoverArt';
import DesktopModal from '../../components/DesktopModal';
import SongTable from '../../components/SongTable';
import CustomSelect from './components/CustomSelect';
import PlayAllButtons from './PlayAllButtons';
import { useToast } from '../../components/ToastHost';
import { getPlaylistImportErrorMessage, importPlaylist, PLAYLIST_IMPORT_SOURCES,
  type ImportedPlaylistPayload } from '../../../core/services/playlistImport';

interface PlaylistDetailProps {
  playlist: Playlist;
  currentSong: Song | null;
  isPlaying: boolean;
  onBack: () => void;
  onRename: (playlist: Playlist) => void;
  onDelete: (playlist: Playlist) => void;
  onPlay: (song: Song) => void;
  onFavorite: (song: Song) => void;
  isFavorite: (song: Song) => boolean;
  onRemove: (song: Song) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
}

export function PlaylistDetail({ playlist, currentSong, isPlaying, onBack, onRename,
  onDelete, onPlay, onFavorite, isFavorite, onRemove, onReorder }: PlaylistDetailProps) {
  const fillViewport = playlist.songs.length > 0;
  const coverUrl = playlist.songs[0]?.pic;
  const displayName = playlist.name || '未命名歌单';
  return (
    <div className={`playlist-detail-view${fillViewport ? ' is-viewport-fill' : ''}`}>
      <nav className="playlist-detail-nav" aria-label="歌单导航">
        <button type="button" className="soft-button playlist-back-button" onClick={onBack}>← 返回歌单列表</button>
      </nav>
      <div className="page-header playlist-detail-header">
        <div className="playlist-detail-identity">
          {coverUrl && (
            <CoverArt src={coverUrl} alt={displayName} className="playlist-detail-cover" iconSize={22} eager />
          )}
          <div className="playlist-detail-copy">
            <h1 className="page-title">{displayName}</h1>
            <p className="page-description">
              {playlist.songs.length} 首歌曲{playlist.songs.length > 1 ? ' · 可拖拽调整顺序' : ''}
            </p>
          </div>
        </div>
        <div className="inline-actions library-header-actions">
          <PlayAllButtons songs={playlist.songs} />
          {playlist.id !== 'favorites' && (<>
            <button type="button" className="soft-button" onClick={() => onRename(playlist)}>重命名</button>
            <button type="button" className="danger-button" onClick={() => onDelete(playlist)}>删除歌单</button>
          </>)}
        </div>
      </div>
      <SongTable songs={playlist.songs} currentSong={currentSong} isPlaying={isPlaying}
        emptyText="这个歌单还没有歌曲" actionLabel="操作" onPlay={onPlay}
        onFavorite={onFavorite} isFavorite={isFavorite} onDelete={onRemove} deleteLabel="从歌单移除"
        onReorder={onReorder} scrollMode={fillViewport ? 'fill' : 'virtual'} />
    </div>
  );
}

interface ImportModalProps {
  onSave: (name: string, songs: Song[]) => boolean;
  onClose: () => void;
}

export function PlaylistImportModal({ onSave, onClose }: ImportModalProps) {
  const { showToast } = useToast();
  const [source, setSource] = useState<string>(PLAYLIST_IMPORT_SOURCES[0].value);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [partial, setPartial] = useState<ImportedPlaylistPayload>();
  const gaps = partial?.gaps;
  const active = useRef(false);
  useEffect(() => () => { active.current = false; }, []);
  const save = ({ name, songs }: ImportedPlaylistPayload) => {
    if (!onSave(name, songs)) return;
    onClose();
    showToast(`已导入「${name}」共 ${songs.length} 首`, 'success');
  };
  const load = async () => {
    if (active.current || !input.trim()) return;
    active.current = true;
    setPending(true);
    try {
      const payload = await (gaps?.retry ? gaps.retry() : importPlaylist(source, input));
      if (!active.current) return;
      setPartial(payload.gaps ? payload : undefined);
      if (!payload.gaps) save(payload);
    } catch (error) {
      if (active.current) showToast(getPlaylistImportErrorMessage(error), 'error');
    } finally {
      active.current = false;
      setPending(false);
    }
  };
  return (
    <DesktopModal
      title="导入在线歌单"
      description="支持网易云、QQ 音乐、酷我歌单链接或 ID"
      className="playlist-import-dialog"
      onClose={() => { if (!pending) onClose(); }}
      actions={(
        <>
          <button type="button" className="soft-button" disabled={pending} onClick={onClose}>取消</button>
          {partial && partial.songs.length > 0 && (
            <button type="button" className="soft-button" disabled={pending} onClick={() => save(partial)}>
              仅导入这 {partial.songs.length} 首
            </button>
          )}
          {(!gaps || gaps.retry) && (
            <button type="button" className="primary-button" disabled={pending || !input.trim()} onClick={() => void load()}>
              {pending ? '导入中…' : gaps ? '重试缺失曲目' : '导入'}
            </button>
          )}
        </>
      )}
    >
      <div className="panel-field playlist-import-source-field">
        <label htmlFor="playlist-import-source">音乐平台</label>
        <CustomSelect
          id="playlist-import-source"
          value={source}
          disabled={pending}
          options={PLAYLIST_IMPORT_SOURCES}
          onChange={(value) => { setSource(value); setPartial(undefined); }}
        />
      </div>
      <div className="panel-field">
        <label htmlFor="playlist-import-input">歌单链接或 ID</label>
        <input
          id="playlist-import-input"
          className="panel-input"
          value={input}
          disabled={pending}
          onChange={(event) => { setInput(event.target.value); setPartial(undefined); }}
          placeholder="歌单链接或 ID"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !gaps) void load();
          }}
        />
      </div>
      {partial && gaps && (
        <div role="status" className="muted-text">
          「{partial.name}」已读取 {partial.songs.length} 首，尚未保存。
          {gaps.missing === null ? '无法核对总数。' : gaps.missing > 0 && `缺失 ${gaps.missing} 首。`}
          {gaps.unavailable > 0 && `${gaps.unavailable} 首不可用。`}
          {gaps.duplicates > 0 && `已排除 ${gaps.duplicates} 首重复歌曲。`}
        </div>
      )}
    </DesktopModal>
  );
}

const getSourceLabel = (playlist: Playlist): string => {
  if (playlist.id === 'favorites' || !playlist.songs?.length) return '本地';
  const labels: Record<string, string> = {
    netease: '网易云', tencent: 'QQ音乐', qq: 'QQ音乐', kuwo: '酷我音乐',
    joox: 'JOOX', bilibili: 'B站', apple: 'Apple Music', ytmusic: 'YouTube', spotify: 'Spotify',
  };
  return labels[playlist.songs[0].source] || '本地';
};

const getSourceKey = (playlist: Playlist): string =>
  playlist.id === 'favorites' || !playlist.songs?.length ? 'local' : playlist.songs[0].source;

export function PlaylistCard({ playlist, onOpen }: { playlist: Playlist; onOpen: () => void }) {
  const coverUrl = playlist.songs[0]?.pic;
  return (
    <button type="button" className={`library-card ${coverUrl ? 'has-cover' : ''}`} onClick={onOpen}>
      {coverUrl && (<>
        {/* 封面 URL 是运行时值，只有 background-image 保留内联 */}
        <div className="playlist-card-backdrop" style={{ backgroundImage: `url(${coverUrl})` }} />
        <div className="playlist-card-scrim" />
      </>)}
      <div className="playlist-card-content">
        {coverUrl ? (
          <div className="playlist-card-cover">
            <img src={coverUrl} alt={playlist.name} referrerPolicy={getImgReferrerPolicy(coverUrl)} />
          </div>
        ) : <span className="playlist-card-placeholder"><FolderIcon size={34} className="muted-text" /></span>}
        <h3>{playlist.name || '未命名歌单'}</h3>
        <p>{playlist.songs.length} 首歌曲</p>
        <div className="library-card-meta">
          <span className="source-badge" data-source={getSourceKey(playlist)}>{getSourceLabel(playlist)}</span>
          <span className="muted-text">打开</span>
        </div>
      </div>
    </button>
  );
}
