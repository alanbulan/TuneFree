import type { AudioQuality } from '../types';
import { throwIfAborted } from './proxy';

export interface PreparedPlaybackMedia {
  url: string;
  dispose: () => void;
  spectrum?: (start: number, signal: AbortSignal) => AsyncGenerator<{ timestamp: number; data: ArrayBuffer }, void>;
}

export const isMacWebKit = (): boolean => /Macintosh/.test(navigator.userAgent)
  && /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent);

/** macOS WebKit can report the requested FLAC seek time while decoding a different frame. */
export const preparePlaybackMedia = async (
  url: string, quality: AudioQuality, signal: AbortSignal,
): Promise<PreparedPlaybackMedia> => {
  throwIfAborted(signal);
  const nativeFlac = isMacWebKit()
    && (quality === 'flac' || quality === 'flac24bit' || /\.flac(?:[?#]|%3f|%23|$)/i.test(url));
  if (!nativeFlac) return { url, dispose: () => {} };
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`无损音频读取失败 (${response.status})`);
  const file = await response.blob();
  const signature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  let media = file;
  let spectrum: PreparedPlaybackMedia['spectrum'];
  // Providers sometimes return MP3 for a requested lossless quality. Preserve the actual format.
  if (signature[0] === 0x66 && signature[1] === 0x4c && signature[2] === 0x61 && signature[3] === 0x43) {
    const { indexFlacForPlayback, flacSpectrumSegments } = await import('./flacContainer');
    media = await indexFlacForPlayback(file, signal);
    spectrum = (start, request) => flacSpectrumSegments(media, start, request);
  }
  throwIfAborted(signal);
  const objectUrl = URL.createObjectURL(media);
  return { url: objectUrl, spectrum, dispose: () => URL.revokeObjectURL(objectUrl) };
};
