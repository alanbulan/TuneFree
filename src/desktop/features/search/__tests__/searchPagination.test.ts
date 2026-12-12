import { describe, expect, it } from 'vitest';
import type { Song } from '../../../../core/types';
import { createSearchPage } from '../searchPagination';

const song = (source: string, id: string): Song => ({
  source,
  id,
  name: `${source}-${id}`,
  artist: 'artist',
  album: 'album',
});

describe('createSearchPage', () => {
  it('3,000 首历史歌曲只读一次身份，慢源插入当前页时保留前页顺序', () => {
    let reads = 0;
    const history = Array.from({ length: 3000 }, (_, index) => ({
      ...song('previous', String(index)),
      get id() { reads += 1; return index; },
    }));
    const merge = createSearchPage(history);
    const sources = ['qq', 'kuwo', 'netease'];
    for (const count of [1, 2, 3]) {
      const incoming = sources.slice(0, count).flatMap((source) =>
        Array.from({ length: 30 }, (_, index) => song(source, String(index))));
      const merged = merge(incoming);
      expect(merged.songs).toHaveLength(3000 + 30 * count);
      expect(merged.songs[2999]).toBe(history[2999]);
      expect(merged.songs.slice(3000)).toEqual(incoming);
      expect(reads).toBe(3000);
    }
  });

  it('deduplicates within and across pages while preserving cross-source ids', () => {
    const previous = [song('netease', '1'), song('qq', '2')];
    const incoming = [song('netease', '1'), song('qq', '1'), song('kuwo', '3'), song('kuwo', '3')];
    const result = createSearchPage(previous)(incoming);

    expect(result.songs.map((item) => `${item.source}:${item.id}`)).toEqual([
      'netease:1', 'qq:2', 'qq:1', 'kuwo:3',
    ]);
    expect(result.addedCount).toBe(2);
    expect(result.hasMore).toBe(true);
  });

  it('stops pagination when a non-empty page contains no new songs', () => {
    const previous = [song('netease', '1'), song('qq', '2')];
    const result = createSearchPage(previous)([song('qq', '2'), song('netease', '1')]);

    expect(result.songs).toEqual(previous);
    expect(result.addedCount).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  it('replaces old results on the first page and stops on an empty page', () => {
    const firstPage = createSearchPage()([song('qq', '1'), song('qq', '1')]);
    const emptyPage = createSearchPage(firstPage.songs)([]);

    expect(firstPage.songs.map((item) => `${item.source}:${item.id}`)).toEqual(['qq:1']);
    expect(firstPage.hasMore).toBe(true);
    expect(emptyPage.hasMore).toBe(false);
  });
});
