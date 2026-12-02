import { isTauri } from '../../core/ipc';
import { SELF_HOSTED_PROXY } from '../../core/services/config';
import { getImgReferrerPolicy } from '../../core/services/api';

export interface CoverPalette {
  colors: [string, string, string];
  thumbDataUrl: string;
}

const CANVAS_SIZE = 32;
const MAX_CACHE_ENTRIES = 32;
const MIN_COLOR_DISTANCE_SQ = 64 * 64;

const PROXY_COVER_HOSTS = [
  'music.126.net',
  'music.163.com',
  'y.gtimg.cn',
  'qqmusic.qq.com',
  'kuwo.cn',
  'hdslb.com',
];

const paletteCache = new Map<string, CoverPalette | null>();

const isProxyCoveredHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return PROXY_COVER_HOSTS.some(
    (entry) => lower === entry || lower.endsWith(`.${entry}`),
  );
};

/** 对已放行且带 CORS 头的本地代理宿主优先走代理，避免跨域封面污染画布。 */
export const resolveCoverExtractionUrl = (src: string): string => {
  if (!isTauri() || !/^https?:\/\//i.test(src)) return src;
  try {
    const parsed = new URL(src);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return src;
    if (isProxyCoveredHost(parsed.hostname)) {
      return `${SELF_HOSTED_PROXY}${encodeURIComponent(src)}`;
    }
  } catch {
    return src;
  }
  return src;
};

interface Bucket {
  count: number;
  rSum: number;
  gSum: number;
  bSum: number;
}

const colorDistanceSq = (a: [number, number, number], b: [number, number, number]): number =>
  (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

const bucketSaturation = (r: number, g: number, b: number): number => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
};

/** 从 32×32 RGBA 像素缓冲区提取 3 个代表色（格式 `"r, g, b"`）。 */
export const extractPaletteFromPixels = (
  pixels: Uint8ClampedArray,
): [string, string, string] | null => {
  const buckets = new Map<number, Bucket>();
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
      existing.rSum += r;
      existing.gSum += g;
      existing.bSum += b;
    } else {
      buckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
    }
  }
  if (buckets.size === 0) return null;

  const ranked = [...buckets.values()]
    .map((bucket) => {
      const rgb: [number, number, number] = [
        Math.round(bucket.rSum / bucket.count),
        Math.round(bucket.gSum / bucket.count),
        Math.round(bucket.bSum / bucket.count),
      ];
      const sat = bucketSaturation(rgb[0], rgb[1], rgb[2]);
      const lum = (rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114) / 255;
      const midtoneBoost = lum > 0.12 && lum < 0.88 ? 1.3 : 0.75;
      return { rgb, score: bucket.count * (0.35 + sat * 2.2) * midtoneBoost };
    })
    .sort((a, b) => b.score - a.score);

  const picked: [number, number, number][] = [];
  for (const candidate of ranked) {
    if (picked.every((existing) => colorDistanceSq(existing, candidate.rgb) >= MIN_COLOR_DISTANCE_SQ)) {
      picked.push(candidate.rgb);
      if (picked.length === 3) break;
    }
  }
  for (const candidate of ranked) {
    if (picked.length >= 3) break;
    if (!picked.includes(candidate.rgb)) picked.push(candidate.rgb);
  }
  while (picked.length < 3) {
    picked.push(picked[0]);
  }
  return [
    `${picked[0][0]}, ${picked[0][1]}, ${picked[0][2]}`,
    `${picked[1][0]}, ${picked[1][1]}, ${picked[1][2]}`,
    `${picked[2][0]}, ${picked[2][1]}, ${picked[2][2]}`,
  ];
};

const rememberPalette = (src: string, value: CoverPalette | null): void => {
  paletteCache.delete(src);
  paletteCache.set(src, value);
  while (paletteCache.size > MAX_CACHE_ENTRIES) {
    for (const oldest of paletteCache.keys()) {
      paletteCache.delete(oldest);
      break;
    }
  }
};

export const clearCoverPaletteCache = (): void => {
  paletteCache.clear();
};

/** 同步读取已提取的封面氛围色缓存；未命中时返回 undefined，供组件首帧直接同步渲染。 */
export const getCachedCoverPalette = (src?: string): CoverPalette | null | undefined => {
  const clean = src?.trim() ?? '';
  if (!clean || !paletteCache.has(clean)) return undefined;
  return paletteCache.get(clean) ?? null;
};

const loadImage = (url: string, referrerPolicy: ReferrerPolicy, signal?: AbortSignal): Promise<HTMLImageElement | null> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const img = new Image();
    const finish = (result: HTMLImageElement | null) => {
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', handleAbort);
      resolve(result);
    };
    const handleAbort = () => finish(null);
    signal?.addEventListener('abort', handleAbort, { once: true });
    img.crossOrigin = 'anonymous';
    img.referrerPolicy = referrerPolicy;
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = url;
  });

/**
 * 将封面绘制到 32×32 画布并提取 3 个氛围色 + 缩略背景 Data URL。
 * 跨域图片污染画布时捕获 SecurityError 并返回 null，交由调用方回退到主题色。
 */
export const extractCoverPalette = async (
  src: string,
  signal?: AbortSignal,
): Promise<CoverPalette | null> => {
  const clean = src.trim();
  if (!clean) return null;
  if (paletteCache.has(clean)) return paletteCache.get(clean) ?? null;

  const url = resolveCoverExtractionUrl(clean);
  const img = await loadImage(url, getImgReferrerPolicy(url), signal);
  if (!img || signal?.aborted) return null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_SIZE;
    canvas.height = CANVAS_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      rememberPalette(clean, null);
      return null;
    }
    ctx.drawImage(img, 0, 0, CANVAS_SIZE, CANVAS_SIZE);
    const { data } = ctx.getImageData(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    const colors = extractPaletteFromPixels(data);
    if (!colors) {
      rememberPalette(clean, null);
      return null;
    }
    const thumbDataUrl = canvas.toDataURL('image/jpeg', 0.65);
    const result: CoverPalette = { colors, thumbDataUrl };
    rememberPalette(clean, result);
    return result;
  } catch {
    rememberPalette(clean, null);
    return null;
  }
};
