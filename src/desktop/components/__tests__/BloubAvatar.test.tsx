import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BloubAvatar from '../BloubAvatar';
import { BotEngine } from '../../../../vendor/bloub/src/bot/engine';
import { EXPRESSIONS } from '../../../../vendor/bloub/src/bot/expressions';
import { SHAPES } from '../../../../vendor/bloub/src/bot/skins';
import { STATES } from '../../../../vendor/bloub/src/bot/states';

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let now = 0;
const step = (time: number) => act(() => {
  now = time;
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach((callback) => callback(time));
});
const body = (container: HTMLElement) => container.querySelector('mask > path')!.getAttribute('d');

beforeEach(() => {
  frames.clear(); nextFrame = 0; now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  document.documentElement.className = '';
  document.documentElement.style.setProperty('--ios-bg', '#f6f6f8');
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = ++nextFrame; frames.set(id, callback); return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Bloub 官方帧的 React 适配', () => {
  it.each(STATES)('完整绘制 $id 状态的身体、装饰和遮罩', ({ id }) => {
    const { container } = render(<BloubAvatar state={id} frozen />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('viewBox')).toBe('-158 -158 316 316');
    expect(body(container)).toMatch(/^M/);
    expect(svg.outerHTML).not.toMatch(/NaN|Infinity|undefined/);
    for (const gradient of svg.querySelectorAll('linearGradient')) {
      expect(svg.querySelectorAll(`[stroke="url(#${gradient.id})"]`)).toHaveLength(2);
      expect(gradient.querySelectorAll('stop').length).toBeGreaterThan(1);
    }
    expect(frames.size).toBe(0);
  });

  it('16 种表情生成各不相同的眼睛，8 种外形生成各不相同的轮廓', () => {
    const eyes = new Set<string>();
    for (const { id } of EXPRESSIONS) {
      const view = render(<BloubAvatar state="idle" expression={id} frozen />);
      eyes.add([...view.container.querySelectorAll('mask path')].slice(1).map((path) => path.outerHTML).join(''));
      view.unmount();
    }
    expect(eyes.size).toBe(16);
    const bodies = new Set<string | null>();
    for (const { id } of SHAPES) {
      const view = render(<BloubAvatar state="idle" shape={id} frozen />);
      bodies.add(body(view.container)); view.unmount();
    }
    expect(bodies.size).toBe(8);
  });

  it('状态、表情和外形变化复用引擎，暂停与恢复时正确释放帧循环', () => {
    const sample = vi.spyOn(BotEngine.prototype, 'sample');
    const view = render(<BloubAvatar state="idle" frozen={false} />);
    step(10); step(26);
    const engine = sample.mock.contexts[0];
    view.rerender(<BloubAvatar state="notify" expression="excite" shape="nuage" frozen />);
    expect(sample.mock.contexts.every((value) => value === engine)).toBe(true);
    expect(frames.size).toBe(0);
    expect(view.container.querySelector('mask circle')).not.toBeNull();
    view.rerender(<BloubAvatar state="swirl" frozen={false} />);
    step(30); step(1000);
    const times = sample.mock.calls.map(([time]) => time);
    const [previous, current] = times.slice(-2);
    expect(current - previous).toBeCloseTo(0.064);
    expect(frames.size).toBe(1);
    view.unmount();
    expect(frames.size).toBe(0);
  });

  it('播放时眼睛能朝左、右和下方看，忽略触摸并在指针离开时释放注视', () => {
    const look = vi.spyOn(BotEngine.prototype, 'setLook');
    const view = render(<BloubAvatar state="orbit" frozen={false} />);
    const svg = view.container.querySelector('svg')!;
    step(10); // 零尺寸窗口不会向引擎写入无效坐标。
    expect(look).not.toHaveBeenCalled();
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ x: 20, y: 20, left: 20, top: 20,
      width: 112, height: 112, right: 132, bottom: 132, toJSON: () => ({}) });
    fireEvent.pointerMove(window, { pointerType: 'touch', clientX: 200, clientY: 100 });
    step(26);
    expect(look).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { pointerType: 'mouse', clientX: 200, clientY: 76 });
    step(42);
    expect(look.mock.lastCall?.[0]?.yaw).toBeGreaterThan(0);
    fireEvent.pointerMove(window, { pointerType: 'mouse', clientX: 1, clientY: 220 });
    step(58);
    expect(look.mock.lastCall?.[0]?.yaw).toBeLessThan(0);
    expect(look.mock.lastCall?.[0]?.pitch).toBeLessThan(0);
    view.rerender(<BloubAvatar state="thinking" frozen={false} />); step(74);
    expect(look.mock.lastCall?.[0]).toBeNull();
    view.rerender(<BloubAvatar state="orbit" frozen={false} />); step(90);
    fireEvent.pointerLeave(document); step(106);
    expect(look.mock.lastCall?.[0]).toBeNull();
    view.rerender(<BloubAvatar state="idle" frozen={false} followPointer={false} />);
    look.mockClear(); step(122);
    expect(look).not.toHaveBeenCalled();
  });

  it('只在可读取的低频起音上产生节拍动作，暂停后衰减', () => {
    let level = -Infinity;
    const read = vi.fn((spectrum: Float32Array) => spectrum.fill(level));
    const context = { state: 'running', sampleRate: 48_000 };
    const analyser = { context, fftSize: 2048, frequencyBinCount: 1024, getFloatFrequencyData: read } as unknown as AnalyserNode;
    const view = render(<BloubAvatar state="orbit" frozen={false} rhythmAnalyser={analyser} />);
    const transform = () => view.container.querySelector('.bloub-motion')?.getAttribute('transform');
    step(16); step(32);
    expect(transform()).toBeNull();
    level = -27;
    step(48);
    expect(transform()).toContain('scale(1.12)');
    for (let time = 64; time <= 800; time += 16) step(time);
    expect(transform()).toBeNull();
    level = -Infinity;
    for (let time = 816; time <= 1152; time += 16) step(time);
    level = -26;
    step(1168);
    expect(transform()).not.toBeNull();
    view.rerender(<BloubAvatar state="idle" frozen={false} />);
    read.mockClear();
    for (let time = 1184; time <= 1904; time += 16) step(time);
    expect(transform()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    context.state = 'suspended';
    view.rerender(<BloubAvatar state="orbit" frozen={false} rhythmAnalyser={analyser} />);
    step(1920);
    expect(read).not.toHaveBeenCalled();
  });

  it('深浅主题同步官方配色，多个实例的 SVG 标识互不冲突', async () => {
    const view = render(<><BloubAvatar state="orbit" frozen /><BloubAvatar state="orbit" frozen /></>);
    const ids = [...view.container.querySelectorAll('[id]')].map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);
    await act(async () => { document.documentElement.classList.add('dark-theme'); });
    expect([...view.container.querySelectorAll('rect')].every((rect) => rect.getAttribute('fill') === '#f1efe9')).toBe(true);
    await act(async () => { document.documentElement.style.removeProperty('--ios-bg'); });
    expect(view.container.innerHTML).toContain('#f6f6f8');
  });

  it('高刷新率屏幕保持最多 60Hz，静止鼠标不会逐帧测量布局', () => {
    const sample = vi.spyOn(BotEngine.prototype, 'sample');
    const view = render(<BloubAvatar state="idle" frozen={false} />);
    const bounds = vi.spyOn(view.container.querySelector('svg')!, 'getBoundingClientRect').mockReturnValue({
      left: 20, top: 20, width: 112, height: 112, right: 132, bottom: 132, x: 20, y: 20, toJSON: () => ({}),
    });
    sample.mockClear();
    for (let time = 8; time <= 1000; time += 8) step(time);
    expect(sample.mock.calls.length).toBeLessThanOrEqual(63);
    expect(bounds).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { pointerType: 'mouse', clientX: 400, clientY: 200 });
    step(1024); expect(bounds).toHaveBeenCalledOnce();
    fireEvent.resize(window); step(1040); expect(bounds).toHaveBeenCalledTimes(2);
    view.unmount(); expect(frames.size).toBe(0);
  });

  it('空闲降至30Hz，鼠标交互和状态形变恢复60Hz并按真实时间前进', () => {
    const sample = vi.spyOn(BotEngine.prototype, 'sample');
    const view = render(<BloubAvatar state="idle" frozen={false} />);
    for (let time = 8; time <= 2000; time += 8) step(time);
    sample.mockClear();
    for (let time = 2008; time <= 3000; time += 8) step(time);
    expect(sample.mock.calls.length).toBeGreaterThanOrEqual(25);
    expect(sample.mock.calls.length).toBeLessThanOrEqual(32);
    const before = sample.mock.calls[0][0], after = sample.mock.calls[sample.mock.calls.length - 1][0];
    expect(after - before).toBeGreaterThan(0.9);
    fireEvent.pointerMove(window, { pointerType: 'mouse', clientX: 400, clientY: 200 });
    sample.mockClear();
    for (let time = 3008; time <= 3240; time += 8) step(time);
    expect(sample.mock.calls.length).toBeGreaterThanOrEqual(13);
    fireEvent.pointerLeave(document);
    for (let time = 3508; time <= 5000; time += 8) step(time);
    view.rerender(<BloubAvatar state="orbit" frozen={false} />);
    sample.mockClear();
    for (let time = 5008; time <= 5500; time += 8) step(time);
    expect(sample.mock.calls.length).toBeGreaterThanOrEqual(28);
    view.unmount(); expect(frames.size).toBe(0);
  });
});
