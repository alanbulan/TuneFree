import { throwIfAborted } from './proxy';
import { Song, TopList } from "../types";
import {
  liveSearchPlatforms,
  getTopListDetail as getRegistryTopListDetail,
  getTopLists as getRegistryTopLists,
  searchSongs as searchRegistrySongs,
} from './sources/registry';

/**
 * 对外统一的音乐接口门面。
 *
 * 平台搜索、榜单、聚合等分发都从 `sources/registry.ts` 的 provider 声明派生，
 * 这里只做参数归一化与结果拼接，不再维护任何平台清单。
 */

export { getImgReferrerPolicy } from './utils';
export { getSongPlaybackUrl, getLyrics, parseSongFull } from './resolver';

const SEARCH_PAGE_LIMIT = 30;

/** 单平台搜索：由注册表决定哪个 provider 负责该平台。 */
export const searchSongs = async (
  keyword: string,
  platform: string,
  page: number = 1,
  signal?: AbortSignal,
): Promise<Song[]> => {
  throwIfAborted(signal);
  return searchRegistrySongs(keyword, platform, page, SEARCH_PAGE_LIMIT, signal);
};

export interface AggregateSearchOptions {
  signal?: AbortSignal;
  onPartial?: (songs: Song[], failedSources: string[]) => void;
}

const interleaveSearchResults = (results: Song[][]): Song[] => {
  const merged: Song[] = [];
  const maxLen = Math.max(0, ...results.map((result) => result.length));
  for (let index = 0; index < maxLen; index++) {
    for (const result of results) {
      const item = result[index];
      if (item) merged.push(item);
    }
  }
  return merged;
};

export const searchAggregate = async (
  keyword: string, page: number = 1, options: AggregateSearchOptions = {},
): Promise<Song[]> => {
  throwIfAborted(options.signal);
  const platforms = liveSearchPlatforms();
  const results: Song[][] = platforms.map(() => []);
  const failedSources: string[] = [];
  let merged: Song[] = [];
  await Promise.all(platforms.map(async (platform, index) => {
    let songs: Song[];
    try {
      songs = await searchSongs(keyword, platform, page, options.signal);
    } catch (error) {
      throwIfAborted(options.signal);
      failedSources.push(platform);
      console.warn(`搜索音源 ${platform} 失败`, error);
      options.onPartial?.(merged, [...failedSources]);
      return;
    }
    throwIfAborted(options.signal);
    if (!songs.length) return;
    results[index] = songs;
    if (options.onPartial) {
      merged = interleaveSearchResults(results);
      options.onPartial(merged, [...failedSources]);
    }
  }));
  throwIfAborted(options.signal);
  if (failedSources.length === platforms.length) throw new Error('所有搜索音源均暂不可用，请稍后重试');
  return options.onPartial ? merged : interleaveSearchResults(results);
};

export const getTopLists = async (platform: string): Promise<TopList[]> =>
  getRegistryTopLists(platform);

export const getTopListDetail = async (
  id: string | number,
  platform: string,
): Promise<Song[]> => getRegistryTopListDetail(id, platform);

export const triggerDownload = (url: string, filename: string): void => {
  if (!url) return;
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.target = "_blank";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};
