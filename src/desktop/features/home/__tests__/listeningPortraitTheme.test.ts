import { describe, expect, it } from 'vitest';
import type { ListeningPortrait } from '../../../../core/ipc/types';
import { createListeningPortraitTheme } from '../listeningPortraitTheme';

const portrait: ListeningPortrait = {
  personality: '旋律收藏型', tagline: '熟悉的旋律', summary: '音乐样本解读', tags: ['抒情旋律', '情感共鸣', '治愈系'],
  dimensions: ['melody', 'rhythm', 'emotion', 'variety', 'discovery'].map((key) => ({ key, score: 60, reason: '依据歌曲样本', evidenceSongs: ['歌曲'] })),
  generatedAt: 1, model: 'fixture', basis: { trackCount: 12, libraryTrackCount: 12, artistCount: 4,
    recentPlayCount: null, recentTrackCount: null, includesRecentPlays: false },
};

function luminance(channels: number[]) {
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
}

describe('listening portrait palette', () => {
  it('uses the current theme while no portrait exists', () => {
    expect(createListeningPortraitTheme(null)).toEqual({});
    expect(createListeningPortraitTheme()).toEqual({});
  });

  it('stays stable across cached reads, tag order and generation timestamps', () => {
    const colors = createListeningPortraitTheme(portrait);
    expect(createListeningPortraitTheme({ ...portrait, tags: [...portrait.tags.slice(1), portrait.tags[0]], generatedAt: 9000, model: 'another model' })).toEqual(colors);
    expect(createListeningPortraitTheme({ ...portrait, dimensions: [...portrait.dimensions.slice(1), portrait.dimensions[0]] })).toEqual(colors);
  });

  it('responds to different identities and musical dimensions', () => {
    const colors = createListeningPortraitTheme(portrait);
    expect(createListeningPortraitTheme({ ...portrait, personality: '律动探索型', tags: ['强烈节拍', '电子乐', '探索'] })).not.toEqual(colors);
    expect(createListeningPortraitTheme({ ...portrait, dimensions: portrait.dimensions.map((dimension) => ({ ...dimension, score: 100 })) })).not.toEqual(colors);
  });

  it('keeps every generated text color readable across a broad range of profiles', () => {
    for (let index = 0; index < 360; index += 1) {
      const colors = createListeningPortraitTheme({ ...portrait, personality: `音乐画像${index}型`,
        dimensions: portrait.dimensions.map((dimension, axis) => ({ ...dimension, score: (index * (axis + 7)) % 101 })) });
      for (const mode of ['light', 'dark']) {
        const surface = luminance(mode === 'dark' ? [58, 58, 64] : [220, 220, 225]);
        for (const role of ['primary', 'secondary', 'tertiary', 'rhythm', 'discovery', 'ink', 'caption']) {
          const color = colors[`--portrait-${role}-${mode}`];
          const channels = color.match(/\d+/g)!.map(Number);
          expect(channels).toHaveLength(3);
          expect(channels.every((channel) => channel >= 0 && channel <= 255)).toBe(true);
          const foreground = luminance(channels);
          expect((Math.max(surface, foreground) + .05) / (Math.min(surface, foreground) + .05)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('handles missing axes and invalid legacy scores without invalid CSS values', () => {
    for (const score of [NaN, Infinity, -100, 500]) {
      const result = createListeningPortraitTheme({ ...portrait, dimensions: [{ ...portrait.dimensions[0], score }] });
      expect(JSON.stringify(result)).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});
