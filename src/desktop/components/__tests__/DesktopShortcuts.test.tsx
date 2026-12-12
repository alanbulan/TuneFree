import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '../../../core/types';
import {
  DesktopShortcuts,
  FOCUS_SEARCH_EVENT,
  isEditableElement,
  isSpaceInteractiveElement,
  resolveShortcutAction,
  SEEK_STEP_SECONDS,
} from '../DesktopShortcuts';

const song: Song = {
  id: '1',
  name: '晴天',
  artist: '周杰伦',
  album: '叶惠美',
  source: 'netease',
};

const mocks = vi.hoisted(() => ({
  currentSong: null as Song | null,
  currentTime: 30,
  duration: 200,
  clockTime: 32 as number | undefined,
  togglePlay: vi.fn(),
  seek: vi.fn(),
  playPrev: vi.fn(),
  playNext: vi.fn(),
  isFavorite: vi.fn(() => false),
  toggleFavorite: vi.fn(() => true),
  showToast: vi.fn(),
  isMac: false,
}));

vi.mock('../../../core/contexts/PlayerContext', () => ({
  usePlayerNowPlaying: () => ({ currentSong: mocks.currentSong }),
  usePlayerProgress: () => ({
    currentTime: mocks.currentTime,
    duration: mocks.duration,
    getPlaybackClock: mocks.clockTime === undefined ? undefined : () => ({ currentTime: mocks.clockTime }),
  }),
  usePlayerActions: () => ({
    togglePlay: mocks.togglePlay,
    seek: mocks.seek,
    playPrev: mocks.playPrev,
    playNext: mocks.playNext,
  }),
}));

vi.mock('../../../core/contexts/LibraryContext', () => ({
  useLibraryData: () => ({ isFavorite: mocks.isFavorite }),
  useLibraryActions: () => ({ toggleFavorite: mocks.toggleFavorite }),
}));

vi.mock('../ToastHost', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

vi.mock('../../utils/platform', () => ({
  isMacPlatform: () => mocks.isMac,
}));

const makeEvent = (init: KeyboardEventInit & { target?: EventTarget } = {}) => {
  const event = new KeyboardEvent('keydown', { cancelable: true, bubbles: true, ...init });
  if (init.target) {
    Object.defineProperty(event, 'target', { value: init.target });
  }
  return event;
};

describe('DesktopShortcuts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentSong = song;
    mocks.currentTime = 30;
    mocks.duration = 200;
    mocks.clockTime = 32;
    mocks.isFavorite.mockReturnValue(false);
    mocks.toggleFavorite.mockReturnValue(true);
    mocks.isMac = false;
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('recognizes editable and space-interactive elements accurately', () => {
    expect(isEditableElement(null)).toBe(false);
    expect(isEditableElement(document.createElement('input'))).toBe(true);
    expect(isEditableElement(document.createElement('textarea'))).toBe(true);
    expect(isEditableElement(document.createElement('select'))).toBe(true);

    const editableHost = document.createElement('div');
    editableHost.setAttribute('contenteditable', 'true');
    const child = document.createElement('span');
    editableHost.appendChild(child);
    document.body.appendChild(editableHost);
    expect(isEditableElement(child)).toBe(true);

    Object.defineProperty(child, 'isContentEditable', { configurable: true, value: true });
    expect(isEditableElement(child)).toBe(true);

    const btn = document.createElement('button');
    const btnIcon = document.createElement('span');
    btn.appendChild(btnIcon);
    expect(isSpaceInteractiveElement(btnIcon)).toBe(true);
    expect(isSpaceInteractiveElement(document.createElement('div'))).toBe(false);
    expect(isSpaceInteractiveElement(null)).toBe(false);
  });

  it('resolves shortcuts across macOS and Windows/Linux while ignoring invalid modifiers or focus', () => {
    // Plain playback & seek
    expect(resolveShortcutAction(makeEvent({ key: ' ', code: 'Space' }), false)).toEqual({ type: 'toggle-play' });
    expect(resolveShortcutAction(makeEvent({ key: 'Spacebar', code: 'Space' }), false)).toEqual({ type: 'toggle-play' });
    expect(resolveShortcutAction(makeEvent({ key: ' ', repeat: true }), false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowLeft' }), false)).toEqual({ type: 'seek', delta: -SEEK_STEP_SECONDS });
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowRight' }), false)).toEqual({ type: 'seek', delta: SEEK_STEP_SECONDS });
    expect(resolveShortcutAction(makeEvent({ key: 'a' }), false)).toBeNull();

    // Windows/Linux Ctrl shortcuts; Meta rejected
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowLeft', ctrlKey: true }), false)).toEqual({ type: 'prev' });
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowRight', ctrlKey: true }), false)).toEqual({ type: 'next' });
    expect(resolveShortcutAction(makeEvent({ key: 'f', ctrlKey: true }), false)).toEqual({ type: 'focus-search' });
    expect(resolveShortcutAction(makeEvent({ key: 'K', ctrlKey: true }), false)).toEqual({ type: 'focus-search' });
    expect(resolveShortcutAction(makeEvent({ key: 'l', ctrlKey: true }), false)).toEqual({ type: 'toggle-like' });
    expect(resolveShortcutAction(makeEvent({ key: 'x', ctrlKey: true }), false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: 'f', metaKey: true }), false)).toBeNull();

    // macOS Cmd shortcuts; Ctrl rejected
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowLeft', metaKey: true }), true)).toEqual({ type: 'prev' });
    expect(resolveShortcutAction(makeEvent({ key: 'f', metaKey: true }), true)).toEqual({ type: 'focus-search' });
    expect(resolveShortcutAction(makeEvent({ key: 'f', ctrlKey: true }), true)).toBeNull();

    // Alt / Shift / defaultPrevented / isComposing / editable / button Space ignored
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowLeft', altKey: true }), false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: 'ArrowLeft', shiftKey: true }), false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: ' ', isComposing: true }), false)).toBeNull();
    const prevented = makeEvent({ key: ' ' });
    prevented.preventDefault();
    expect(resolveShortcutAction(prevented, false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: ' ', target: document.createElement('input') }), false)).toBeNull();
    expect(resolveShortcutAction(makeEvent({ key: ' ', target: document.createElement('button') }), false)).toBeNull();
  });

  it('executes playback, seek, track switch, search focus and like/unlike actions via document keydown', () => {
    const onViewChange = vi.fn();
    const focusSearchListener = vi.fn();
    window.addEventListener(FOCUS_SEARCH_EVENT, focusSearchListener);

    const view = render(<DesktopShortcuts onViewChange={onViewChange} />);

    // Unrecognized key ignored
    fireEvent.keyDown(document, { key: 'z' });
    expect(mocks.togglePlay).not.toHaveBeenCalled();

    // Space -> togglePlay
    fireEvent.keyDown(document, { key: ' ', code: 'Space' });
    expect(mocks.togglePlay).toHaveBeenCalledTimes(1);

    // ArrowRight / ArrowLeft -> seek using playback clock and clamping
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(mocks.seek).toHaveBeenLastCalledWith(37);
    mocks.clockTime = undefined;
    mocks.currentTime = 2;
    view.rerender(<DesktopShortcuts onViewChange={onViewChange} />);
    fireEvent.keyDown(document, { key: 'ArrowLeft' });
    expect(mocks.seek).toHaveBeenLastCalledWith(0);

    // Zero duration skips seek
    mocks.duration = 0;
    view.rerender(<DesktopShortcuts onViewChange={onViewChange} />);
    mocks.seek.mockClear();
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(mocks.seek).not.toHaveBeenCalled();

    // Ctrl+ArrowLeft / ArrowRight -> prev / next
    fireEvent.keyDown(document, { key: 'ArrowLeft', ctrlKey: true });
    expect(mocks.playPrev).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'ArrowRight', ctrlKey: true });
    expect(mocks.playNext).toHaveBeenCalledWith(true);

    // Ctrl+F with no search input falls back to view change
    fireEvent.keyDown(document, { key: 'f', ctrlKey: true });
    expect(focusSearchListener).toHaveBeenCalledTimes(1);
    expect(onViewChange).toHaveBeenCalledWith('search');

    // Ctrl+K focuses and selects existing search input
    const searchInput = document.createElement('input');
    searchInput.className = 'search-input-xl';
    const selectSpy = vi.spyOn(searchInput, 'select');
    document.body.appendChild(searchInput);
    onViewChange.mockClear();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(document.activeElement).toBe(searchInput);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(onViewChange).not.toHaveBeenCalled();
    searchInput.blur();

    // Ctrl+L toggles favorite with undo toast
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.toggleFavorite).toHaveBeenCalledWith(song);
    expect(mocks.showToast).toHaveBeenCalledWith('已收藏歌曲', 'success', expect.objectContaining({ label: '撤销' }));
    const undo = mocks.showToast.mock.calls[0][2].onClick as () => void;
    undo();
    expect(mocks.toggleFavorite).toHaveBeenCalledTimes(2);

    // Unlike branch
    mocks.isFavorite.mockReturnValue(true);
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.showToast).toHaveBeenLastCalledWith('已取消收藏', 'success', expect.any(Object));

    // Toggle favorite rejected -> no toast
    mocks.showToast.mockClear();
    mocks.toggleFavorite.mockReturnValue(false);
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.showToast).not.toHaveBeenCalled();

    // No current song -> no-op
    mocks.currentSong = null;
    view.rerender(<DesktopShortcuts onViewChange={onViewChange} />);
    mocks.toggleFavorite.mockClear();
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.toggleFavorite).not.toHaveBeenCalled();

    window.removeEventListener(FOCUS_SEARCH_EVENT, focusSearchListener);
  });

  it('blocks global shortcuts while a modal dialog is open, while still allowing them in full-screen player', () => {
    const onViewChange = vi.fn();
    render(<DesktopShortcuts onViewChange={onViewChange} />);

    // 全屏播放器本身允许播放与收藏快捷键
    const fullPlayer = document.createElement('section');
    fullPlayer.className = 'full-player-panel';
    fullPlayer.setAttribute('role', 'dialog');
    fullPlayer.setAttribute('aria-modal', 'true');
    document.body.appendChild(fullPlayer);

    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.toggleFavorite).toHaveBeenCalledTimes(1);

    // 打开确认框后，焦点落在按钮而非输入框时，快捷键也不得修改收藏或触发播放/搜索
    const confirmDialog = document.createElement('form');
    confirmDialog.className = 'desktop-dialog-card';
    confirmDialog.setAttribute('role', 'dialog');
    confirmDialog.setAttribute('aria-modal', 'true');
    const cancelButton = document.createElement('button');
    confirmDialog.appendChild(cancelButton);
    document.body.appendChild(confirmDialog);
    cancelButton.focus();

    mocks.toggleFavorite.mockClear();
    fireEvent.keyDown(cancelButton, { key: 'l', ctrlKey: true });
    fireEvent.keyDown(cancelButton, { key: 'ArrowRight' });
    fireEvent.keyDown(cancelButton, { key: 'k', ctrlKey: true });
    expect(mocks.toggleFavorite).not.toHaveBeenCalled();
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(onViewChange).not.toHaveBeenCalled();
    confirmDialog.remove();

    // 打开原生 <dialog open>（如“查看解读”听歌画像弹窗）时同样不得触发全局快捷键
    const portraitDialog = document.createElement('dialog');
    portraitDialog.className = 'listening-portrait-dialog';
    portraitDialog.setAttribute('open', '');
    document.body.appendChild(portraitDialog);

    fireEvent.keyDown(portraitDialog, { key: 'l', ctrlKey: true });
    expect(mocks.toggleFavorite).not.toHaveBeenCalled();

    // 关闭弹窗后快捷键恢复生效
    portraitDialog.removeAttribute('open');
    fireEvent.keyDown(document, { key: 'l', ctrlKey: true });
    expect(mocks.toggleFavorite).toHaveBeenCalledTimes(1);
  });
});
