import { memo, useEffect, useMemo, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Lock } from 'lucide-react';
import { usePlayerNowPlaying, usePlayerProgress } from '../../core/contexts/PlayerContext';
import { useTheme } from '../../core/contexts/ThemeContext';
import { useLyricDisplayMode } from '../../core/hooks/useLyricDisplayMode';
import { findActiveLyricIndex, parseLyrics, type ParsedLyric } from '../../core/utils/lyrics';
import { useToast } from './ToastHost';
import Tooltip from './Tooltip';

const getSecondary = (row: ParsedLyric | null): string =>
  row?.romanization || row?.pronunciation || row?.translation || row?.extra?.[0]?.text || '';

function MiniLyric({ onExpand }: { onExpand: () => void }) {
  const { currentSong } = usePlayerNowPlaying();
  const { currentTime, lyricOffsetSeconds } = usePlayerProgress();
  const displayMode = useLyricDisplayMode();
  const rows = useMemo(() => parseLyrics(currentSong?.lrc), [currentSong?.lrc]);
  const activeIndex = findActiveLyricIndex(rows, currentTime, lyricOffsetSeconds, displayMode);
  const activeLyric = activeIndex >= 0 ? rows[activeIndex] : null;
  const secondary = getSecondary(activeLyric);
  if (!currentSong) return null;
  return (
    <button type="button" className="transport-mini-lyric" onClick={onExpand} aria-label="打开全屏歌词">
      <AnimatePresence mode="popLayout">
        <motion.div key={activeLyric?.text || currentSong.name}
          className="transport-mini-lyric-body"
          initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -8, opacity: 0 }}
          transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}>
          <span className="transport-mini-lyric-text">
            {activeLyric?.text || currentSong.name}
          </span>
          {secondary && <em className="transport-mini-lyric-sub">{secondary}</em>}
        </motion.div>
      </AnimatePresence>
    </button>
  );
}

/** 迷你歌词自订阅 10Hz 进度，memo 至少把底栏其它状态变化挡在外面。 */
export const TransportMiniLyric = memo(MiniLyric);

function LyricToggle() {
  const { showDesktopLyric, pendingDesktopLyric, setShowDesktopLyric, lockDesktopLyric, setLockDesktopLyric, desktopLyricError } = useTheme();
  const { showToast } = useToast();
  const closing = useRef(false);
  useEffect(() => {
    if (desktopLyricError) {
      closing.current = false;
      showToast(desktopLyricError, 'error');
    } else if (closing.current && !showDesktopLyric) {
      closing.current = false;
      setLockDesktopLyric(false);
      showToast('桌面歌词已关闭', 'success');
    }
  }, [desktopLyricError, showDesktopLyric, setLockDesktopLyric, showToast]);
  const state = !showDesktopLyric ? 'off' : lockDesktopLyric ? 'locked' : 'floating';
  const label = state === 'off' ? 'LRC' : state === 'floating' ? '浮动' : '锁定';
  const busy = pendingDesktopLyric !== null;
  const action = state === 'off' ? '打开' : state === 'floating' ? '锁定' : '关闭';
  const ariaLabel = busy ? `取消${pendingDesktopLyric ? '打开' : '关闭'}桌面歌词` : `${action}桌面歌词`;
  const title = state === 'floating' ? `${ariaLabel}（鼠标穿透）` : ariaLabel;
  const cycle = () => {
    if (busy) {
      closing.current = false;
      setShowDesktopLyric(!pendingDesktopLyric); return;
    }
    if (state === 'off') {
      setLockDesktopLyric(false); setShowDesktopLyric(true);
      return;
    }
    if (state === 'floating') {
      setLockDesktopLyric(true); showToast('桌面歌词已锁定（鼠标穿透）', 'success'); return;
    }
    closing.current = true;
    setShowDesktopLyric(false);
  };
  return (
    <Tooltip label={busy ? ariaLabel : `${title}；右击可单独${lockDesktopLyric ? '解锁' : '锁定'}`}>
    <button type="button" className={`lyric-toggle-btn ${showDesktopLyric ? 'active' : ''} ${state === 'locked' ? 'locked' : ''}`}
      aria-label={ariaLabel} aria-busy={busy} onClick={cycle}
      onContextMenu={(event) => {
        event.preventDefault();
        if (busy) return;
        if (!showDesktopLyric) {
          setLockDesktopLyric(false); setShowDesktopLyric(true); return;
        }
        const nextLock = !lockDesktopLyric;
        setLockDesktopLyric(nextLock);
        showToast(nextLock ? '桌面歌词已锁定（鼠标穿透）' : '桌面歌词已解锁', 'success');
      }}>
      {showDesktopLyric && lockDesktopLyric && <Lock size={10} />}
      <span>{label}</span>
    </button>
    </Tooltip>
  );
}

/** 无 props，memo 后完全不受底栏其它状态影响。 */
export const DesktopLyricToggle = memo(LyricToggle);
