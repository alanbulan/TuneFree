import { usePlayerActions, usePlayerProgress } from '../../core/contexts/PlayerContext';
import PlayerProgressSlider, { type ProgressSliderVariant } from './PlayerProgressSlider';

interface ConnectedProgressSliderProps {
  variant?: ProgressSliderVariant;
}

/**
 * 独立订阅播放进度，隔离高频 `currentTime` 刷新。
 * 底部控制栏与全屏播放器本身不需要随进度条每 500ms 整棵树重渲染，
 * 只有这条滑块和时间文字会跟着动。
 */
export default function ConnectedProgressSlider({ variant = 'full' }: ConnectedProgressSliderProps) {
  const { currentTime, duration } = usePlayerProgress();
  const { seek } = usePlayerActions();
  return <PlayerProgressSlider currentTime={currentTime} duration={duration} onSeek={seek} variant={variant} />;
}
