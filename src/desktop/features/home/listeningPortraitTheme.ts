import type { CSSProperties } from 'react';
import type { ListeningPortrait } from '../../../core/ipc/types';
import { hslToRgb, readableColor, wrapHue } from '../../../core/utils/colorContrast';

export type PortraitThemeStyle = CSSProperties & Record<`--portrait-${string}`, string>;

const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase('zh-CN');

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
    style[`--portrait-ink-${mode}`] = `rgb(${hslToRgb(hue, .12, dark ? .93 : .19).join(', ')})`;
    style[`--portrait-caption-${mode}`] = `rgb(${readableColor(hue, .08, dark, dark ? .7 : .38).join(', ')})`;
  }
  return style;
}
