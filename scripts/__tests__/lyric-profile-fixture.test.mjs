import { describe, expect, it } from 'vitest';
import { parseLyrics } from '../../src/core/utils/lyrics';
import { profileLyrics, validateLyricSample } from '../lyric-profile-fixture.mjs';

const sample = { mode: 'karaoke', durationMs: 2500, ticks: [0, 500, 1000, 1500, 2000], lines: [61, 62], activeWords: 4, progressChanges: 6 };

describe('桌面歌词性能样本', () => {
  it('每条轨在 120 秒后仍然有对应的行和绝对词时标', () => {
    const lines = parseLyrics(profileLyrics('line'));
    const words = parseLyrics(profileLyrics('karaoke'));
    expect(lines[60].text).toBe('歌词测试第61行');
    expect(words[60].words.map((word) => word.start)).toEqual([120, 120.6, 121.2]);
    expect(words[61].words[0].start).toBe(122);
    expect(() => validateLyricSample(sample)).not.toThrow();
  });

  it.each([{ ticks: [0] }, { ticks: [0, 500, 2000] }, { lines: [61] }, { lines: [1, 2] },
    { activeWords: 0 }, { progressChanges: 0 }])('拒绝未实际推进的样本 %j', (invalid) => {
    expect(() => validateLyricSample({ ...sample, ...invalid })).toThrow();
  });
});
