import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { propertyConfig } from '../../__tests__/propertyConfig';
import { stripRuntimeSongFields } from '../../services/songStorage';
import { persistQueue, loadStoredQueue, PLAYER_STORAGE_KEYS } from '../playerPersistence';

const song = fc.record({ source: fc.string({ minLength: 1, maxLength: 20 }), id: fc.string({ maxLength: 30 }),
  name: fc.string(), artist: fc.string(), album: fc.string(), url: fc.string(), lrc: fc.string(),
  recommendationRequestId: fc.string() });

it('persisted queues preserve identities and display fields but never runtime bindings', () => {
  fc.assert(fc.property(fc.array(song, { maxLength: 40 }), values => {
    localStorage.clear();
    try {
      expect(persistQueue(values)).toBe(true);
      const restored = loadStoredQueue();
      const unique = values.filter((item, index) => values.findIndex(candidate =>
        candidate.source === item.source && candidate.id === item.id) === index);
      expect(restored).toEqual(unique.map(({ source, id, name, artist, album }) => ({ source, id, name, artist, album })));
      for (const item of values) {
        const clean = stripRuntimeSongFields(item);
        expect(stripRuntimeSongFields(clean)).toEqual(clean);
        expect(clean).not.toHaveProperty('url');
        expect(clean).not.toHaveProperty('lrc');
        expect(clean).not.toHaveProperty('recommendationRequestId');
      }
    } finally { localStorage.clear(); }
  }), propertyConfig);
});

it('a rejected queue write preserves the previous stored queue and reports failure', () => {
  fc.assert(fc.property(fc.array(song, { maxLength: 20 }), fc.array(song, { maxLength: 20 }), (previous, next) => {
    localStorage.clear();
    const storage = localStorage;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(persistQueue(previous)).toBe(true);
      const before = localStorage.getItem(PLAYER_STORAGE_KEYS.queue);
      const setItem = vi.fn(() => { throw new DOMException('full', 'QuotaExceededError'); });
      vi.stubGlobal('localStorage', { setItem });
      expect(persistQueue(next)).toBe(false);
      expect(setItem).toHaveBeenCalledOnce();
      expect(storage.getItem(PLAYER_STORAGE_KEYS.queue)).toBe(before);
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); storage.clear(); }
  }), propertyConfig);
});
