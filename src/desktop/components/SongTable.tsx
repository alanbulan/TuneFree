import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { MusicIcon } from '../../core/components/Icons';
import { Song, isSameSong } from '../../core/types';
import SongTableRow, { type SongRowDragHandlers, type SongRowHandlers, type SongRowSlots } from './SongTableRow';
import VirtualList from './VirtualList';

export type SongTableScrollMode = 'virtual' | 'fill' | 'page';

const FLOW_ROW_STYLE: CSSProperties = { width: '100%', height: 56 };

interface SongTableProps {
  songs: Song[];
  currentSong?: Song | null;
  isPlaying?: boolean;
  isLoading?: boolean;
  skeletonRows?: number;
  emptyText?: string;
  actionLabel?: string;
  onPlay: (song: Song) => void;
  onFavorite?: (song: Song) => void;
  isFavorite?: (song: Song) => boolean;
  onMore?: (song: Song) => void;
  onDismiss?: (song: Song) => void;
  onDelete?: (song: Song) => void;
  deleteLabel?: string;
  onEndReached?: () => void;
  selection?: {
    isSelected: (song: Song) => boolean;
    onToggle: (song: Song, selected: boolean) => void;
    disabled?: boolean;
  };
  /** 传入即开启拖拽排序（收藏与歌单详情用）。索引相对当前 `songs` 数组。 */
  onReorder?: (fromIndex: number, toIndex: number) => void;
  /** 滚动策略：fill 撑满剩余视口单层滚动，page 随页面流展开避免嵌套滚条，virtual 为定高虚拟列表。 */
  scrollMode?: SongTableScrollMode;
}

export default function SongTable({
  songs,
  currentSong,
  isPlaying,
  isLoading = false,
  skeletonRows = 8,
  emptyText = '暂无歌曲',
  actionLabel = '播放',
  onPlay,
  onFavorite,
  isFavorite,
  onMore,
  onDismiss,
  onDelete,
  deleteLabel = '删除歌曲',
  onEndReached,
  onReorder,
  selection,
  scrollMode = 'virtual',
}: SongTableProps) {
  // 调用方几乎都是就地箭头函数，直接下发会让行组件的 memo 永远失效；
  // 这里把最新实现存进 ref，对外只暴露一组永不变的转发函数。
  const latestRef = useRef({ onPlay, onFavorite, onMore, onDismiss, onDelete, onReorder, selection });
  useEffect(() => {
    latestRef.current = { onPlay, onFavorite, onMore, onDismiss, onDelete, onReorder, selection };
  });

  // 拖拽过程中的源行与落点行。只在松手时提交一次重排，途中不动真实数据，
  // 避免每次 dragover 都写一遍 localStorage。
  const dragOrigin = useRef<number | null>(null);
  const [dragState, setDragState] = useState<{ from: number; over: number } | null>(null);

  const handlers = useMemo<SongRowHandlers>(() => ({
    play: (song) => latestRef.current.onPlay(song),
    favorite: (song) => latestRef.current.onFavorite?.(song),
    more: (song) => latestRef.current.onMore?.(song),
    dismiss: (song) => latestRef.current.onDismiss?.(song),
    remove: (song) => latestRef.current.onDelete?.(song),
    select: (song, selected) => latestRef.current.selection?.onToggle(song, selected),
  }), []);

  const dragHandlers = useMemo<SongRowDragHandlers>(() => ({
    start: (index) => { dragOrigin.current = index; setDragState({ from: index, over: index }); },
    over: (index) => setDragState((current) =>
      !current || current.over === index ? current : { ...current, over: index }),
    drop: (from, to) => {
      setDragState(null);
      if (from === dragOrigin.current && from !== to) latestRef.current.onReorder?.(from, to);
      dragOrigin.current = null;
    },
    end: () => { dragOrigin.current = null; setDragState(null); },
    move: (index, offset) => latestRef.current.onReorder?.(index, index + offset),
  }), []);

  const hasFavorite = !!onFavorite;
  const hasMore = !!onMore;
  const hasDismiss = !!onDismiss;
  const hasDelete = !!onDelete;
  const hasSelection = !!selection;
  const slots = useMemo<SongRowSlots>(() => ({
    favorite: hasFavorite,
    more: hasMore,
    dismiss: hasDismiss,
    remove: hasDelete,
    removeLabel: deleteLabel,
    select: hasSelection,
  }), [deleteLabel, hasDelete, hasDismiss, hasFavorite, hasMore, hasSelection]);

  if (isLoading && songs.length === 0) {
    return (
      <div className="song-table skeleton-table" aria-busy="true" aria-label="歌曲加载中">
        <div className="table-head">
          <span>#</span>
          <span>歌曲</span>
          <span>专辑</span>
          <span>来源</span>
          <span>{actionLabel}</span>
        </div>
        {Array.from({ length: skeletonRows }).map((_, index) => (
          <div className="song-row skeleton-song-row" key={index}>
            <span className="skeleton-line skeleton-index" />
            <span className="song-main">
              <span className="song-cover skeleton-block" />
              <span className="song-info">
                <span className="skeleton-line skeleton-title" />
                <span className="skeleton-line skeleton-subtitle" />
              </span>
            </span>
            <span className="skeleton-line skeleton-album" />
            <span className="skeleton-pill" />
            <span className="table-actions">
              <span className="skeleton-dot" />
              <span className="skeleton-dot" />
            </span>
          </div>
        ))}
      </div>
    );
  }

  if (songs.length === 0) {
    return (
      <div className="empty-state">
        <div>
          <MusicIcon size={46} />
          <p>{emptyText}</p>
        </div>
      </div>
    );
  }

  const renderRow = (song: Song, index: number, style: CSSProperties) => (
    <SongTableRow
      song={song}
      index={index}
      style={style}
      current={isSameSong(currentSong, song)}
      isPlaying={!!isPlaying}
      favoriteActive={Boolean(isFavorite?.(song))}
      selected={Boolean(selection?.isSelected(song))}
      selectionDisabled={selection?.disabled}
      handlers={handlers}
      slots={slots}
      drag={onReorder ? dragHandlers : undefined}
      dragging={dragState?.from === index}
      dropTarget={!!dragState && dragState.over === index && dragState.from !== index}
    />
  );

  return (
    <div className={`song-table${scrollMode === 'fill' ? ' is-fill-parent' : ''}`}>
      <div className="table-head">
        <span>{selection ? '选择' : '#'}</span>
        <span>歌曲</span>
        <span>专辑</span>
        <span>来源</span>
        <span>{actionLabel}</span>
      </div>
      {scrollMode === 'page' ? (
        <div className="song-table-rows" role="list">
          {songs.map((song, index) => (
            <div className="song-table-flow-row" role="listitem" key={`${song.source}-${song.id}-${index}`}>
              {renderRow(song, index, FLOW_ROW_STYLE)}
            </div>
          ))}
        </div>
      ) : (
        <div className={scrollMode === 'fill' ? 'song-table-body' : undefined}>
          <VirtualList
            items={songs}
            itemHeight={56}
            fillParent={scrollMode === 'fill'}
            bottomPadding={scrollMode === 'fill' ? 104 : 0}
            maxHeight={Math.min(640, Math.max(280, songs.length * 56))}
            className="song-virtual-list"
            onEndReached={onEndReached}
            getKey={(song, index) => `${song.source}-${song.id}-${index}`}
            renderItem={renderRow}
          />
        </div>
      )}
    </div>
  );
}
