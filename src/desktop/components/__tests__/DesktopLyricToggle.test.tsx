import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../core/__tests__/deferred';
import { ThemeProvider } from '../../../core/contexts/ThemeContext';
import { THEME_STORAGE_KEYS } from '../../../core/utils/theme';
import { DesktopLyricToggle } from '../DesktopTransportWidgets';

const native = vi.hoisted(() => ({
  invoke: vi.fn(() => Promise.resolve()),
  toast: vi.fn(),
}));

vi.mock('../../../core/ipc', async (original) => ({
  ...await original<typeof import('../../../core/ipc')>(),
  invokeCommand: native.invoke,
  isTauri: () => true,
  emitEventTo: () => Promise.resolve(),
}));
vi.mock('../ToastHost', () => ({ useToast: () => ({ showToast: native.toast }) }));

const toggle = (name: string) => screen.getByRole('button', { name });

describe('桌面歌词按钮与原生窗口确认', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    localStorage.setItem(THEME_STORAGE_KEYS.showDesktopLyric, 'true');
    localStorage.setItem(THEME_STORAGE_KEYS.lockDesktopLyric, 'true');
    render(<ThemeProvider><DesktopLyricToggle /></ThemeProvider>);
    await act(async () => {});
  });

  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('拒绝隐藏时按钮仍显示锁定，只在确认关闭后报成功', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hide = deferred<void>();
    native.invoke.mockReturnValueOnce(hide.promise);
    fireEvent.click(toggle('关闭桌面歌词'));
    await act(async () => {});
    const pending = toggle('取消关闭桌面歌词');
    expect(pending.getAttribute('aria-busy')).toBe('true');
    fireEvent.contextMenu(pending);
    expect(native.toast).not.toHaveBeenCalled();
    await act(async () => hide.reject(new Error('窗口仍然可见')));
    expect(toggle('关闭桌面歌词').textContent).toContain('锁定');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lockDesktopLyric)).toBe('true');
    expect(native.toast.mock.calls).toEqual([['桌面歌词未能关闭：窗口仍然可见', 'error']]);
    fireEvent.click(toggle('关闭桌面歌词'));
    await act(async () => {});
    expect(toggle('打开桌面歌词').getAttribute('aria-busy')).toBe('false');
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lockDesktopLyric)).toBe('false');
    expect(native.toast).toHaveBeenLastCalledWith('桌面歌词已关闭', 'success');
  });

  it('关闭期间点击取消，不报告迟到的关闭成功', async () => {
    const hide = deferred<void>();
    native.invoke.mockReturnValueOnce(hide.promise);
    fireEvent.click(toggle('关闭桌面歌词'));
    await act(async () => {});
    fireEvent.click(toggle('取消关闭桌面歌词'));
    await act(async () => hide.resolve());
    expect(toggle('关闭桌面歌词').textContent).toContain('锁定');
    expect(native.toast).not.toHaveBeenCalled();
  });
});
