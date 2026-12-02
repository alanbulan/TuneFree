import { useId } from 'react';
import { useReducedMotion } from 'framer-motion';
import type { ListeningPortraitDimension } from '../../../core/ipc/types';

export const portraitAxes = [
  { key: 'melody', label: '旋律' },
  { key: 'rhythm', label: '律动' },
  { key: 'emotion', label: '情绪' },
  { key: 'variety', label: '多元' },
  { key: 'discovery', label: '探索' },
];

const WIDTH = 170;
const HEIGHT = 152;
const CENTER_X = 85;
const CENTER_Y = 78;
const OUTER_RADIUS = 49;
const RING_RATIOS = [0.25, 0.5, 0.75, 1] as const;
const LABEL_RADIUS = OUTER_RADIUS + 15;

const vertexAt = (index: number, radius: number): [number, number] => {
  const angle = -Math.PI / 2 + (index * Math.PI * 2) / portraitAxes.length;
  return [
    Number((CENTER_X + Math.cos(angle) * radius).toFixed(2)),
    Number((CENTER_Y + Math.sin(angle) * radius).toFixed(2)),
  ];
};

const toPoints = (coords: ReadonlyArray<[number, number]>): string =>
  coords.map(([x, y]) => `${x},${y}`).join(' ');

const ringPolygons = RING_RATIOS.map((ratio) =>
  toPoints(portraitAxes.map((_, index) => vertexAt(index, OUTER_RADIUS * ratio))),
);

const labelPositions = portraitAxes.map((axis, index) => {
  const [x, y] = vertexAt(index, LABEL_RADIUS);
  const dy = index === 0 ? -2 : index === 2 || index === 3 ? 6 : 3;
  return { ...axis, x, y: Number((y + dy).toFixed(2)) };
});

const clampScore = (score: number | undefined): number =>
  typeof score === 'number' && Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;

export default function ListeningRadar({ dimensions }: { dimensions?: ListeningPortraitDimension[] }) {
  const reducedMotion = useReducedMotion();
  const baseId = useId().replace(/:/g, '');
  const titleId = `${baseId}-title`;
  const data = portraitAxes.map((axis) => ({
    ...axis,
    score: clampScore(dimensions?.find((item) => item.key === axis.key)?.score),
  }));
  const dataVertices = data.map((item, index) => vertexAt(index, (item.score / 100) * OUTER_RADIUS));
  const titleText = dimensions
    ? `五维听歌画像：${data.map((item) => `${item.label} ${item.score}`).join('，')}`
    : '五维听歌画像';

  return (
    <div className={`listening-radar${dimensions ? '' : ' is-empty'}${reducedMotion ? ' is-reduced-motion' : ''}`}>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        width={WIDTH}
        height={HEIGHT}
        role="img"
        aria-labelledby={titleId}
      >
        <title id={titleId}>{titleText}</title>
        <defs>
          <linearGradient id={baseId} x1="0" y1="0" x2="0.85" y2="1">
            <stop offset="0%" stopColor="var(--portrait-secondary)" stopOpacity={0.26} />
            <stop offset="100%" stopColor="var(--portrait-primary)" stopOpacity={0.08} />
          </linearGradient>
          <linearGradient id={`${baseId}-line`} x1="0" y1="0" x2="0.85" y2="1">
            <stop offset="0%" stopColor="var(--portrait-secondary)" />
            <stop offset="100%" stopColor="var(--portrait-primary)" />
          </linearGradient>
        </defs>
        <g className="listening-radar-grid" fill="none" stroke="var(--portrait-grid)" strokeWidth={1}>
          {ringPolygons.map((points, index) => (
            <polygon key={RING_RATIOS[index]} points={points} />
          ))}
        </g>
        {labelPositions.map((item) => (
          <text
            key={item.key}
            x={item.x}
            y={item.y}
            textAnchor="middle"
            className="listening-radar-label"
          >
            {item.label}
          </text>
        ))}
        {dimensions && (
          <g className="listening-radar-series">
            <polygon
              className="listening-radar-polygon"
              points={toPoints(dataVertices)}
              fill={`url(#${baseId})`}
              stroke={`url(#${baseId}-line)`}
              strokeWidth={1.8}
              strokeLinejoin="round"
            />
            {dataVertices.map(([x, y], index) => (
              <circle
                key={portraitAxes[index].key}
                cx={x}
                cy={y}
                r={2.2}
                fill="var(--portrait-primary)"
              />
            ))}
          </g>
        )}
      </svg>
    </div>
  );
}
