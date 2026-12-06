import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import { findActiveLyricIndex, mergeLyricTracks, parseLyrics, type ParsedLyric } from '@/core/utils/lyrics';

const stamp = (milliseconds: number): string => {
  const seconds = Math.floor(milliseconds / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(milliseconds % 1000).padStart(3, '0')}`;
};
const token = fc.constantFrom('你', '好', '啊', 'A', 'é', 'Z');
const words = fc.array(token, { minLength: 1, maxLength: 8 });

describe('lyric properties', () => {
  it('QRC, YRC and KRC preserve the same word intervals after clipping a signed offset', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1000, max: 100_000 }), fc.integer({ min: -120_000, max: 120_000 }),
      fc.array(fc.record({ text: token, duration: fc.integer({ min: 0, max: 2000 }) }),
        { minLength: 1, maxLength: 12 }),
      (start, offset, tokens) => {
        let elapsed = 0;
        const timed = tokens.map(value => {
          const item = { ...value, relative: elapsed, absolute: start + elapsed };
          elapsed += value.duration;
          return item;
        });
        const formats = [
          timed.map(value => `${value.text}(${value.relative},${value.duration})`).join(''),
          timed.map(value => `(${value.absolute},${value.duration},0)${value.text}`).join(''),
          timed.map(value => `<${value.relative},${value.duration},0>${value.text}`).join(''),
        ];
        for (const content of formats) {
          const rows = parseLyrics(`[${start},${elapsed}]${content}\n[offset:${offset}]`);
          expect(rows).toHaveLength(1);
          expect(rows[0].time).toBeCloseTo(Math.max(0, (start + offset) / 1000), 8);
          expect(rows[0].words).toHaveLength(tokens.length);
          rows[0].words?.forEach((word, index) => {
            const original = timed[index];
            const begin = Math.max(0, (original.absolute + offset) / 1000);
            const end = Math.max(0, (original.absolute + original.duration + offset) / 1000);
            expect(word.text).toBe(original.text);
            expect(word.start).toBeCloseTo(begin, 8);
            expect(word.duration).toBeCloseTo(end - begin, 8);
          });
        }
      }), propertyConfig);
  });

  it('matching karaoke tracks retain every word once and preserve repeated-line order', () => {
    fc.assert(fc.property(fc.array(words, { minLength: 1, maxLength: 30 }),
      fc.integer({ min: 100, max: 800 }), fc.integer({ min: -2000, max: 2000 }),
      (lines, duration, drift) => {
        const main = lines.map((line, index) =>
          `[${stamp(10_000 + index * 10_000 + drift)}]${line.join('').toLowerCase()}`).join('\n');
        const karaoke = lines.map((line, index) => {
          const start = 10_000 + index * 10_000;
          return `[${start},${line.length * duration}]${line.map((text, word) =>
            `(${start + word * duration},${duration},0)${text}`).join('')}`;
        }).join('\n');
        const rows = parseLyrics(mergeLyricTracks({ main, karaoke }));
        expect(rows).toHaveLength(lines.length);
        rows.forEach((row, index) => {
          const start = 10_000 + index * 10_000;
          expect(row.text).toBe(lines[index].join('').toLowerCase());
          expect(row.time).toBeCloseTo((start + drift) / 1000, 8);
          expect(row.karaokeTime).toBe(start / 1000);
          expect(row.words).toEqual(lines[index].map((text, word) => ({
            text, start: (start + word * duration) / 1000, duration: duration / 1000,
          })));
        });
      }), propertyConfig);
  });

  it('line and karaoke lookup select the latest eligible timestamp with last-row tie breaking', () => {
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.integer({ min: 0, max: 200_000 }), fc.integer({ min: 0, max: 200_000 })),
        { maxLength: 100 }),
      fc.integer({ min: -100_000, max: 300_000 }), fc.integer({ min: -10_000, max: 10_000 }),
      (times, clock, offset) => {
        const rows: ParsedLyric[] = times.map(([time, karaokeTime], index) => ({
          time: time / 1000, karaokeTime: karaokeTime / 1000, text: `line${index}`,
        })).sort((a, b) => a.time - b.time);
        const target = clock / 1000 + offset / 1000;
        for (const mode of ['line', 'karaoke'] as const) {
          const eligible = rows.map((row, index) => ({ index, time: mode === 'line' ? row.time : row.karaokeTime! }))
            .filter(row => row.time <= target)
            .sort((a, b) => b.time - a.time || b.index - a.index);
          expect(findActiveLyricIndex(rows, clock / 1000, offset / 1000, mode)).toBe(eligible[0]?.index ?? -1);
        }
      }), propertyConfig);
  });

  it('plain text has no invented playback timing and remains bounded to 300 lines', () => {
    fc.assert(fc.property(fc.array(fc.integer(), { maxLength: 400 }), fc.integer(), (values, clock) => {
      const lines = values.map(value => `plain ${value}`);
      const rows = parseLyrics(lines.join('\n'));
      expect(rows.map(row => row.text)).toEqual(lines.slice(0, 300));
      expect(rows.every(row => row.untimed && row.time === 0 && !row.words)).toBe(true);
      expect(findActiveLyricIndex(rows, clock)).toBe(-1);
    }), propertyConfig);
  });
});
