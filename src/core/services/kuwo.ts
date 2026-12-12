import { Song, TopList } from "../types";
import { base64ToBytes, bytesToBase64 } from '../utils/base64';
import { mergeLyricTracks } from "../utils/lyrics";
import { inflate } from "pako";
import { proxyFetchDecoded, proxyFetchJson, throwIfAborted } from "./proxy";
import { normalizeMusicUrl } from './musicUrl';
import { getPlatformSongDuration } from './songDuration';

// ==============================
// 酷我音乐 直连接口
// 通过 CORS 代理直接调用酷我 API
// ==============================

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

export const parseKuwoResponse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/'/g, '"'));
  }
};

const cleanText = (value: unknown) => typeof value === 'string'
  ? value.replace(/&nbsp;/g, ' ').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&').trim() : '';

const trackId = (value: unknown) => {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const id = String(value).trim().replace(/^MUSIC_/, '');
  return /^[1-9]\d*$/.test(id) ? id : '';
};

const kuwoSongs = (list: unknown[]): Song[] => {
  const songs: Song[] = [];
  for (const item of list) {
    const record = asRecord(item);
    if (!record) continue;
    const name = cleanText(record.SONGNAME || record.NAME || record.name);
    if (!name) continue;
    const artist = cleanText(record.ARTIST || record.artist);
    const album = cleanText(record.ALBUM || record.album);
    const durationSeconds = getPlatformSongDuration(record, 'kuwo');
    const id = trackId(record.MUSICRID) || trackId(record.DC_TARGETID) || trackId(record.id);
    songs.push({
      id: id || `temp_${JSON.stringify([name, artist, album, durationSeconds])}`,
      name, artist, album, source: 'kuwo', pic: '',
      ...(durationSeconds ? { durationSeconds } : {}),
    });
  }
  return songs;
};

export const searchKuwo = async (
  keyword: string,
  page: number,
  limit: number,
  signal?: AbortSignal,
): Promise<Song[]> => {
  const pn = page - 1; // 旧版 API 页码从 0 开始
  const rawUrl = `http://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&itemset=web_2013&pn=${pn}&rn=${limit}&encoding=utf8&rformat=json&moession=1&vkey=VKEY`;
  const songs = await proxyFetchDecoded(rawUrl, async (response) => {
    const list = asRecord(parseKuwoResponse(await response.text()))?.abslist;
    return Array.isArray(list) ? kuwoSongs(list) : null;
  }, signal);
  if (!songs) throw new Error('酷我搜索响应不可用');
  return songs;
};

// ==============================
// 酷我榜单
// ==============================

/**
 * 常用酷我排行榜硬编码列表（榜单 ID 稳定，封面通过 kbangserver 动态获取）。
 */
const KUWO_POPULAR_CHARTS: Array<{ id: string; name: string; pic: string }> = [
  { id: "93", name: "酷我飙升榜", pic: "" },
  { id: "17", name: "酷我新歌榜", pic: "" },
  { id: "16", name: "酷我热歌榜", pic: "" },
  { id: "158", name: "抖音热歌榜", pic: "" },
  { id: "284", name: "Billboard榜", pic: "" },
  { id: "264", name: "酷我民谣榜", pic: "" },
  { id: "145", name: "会员畅听榜", pic: "" },
];

/**
 * 酷我榜单列表：并行请求每个榜单的封面（kbangserver v9_pic2 字段），
 * 封面获取失败时降级为空字符串。
 */
export const getKuwoTopLists = async (): Promise<TopList[]> => {
  const chartsWithCovers = await Promise.all(
    KUWO_POPULAR_CHARTS.map(async (c) => {
      try {
        const data = asRecord(await proxyFetchJson(
          `http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&type=bang&data=content&id=${c.id}&pn=0&rn=1`,
        ));
        const pic = String(data?.v9_pic2 || data?.pic || "");
        return { ...c, pic };
      } catch {
        return c;
      }
    }),
  );

  return chartsWithCovers.map(({ id, name, pic }) => {
    const picUrl = normalizeMusicUrl(pic);
    return { id, name, updateFrequency: '每日更新', picUrl, coverImgUrl: picUrl };
  });
};

export const getKuwoTopListDetail = async (
  id: string | number,
): Promise<Song[]> => {
  const data = asRecord(await proxyFetchJson(
    `http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=0&rn=30&type=bang&data=content&id=${id}`,
  ));
  const list = data?.musiclist;
  return Array.isArray(list) ? kuwoSongs(list) : [];
};

// ==============================
// 酷我歌词
// ==============================

const KUWO_LRCX_KEY = new TextEncoder().encode("yeelion");

const buildKuwoNewLyricToken = (id: string | number): string => {
  const rid = /^\d+$/.test(String(id)) ? `MUSIC_${id}` : String(id);
  const params = `user=313928,MUSIC_9.1.1.8_W6,kwmusic_web_6 (1).exe,KwMusic&requester=localhost&req=1&rid=${rid}&lrcx=1&olrc=1`;
  const input = new TextEncoder().encode(params);
  const output = new Uint8Array(input.length);

  // index < input.length 且 KUWO_LRCX_KEY 非空，下标访问恒有效。
  for (let index = 0; index < input.length; index++) {
    output[index] = input[index]! ^ KUWO_LRCX_KEY[index % KUWO_LRCX_KEY.length]!;
  }

  return bytesToBase64(output);
};

const findByteSequence = (bytes: Uint8Array, sequence: number[]): number => {
  for (let index = 0; index <= bytes.length - sequence.length; index++) {
    if (sequence.every((byte, offset) => bytes[index + offset] === byte)) {
      return index;
    }
  }
  return -1;
};

const decryptKuwoLrcx = (payload: ArrayBuffer): string => {
  try {
    const bytes = new Uint8Array(payload);
    const separatorIndex = findByteSequence(bytes, [13, 10, 13, 10]);
    const body = separatorIndex >= 0 ? bytes.slice(separatorIndex + 4) : bytes;
    const base64Text = new TextDecoder("utf-8").decode(inflate(body));
    const content = base64ToBytes(base64Text.trim());

    // index < content.length 且 KUWO_LRCX_KEY 非空，下标访问恒有效。
    for (let index = 0; index < content.length; index++) {
      content[index] = content[index]! ^ KUWO_LRCX_KEY[index % KUWO_LRCX_KEY.length]!;
    }

    return new TextDecoder("gb18030").decode(content);
  } catch {
    return "";
  }
};

const parseKuwoLrcxAsKaraoke = (lrcx: string): string => {
  const kuwoMarker = lrcx.match(/^\[kuwo:([0-7]+)\]/m)?.[1];
  if (!kuwoMarker) return "";

  const kuwo = parseInt(kuwoMarker, 8);
  const k1 = Math.floor(kuwo / 10);
  const k2 = kuwo % 10;
  if (!k1 || !k2) return "";

  const output: string[] = [];

  for (const rawLine of lrcx.split(/\r?\n/)) {
    const lineMatch = rawLine.trim().match(/^\[(\d+):(\d+)\.(\d+)\](.*)$/);
    if (!lineMatch) continue;

    const [, minPart = "0", secPart = "0", msPart = "0", content = ""] = lineMatch;
    const lineStart =
      Number(minPart) * 60 * 1000 +
      Number(secPart) * 1000 +
      Number(msPart.padEnd(3, "0").slice(0, 3));
    const words: Array<{ start: number; duration: number; text: string }> = [];

    for (const wordMatch of content.matchAll(/<(\d+),(-?\d+)>([^<]+)/g)) {
      const v1 = Number(wordMatch[1]);
      const v2 = Number(wordMatch[2]);
      const start = (v1 + v2) / (k1 * 2);
      const duration = (v1 - v2) / (k2 * 2);
      const text = wordMatch[3] || "";

      if (
        text &&
        Number.isFinite(start) &&
        Number.isFinite(duration) &&
        duration > 0
      ) {
        words.push({ start, duration, text });
      }
    }

    if (words.length === 0) continue;

    const lineDuration = Math.max(
      ...words.map((word) => word.start + word.duration),
    );
    const lyricText = words
      .map((word) => `(${Math.round(lineStart + word.start)},${Math.round(word.duration)},0)${word.text}`)
      .join("");
    output.push(`[${Math.round(lineStart)},${Math.round(lineDuration)}]${lyricText}`);
  }

  return output.join("\n");
};

const fetchKuwoLrcxKaraoke = async (
  id: string | number,
  signal?: AbortSignal,
): Promise<string> => {
  const rawUrl = `http://newlyric.kuwo.cn/newlyric.lrc?${buildKuwoNewLyricToken(id)}`;

  return await proxyFetchDecoded(rawUrl, async (response) =>
    parseKuwoLrcxAsKaraoke(decryptKuwoLrcx(await response.arrayBuffer())) || null, signal) ?? '';
};

/**
 * 酷我歌词获取：
 * 1. 优先使用 openapi/v1/www/lyric/getlyric（兼容性更好）
 * 2. 降级到 m.kuwo.cn/newh5/singles/songinfoandlrc（httpsStatus=1 防止 301 重定向）
 *
 * 歌词格式：将 lrclist 转换为标准 LRC 时间轴格式（[mm:ss.xx]text）。
 * @param id 歌曲 ID
 */
export const fetchKuwoLyrics = async (
  id: string | number,
  signal?: AbortSignal,
): Promise<string> => {
  try {
    let lrcList: unknown = null;
    const karaokePromise = fetchKuwoLrcxKaraoke(id, signal);
    // 主歌词请求先失败时避免逐字歌词请求成为 unhandled rejection
    karaokePromise.catch(() => {});

    // 优先：openapi 端点（兼容性更好）
    const openApiResp = asRecord(await proxyFetchJson(
      `https://kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=${id}`,
      8000,
      signal,
    ));
    const openApiList = asRecord(openApiResp?.data)?.lrclist;
    if (openApiList) {
      lrcList = openApiList;
    } else {
      // 降级：songinfoandlrc（httpsStatus=1 防止 301 重定向）
      const fallbackResp = asRecord(await proxyFetchJson(
        `http://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${id}&httpsStatus=1`,
        8000,
        signal,
      ));
      const fallbackList = asRecord(fallbackResp?.data)?.lrclist;
      if (fallbackList) {
        lrcList = fallbackList;
      }
    }

    const main = Array.isArray(lrcList)
      ? lrcList.map((raw) => {
        const l = asRecord(raw) ?? {};
        const t = parseFloat(String(l.time || "0"));
        const min = Math.floor(t / 60).toString().padStart(2, "0");
        const sec = (t % 60).toFixed(2).padStart(5, "0");
        return `[${min}:${sec}]${String(l.lineLyric || "")}`;
      })
      .join("\n")
      : "";
    const karaoke = await karaokePromise;

    return mergeLyricTracks({
      main,
      karaoke,
      source: "kuwo",
    });
  } catch {
    throwIfAborted(signal);
    return "";
  }
};
