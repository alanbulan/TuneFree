import type { CSSProperties } from 'react';
import type { ListeningPortrait } from '../../../core/ipc/types';

type Rgb = [number, number, number];
export type PortraitThemeStyle = CSSProperties & Record<`--portrait-${string}`, string>;

const wrapHue = (hue: number) => ((hue % 360) + 360) % 360;
const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase('zh-CN');

function rgb(hue: number, saturation: number, lightness: number): Rgb {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + wrapHue(hue) / 30) % 12;
    return Math.round(255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}

function luminance(color: Rgb) {
  const [r, g, b] = color.map((channel) => {
    const value = channel / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

function readableColor(hue: number, saturation: number, dark: boolean, lightness = dark ? .76 : .42): Rgb {
  // Conservative surfaces include the stacked glow, tag and keyboard-focus tints.
  const surface = luminance(dark ? [58, 58, 64] : [220, 220, 225]);
  let color = rgb(hue, saturation, lightness);
  for (let step = 0; step < 48; step += 1) {
    const foreground = luminance(color);
    if ((Math.max(surface, foreground) + .05) / (Math.min(surface, foreground) + .05) >= 4.8) break;
    lightness = Math.max(.08, Math.min(.94, lightness + (dark ? .01 : -.01)));
    color = rgb(hue, saturation, lightness);
  }
  return color;
}

/** Stable for one AI portrait; no preset personality names, random colors or model-supplied CSS. */
export function createListeningPortraitTheme(portrait?: ListeningPortrait | null): PortraitThemeStyle {
  if (!portrait) return {};
  const identity = [normalize(portrait.personality), ...portrait.tags.map(normalize).sort()].join('|');
  let hash = 2166136261;
  for (const character of identity) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619) >>> 0;
  const score = (key: string) => {
    const value = portrait.dimensions.find((dimension) => dimension.key === key)?.score ?? 50;
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 50;
  };
  const hue = wrapHue(hash % 360 + (score('melody') - score('rhythm')) * .6 + (score('emotion') - 50) * .35);
  const saturation = .28 + score('rhythm') * .0022 + score('discovery') * .0008;
  const spread = 35 + score('variety') * .5;
  const directions = { primary: hue, secondary: hue + spread, tertiary: hue - spread, rhythm: hue + spread * 1.7, discovery: hue - spread * 1.7 };
  const style: PortraitThemeStyle = {};
  for (const mode of ['light', 'dark'] as const) {
    const dark = mode === 'dark';
    for (const [role, direction] of Object.entries(directions)) {
      const channels = readableColor(direction, saturation, dark).join(', ');
      style[`--portrait-${role}-${mode}`] = `rgb(${channels})`;
      style[`--portrait-${role}-${mode}-rgb`] = channels;
    }
    style[`--portrait-ink-${mode}`] = `rgb(${rgb(hue, .12, dark ? .93 : .19).join(', ')})`;
    style[`--portrait-caption-${mode}`] = `rgb(${readableColor(hue, .08, dark, dark ? .7 : .38).join(', ')})`;
  }
  return style;
}
