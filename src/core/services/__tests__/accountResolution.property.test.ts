import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { propertyConfig } from '../../__tests__/propertyConfig';
import { resolveAccountUrl } from '../accountResolution';
import { deferred } from '../../__tests__/deferred';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../../ipc', async original => ({ ...await original<typeof import('../../ipc')>(),
  isTauri: () => true, invokeCommand: native.invoke }));

it('cancellation wins over every later native result and a new request stays independent', async () => {
  await fc.assert(fc.asyncProperty(fc.string(), fc.string(), fc.integer({ min: 0, max: 5 }),
    async (oldId, newId, delay) => {
      native.invoke.mockReset();
      const pending = deferred<unknown>();
      native.invoke.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
        url: `https://cdn.test/${encodeURIComponent(newId)}`, quality: '320k', state: 'connected', message: null,
      });
      const controller = new AbortController();
      const result = resolveAccountUrl({ platform: 'qq', id: oldId, quality: '320k', signal: controller.signal });
      const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      for (let i = 0; i < delay; i += 1) await Promise.resolve();
      controller.abort();
      pending.resolve({ url: `https://old.test/${encodeURIComponent(oldId)}`, state: 'connected' });
      await rejected;
      expect(await resolveAccountUrl({ platform: 'qq', id: newId, quality: '320k' }))
        .toMatchObject({ url: `https://cdn.test/${encodeURIComponent(newId)}`, state: 'connected' });
    }), propertyConfig);
});
