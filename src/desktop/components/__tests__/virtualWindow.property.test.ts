import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '../../../core/__tests__/propertyConfig';
import { computeVirtualWindow } from '../virtualWindow';

it('virtual windows remain ordered and bounded after arbitrary list shrinkage', () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 1_000_000 }),
    fc.integer({ min: 0, max: 3000 }),
    fc.integer({ min: 1, max: 300 }),
    fc.integer({ min: 0, max: 10_000 }),
    fc.integer({ min: 0, max: 30 }),
    (offset, viewport, stride, count, overscan) => {
      const { start, end } = computeVirtualWindow(offset, viewport, stride, count, overscan);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(start).toBeLessThanOrEqual(end);
      expect(end).toBeLessThanOrEqual(count);
      expect(end - start).toBeLessThanOrEqual(Math.ceil(viewport / stride) + 2 * overscan + 1);
      const firstVisible = Math.min(count, Math.floor(offset / stride));
      expect(start).toBeLessThanOrEqual(firstVisible);
      expect(end).toBeGreaterThanOrEqual(firstVisible);
    }), propertyConfig);
});
