import { useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import AudioVisualizer from '../../core/components/AudioVisualizer';
import {
  CloseIcon,
  HeartFillIcon,
  HeartIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  QueueIcon,
  RepeatIcon,
  RepeatOneIcon,
  ShuffleIcon,
} from '../../core/components/Icons';
import { useLibrary } from '../../core/contexts/LibraryContext';
import {
  usePlayerActions,
  usePlayerNowPlaying,
  usePlayerPlayMode,
  usePlayerSettings,
} from '../../core/contexts/PlayerContext';
import CoverArt from './CoverArt';
import { useToast } from './ToastHost';
import { type CoverPanelStyle } from '../utils/formatting';
import { useCoverPalette } from '../hooks/useCoverPalette';
import FullPlayerLyrics from './fullplayer/FullPlayerLyrics';
import FullPlayerQueue from './fullplayer/FullPlayerQueue';
import FullPlayerActions from './fullplayer/FullPlayerActions';
import ConnectedProgressSlider from './ConnectedProgressSlider';
import QualitySelector from './QualitySelector';
import PlaybackOriginLabel from './PlaybackOriginLabel';
import Tooltip from './Tooltip';

interface DesktopFullPlayerProps {
  isOpen: boolean;
  onClose: () => void;
  onSearch: (query: string) => void;
}

export default function DesktopFullPlayer({ isOpen, onClose, onSearch }: DesktopFullPlayerProps) {
  const { currentSong, isPlaying, isLoading, playbackOrigin } = usePlayerNowPlaying();
  const { playMode } = usePlayerPlayMode();
  const { audioQuality } = usePlayerSettings();
  const { toggleFavorite, isFavorite } = useLibrary();
  const { showToast } = useToast();
  const [showMorePanel, setShowMorePanel] = useState(false);
  const [compactQueueMode, setCompactQueueMode] = useState(
    () => window.matchMedia?.('(max-width: 1000px)').matches ?? false,
  );
  const [showCompactQueue, setShowCompactQueue] = useState(false);

  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 1000px)');
    if (!media) return;
    const sync = () => {
      setCompactQueueMode(media.matches);
      if (!media.matches) setShowCompactQueue(false);
    };
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, []);

  const {
    playPrev,
    playNext,
    togglePlay,
    togglePlayMode,
    setAudioQuality,
  } = usePlayerActions();

  const modeIcon =
    playMode === 'shuffle' ? (
      <ShuffleIcon size={17} />
    ) : playMode === 'loop' ? (
      <RepeatOneIcon size={17} />
    ) : (
      <RepeatIcon size={17} />
    );

  const coverPalette = useCoverPalette(isOpen ? currentSong?.pic : undefined);

  const coverBackdropSrc = coverPalette?.thumbDataUrl || currentSong?.pic;
  const panelStyle: CoverPanelStyle | undefined = useMemo(
    () => (coverBackdropSrc
      ? {
          '--full-cover-bg': `url(${JSON.stringify(coverBackdropSrc)})`,
          ...(coverPalette
            ? {
                '--full-ambient-1-rgb': coverPalette.colors[0],
                '--full-ambient-2-rgb': coverPalette.colors[1],
                '--full-ambient-3-rgb': coverPalette.colors[2],
              }
            : {}),
        }
      : undefined),
    [coverBackdropSrc, coverPalette],
  );

  const hasSong = !!currentSong;
  const favoriteActive = hasSong && isFavorite(currentSong.id, currentSong.source);

  // P3-10: Save focus on open, restore on close.
  useEffect(() => {
    if (!isOpen) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    return () => {
      if (previouslyFocused) {
        previouslyFocused.focus();
      }
    };
  }, [isOpen]);

  // Escape key to close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const handleToggleFavorite = () => {
    if (!currentSong) return;
    const wasFavorite = isFavorite(currentSong.id, currentSong.source);
    if (!toggleFavorite(currentSong)) return;
    showToast(wasFavorite ? '已取消收藏' : '已收藏歌曲', 'success', {
      label: '撤销',
      onClick: () => currentSong && toggleFavorite(currentSong),
    });
  };

  return (
    <motion.div
      className="full-player-layer open"
      initial="hidden"
      animate="visible"
      exit="exit"
    >
      <motion.div
        className="full-player-backdrop"
        onClick={onClose}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.24, ease: 'easeOut' }}
      />
      <motion.section
        className={`full-player-panel ${coverBackdropSrc ? 'has-cover-bg' : ''} ${isPlaying ? 'is-playing' : ''}${showCompactQueue ? ' is-queue-open' : ''}`}
        style={panelStyle}
        role="dialog"
        aria-modal="true"
        aria-label="全屏播放器"
        variants={{
          hidden: { y: '100dvh', opacity: 0.92, scale: 0.97 },
          visible: { y: 0, opacity: 1, scale: 1 },
          exit: { y: '100dvh', opacity: 0.92, scale: 0.97 },
        }}
        transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
      >
        {coverBackdropSrc && (
          <div className="full-player-bg-layer" aria-hidden="true">
            <span className="full-player-bg-thumb" />
          </div>
        )}
        <Tooltip label="收起播放器 (Esc)" side="bottom">
          <button type="button" className="full-close-button" aria-label="收起播放器" onClick={onClose}>
            <CloseIcon size={20} />
          </button>
        </Tooltip>

        <div className="full-player-art">
          <CoverArt
            src={currentSong?.pic}
            alt={currentSong?.name || '当前播放'}
            className={`full-cover-art spinning-cover ${isPlaying ? 'is-rotating' : ''}`}
            iconSize={64}
            eager
          />
          <div className="full-song-meta">
            <div className="full-song-meta-title">
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.div
                  key={currentSong?.id || 'none'}
                  className="full-song-meta-swap"
                  initial={{ y: 12, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: -12, opacity: 0 }}
                  transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
                >
                  <h2>{currentSong?.name || '未在播放'}</h2>
                  <p>{currentSong?.artist || '从排行榜、搜索或资料库中选择音乐'}</p>
                  <PlaybackOriginLabel />
                </motion.div>
              </AnimatePresence>
            </div>
            <FullPlayerActions
              showMorePanel={showMorePanel}
              setShowMorePanel={setShowMorePanel}
              onSearch={onSearch}
            />
          </div>
        </div>

        <FullPlayerLyrics isOpen={isOpen} />

        <FullPlayerQueue />

        <div className="full-player-controls">
          <div className="transport-wave-bg" aria-hidden="true">
            <AudioVisualizer isPlaying={isPlaying} />
          </div>
          <div className="transport-center">
            <div className="transport-controls">
              <button
                type="button"
                className="control-button"
                aria-label="上一首"
                disabled={!currentSong && !isPlaying}
                onClick={() => playPrev()}
              >
                <PrevIcon size={19} />
              </button>
              <button
                type="button"
                className="control-button primary"
                aria-label="播放或暂停"
                onClick={() => togglePlay()}
                disabled={!currentSong && !isPlaying}
              >
                {isLoading ? <span>…</span> : isPlaying ? <PauseIcon size={23} /> : <PlayIcon size={23} />}
              </button>
              <button
                type="button"
                className="control-button"
                aria-label="下一首"
                disabled={!currentSong && !isPlaying}
                onClick={() => playNext(true)}
              >
                <NextIcon size={19} />
              </button>
            </div>
            <ConnectedProgressSlider />
          </div>
          <div className="transport-tools">
            <button
              type="button"
              className={`icon-button transport-like-button ${favoriteActive ? 'active' : ''}`}
              aria-label={favoriteActive ? '取消喜欢' : '喜欢当前歌曲'}
              disabled={!currentSong}
              onClick={handleToggleFavorite}
            >
              {favoriteActive ? <HeartFillIcon size={16} /> : <HeartIcon size={16} />}
            </button>
            <button type="button" className="icon-button" aria-label="切换播放模式" onClick={togglePlayMode}>
              {modeIcon}
            </button>
            <QualitySelector audioQuality={playbackOrigin?.quality ?? audioQuality} onQualityChange={setAudioQuality} />
            {compactQueueMode && (
              <Tooltip label={showCompactQueue ? '收起播放队列' : '查看播放队列'}>
                <button
                  type="button"
                  className={`icon-button full-queue-toggle-btn${showCompactQueue ? ' active' : ''}`}
                  aria-label={showCompactQueue ? '收起播放队列' : '查看播放队列'}
                  aria-expanded={showCompactQueue}
                  onClick={() => setShowCompactQueue((previous) => !previous)}
                >
                  <QueueIcon size={16} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </motion.section>
    </motion.div>
  );
}
