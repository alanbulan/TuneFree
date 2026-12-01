import { memo, useEffect, useId, useRef, useState } from 'react';
import { BotEngine, type BotFrame } from '../../../vendor/bloub/src/bot/engine';
import { NOTIF_BLUE } from '../../../vendor/bloub/src/bot/decor';
import { DEFAULT_EXPRESSION, EXPRESSION_BY_ID, type ExpressionId } from '../../../vendor/bloub/src/bot/expressions';
import { DEMI_VIEWBOX as VB, RAYON as R } from '../../../vendor/bloub/src/bot/repere';
import { COLOR_BY_ID, DEFAULT_SHAPE, SHAPE_BY_ID, mixHex, type ShapeId } from '../../../vendor/bloub/src/bot/skins';
import { POSES, STATE_BY_ID, type StateId } from '../../../vendor/bloub/src/bot/states';
import { createBloubBeatReader } from './bloubRhythm';

interface BloubAvatarProps {
  state: StateId;
  frozen: boolean;
  expression?: ExpressionId;
  shape?: ShapeId;
  followPointer?: boolean;
  rhythmAnalyser?: AnalyserNode | null;
}

const createEngine = (state: StateId, expression: ExpressionId, shape: ShapeId) => new BotEngine(
  R, state, SHAPE_BY_ID.get(shape)?.radii ?? null,
  EXPRESSION_BY_ID.get(expression) ?? null,
);
const IDLE_FRAME_INTERVAL_MS = 1000 / 30;
const INTERACTIVE_FRAME_INTERVAL_MS = 1000 / 60;

function useBloubFrame({ state, frozen, expression, shape, followPointer, rhythmAnalyser }: Required<BloubAvatarProps>) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [engine] = useState(() => createEngine(state, expression, shape));
  const clockRef = useRef(0);
  const transitionUntilRef = useRef(0);
  const beatReader = useRef<ReturnType<typeof createBloubBeatReader> | null>(null);
  const [display, setDisplay] = useState(() => ({ frame: engine.sample(frozen ? POSES[state] : 0), pulse: 0 }));

  useEffect(() => {
    beatReader.current = !frozen && rhythmAnalyser ? createBloubBeatReader(rhythmAnalyser) : null;
  }, [frozen, rhythmAnalyser]);

  useEffect(() => {
    engine.setState(state, clockRef.current);
    engine.setExpression(EXPRESSION_BY_ID.get(expression) ?? null, clockRef.current);
    engine.setShape(SHAPE_BY_ID.get(shape)?.radii ?? null, clockRef.current);
    transitionUntilRef.current = clockRef.current + Math.max(STATE_BY_ID.get(state)!.morph, BotEngine.SHAPE_MORPH);
    // 在当前状态进入完成后取一个静止帧；恢复时从这一帧继续，避免回跳。
    if (frozen) clockRef.current += Math.max(POSES[state], STATE_BY_ID.get(state)!.morph);
    setDisplay({ frame: engine.sample(clockRef.current), pulse: 0 });
  }, [engine, state, frozen, expression, shape]);

  useEffect(() => {
    if (frozen) return;
    const loop = { raf: 0, last: 0, interactiveUntil: 0, pulse: 0 };
    const gaze = { pointer: null as { x: number; y: number } | null, aiming: false, dirty: true };
    const invalidateBox = () => { gaze.dirty = true; };
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') {
        gaze.pointer = { x: event.clientX, y: event.clientY };
        loop.interactiveUntil = performance.now() + BotEngine.LOOK_MORPH * 1000;
        invalidateBox();
      }
    };
    const onPointerLeave = () => {
      gaze.pointer = null;
      loop.interactiveUntil = performance.now() + BotEngine.LOOK_MORPH * 1000;
    };
    const aim = () => {
      const clock = clockRef.current;
      const { pointer } = gaze;
      if (!pointer || (engine.state !== 'orbit' && !STATE_BY_ID.get(engine.state)?.baseFace)) {
        if (gaze.aiming) engine.setLook(null, clock);
        gaze.aiming = false;
        return;
      }
      if (gaze.aiming && !gaze.dirty) return;
      const box = svgRef.current?.getBoundingClientRect();
      if (!box || box.width === 0 || box.height === 0) return;
      const dx = pointer.x - box.left - box.width / 2;
      const dy = pointer.y - box.top - box.height / 2;
      const distance = Math.max(box.width, Math.min(window.innerWidth, window.innerHeight) * 0.24, Math.hypot(dx, dy));
      engine.setLook({ yaw: 35 * dx / distance, pitch: -29 * dy / distance, mix: 1, spin: 0, wander: 0 }, clock);
      gaze.aiming = true;
      gaze.dirty = false;
    };
    const tick = (ms: number) => {
      const morphing = clockRef.current < transitionUntilRef.current;
      const responsive = morphing || ms < loop.interactiveUntil || beatReader.current || loop.pulse > 0;
      const interval = responsive ? INTERACTIVE_FRAME_INTERVAL_MS : IDLE_FRAME_INTERVAL_MS;
      if (loop.last && ms - loop.last < interval - 1) {
        loop.raf = window.requestAnimationFrame(tick);
        return;
      }
      // 沿用官方 64ms 上限，恢复窗口时不跳过一大段动画。
      const elapsed = loop.last ? Math.min((ms - loop.last) / 1000, 0.064) : 0;
      clockRef.current += elapsed;
      loop.last = ms;
      if (followPointer) aim();
      const beat = beatReader.current?.(clockRef.current, elapsed) ?? 0;
      loop.pulse = Math.max(beat, loop.pulse > 0.015 ? loop.pulse * Math.exp(-elapsed / 0.14) : 0);
      setDisplay({ frame: engine.sample(clockRef.current), pulse: loop.pulse });
      loop.raf = window.requestAnimationFrame(tick);
    };
    if (followPointer) {
      window.addEventListener('pointermove', onPointerMove, { passive: true, capture: true });
      document.addEventListener('pointerleave', onPointerLeave);
      window.addEventListener('blur', onPointerLeave);
      window.addEventListener('resize', invalidateBox);
      window.addEventListener('scroll', invalidateBox, true);
    }
    const observer = followPointer && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(invalidateBox) : null;
    if (svgRef.current) observer?.observe(svgRef.current);
    loop.raf = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(loop.raf);
      window.removeEventListener('pointermove', onPointerMove, true);
      document.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('blur', onPointerLeave);
      window.removeEventListener('resize', invalidateBox);
      window.removeEventListener('scroll', invalidateBox, true);
      observer?.disconnect();
      if (gaze.aiming) engine.setLook(null, clockRef.current);
    };
  }, [engine, frozen, followPointer]);

  return { ...display, svgRef };
}

function BotDots({ dots, ink, paper }: { dots: BotFrame['dots']; ink: string; paper: string }) {
  return (
    <g>
      {dots.map((dot, index) => {
        const fill = dot.color ?? (dot.depth === undefined ? ink : mixHex(paper, ink, dot.depth));
        return dot.d ? (
          <path key={index} d={dot.d} fill={fill} opacity={dot.opacity}
            transform={`translate(${dot.x} ${dot.y}) rotate(${dot.rot ?? 0}) scale(${R})`} />
        ) : <circle key={index} cx={dot.x} cy={dot.y} r={dot.r} fill={fill} opacity={dot.opacity} />;
      })}
    </g>
  );
}

/** 官方 SVG 结构的 React 适配；不是上游发布的 React 组件。 */
function BloubAvatar({ state, frozen, expression = DEFAULT_EXPRESSION, shape = DEFAULT_SHAPE, followPointer = true,
  rhythmAnalyser = null }: BloubAvatarProps) {
  const { frame, pulse, svgRef } = useBloubFrame({ state, frozen, expression, shape, followPointer, rhythmAnalyser });
  const uid = `bloub-${useId().replace(/:/g, '')}`;
  const maskId = `${uid}-mask`;
  const [palette, setPalette] = useState({ ink: '#0a0a0c', paper: '#f6f6f8' });

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => {
      const color = root.classList.contains('dark-theme') ? 'creme' : 'encre';
      const ink = COLOR_BY_ID.get(color)?.hex ?? '#0a0a0c';
      const paper = getComputedStyle(root).getPropertyValue('--ios-bg').trim() || '#f6f6f8';
      setPalette((previous) => previous.ink === ink && previous.paper === paper ? previous : { ink, paper });
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
  }, []);

  return (
    <svg ref={svgRef} className="bloub-avatar" width={112} height={112}
      viewBox={`${-VB} ${-VB} ${VB * 2} ${VB * 2}`} aria-hidden="true">
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x={-VB} y={-VB} width={VB * 2} height={VB * 2}>
          <path d={frame.bodyPath} fill="#fff" />
          {frame.eyes.map((eye, index) => (
            <path key={index} d={eye.d} transform={eye.matrix} opacity={eye.alpha} fill="#000" />
          ))}
          {frame.notch && <circle cx={frame.notch.x} cy={frame.notch.y} r={frame.notch.r} fill="#000" />}
        </mask>
        {frame.arcs.map((arc) => (
          <linearGradient key={arc.id} id={`${uid}-${arc.id}`} gradientUnits="userSpaceOnUse"
            x1={arc.grad.x1} y1={arc.grad.y1} x2={arc.grad.x2} y2={arc.grad.y2}>
            {arc.grad.stops.map((color, index) => (
              <stop key={index} offset={index / (arc.grad.stops.length - 1)} stopColor={color} />
            ))}
          </linearGradient>
        ))}
      </defs>
      <g className="bloub-motion" transform={pulse > 0 ? `translate(0 ${-12 * pulse}) scale(${1 + 0.12 * pulse})` : undefined}>
        <g fill="none" strokeLinecap="round">
          {frame.arcs.map((arc) => (
            <path key={arc.id} d={arc.back} stroke={`url(#${uid}-${arc.id})`}
              strokeWidth={arc.width} opacity={arc.opacity} />
          ))}
        </g>
        {frame.dotsBehind && <BotDots dots={frame.dots} {...palette} />}
        <g opacity={frame.bodyAlpha}>
          {/* 官方的眼睛是遮罩开孔；底色阻止后方轨道从眼睛中透出。 */}
          <path d={frame.bodyPath} fill={palette.paper} />
          <g mask={`url(#${maskId})`}>
            <rect x={-VB} y={-VB} width={VB * 2} height={VB * 2} fill={palette.ink} />
          </g>
        </g>
        {!frame.dotsBehind && <BotDots dots={frame.dots} {...palette} />}
        {frame.notif && <circle cx={frame.notif.x} cy={frame.notif.y} r={frame.notif.r} fill={NOTIF_BLUE} />}
        <g fill="none" strokeLinecap="round">
          {frame.arcs.map((arc) => (
            <path key={arc.id} d={arc.front} stroke={`url(#${uid}-${arc.id})`}
              strokeWidth={arc.width} opacity={arc.opacity} />
          ))}
        </g>
      </g>
    </svg>
  );
}

export default memo(BloubAvatar);
