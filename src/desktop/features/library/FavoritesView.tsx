import { useLibrary } from '../../../core/contexts/LibraryContext';
import { usePlayerActions, usePlayerNowPlaying } from '../../../core/contexts/PlayerContext';
import { useToast } from '../../components/ToastHost';
import SongTable from '../../components/SongTable';
import PlayAllButtons from './PlayAllButtons';
import type { Song } from '../../../core/types';

export default function FavoritesView() {
  const { favorites, toggleFavorite, isFavorite, reorderPlaylistSongs } = useLibrary();
  const { playQueue } = usePlayerActions();
  const { currentSong, isPlaying } = usePlayerNowPlaying();
  const { showToast } = useToast();

  const handleFavorite = (song: Song) => {
    const wasFavorite = isFavorite(song.id, song.source);
    if (!toggleFavorite(song)) return;
    showToast(wasFavorite ? '已取消收藏' : '已收藏歌曲', 'success', {
      label: '撤销',
      onClick: () => toggleFavorite(song),
    });
  };

  return (
    <section className={`favorites-view${favorites.length > 0 ? ' is-viewport-fill' : ''}`}>
      <div className="page-header library-page-header">
        <div>
          <h1 className="page-title">我的收藏</h1>
          <p className="page-description">
            把喜欢的旋律留在身边 · <span>{favorites.length} 首歌曲</span>
          </p>
        </div>
        <div className="inline-actions library-header-actions">
          <PlayAllButtons songs={favorites} />
        </div>
      </div>
      <SongTable
        songs={favorites}
        currentSong={currentSong}
        isPlaying={isPlaying}
        emptyText="暂无收藏歌曲"
        // 与歌单详情一致：点一首歌是「把这份列表放进播放队列，并从这首开始」，
        // 而不是只播这一首、让队列停在上一个列表。
        onPlay={(song: Song) => void playQueue(favorites, song)}
        onFavorite={handleFavorite}
        isFavorite={(song: Song) => isFavorite(song.id, song.source)}
        onReorder={(from, to) => { reorderPlaylistSongs('favorites', from, to); }}
        scrollMode={favorites.length > 0 ? 'fill' : 'virtual'}
      />
    </section>
  );
}
