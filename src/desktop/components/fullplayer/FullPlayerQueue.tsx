import { memo, useState, type CSSProperties, type DragEvent } from 'react';
import {
  QueueIcon,
  TrashIcon,
} from '../../../core/components/Icons';
import {
  usePlayerActions,
  usePlayerNotice,
  usePlayerNowPlaying,
  usePlayerQueueState,
} from '../../../core/contexts/PlayerContext';
import { getSongKey, isSameSong, type Song } from '../../../core/types';
import CoverArt from '../CoverArt';
import VirtualList from '../VirtualList';
import Tooltip from '../Tooltip';
import { useToast } from '../ToastHost';

const playModeLabel: Record<'sequence' | 'loop' | 'shuffle', string> = {
  sequence: '列表循环',
  loop: '单曲循环',
  shuffle: '随机播放',
};

type DropPosition = 'before' | 'after';

const resolveReorderTarget = (fromIndex: number, overIndex: number, position: DropPosition): number => {
  const insertSlot = position === 'before' ? overIndex : overIndex + 1;
  return fromIndex < insertSlot ? insertSlot - 1 : insertSlot;
};

const getDropPosition = (event: DragEvent<HTMLDivElement>): DropPosition => {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
};

function FullPlayerQueue() {
  const { currentSong } = usePlayerNowPlaying();
  const { queue, playMode } = usePlayerQueueState();
  const { unplayableSongKeys } = usePlayerNotice();
  const { playSong, playQueue, clearQueue, removeFromQueue, reorderQueue, togglePlayMode } = usePlayerActions();
  const { showToast } = useToast();
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; position: DropPosition } | null>(null);

  const clearDragState = () => {
    setDragIndex(null);
    setDropTarget(null);
  };

  const handleClearQueue = () => {
    const previousQueue = queue;
    if (previousQueue.length <= (currentSong ? 1 : 0)) {
      showToast('没有待播歌曲需要清空', 'info');
      return;
    }
    clearQueue();
    showToast('已清空待播队列', 'success', {
      label: '撤销',
      onClick: () => void playQueue(previousQueue, currentSong || previousQueue[0]),
    });
  };

  const handleRemoveFromQueue = (songId: string | number, source?: string) => {
    const previousQueue = queue;
    const previousSong = currentSong;
    removeFromQueue(songId, source);
    showToast('已从队列移除', 'success', {
      label: '撤销',
      onClick: () => void playQueue(previousQueue, previousSong || previousQueue[0]),
    });
  };

  const canReorder = queue.length > 1;

  return (
    <aside className="full-queue-card">
      <div className="queue-header">
        <div>
          <div className="queue-header-meta">
            <h3 className="panel-title">
              <QueueIcon size={18} /> 播放队列
            </h3>
            {queue.length > 0 && <span className="queue-count-badge">{queue.length}</span>}
          </div>
          <button type="button" className="queue-mode-chip" onClick={togglePlayMode}>
            {playModeLabel[playMode]}
          </button>
        </div>
        <Tooltip label="清空待播队列" side="bottom">
          <button
            type="button"
            className="icon-button"
            aria-label="清空待播队列"
            onClick={handleClearQueue}
          >
            <TrashIcon size={16} />
          </button>
        </Tooltip>
      </div>
      <div className="queue-list full-queue-list">
        {queue.length === 0 ? (
          <div className="empty-state">
            <p>队列还是空的。播放任意歌曲后，这里会显示接下来的音乐。</p>
          </div>
        ) : (
          <VirtualList
            items={queue}
            itemHeight={60}
            fillParent
            className="queue-virtual-list"
            getKey={(song: Song, index: number) => `${song.source}-${song.id}-${index}`}
            renderItem={(song: Song, index: number, style: CSSProperties) => {
              const active = isSameSong(currentSong, song);
              const unplayable = unplayableSongKeys.has(getSongKey(song));
              const isDragging = dragIndex === index;
              const dropClass = dropTarget?.index === index
                ? dropTarget.position === 'before' ? ' is-drop-before' : ' is-drop-after'
                : '';
              return (
                <div
                  className={`queue-item${active ? ' active' : ''}${unplayable ? ' is-unplayable' : ''}${isDragging ? ' is-dragging' : ''}${dropClass}`}
                  key={`${song.source}-${song.id}-${index}`}
                  style={style}
                  draggable={canReorder}
                  onDragStart={(event) => {
                    setDragIndex(index);
                    setDropTarget(null);
                    if (event.dataTransfer) {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', String(index));
                    }
                  }}
                  onDragOver={(event) => {
                    if (dragIndex === null) return;
                    event.preventDefault();
                    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                    const position = getDropPosition(event);
                    if (resolveReorderTarget(dragIndex, index, position) === dragIndex) {
                      setDropTarget(null);
                      return;
                    }
                    setDropTarget((prev) =>
                      prev && prev.index === index && prev.position === position ? prev : { index, position },
                    );
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragIndex === null) return;
                    const position = getDropPosition(event);
                    const targetIndex = resolveReorderTarget(dragIndex, index, position);
                    clearDragState();
                    if (targetIndex !== dragIndex) reorderQueue(dragIndex, targetIndex);
                  }}
                  onDragEnd={clearDragState}
                >
                  <button
                    type="button"
                    className="queue-play-button"
                    onClick={() => playSong(song)}
                    aria-label={`播放 ${song.name}`}
                  >
                    <span className="queue-number">{active ? '▶' : index + 1}</span>
                    <CoverArt
                      src={song.pic}
                      kuwoId={song.source === 'kuwo' ? song.id : undefined}
                      alt={song.name || '队列歌曲'}
                      className="queue-cover"
                      iconSize={15}
                    />
                    <span className="queue-song-meta">
                      <span className="queue-title">{song.name}</span>
                      <span className="queue-artist">
                        {unplayable ? '播放失败 · ' : ''}{song.artist || '未知歌手'}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="table-action"
                    aria-label="从队列移除"
                    onClick={() => handleRemoveFromQueue(song.id, song.source)}
                  >
                    <TrashIcon size={14} />
                  </button>
                </div>
              );
            }}
          />
        )}
      </div>
    </aside>
  );
}

/** 零 props、自订阅队列 context，memo 后全屏播放器的其它状态变化都传不进来。 */
export default memo(FullPlayerQueue);
