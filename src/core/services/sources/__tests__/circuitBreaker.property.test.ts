import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { propertyConfig } from '../../../__tests__/propertyConfig';
import { isCircuitOpen, recordFailure, recordSuccess, releaseCircuitProbe, resetCircuits } from '../circuitBreaker';

it('cooldown admits one probe and success or cancellation releases only that channel', () => {
  fc.assert(fc.property(fc.string(), fc.string(), fc.integer({ min: 0, max: 299999 }),
    fc.boolean(), (provider, platform, elapsed, cancel) => {
      vi.useFakeTimers();
      resetCircuits();
      try {
        vi.setSystemTime(1);
        for (let i = 0; i < 3; i += 1) recordFailure(provider, platform, 'url', new Error('offline'));
        vi.setSystemTime(1 + elapsed);
        expect(isCircuitOpen(provider, platform, 'url')).toBe(true);
        expect(isCircuitOpen(provider, platform, 'lyrics')).toBe(false);
        expect(isCircuitOpen(`${provider}:other`, platform, 'url')).toBe(false);
        vi.setSystemTime(300001);
        expect(isCircuitOpen(provider, platform, 'url', false)).toBe(false);
        expect(isCircuitOpen(provider, platform, 'url')).toBe(false);
        expect(isCircuitOpen(provider, platform, 'url')).toBe(true);
        if (cancel) {
          releaseCircuitProbe(provider, platform, 'url');
          expect(isCircuitOpen(provider, platform, 'url')).toBe(false);
          expect(isCircuitOpen(provider, platform, 'url')).toBe(true);
        }
        recordSuccess(provider, platform, 'url');
        expect(isCircuitOpen(provider, platform, 'url')).toBe(false);
        expect(isCircuitOpen(provider, platform, 'url')).toBe(false);
      } finally { resetCircuits(); vi.useRealTimers(); }
    }), propertyConfig);
});
