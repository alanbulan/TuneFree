import { useLibraryActions, useLibraryData } from '../../core/contexts/LibraryContext';
import type { Song } from '../../core/types';
import { useToast } from '../components/ToastHost';

export function useFavoriteAction() {
  const { isFavorite: contains } = useLibraryData();
  const { toggleFavorite } = useLibraryActions();
  const { showToast } = useToast();

  const isFavorite = (song: Song | null) => !!song && contains(song.id, song.source);
  const handleFavorite = (song: Song | null) => {
    if (!song) return;
    const wasFavorite = isFavorite(song);
    if (!toggleFavorite(song)) return;
    showToast(wasFavorite ? '已取消收藏' : '已收藏歌曲', 'success', {
      label: '撤销', onClick: () => toggleFavorite(song),
    });
  };

  return { isFavorite, handleFavorite };
}
