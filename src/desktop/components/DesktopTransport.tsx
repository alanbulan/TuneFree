import { useEffect } from 'react';
import { isAndroid } from '../../core/ipc/env';
import {
  CloseIcon,
  DownloadIcon,
  HeartFillIcon,
  HeartIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  RepeatIcon,
  RepeatOneIcon,
  ShuffleIcon,
} from '../../core/components/Icons';
import { useFavoriteAction } from '../hooks/useFavoriteAction';
import {
  usePlayerActions,
  usePlayerNowPlaying,
  usePlayerPlayMode,
  usePlayerSettings,
} from '../../core/contexts/PlayerContext';
import { Radio } from 'lucide-react';
import AudioVisualizer from '../../core/components/AudioVisualizer';
import CoverArt from './CoverArt';
import type { SimilarPlayback } from './DesktopPlayers';
import ConnectedProgressSlider from './ConnectedProgressSlider';
import { useSongDownload } from '../hooks/useSongDownload';
import QualitySelector from './QualitySelector';
import Tooltip from './Tooltip';
import PlaybackOriginLabel from './PlaybackOriginLabel';
import { DesktopLyricToggle, TransportMiniLyric } from './DesktopTransportWidgets';
import { extractCoverPalette, getCachedCoverPalette } from '../utils/coverPalette';

interface DesktopTransportProps {
  onExpand: () => void;
  similar: SimilarPlayback;
  /** 全屏播放器打开时底栏被完全遮挡，据此停掉这里的可视化绘制。 */
  suspended?: boolean;
}

export default function DesktopTransport({ onExpand, similar, suspended = false }: DesktopTransportProps) {
  const { currentSong, isPlaying, isLoading, playbackOrigin } = usePlayerNowPlaying();
  const { playMode } = usePlayerPlayMode();
  const { audioQuality } = usePlayerSettings();
  const { handleFavorite, isFavorite } = useFavoriteAction();
  const { togglePlay, playNext, playPrev, togglePlayMode, setAudioQuality } = usePlayerActions();
  const { isDownloading, isCancelling, downloadProgress, handleDownload, cancelDownload } = useSongDownload();

  // 切歌时预先提取并缓存 32×32 缩略图与氛围色，点开全屏播放器时首帧即可同步命中。
  useEffect(() => {
    const pic = currentSong?.pic?.trim();
    if (!pic || getCachedCoverPalette(pic) !== undefined) return;
    const controller = new AbortController();
    void extractCoverPalette(pic, controller.signal);
    return () => controller.abort();
  }, [currentSong?.pic]);

  const favoriteActive = isFavorite(currentSong);
  const modeIcon =
    playMode === 'shuffle' ? (
      <ShuffleIcon size={17} />
    ) : playMode === 'loop' ? (
      <RepeatOneIcon size={17} />
    ) : (
      <RepeatIcon size={17} />
    );

  return (
    <div className="transport mini-player">
      <div className="transport-wave-bg mini-wave-bg" aria-hidden="true">
        <AudioVisualizer isPlaying={isPlaying} suspended={suspended} />
      </div>
      <ConnectedProgressSlider variant="edge" />

      <button
        type="button"
        className="transport-main mini-player-summary"
        onClick={onExpand}
        aria-label="打开全屏播放器"
      >
        <CoverArt
          src={currentSong?.pic}
          alt={currentSong?.name || 'TuneFree'}
          className={`transport-cover spinning-cover ${isPlaying ? 'is-rotating' : ''}`}
          iconSize={20}
          eager
        />
        <span className="transport-info">
          <span className="transport-title">{currentSong?.name || '选择一首音乐开始'}</span>
          <span className="transport-artist">{currentSong?.artist || '从发现或收藏中选一首'}</span>
          <PlaybackOriginLabel />
        </span>
      </button>

      <div className="transport-center">
        <TransportMiniLyric onExpand={onExpand} />
        <div className="transport-controls">
          <button type="button" className="control-button" aria-label="上一首" disabled={!currentSong && !isPlaying} onClick={() => playPrev()}>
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
          <button type="button" className="control-button" aria-label="下一首" disabled={!currentSong && !isPlaying} onClick={() => playNext(true)}>
            <NextIcon size={19} />
          </button>
        </div>
      </div>

      <div className="transport-tools">
        {currentSong && (
          <Tooltip label="根据当前歌曲播放相似音乐">
            <button
              type="button"
              className="ai-radar-btn-mini"
              aria-label="播放相似音乐"
              onClick={similar.start}
              disabled={similar.pending}
            >
              {similar.pending ? (
                <span className="ai-radar-btn-pending">…</span>
              ) : (
                <Radio size={14} aria-hidden="true" />
              )}
            </button>
          </Tooltip>
        )}
        <button
          type="button"
          className={`icon-button transport-like-button ${favoriteActive ? 'active' : ''}`}
          aria-label={favoriteActive ? '取消喜欢' : '喜欢当前歌曲'}
          disabled={!currentSong}
          onClick={() => handleFavorite(currentSong)}
        >
          {favoriteActive ? <HeartFillIcon size={16} /> : <HeartIcon size={16} />}
        </button>
        <Tooltip label={isDownloading ? '取消当前下载' : '下载当前歌曲'}>
          <button
            type="button"
            className="icon-button transport-download-button"
            aria-label={isDownloading ? '取消下载' : '下载当前歌曲'}
            disabled={isCancelling || (!currentSong && !isDownloading)}
            onClick={() => {
              if (isDownloading) void cancelDownload();
              else if (currentSong) void handleDownload(currentSong, audioQuality);
            }}
          >
          {isDownloading ? (
            <span className="transport-download-progress">
              {isCancelling ? '…' : downloadProgress !== null ? `${downloadProgress}%` : <CloseIcon size={14} />}
            </span>
          ) : (
            <DownloadIcon size={16} />
          )}
          </button>
        </Tooltip>
        <button type="button" className="icon-button" aria-label="切换播放模式" onClick={togglePlayMode}>
          {modeIcon}
        </button>
        <QualitySelector audioQuality={playbackOrigin?.quality ?? audioQuality} onQualityChange={setAudioQuality} />
        {!isAndroid && <DesktopLyricToggle />}
      </div>
    </div>
  );
}
