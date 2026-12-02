import { describe, expect, it } from 'vitest';
import {
  bestOnColor,
  contrastRatio,
  DARK_THEME_SURFACES,
  ensureReadableHex,
  hexToRgb,
  hslToRgb,
  isValidHex,
  LIGHT_THEME_SURFACES,
  minContrastRatio,
  normalizeHex,
  readableColor,
  relativeLuminance,
  rgbToHex,
  rgbToHsl,
  wrapHue,
} from '../colorContrast';

describe('colorContrast helpers', () => {
  it('wraps hue angles and validates / normalizes hex values', () => {
    expect(wrapHue(-30)).toBe(330);
    expect(wrapHue(725)).toBe(5);
    expect(isValidHex('#fff')).toBe(true);
    expect(isValidHex('00aaff')).toBe(true);
    expect(isValidHex('not-hex')).toBe(false);
    expect(isValidHex(123)).toBe(false);
    expect(normalizeHex('ABC')).toBe('#aabbcc');
    expect(normalizeHex(' #007AFF ')).toBe('#007aff');
  });

  it('converts between hex, RGB and HSL across all hue sectors and achromatic tones', () => {
    expect(hexToRgb('#fa233b')).toEqual([250, 35, 59]);
    expect(rgbToHex([-5, 128.4, 300])).toBe('#0080ff');

    // Achromatic
    expect(rgbToHsl([128, 128, 128])).toEqual({ h: 0, s: 0, l: 128 / 255 });
    // Red max, Green max, Blue max
    const red = rgbToHsl([255, 0, 0]);
    const green = rgbToHsl([0, 255, 0]);
    const blue = rgbToHsl([0, 0, 255]);
    expect(Math.round(red.h)).toBe(0);
    expect(Math.round(green.h)).toBe(120);
    expect(Math.round(blue.h)).toBe(240);

    expect(hslToRgb(0, 1, 0.5)).toEqual([255, 0, 0]);
    expect(hslToRgb(120, 1, 0.5)).toEqual([0, 255, 0]);
    expect(hslToRgb(240, 1, 0.5)).toEqual([0, 0, 255]);
  });

  it('computes WCAG relative luminance, contrast ratio and optimal black/white foreground', () => {
    expect(relativeLuminance([0, 0, 0])).toBe(0);
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([120, 120, 120], [120, 120, 120])).toBeCloseTo(1, 5);

    expect(minContrastRatio([0, 0, 0], LIGHT_THEME_SURFACES)).toBeGreaterThan(19);
    expect(bestOnColor([255, 204, 0])).toBe('#000000');
    expect(bestOnColor([0, 199, 190])).toBe('#000000');
    expect(bestOnColor([250, 35, 59])).toBe('#ffffff');
    expect(bestOnColor([0, 122, 255])).toBe('#ffffff');
    expect(bestOnColor([88, 86, 214])).toBe('#ffffff');
    expect(bestOnColor([0, 0, 0])).toBe('#ffffff');
    expect(bestOnColor([255, 255, 255])).toBe('#000000');
  });

  it('adjusts readableColor and ensureReadableHex for both light and dark themes', () => {
    const lightAdjusted = readableColor(48, 1, false, 0.5);
    expect(minContrastRatio(lightAdjusted, [[220, 220, 225]])).toBeGreaterThanOrEqual(4.8);

    const darkAdjusted = readableColor(240, 0.7, true, 0.55);
    expect(minContrastRatio(darkAdjusted, [[58, 58, 64]])).toBeGreaterThanOrEqual(4.8);

    // Default lightness parameter paths
    expect(readableColor(210, 0.8, false)).toHaveLength(3);
    expect(readableColor(210, 0.8, true)).toHaveLength(3);

    // Already passing hex returns unchanged
    expect(ensureReadableHex('#5856d6', false)).toBe('#5856d6');
    expect(ensureReadableHex('#00c7be', true)).toBe('#00c7be');

    // Low-contrast hex is darkened in light mode and lightened in dark mode
    const lightYellow = ensureReadableHex('#ffcc00', false);
    expect(lightYellow).not.toBe('#ffcc00');
    expect(minContrastRatio(hexToRgb(lightYellow), LIGHT_THEME_SURFACES)).toBeGreaterThanOrEqual(4.5);

    const darkNavy = ensureReadableHex('#1d1d42', true);
    expect(darkNavy).not.toBe('#1d1d42');
    expect(minContrastRatio(hexToRgb(darkNavy), DARK_THEME_SURFACES)).toBeGreaterThanOrEqual(4.5);
  });
});
