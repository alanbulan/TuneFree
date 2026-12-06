import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import { BoundedCache } from '@/core/utils/boundedCache';

const command = fc.record({
  action: fc.constantFrom('set', 'get', 'has', 'delete', 'clear', 'advance'),
  key: fc.integer({ min: 0, max: 11 }),
  value: fc.integer(),
  elapsed: fc.integer({ min: 0, max: 200 }),
});
type ModelEntry = { key: number; value: number; writtenAt: number; usedAt: number };

describe('bounded cache properties', () => {
  it('agrees with a timestamp-ranked LRU model across updates, expiry, reads and deletion', () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 1000 }),
      fc.array(command, { minLength: 1, maxLength: 100 }),
      (capacity, ttl, commands) => {
        let now = 0;
        let sequence = 0;
        let model: ModelEntry[] = [];
        const cache = new BoundedCache<number, number>(capacity, ttl);
        vi.useFakeTimers();
        try {
          for (const { action, key, value, elapsed } of commands) {
            vi.setSystemTime(now);
            const existing = model.find(entry => entry.key === key);
            if (action === 'set') {
              cache.set(key, value);
              model = model.filter(entry => entry.key !== key);
              model.push({ key, value, writtenAt: now, usedAt: sequence++ });
            } else if (action === 'get') {
              expect(cache.get(key)).toBe(existing?.value);
              if (existing) existing.usedAt = sequence++;
            } else if (action === 'has') {
              expect(cache.has(key)).toBe(Boolean(existing));
            } else if (action === 'delete') {
              expect(cache.delete(key)).toBe(Boolean(existing));
              model = model.filter(entry => entry.key !== key);
            } else if (action === 'clear') {
              cache.clear(); model = [];
            } else {
              now += elapsed;
              vi.setSystemTime(now);
            }
            model = model.filter(entry => now - entry.writtenAt < ttl);
            model.sort((a, b) => b.usedAt - a.usedAt);
            model = model.slice(0, capacity);
            expect(cache.size).toBe(model.length);
            for (let candidate = 0; candidate <= 11; candidate += 1) {
              expect(cache.has(candidate)).toBe(model.some(entry => entry.key === candidate));
            }
          }
          for (const entry of model) expect(cache.get(entry.key)).toBe(entry.value);
        } finally {
          vi.useRealTimers();
        }
      }), propertyConfig);
  });

  it('reads change recency without extending the insertion TTL', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), fc.integer(), (ttl, value) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(0);
        const cache = new BoundedCache<string, number>(1, ttl);
        cache.set('key', value);
        vi.setSystemTime(ttl - 1);
        expect(cache.get('key')).toBe(value);
        vi.setSystemTime(ttl);
        expect(cache.get('key')).toBeUndefined();
        expect(cache.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }), propertyConfig);
  });
});
