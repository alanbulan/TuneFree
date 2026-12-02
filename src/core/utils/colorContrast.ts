export type Rgb = [number, number, number];

export interface HslColor {
  h: number;
  s: number;
  l: number;
}

export interface ReadableColorOptions {
  surfaces?: readonly Rgb[];
  minContrast?: number;
  maxSteps?: number;
  minLightness?: number;
  maxLightness?: number;
}

/** Light-mode background (`--ios-bg`) and card (`--ios-card`) surfaces. */
export const LIGHT_THEME_SURFACES: readonly Rgb[] = [
  [246, 246, 248],
  [255, 255, 255],
];

/** Dark-mode background (`--ios-bg`) and card (`--ios-card`) surfaces. */
export const DARK_THEME_SURFACES: readonly Rgb[] = [
  [9, 9, 11],
  [24, 24, 27],
];

const PORTRAIT_LIGHT_SURFACES: readonly Rgb[] = [[220, 220, 225]];
const PORTRAIT_DARK_SURFACES: readonly Rgb[] = [[58, 58, 64]];
const WHITE_RGB: Rgb = [255, 255, 255];

export const wrapHue = (hue: number): number => ((hue % 360) + 360) % 360;

/** Validate that a string is a 3- or 6-digit hex color (with or without #). */
export const isValidHex = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  return /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value.trim());
};

/** Normalize a hex string to 6-digit lowercase form with leading #. */
export const normalizeHex = (hex: string): string => {
  let normalized = hex.trim();
  if (!normalized.startsWith('#')) normalized = `#${normalized}`;
  if (normalized.length === 4) {
    normalized = `#${normalized[1]}${normalized[1]}${normalized[2]}${normalized[2]}${normalized[3]}${normalized[3]}`;
  }
  return normalized.toLowerCase();
};

export const hexToRgb = (hex: string): Rgb => {
  const normalized = normalizeHex(hex);
  return [
    parseInt(normalized.slice(1, 3), 16),
    parseInt(normalized.slice(3, 5), 16),
    parseInt(normalized.slice(5, 7), 16),
  ];
};

export const rgbToHex = ([r, g, b]: Rgb): string => {
  const channel = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
};

export const rgbToHsl = ([r, g, b]: Rgb): HslColor => {
  const rN = r / 255;
  const gN = g / 255;
  const bN = b / 255;
  const max = Math.max(rN, gN, bN);
  const min = Math.min(rN, gN, bN);
  const delta = max - min;
  const l = (max + min) / 2;

  if (delta === 0) return { h: 0, s: 0, l };

  const s = delta / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === rN) h = ((gN - bN) / delta) % 6;
  else if (max === gN) h = (bN - rN) / delta + 2;
  else h = (rN - gN) / delta + 4;

  return { h: wrapHue(h * 60), s, l };
};

export const hslToRgb = (hue: number, saturation: number, lightness: number): Rgb => {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const k = (offset + wrapHue(hue) / 30) % 12;
    return Math.round(255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
};

const linearizeChannel = (channel: number): number => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

/** WCAG 2.1 relative luminance for an sRGB triplet. */
export const relativeLuminance = ([r, g, b]: Rgb): number =>
  0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);

/** WCAG 2.1 contrast ratio in [1, 21]. */
export const contrastRatio = (a: Rgb, b: Rgb): number => {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
};

/** Minimum contrast of a foreground against one or more background surfaces. */
export const minContrastRatio = (foreground: Rgb, surfaces: readonly Rgb[]): number =>
  surfaces.reduce((lowest, surface) => Math.min(lowest, contrastRatio(foreground, surface)), Infinity);

/**
 * Choose foreground colour on solid accent fills (buttons, play icons):
 * prefer crisp white whenever it meets WCAG 2.1 3:1 (UI components / icons / large bold labels,
 * keeping Apple red and system blue vibrant), switching to black on bright fills like yellow or mint.
 */
export const bestOnColor = (background: Rgb): '#000000' | '#ffffff' =>
  contrastRatio(WHITE_RGB, background) >= 3.0 ? '#ffffff' : '#000000';

/**
 * Adjust HSL lightness toward dark/light extremes until the colour meets the
 * target contrast ratio against every surface.
 */
export function readableColor(
  hue: number,
  saturation: number,
  dark: boolean,
  lightness = dark ? 0.76 : 0.42,
  options: ReadableColorOptions = {},
): Rgb {
  const {
    surfaces = dark ? PORTRAIT_DARK_SURFACES : PORTRAIT_LIGHT_SURFACES,
    minContrast = 4.8,
    maxSteps = 48,
    minLightness = 0.08,
    maxLightness = 0.94,
  } = options;
  let current = lightness;
  let color = hslToRgb(hue, saturation, current);
  for (let step = 0; step < maxSteps; step += 1) {
    if (minContrastRatio(color, surfaces) >= minContrast) break;
    current = Math.max(minLightness, Math.min(maxLightness, current + (dark ? 0.01 : -0.01)));
    color = hslToRgb(hue, saturation, current);
  }
  return color;
}

/**
 * Ensure a hex colour achieves at least `minContrast` against theme surfaces;
 * returns the original hex unchanged when it already passes.
 */
export const ensureReadableHex = (
  hex: string,
  dark: boolean,
  surfaces: readonly Rgb[] = dark ? DARK_THEME_SURFACES : LIGHT_THEME_SURFACES,
  minContrast = 4.5,
): string => {
  const normalized = normalizeHex(hex);
  const original = hexToRgb(normalized);
  if (minContrastRatio(original, surfaces) >= minContrast) return normalized;
  const { h, s, l } = rgbToHsl(original);
  const adjusted = readableColor(h, s, dark, l, {
    surfaces,
    minContrast,
    maxSteps: 100,
    minLightness: 0.02,
    maxLightness: 0.98,
  });
  return rgbToHex(adjusted);
};
