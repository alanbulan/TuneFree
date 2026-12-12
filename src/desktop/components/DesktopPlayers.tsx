import { memo, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { usePlayerActions, usePlayerNowPlaying } from '../../core/contexts/PlayerContext';
import {
  attachRecommendationMeta,
  getSimilarSongs,
  recommendationFeedbackFromSong,
  saveRecommendationFeedback,
} from '../../core/services/recommendation';
import { getSongKey } from '../../core/types';
import DesktopFullPlayer from './DesktopFullPlayer';
import DesktopTransport from './DesktopTransport';
import { useToast } from './ToastHost';

export interface SimilarPlayback {
  pending: boolean;
  start: () => void;
}

interface DesktopPlayersProps {
  expanded: boolean;
  onExpand: () => void;
  onClose: () => void;
  onSearch: (query: string) => void;
}

function DesktopPlayers({ expanded, onExpand, onClose, onSearch }: DesktopPlayersProps) {
  const { currentSong } = usePlayerNowPlaying();
  const { playQueue } = usePlayerActions();
  const { showToast } = useToast();
  const trackKey = currentSong && getSongKey(currentSong);
  const active = useRef<{ trackKey: string } | null>(null);
  const [pending, setPending] = useState(false);

  useLayoutEffect(() => {
    if (active.current && active.current.trackKey !== trackKey) {
      active.current = null;
      setPending(false);
    }
  }, [trackKey]);
  useLayoutEffect(() => () => { active.current = null; }, []);

  const start = async () => {
    if (!currentSong || !trackKey || active.current) return;
    const request = { trackKey };
    active.current = request;
    setPending(true);
    showToast(`正在寻找《${currentSong.name}》的相似歌曲…`, 'info');
    try {
      const items = await getSimilarSongs(currentSong, { limit: 20 });
      if (active.current !== request) return;
      const songs = attachRecommendationMeta(items);
      const first = songs[0];
      if (!first) {
        showToast('未找到相似歌曲，换首其他歌曲试试', 'info');
        return;
      }
      const feedback = recommendationFeedbackFromSong(first, 'play', 'similar');
      if (feedback) void saveRecommendationFeedback(feedback).catch(() => {});
      request.trackKey = getSongKey(first);
      await playQueue(songs, first);
      if (active.current === request) showToast(`已载入 ${songs.length} 首相似歌曲`, 'success');
    } catch {
      if (active.current === request) showToast('相似歌曲暂不可用', 'error');
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(false);
      }
    }
  };

  const similar = { pending, start };
  return <>
    <DesktopTransport onExpand={onExpand} suspended={expanded} similar={similar} />
    <AnimatePresence>
      {expanded && <DesktopFullPlayer isOpen onClose={onClose} onSearch={onSearch} similar={similar} />}
    </AnimatePresence>
  </>;
}

export default memo(DesktopPlayers);
