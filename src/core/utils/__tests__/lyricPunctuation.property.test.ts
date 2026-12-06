import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import { mergeLyricTracks, parseLyrics } from '@/core/utils/lyrics';

it('retains zero-duration punctuation at both boundaries of an exactly matching karaoke line', () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom('你', '好', '啊', 'A'), { minLength: 1, maxLength: 8 }),
    fc.constantFrom('！', '，', '…'),
    (letters, punctuation) => {
      const tokens = [punctuation, ...letters, punctuation];
      const main = `[00:01]${tokens.join('')}`;
      const karaoke = `[1000,1000]${tokens.map((text, index) =>
        `(${1000 + index * 100},${index === 0 || index === tokens.length - 1 ? 0 : 100},0)${text}`).join('')}`;
      const row = parseLyrics(mergeLyricTracks({ main, karaoke }))[0];
      expect(row.words?.map(word => word.text)).toEqual(tokens);
    }), propertyConfig);
});

it('splitting a karaoke line assigns each separator to one displayed line', () => {
  fc.assert(fc.property(fc.constantFrom('！', '，', '…'), fc.integer({ min: 1, max: 8 }),
    (punctuation, repeats) => {
      const first = `你${punctuation.repeat(repeats)}`;
      const second = `好${punctuation}`;
      const tokens = [...first, ...second];
      const karaoke = `[1000,5000]${tokens.map((text, index) =>
        `(${1000 + index * 100},100,0)${text}`).join('')}`;
      const rows = parseLyrics(mergeLyricTracks({ main: `[00:01]${first}\n[00:02]${second}`, karaoke }));
      expect(rows.map(row => row.words?.map(word => word.text).join(''))).toEqual([first, second]);
      expect(rows.flatMap(row => row.words ?? []).map(word => word.text)).toEqual(tokens);
    }), propertyConfig);
});

it('merging karaoke lines retains boundary punctuation from both source lines', () => {
  fc.assert(fc.property(fc.constantFrom('！', '，', '…'), punctuation => {
    const tokens = [punctuation, '你', punctuation, punctuation, '好', punctuation];
    const karaoke = [0, 1].map(index => `[${1000 + index * 1000},1000]${tokens.slice(index * 3, index * 3 + 3)
      .map((text, word) => `(${1000 + index * 1000 + word * 100},100,0)${text}`).join('')}`).join('\n');
    const rows = parseLyrics(mergeLyricTracks({ main: `[00:01]${tokens.join('')}`, karaoke }));
    expect(rows[0].words?.map(word => word.text)).toEqual(tokens);
  }), propertyConfig);
});
