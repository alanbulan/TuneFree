// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectedProgressSlider from '../ConnectedProgressSlider';

interface ProgressSnapshot {
  currentTime: number;
  duration: number;
  lyricOffsetSeconds: number;
}

const store = vi.hoisted(() => {
  let snapshot: ProgressSnapshot = { currentTime: 0, duration: 240, lyricOffsetSeconds: 0 };
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    set: (next: ProgressSnapshot) => {
      snapshot = next;
      listeners.forEach((listener) => listener());
    },
    reset: () => {
      snapshot = { currentTime: 0, duration: 240, lyricOffsetSeconds: 0 };
    },
  };
});

it('拖动先预览，松开才提交，取消和失焦恢复真实进度', () => {
  seek.mockClear(); store.reset(); render(<ConnectedProgressSlider />);
  fireEvent.pointerDown(slider(), { pointerId: 1 }); fireEvent.input(slider(), { target: { value: '42' } });
  expect(slider().value).toBe('42'); expect(seek).not.toHaveBeenCalled(); fireEvent.pointerUp(slider(), { pointerId: 1 }); expect(seek).toHaveBeenCalledWith(42);
  fireEvent.input(slider(), { target: { value: '70' } }); fireEvent.pointerCancel(slider()); expect(slider().value).toBe('0');
  fireEvent.input(slider(), { target: { value: '80' } }); fireEvent.blur(slider()); expect(slider().value).toBe('0');
});

const seek = vi.hoisted(() => vi.fn());

// 用外部 store 模拟"高频进度订阅"：只有真正调用该 hook 的组件才会被唤醒。
vi.mock('../../../core/contexts/PlayerContext', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    usePlayerProgress: () => useSyncExternalStore(store.subscribe, store.getSnapshot),
    usePlayerActions: () => ({ seek }),
  };
});

const parentRenders = vi.fn();

const TransportShell = () => {
  parentRenders();
  return (
    <div>
      <span>传输栏</span>
      <ConnectedProgressSlider />
    </div>
  );
};

const slider = () => screen.getByLabelText('播放进度') as HTMLInputElement;

describe('ConnectedProgressSlider 自订阅', () => {
  beforeEach(() => {
    parentRenders.mockClear();
    seek.mockClear();
    store.reset();
  });

  it('进度推进不会重渲染外层传输栏', () => {
    render(<TransportShell />);
    expect(parentRenders).toHaveBeenCalledTimes(1);
    expect(slider().value).toBe('0');

    for (const currentTime of [1, 2, 3, 4, 5]) {
      act(() => store.set({ currentTime, duration: 240, lyricOffsetSeconds: 0 }));
    }

    expect(parentRenders).toHaveBeenCalledTimes(1);
    expect(slider().value).toBe('5');
    expect(screen.getByText('0:05')).toBeTruthy();
  });

  it('时长变化同步到滑块上限与进度变量，边缘形态正确渲染悬浮时间胶囊', () => {
    const view = render(<TransportShell />);
    act(() => store.set({ currentTime: 30, duration: 90, lyricOffsetSeconds: 0 }));

    expect(slider().max).toBe('90');
    expect(slider().closest('.progress-row')?.getAttribute('style')).toContain(`${(30 / 90) * 100}%`);
    expect(screen.getByText('1:30')).toBeTruthy();
    expect(parentRenders).toHaveBeenCalledTimes(1);
    act(() => store.set({ currentTime: 0, duration: 0, lyricOffsetSeconds: 0 }));
    expect(slider().disabled).toBe(true);
    expect(slider().closest('.progress-row')?.classList.contains('is-disabled')).toBe(true);
    view.unmount();

    store.set({ currentTime: 48, duration: 180, lyricOffsetSeconds: 0 });
    render(<ConnectedProgressSlider variant="edge" />);
    const edgeRow = slider().closest('.progress-row')!;
    expect(edgeRow.classList.contains('is-edge')).toBe(true);
    expect(edgeRow.querySelector('.progress-edge-time')?.textContent).toBe('0:48/3:00');
    const trackWrap = edgeRow.querySelector('.progress-track-wrap') as HTMLDivElement;
    vi.spyOn(trackWrap, 'getBoundingClientRect').mockReturnValue({
      left: 0, right: 200, width: 200, top: 0, bottom: 14, height: 14, x: 0, y: 0, toJSON: () => ({}),
    });
    fireEvent.pointerMove(slider(), { clientX: 100 });
    fireEvent.pointerDown(slider(), { pointerId: 9, button: 2, clientX: 50 });
    fireEvent.pointerUp(slider(), { pointerId: 9, button: 2, clientX: 50 });
    expect(seek).not.toHaveBeenCalled();
    fireEvent.pointerDown(slider(), { pointerId: 2, button: 0, clientX: 50 });
    expect(slider().value).toBe('45');
    fireEvent.pointerMove(slider(), { pointerId: 2, clientX: 150 });
    expect(slider().value).toBe('135');
    fireEvent.pointerUp(slider(), { pointerId: 2, clientX: 150 });
    expect(seek).toHaveBeenLastCalledWith(135);
  });

  it('拖动提交后调用 context 的 seek', () => {
    render(<TransportShell />);
    const input = slider();

    fireEvent.change(input, { target: { value: '120' } });
    fireEvent.keyUp(input, { key: 'End' });

    expect(seek).toHaveBeenCalledWith(120);
    expect(parentRenders).toHaveBeenCalledTimes(1);
  });
});
