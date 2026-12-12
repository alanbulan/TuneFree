import type { AudioQuality } from '../types';

export type PlaybackCandidate =
  | { cacheKey: string; url: string }
  | { cacheKey: null; filepath: string };

export type PlaybackRetry = 'retryNoCors' | 'retryRefresh' | 'downgradeQuality';

export interface PlaybackAttempt {
  controller: AbortController | null;
  candidate: PlaybackCandidate | null;
  resumeTime: number;
  rejectedUrls: string[];
  excludedPaths: string[];
  refreshes: Partial<Record<AudioQuality, number>>;
}

export const createPlaybackAttempt = (): PlaybackAttempt => ({
  controller: null, candidate: null, resumeTime: 0, rejectedUrls: [], excludedPaths: [], refreshes: {},
});

export const pauseAttempt = (attempt: PlaybackAttempt): void => {
  attempt.controller?.abort();
  attempt.controller = null;
};

export const beginAttempt = (attempt: PlaybackAttempt): AbortSignal => {
  attempt.controller?.abort();
  attempt.controller = new AbortController();
  return attempt.controller.signal;
};
