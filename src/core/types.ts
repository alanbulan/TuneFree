
export interface Song {
  id: string | number;
  name: string;
  artist: string;
  album: string;
  /** 平台提供的录音时长（秒），歌词跨库匹配时与实际媒体时长共同校验。 */
  durationSeconds?: number;
  pic?: string;
  picId?: string;
  url?: string;
  urlId?: string;
  lrc?: string;
  lyricBundle?: {
    main?: string;
    translation?: string;
    romanization?: string;
    pronunciation?: string;
    karaoke?: string;
    source?: string;
  };
  lyricId?: string;
  source: 'netease' | 'qq' | 'kuwo' | string;
  /** 平台侧文件 hash（酷狗搜索得到，洛雪 kg 音源读 `musicInfo.hash`）。 */
  hash?: string;
  /** 平台侧专辑 id（部分音源接口按 albumId 取链接）。 */
  albumId?: string;
  /** QQ 媒体文件 MID，与歌曲 MID 不同，部分洛雪音源按它构造文件名。 */
  strMediaMid?: string;
  /** 音质 → hash 映射（洛雪 kg 音源读 `musicInfo._types`）。 */
  qualityHashes?: Record<string, { hash?: string; size?: number }>;
  types?: string[];
  recommendationReasons?: string[];
  recommendationSource?: 'local' | 'llm' | 'hybrid' | string;
  recommendationRequestId?: string;
  recommendationScore?: number;
}

const escapeSongKeyPart = (part: string | number): string => {
  const value = String(part);
  return value.includes(':') || value.includes('%')
    ? value.replace(/%/g, '%25').replace(/:/g, '%3A') : value;
};

export const getSongKey = (song: Pick<Song, 'id' | 'source'>): string =>
  `${escapeSongKeyPart(song.source)}:${escapeSongKeyPart(song.id)}`;

export const isSameSong = (
  a: Pick<Song, 'id' | 'source'> | null | undefined,
  b: Pick<Song, 'id' | 'source'> | null | undefined,
): boolean => {
  if (!a || !b) return false;
  return String(a.source) === String(b.source) && String(a.id) === String(b.id);
};

export type PlayMode = 'sequence' | 'loop' | 'shuffle';
export type AudioQuality = '128k' | '320k' | 'flac' | 'flac24bit';

export type { ParsedLyric } from "./utils/lyrics";

export interface Playlist {
  id: string;
  name: string;
  createTime: number;
  songs: Song[];
}

export interface TopList {
  id: string | number;
  name: string;
  updateFrequency?: string;
  picUrl?: string;
  coverImgUrl?: string; // Netease often uses this
}
