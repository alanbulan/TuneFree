// @vitest-environment happy-dom
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_THEME_PREFERENCES,
  LYRIC_FONT_OPTIONS,
  hexToRgbStr,
  resolveThemeTokens,
  THEME_STORAGE_KEYS,
} from '../../utils/theme';
import { ThemeProvider, useTheme } from '../ThemeContext';
import { deferred } from '../../__tests__/deferred';

const ipc = vi.hoisted(() => ({
  native: false,
  emitEventTo: vi.fn(() => Promise.resolve()),
  invokeCommand: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../ipc', async (original) => ({
  ...await original<typeof import('../../ipc')>(),
  isTauri: () => ipc.native,
  emitEventTo: ipc.emitEventTo,
  invokeCommand: ipc.invokeCommand,
}));

interface FakeMediaQuery {
  matches: boolean;
  listeners: Set<() => void>;
}

const darkMedia: FakeMediaQuery = { matches: false, listeners: new Set() };

const installMatchMedia = () => {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    media: query,
    get matches() {
      return query.includes('dark') ? darkMedia.matches : false;
    },
    addEventListener: (_event: string, listener: () => void) => {
      if (query.includes('dark')) darkMedia.listeners.add(listener);
    },
    removeEventListener: (_event: string, listener: () => void) => {
      darkMedia.listeners.delete(listener);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
    onchange: null,
  })));
};

const flipSystemTheme = (matches: boolean) => {
  darkMedia.matches = matches;
  act(() => {
    darkMedia.listeners.forEach((listener) => listener());
  });
};

let api: ReturnType<typeof useTheme> | null = null;

const Probe = () => {
  const value = useTheme();
  useLayoutEffect(() => { api = value; }, [value]);
  return null;
};

const readVar = (name: string) => document.documentElement.style.getPropertyValue(name);

const mount = () => render(<ThemeProvider><Probe /></ThemeProvider>);

describe('ThemeContext 主题下发', () => {
  beforeEach(() => {
    ipc.native = false;
    ipc.invokeCommand.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    darkMedia.matches = false;
    darkMedia.listeners.clear();
    api = null;
    document.documentElement.className = '';
    document.documentElement.removeAttribute('style');
    installMatchMedia();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, 'startViewTransition');
  });

  it('原生窗口命令失败后后续显隐和锁定仍能同步', async () => {
    ipc.native = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    ipc.invokeCommand.mockRejectedValueOnce(new Error('显隐失败')).mockRejectedValueOnce(new Error('锁定失败'));
    mount(); await act(async () => {});
    expect(error).toHaveBeenCalledWith('Tauri window management failed:', expect.any(Error));
    expect(error).toHaveBeenCalledWith('Tauri lyric lock management failed:', expect.any(Error));
    expect(api?.showDesktopLyric).toBe(false);
    act(() => { api?.setShowDesktopLyric(true); api?.setLockDesktopLyric(true); });
    await act(async () => {});
    expect(ipc.invokeCommand).toHaveBeenCalledWith('show_desktop_lyric_window', { lock: true });
    expect(ipc.invokeCommand).toHaveBeenCalledWith('set_desktop_lyric_lock', { lock: true });
  });

  it('打开歌词失败后恢复关闭状态，显示原因且允许重新打开', async () => {
    ipc.native = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mount(); await act(async () => {});
    ipc.invokeCommand.mockRejectedValueOnce({ code: 'TIMEOUT', message: '桌面歌词页面初始化超时' });
    act(() => api?.setShowDesktopLyric(true));
    await act(async () => {});
    expect(api?.showDesktopLyric).toBe(false);
    expect(api?.desktopLyricError).toBe('桌面歌词未能打开：桌面歌词页面初始化超时');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.showDesktopLyric)).toBe('false');
    expect(ipc.invokeCommand).toHaveBeenLastCalledWith('hide_desktop_lyric_window');

    act(() => api?.setShowDesktopLyric(true));
    await act(async () => {});
    expect(api?.showDesktopLyric).toBe(true);
    expect(api?.desktopLyricError).toBe('');
  });

  it('关闭重开后忽略上一次打开命令的失败', async () => {
    ipc.native = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mount(); await act(async () => {});
    const pending = deferred<void>();
    ipc.invokeCommand.mockReturnValueOnce(pending.promise);
    act(() => api?.setShowDesktopLyric(true));
    await act(async () => {});
    act(() => api?.setShowDesktopLyric(false));
    act(() => api?.setShowDesktopLyric(true));
    await act(async () => pending.reject(new Error('上一次打开失败')));
    expect(api?.showDesktopLyric).toBe(true);
    expect(api?.desktopLyricError).toBe('');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.showDesktopLyric)).toBe('true');
  });

  it('隐藏尚未确认或被拒绝时，保留窗口状态和存储，重试成功才关闭', async () => {
    ipc.native = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.setItem(THEME_STORAGE_KEYS.showDesktopLyric, 'true');
    mount(); await act(async () => {});
    const hide = deferred<void>();
    ipc.invokeCommand.mockReturnValueOnce(hide.promise);
    act(() => api?.setShowDesktopLyric(false));
    await act(async () => {});
    expect(api?.showDesktopLyric).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.showDesktopLyric)).toBe('true');
    await act(async () => hide.reject(new Error('窗口仍然可见')));
    expect(api?.showDesktopLyric).toBe(true);
    expect(api?.desktopLyricError).toBe('桌面歌词未能关闭：窗口仍然可见');
    expect(ipc.invokeCommand).toHaveBeenLastCalledWith('hide_desktop_lyric_window');
    act(() => api?.setShowDesktopLyric(false));
    await act(async () => {});
    expect(api?.showDesktopLyric).toBe(false);
    expect(api?.desktopLyricError).toBe('');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.showDesktopLyric)).toBe('false');
  });

  it('关闭途中重开，迟到的隐藏失败不回写错误或触发额外命令', async () => {
    ipc.native = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    localStorage.setItem(THEME_STORAGE_KEYS.showDesktopLyric, 'true');
    mount(); await act(async () => {});
    const hide = deferred<void>();
    ipc.invokeCommand.mockClear().mockReturnValueOnce(hide.promise);
    act(() => api?.setShowDesktopLyric(false));
    await act(async () => {});
    act(() => api?.setShowDesktopLyric(true));
    await act(async () => hide.reject(new Error('过期命令')));
    expect(api?.showDesktopLyric).toBe(true);
    expect(api?.desktopLyricError).toBe('');
    expect(ipc.invokeCommand.mock.calls).toEqual([
      ['hide_desktop_lyric_window'], ['show_desktop_lyric_window', { lock: false }],
    ]);
  });

  it('偏好写入失败不推翻原生窗口确认的结果', async () => {
    ipc.native = true;
    mount(); await act(async () => {});
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('localStorage', { setItem: () => { throw new Error('quota'); } });
    act(() => api?.setShowDesktopLyric(true));
    await act(async () => {});
    expect(api?.showDesktopLyric).toBe(true);
    expect(api?.desktopLyricError).toBe('');
    expect(warning).toHaveBeenCalledWith('保存桌面歌词开关失败:', expect.any(Error));
  });

  it('system 模式下 OS 主题切换会实时改写 CSS 变量并写入首帧快照', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
    localStorage.setItem(THEME_STORAGE_KEYS.mode, 'system');
    localStorage.setItem(THEME_STORAGE_KEYS.color, '#007aff');
    mount();

    const lightTokens = resolveThemeTokens('system', '#007aff', false);
    expect(document.documentElement.classList.contains('light-theme')).toBe(true);
    expect(readVar('--accent')).toBe('#007aff');
    expect(readVar('--accent-rgb')).toBe(hexToRgbStr('#007aff'));
    expect(readVar('--accent-text')).toBe(lightTokens.accentText);
    expect(readVar('--on-accent')).toBe(lightTokens.onAccent);
    expect(meta.getAttribute('content')).toBe('#f6f6f8');

    flipSystemTheme(true);

    const darkTokens = resolveThemeTokens('system', '#007aff', true);
    expect(document.documentElement.classList.contains('dark-theme')).toBe(true);
    expect(document.documentElement.classList.contains('light-theme')).toBe(false);
    expect(readVar('--accent')).toBe('#007aff');
    expect(readVar('--accent-text')).toBe(darkTokens.accentText);
    expect(readVar('--on-accent')).toBe(darkTokens.onAccent);
    expect(meta.getAttribute('content')).toBe('#09090b');

    const snapshot = JSON.parse(localStorage.getItem(THEME_STORAGE_KEYS.snapshot) ?? '{}');
    expect(snapshot.mode).toBe('system');
    expect(snapshot.dark['--accent-text']).toBe(darkTokens.accentText);

    flipSystemTheme(false);
    expect(readVar('--accent-text')).toBe(lightTokens.accentText);
    expect(document.documentElement.classList.contains('light-theme')).toBe(true);
    meta.remove();
  });

  it('切换桌面歌词描边会持久化并同步通知歌词窗口', async () => {
    ipc.native = true;
    mount();
    await act(async () => {});
    ipc.emitEventTo.mockClear();

    act(() => api?.setDesktopLyricStroke(true));
    expect(api?.desktopLyricStroke).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.desktopLyricStroke)).toBe('true');
    expect(ipc.emitEventTo).toHaveBeenCalledWith('desktop-lyric', 'theme-changed', expect.any(Object));

    act(() => api?.setDesktopLyricStroke(false));
    expect(api?.desktopLyricStroke).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.desktopLyricStroke)).toBe('false');
  });

  it('固定模式不跟随 OS 变化', () => {
    localStorage.setItem(THEME_STORAGE_KEYS.mode, 'light');
    mount();
    expect(darkMedia.listeners.size).toBe(0);

    flipSystemTheme(true);
    expect(document.documentElement.classList.contains('light-theme')).toBe(true);
  });

  it('首帧不触发 View Transition，之后的主题切换才用', () => {
    const startViewTransition = vi.fn((callback: () => void) => {
      callback();
      return { finished: Promise.resolve() };
    });
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true, writable: true, value: startViewTransition,
    });
    localStorage.setItem(THEME_STORAGE_KEYS.mode, 'dark');
    mount();

    expect(document.documentElement.classList.contains('dark-theme')).toBe(true);
    expect(startViewTransition).not.toHaveBeenCalled();

    act(() => api?.setThemeMode('light'));
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(document.documentElement.classList.contains('light-theme')).toBe(true);
  });

  it('歌词字体白名单拒绝任意值并落回默认', () => {
    mount();

    act(() => api?.setLyricFont('evil; } html { display:none } /*'));
    expect(api?.lyricFont).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(readVar('--lyric-font-family')).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lyricFont))
      .toBe(DEFAULT_THEME_PREFERENCES.lyricFont);

    const allowed = LYRIC_FONT_OPTIONS[2].value;
    act(() => api?.setLyricFont(allowed));
    expect(readVar('--lyric-font-family')).toBe(allowed);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lyricFont)).toBe(allowed);
  });

  it('主题色与歌词字号写入前先归一化', () => {
    mount();

    act(() => api?.setThemeColor('随便写的'));
    expect(api?.themeColor).toBe(DEFAULT_THEME_PREFERENCES.themeColor);

    act(() => api?.setThemeColor('#ABC'));
    expect(readVar('--accent')).toBe('#aabbcc');

    act(() => api?.setLyricSize(999));
    expect(readVar('--lyric-font-size')).toBe('64px');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lyricSize)).toBe('64');
  });
});
