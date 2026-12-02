import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLibrary } from '../../core/contexts/LibraryContext';
import {
  usePlayerActions,
  usePlayerNowPlaying,
  usePlayerProgress,
} from '../../core/contexts/PlayerContext';
import type { DesktopView } from '../types';
import { isMacPlatform } from '../utils/platform';
import { useToast } from './ToastHost';

export type ShortcutAction =
  | { type: 'toggle-play' }
  | { type: 'seek'; delta: number }
  | { type: 'prev' }
  | { type: 'next' }
  | { type: 'focus-search' }
  | { type: 'toggle-like' };

export const SEEK_STEP_SECONDS = 5;
export const FOCUS_SEARCH_EVENT = 'tunefree:focus-search';

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const SPACE_INTERACTIVE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="option"], [role="menuitem"], [role="radio"], [role="checkbox"], [role="tab"]';
const BLOCKING_DIALOG_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"]:not(.full-player-panel), [role="alertdialog"][aria-modal="true"]';

export const isEditableElement = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (EDITABLE_TAGS.has(target.tagName)) return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable=""], [contenteditable="true"]'));
};

export const isSpaceInteractiveElement = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && Boolean(target.closest(SPACE_INTERACTIVE_SELECTOR));

export const hasBlockingModalOpen = (): boolean =>
  Boolean(document.querySelector(BLOCKING_DIALOG_SELECTOR));

/**
 * 解析全局播放快捷键。
 * 忽略模态确认/内容弹窗开启态、输入控件焦点、输入法组合态、已被子组件消费的事件，以及不属于我们的修饰键组合。
 */
export const resolveShortcutAction = (
  event: KeyboardEvent,
  isMac = isMacPlatform(),
): ShortcutAction | null => {
  if (event.defaultPrevented || event.isComposing) return null;
  if (hasBlockingModalOpen()) return null;
  if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return null;
  if (event.altKey || event.shiftKey) return null;

  const primaryMod = isMac ? event.metaKey : event.ctrlKey;
  const secondaryMod = isMac ? event.ctrlKey : event.metaKey;
  if (secondaryMod) return null;

  if (!primaryMod) {
    if ((event.key === ' ' || event.code === 'Space') && !event.repeat && !isSpaceInteractiveElement(event.target)) {
      return { type: 'toggle-play' };
    }
    if (event.key === 'ArrowLeft') return { type: 'seek', delta: -SEEK_STEP_SECONDS };
    if (event.key === 'ArrowRight') return { type: 'seek', delta: SEEK_STEP_SECONDS };
    return null;
  }

  if (event.key === 'ArrowLeft') return { type: 'prev' };
  if (event.key === 'ArrowRight') return { type: 'next' };

  const lower = event.key.toLowerCase();
  if (lower === 'f' || lower === 'k') return { type: 'focus-search' };
  if (lower === 'l') return { type: 'toggle-like' };
  return null;
};

interface DesktopShortcutsProps {
  onViewChange: (view: DesktopView) => void;
}

/** 独立订阅进度与曲库状态的零 DOM 叶子组件，避免把 10Hz 进度刷新带进外壳。 */
export function DesktopShortcuts({ onViewChange }: DesktopShortcutsProps) {
  const { currentSong } = usePlayerNowPlaying();
  const { currentTime, duration, getPlaybackClock } = usePlayerProgress();
  const { togglePlay, seek, playPrev, playNext } = usePlayerActions();
  const { toggleFavorite, isFavorite } = useLibrary();
  const { showToast } = useToast();

  const latestRef = useRef({
    currentSong,
    currentTime,
    duration,
    getPlaybackClock,
    togglePlay,
    seek,
    playPrev,
    playNext,
    toggleFavorite,
    isFavorite,
    showToast,
    onViewChange,
  });

  useLayoutEffect(() => {
    latestRef.current = {
      currentSong,
      currentTime,
      duration,
      getPlaybackClock,
      togglePlay,
      seek,
      playPrev,
      playNext,
      toggleFavorite,
      isFavorite,
      showToast,
      onViewChange,
    };
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const action = resolveShortcutAction(event);
      if (!action) return;
      event.preventDefault();

      const state = latestRef.current;
      if (action.type === 'toggle-play') {
        state.togglePlay();
        return;
      }
      if (action.type === 'seek') {
        if (!Number.isFinite(state.duration) || state.duration <= 0) return;
        const base = state.getPlaybackClock?.().currentTime ?? state.currentTime;
        const nextTime = Math.max(0, Math.min(state.duration, base + action.delta));
        state.seek(nextTime);
        return;
      }
      if (action.type === 'prev') {
        state.playPrev();
        return;
      }
      if (action.type === 'next') {
        state.playNext(true);
        return;
      }
      if (action.type === 'focus-search') {
        window.dispatchEvent(new CustomEvent(FOCUS_SEARCH_EVENT));
        const input = document.querySelector<HTMLInputElement>('.search-input-xl, .command-search input');
        if (input) {
          input.focus();
          input.select();
        } else {
          state.onViewChange('search');
        }
        return;
      }
      const song = state.currentSong;
      if (!song) return;
      const wasFavorite = state.isFavorite(song.id, song.source);
      if (!state.toggleFavorite(song)) return;
      state.showToast(wasFavorite ? '已取消收藏' : '已收藏歌曲', 'success', {
        label: '撤销',
        onClick: () => state.toggleFavorite(song),
      });
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  return null;
}
