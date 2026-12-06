import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import { formatWordProgress, getLyricWordProgress, getLyricWordState } from '@/core/utils/lyricWordState';

const startTime = fc.integer({ min: 0, max: 100_000 });
const durationTime = fc.integer({ min: 0, max: 10_000 });
const clock = fc.integer({ min: -20_000, max: 120_000 });

describe('lyric word properties', () => {
  it('highlight and fill never reverse as a finite clock advances', () => {
    fc.assert(fc.property(startTime, durationTime, clock, clock, (start, duration, a, b) => {
      const earlier = Math.min(a, b), later = Math.max(a, b);
      const progress = getLyricWordProgress(start, duration, earlier);
      const next = getLyricWordProgress(start, duration, later);
      expect(progress).toBeGreaterThanOrEqual(0);
      expect(next).toBeLessThanOrEqual(1);
      expect(next).toBeGreaterThanOrEqual(progress);
      const rank = { pending: 0, active: 1, done: 2 };
      expect(rank[getLyricWordState(start, duration, later)])
        .toBeGreaterThanOrEqual(rank[getLyricWordState(start, duration, earlier)]);
      expect(getLyricWordProgress(start, duration, start - 1)).toBe(0);
      expect(getLyricWordState(start, duration, start - 1)).toBe('pending');
      expect(getLyricWordProgress(start, duration, start + duration)).toBe(1);
      expect(getLyricWordState(start, duration, start + duration)).toBe('done');
      if (duration > 0) {
        expect(getLyricWordProgress(start, duration, start + duration / 2)).toBe(0.5);
        expect(getLyricWordState(start, duration, start + duration / 2)).toBe('active');
      }
    }), propertyConfig);
  });

  it('CSS percentages remain finite and bounded for every numeric input', () => {
    fc.assert(fc.property(fc.double(), input => {
      const formatted = formatWordProgress(input);
      expect(formatted).toMatch(/^\d+\.\d%$/);
      const percentage = Number.parseFloat(formatted);
      expect(percentage).toBeGreaterThanOrEqual(0);
      expect(percentage).toBeLessThanOrEqual(100);
      if (Number.isFinite(input) && input >= 0 && input <= 1) {
        expect(Math.abs(percentage / 100 - input)).toBeLessThanOrEqual(0.000500000001);
      }
    }), propertyConfig);
  });
});
