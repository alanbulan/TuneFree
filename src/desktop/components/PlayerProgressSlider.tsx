import { useRef, useState, type CSSProperties } from 'react';
import { formatTime } from '../utils/formatting';

export type ProgressSliderVariant = 'full' | 'edge';

interface PlayerProgressSliderProps {
  currentTime: number;
  duration: number;
  onSeek: (time: number) => void;
  variant?: ProgressSliderVariant;
}

const COMMIT_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

const clampTime = (value: number, duration: number): number => {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return Math.min(Math.max(value, 0), duration);
};

export default function PlayerProgressSlider({
  currentTime,
  duration,
  onSeek,
  variant = 'full',
}: PlayerProgressSliderProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [previewTime, setPreviewTime] = useState(0);
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const previewRef = useRef(0);
  const max = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const displayTime = isDragging ? previewTime : currentTime;
  const sliderValue = max ? clampTime(displayTime, max) : 0;
  const progressPercent = max ? (sliderValue / max) * 100 : 0;

  const resolvePointerTime = (clientX: number, fallbackValue: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return clampTime(fallbackValue, max);
    const ratio = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    return clampTime(ratio * max, max);
  };

  const updatePreview = (value: number) => {
    const clamped = clampTime(value, max);
    previewRef.current = clamped;
    setIsDragging(true);
    setPreviewTime(clamped);
  };

  const commitSeek = (value: number) => {
    draggingRef.current = false;
    if (!max) return;
    const nextTime = clampTime(value, max);
    previewRef.current = nextTime;
    setPreviewTime(nextTime);
    setIsDragging(false);
    onSeek(nextTime);
  };

  const cancelPreview = () => {
    draggingRef.current = false;
    const resetTime = clampTime(currentTime, max);
    previewRef.current = resetTime;
    setIsDragging(false);
    setPreviewTime(resetTime);
  };

  const sliderTrack = (
    <div className="progress-track-wrap" ref={trackRef}>
      <span className="progress-track" aria-hidden="true">
        <span className="progress-fill" />
      </span>
      <span className="progress-thumb" aria-hidden="true" />
      <input
        className={`progress-bar${isDragging ? ' is-dragging' : ''}`}
        aria-label="播放进度"
        type="range"
        min={0}
        max={max}
        step={0.1}
        value={sliderValue}
        onPointerDown={(event) => {
          if (!max || event.button > 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture?.(event.pointerId);
          draggingRef.current = true;
          updatePreview(resolvePointerTime(event.clientX, Number(event.currentTarget.value)));
        }}
        onPointerMove={(event) => {
          if (!draggingRef.current || !max) return;
          updatePreview(resolvePointerTime(event.clientX, previewRef.current));
        }}
        onInput={(event) => updatePreview(Number(event.currentTarget.value))}
        onChange={(event) => updatePreview(Number(event.currentTarget.value))}
        onPointerUp={(event) => {
          if (!draggingRef.current && !isDragging) return;
          event.currentTarget.releasePointerCapture?.(event.pointerId);
          commitSeek(resolvePointerTime(event.clientX, Number(event.currentTarget.value)));
          event.currentTarget.blur();
        }}
        onPointerCancel={cancelPreview}
        onBlur={cancelPreview}
        onKeyUp={(event) => {
          if (COMMIT_KEYS.has(event.key)) {
            commitSeek(Number(event.currentTarget.value));
          }
        }}
        disabled={!max}
      />
    </div>
  );

  return (
    <div
      className={`progress-row${variant === 'edge' ? ' is-edge' : ''}${isDragging ? ' is-dragging' : ''}${!max ? ' is-disabled' : ''}`}
      style={{ '--progress': `${progressPercent}%` } as CSSProperties}
    >
      {variant === 'edge' ? (
        <>
          {sliderTrack}
          <span className="progress-edge-time" aria-hidden="true">
            <span>{formatTime(sliderValue)}</span>
            <span className="progress-edge-sep">/</span>
            <span>{formatTime(duration)}</span>
          </span>
        </>
      ) : (
        <>
          <span>{formatTime(sliderValue)}</span>
          {sliderTrack}
          <span>{formatTime(duration)}</span>
        </>
      )}
    </div>
  );
}
