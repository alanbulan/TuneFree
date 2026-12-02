import { useEffect, useState } from 'react';
import { extractCoverPalette, getCachedCoverPalette, type CoverPalette } from '../utils/coverPalette';

/** 按需提取当前封面的 3 个氛围色和 32×32 预缩略背景；命中缓存时首帧同步返回，避免二次重绘。 */
export const useCoverPalette = (src?: string): CoverPalette | null => {
  const target = src?.trim() ?? '';
  const cached = target ? getCachedCoverPalette(target) : undefined;
  const [state, setState] = useState<{ src: string; palette: CoverPalette | null }>({
    src: '',
    palette: null,
  });

  useEffect(() => {
    if (!target || cached !== undefined) return;
    const controller = new AbortController();
    void extractCoverPalette(target, controller.signal).then((palette) => {
      if (!controller.signal.aborted) {
        setState({ src: target, palette });
      }
    });
    return () => controller.abort();
  }, [target, cached]);

  if (!target) return null;
  if (cached !== undefined) return cached;
  return state.src === target ? state.palette : null;
};
