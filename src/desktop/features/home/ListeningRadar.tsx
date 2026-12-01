import { useId } from 'react';
import { useReducedMotion } from 'framer-motion';
import { PolarAngleAxis, PolarGrid, PolarRadiusAxis, Radar, RadarChart } from 'recharts';
import type { ListeningPortraitDimension } from '../../../core/ipc/types';

export const portraitAxes = [
  { key: 'melody', label: '旋律' }, { key: 'rhythm', label: '律动' },
  { key: 'emotion', label: '情绪' }, { key: 'variety', label: '多元' }, { key: 'discovery', label: '探索' },
];

export default function ListeningRadar({ dimensions }: { dimensions?: ListeningPortraitDimension[] }) {
  const reducedMotion = useReducedMotion();
  const gradient = useId().replace(/:/g, '');
  const data = portraitAxes.map((axis) => ({ ...axis, score: dimensions?.find((item) => item.key === axis.key)?.score ?? 0 }));
  return <div className={`listening-radar${dimensions ? '' : ' is-empty'}`} aria-hidden="true">
    <RadarChart width={170} height={152} data={data} outerRadius={49} accessibilityLayer={false}>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0.85" y2="1">
          <stop offset="0%" stopColor="var(--portrait-secondary)" stopOpacity={0.26} />
          <stop offset="100%" stopColor="var(--portrait-primary)" stopOpacity={0.08} />
        </linearGradient>
        <linearGradient id={`${gradient}-line`} x1="0" y1="0" x2="0.85" y2="1">
          <stop offset="0%" stopColor="var(--portrait-secondary)" />
          <stop offset="100%" stopColor="var(--portrait-primary)" />
        </linearGradient>
      </defs>
      <PolarGrid stroke="var(--portrait-grid)" radialLines={false} />
      <PolarAngleAxis dataKey="label" tick={{ fill: 'var(--portrait-caption)', fontSize: 10 }} tickLine={false} axisLine={false} />
      <PolarRadiusAxis domain={[0, 100]} ticks={[25, 50, 75, 100]} allowDataOverflow tick={false} axisLine={false} />
      {dimensions && <Radar dataKey="score" stroke={`url(#${gradient}-line)`} strokeWidth={1.8} fill={`url(#${gradient})`}
        dot={{ r: 2.2, fill: 'var(--portrait-primary)', strokeWidth: 0 }} isAnimationActive={!reducedMotion} animationDuration={450} />}
    </RadarChart>
  </div>;
}
