import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '../../__tests__/propertyConfig';
import { getSongKey, isSameSong } from '../../types';
import { normalizeSongArray } from '../libraryData';
import { evictFailedCandidate, getSongQualityKey } from '../../player/playerUtils';
import type { ParsedSongCacheEntry } from '../../player/types';
import fixtures from '../../../../test-fixtures/song-keys.json';

it('matches the shared native song-key contract', () => {
  for (const fixture of fixtures) expect(getSongKey(fixture)).toBe(fixture.key);
});

it('preserves distinct imported identities when source and id contain separators', () => {
  fc.assert(fc.property(fc.string({ minLength: 1 }), fc.string(), fc.string(), (source, part, id) => {
    const a = { source, id: `${part}:${id}` };
    const b = { source: `${source}:${part}`, id };
    expect(getSongKey(a)).not.toBe(getSongKey(b));
    expect(isSameSong(a, b)).toBe(false);
    expect(normalizeSongArray([a, b, a, b])).toHaveLength(2);
  }), propertyConfig);
});

it('evicting one identity cannot evict an id with that identity as its prefix', () => {
  fc.assert(fc.property(fc.string(), fc.string(), (id, suffix) => {
    const song = { source: 'qq', id };
    const other = { source: 'qq', id: `${id}:${suffix}` };
    const keys = [getSongQualityKey(song, '320k'), getSongQualityKey(song, '128k'), getSongQualityKey(other, '320k')];
    const entry: ParsedSongCacheEntry = {
      data: { url: 'https://audio.test/fixture', pic: '', lrc: '', resolvedSource: 'qq' }, expiresAt: 1,
    };
    const cache = new Map(keys.map(key => [`${key}:1`, entry]));
    evictFailedCandidate(cache, { cacheKey: `${keys[0]}:1`, url: 'https://audio.test/fixture' });
    expect([...cache.keys()]).toEqual([`${keys[1]}:1`, `${keys[2]}:1`]);
  }), propertyConfig);
});

it('identity equality is exactly source and canonical id equality', () => {
  const identity = fc.record({ source: fc.string(), id: fc.oneof(fc.string(), fc.integer()) });
  fc.assert(fc.property(identity, identity, (a, b) => {
    expect(getSongKey(a) === getSongKey(b)).toBe(a.source === b.source && String(a.id) === String(b.id));
    expect(isSameSong(a, { ...a, id: String(a.id) })).toBe(true);
  }), propertyConfig);
});
