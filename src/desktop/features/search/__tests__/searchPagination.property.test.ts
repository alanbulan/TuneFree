import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import type { Song } from '@/core/types';
import { mergeSearchPage } from '@/desktop/features/search/searchPagination';

const song = fc.record({
  source: fc.constantFrom('netease', 'qq', 'kuwo', 'kugou'),
  id: fc.oneof(fc.integer({ min: 0, max: 15 }), fc.string({ maxLength: 8 })),
  name: fc.string({ maxLength: 15 }),
  artist: fc.constant('artist'),
  album: fc.constant('album'),
});
const sameIdentity = (a: Song, b: Song) => a.source === b.source && String(a.id) === String(b.id);
const unique = (songs: Song[]) => songs.filter((value, index) =>
  songs.findIndex(candidate => sameIdentity(value, candidate)) === index);
const page = fc.array(song, { maxLength: 40 });

describe('search pagination properties', () => {
  it('keeps first occurrences in arrival order, reports new identities, and does not mutate pages', () => {
    fc.assert(fc.property(page, page, fc.boolean(), (oldPage, incoming, replace) => {
      const previous = unique(oldPage);
      const before = structuredClone([previous, incoming]);
      const expected = unique([...(replace ? [] : previous), ...incoming]);
      const result = mergeSearchPage(previous, incoming, replace);
      expect(result.songs).toEqual(expected);
      expect(result.addedCount).toBe(expected.length - (replace ? 0 : previous.length));
      expect(result.hasMore).toBe(result.addedCount > 0);
      expect([previous, incoming]).toEqual(before);
      const repeated = mergeSearchPage(result.songs, incoming, false);
      expect(repeated).toEqual({ songs: expected, addedCount: 0, hasMore: false });
    }), propertyConfig);
  });

  it('page boundaries do not change the accumulated results', () => {
    fc.assert(fc.property(fc.array(page, { maxLength: 8 }), pages => {
      const accumulated = pages.reduce<Song[]>((result, incoming) =>
        mergeSearchPage(result, incoming, false).songs, []);
      expect(accumulated).toEqual(unique(pages.flat()));
    }), propertyConfig);
  });

  it('the same id from different platforms remains two songs', () => {
    fc.assert(fc.property(song, value => {
      const first = { ...value, source: 'netease' };
      const second = { ...value, source: 'qq' };
      expect(mergeSearchPage([], [first, second, first, second], true).songs).toEqual([first, second]);
    }), propertyConfig);
  });
});
