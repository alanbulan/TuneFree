let generation = 0;
const listeners = new Set<() => void>();

/** Account and source changes share a generation so playback caches expire immediately. */
export const getPlaybackGeneration = (): number => generation;
export const subscribeSourceGeneration = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const invalidatePlayback = (): void => {
  generation += 1;
  for (const listener of listeners) listener();
};
