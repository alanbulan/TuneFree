import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '../../../../src/core/__tests__/propertyConfig';
import { resizeLyricBounds, type ResizeDirection } from '../resizeGeometry';

it('resizing preserves the opposite edge and enforces scaled minimum sizes', () => {
  const directions: ResizeDirection[] = ['East', 'North', 'NorthEast', 'NorthWest', 'South', 'SouthEast', 'SouthWest', 'West'];
  fc.assert(fc.property(fc.constantFrom(...directions), fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: -5000, max: 5000 }), fc.integer({ min: -5000, max: 5000 }),
    fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 }),
    (direction, scale, dx, dy, extraWidth, extraHeight) => {
      const initial = { x: -300, y: 100, width: 400 * scale + extraWidth, height: 200 * scale + extraHeight };
      const resized = resizeLyricBounds(initial, direction, dx, dy, scale);
      expect(resized.width).toBeGreaterThanOrEqual(400 * scale);
      expect(resized.height).toBeGreaterThanOrEqual(200 * scale);
      if (direction.includes('West')) expect(resized.x + resized.width).toBe(initial.x + initial.width);
      else expect(resized.x).toBe(initial.x);
      if (direction.includes('North')) expect(resized.y + resized.height).toBe(initial.y + initial.height);
      else expect(resized.y).toBe(initial.y);
      if (direction === 'East' || direction === 'West') expect(resized.height).toBe(initial.height);
      if (direction === 'North' || direction === 'South') expect(resized.width).toBe(initial.width);
      expect(resizeLyricBounds(initial, direction, 0, 0, scale)).toEqual(initial);
    }), propertyConfig);
});
