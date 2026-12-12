import { getSongKey, type Song } from '../../../core/types';

export const createSearchPage = (previous: Song[] = []) => {
  const previousKeys = new Set(previous.map(getSongKey));
  return (incoming: Song[]) => {
    const seen = new Set<string>();
    const added = incoming.filter((song) => {
      const key = getSongKey(song);
      if (previousKeys.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const songs = !added.length ? previous : previous.length ? previous.concat(added) : added;
    return { songs, addedCount: added.length, hasMore: added.length > 0 };
  };
};
