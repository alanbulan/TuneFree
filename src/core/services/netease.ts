import { Song, TopList } from "../types";
import { mergeLyricTracks } from "../utils/lyrics";
import { createLinkedAbort, proxyFetchJson, throwIfAborted } from "./proxy";
import { normalizeMusicUrl } from "./utils";
import { getPlatformSongDuration } from './songDuration';

// ==============================
// 网易云音乐 直连接口
// 通过 CORS 代理直接调用网易云 API
// ==============================

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const getLyricText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { lyric?: unknown }).lyric === "string") {
    return (value as { lyric: string }).lyric;
  }
  return "";
};

const formatNeteaseLyricTime = (timeMs: number): string => {
  const safeTime = Math.max(0, Math.round(timeMs));
  const minutes = Math.floor(safeTime / 60_000);
  const seconds = Math.floor((safeTime % 60_000) / 1000);
  const milliseconds = safeTime % 1000;
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}]`;
};

const parseNeteaseStructuredLyricLine = (line: string): { timeMs: number; text: string } | null => {
  if (!line.startsWith("{")) return null;

  try {
    const payload = JSON.parse(line) as {
      t?: unknown;
      c?: Array<{ tx?: unknown }>;
    };
    if (typeof payload.t !== "number" || !Number.isFinite(payload.t) || !Array.isArray(payload.c)) return null;

    const text = payload.c
      .map((item) => typeof item?.tx === "string" ? item.tx : "")
      .join("")
      .trim();
    return text ? { timeMs: Number(payload.t), text } : null;
  } catch {
    return null;
  }
};

const NETEASE_STRUCTURED_CREDIT_LABEL = /^(?:(?:洛天依)?调校|(?:洛天依)?調校|作[词詞]|作曲|编曲|編曲|原唱|翻唱|演唱|制作人|製作人|制作|製作|监制|監製|统筹|統籌|项目统筹|項目統籌|总策划|總策劃|企划|企劃|音乐营销|音樂營銷|和声(?:编写|編寫)?|和聲(?:编写|編寫)?|配唱制作人|配唱製作人|吉他|贝斯|貝斯|鼓|钢琴|鋼琴|键盘|鍵盤|弦乐|弦樂|乐器|樂器|混音(?:工程师|工程師|工程)?|母带(?:工程师|工程師|处理|處理)?|录音(?:工程师|工程師|工程)?|錄音(?:工程师|工程師|工程)?|人声编辑|人聲編輯|音频编辑|音頻編輯|出品人?|發行人?|发行人?|音乐发行|音樂發行|版权|版權|授权|授權|词曲版权归属\s*[-—–]?\s*(?:OP\s*\/\s*SP|OP|SP)?|詞曲版權歸屬\s*[-—–]?\s*(?:OP\s*\/\s*SP|OP|SP)?|特别鸣谢|特別鳴謝|OP|SP|ISRC)(?=\s*[:：]|\s+)/i;

const NETEASE_STRUCTURED_CREDIT_NOTICE = /^(?:【|\[)?(?:本歌曲已获得词曲正版授权|本歌曲已獲得詞曲正版授權|未经著作权人许可|未經著作權人許可)(?:[，,。；;：:\s].*)?(?:】|\])?$/;

const isNeteaseStructuredCredit = (text: string): boolean =>
  NETEASE_STRUCTURED_CREDIT_LABEL.test(text) || NETEASE_STRUCTURED_CREDIT_NOTICE.test(text);

const normalizeNeteaseLyricTrack = (
  raw: string,
  includeStructuredLines: boolean,
): string => raw
  .split(/\r?\n/)
  .flatMap((line) => {
    const structured = parseNeteaseStructuredLyricLine(line.trim());
    if (!structured) return line;
    if (isNeteaseStructuredCredit(structured.text)) return [];
    if (!includeStructuredLines) return [];
    return `${formatNeteaseLyricTime(structured.timeMs)}${structured.text}`;
  })
  .join("\n")
  .trim();

const buildNeteaseLyricV1Url = (id: string | number): string =>
  `https://music.163.com/api/song/lyric/v1?id=${id}&cp=false&lv=0&kv=0&tv=0&rv=0&yv=0&ytv=0&yrv=0`;

const buildNeteaseLyricLegacyUrl = (id: string | number): string =>
  `https://music.163.com/api/song/lyric?id=${id}&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1&ytv=-1`;

const fetchRetryableNetease = async (url: string, signal?: AbortSignal) => {
  let retry = true;
  const data = asRecord(await proxyFetchJson(url, 8000, signal, (failure) => {
    retry = failure !== 'limited' && failure !== 'rejected';
  }));
  return { data, retry };
};

const fetchNeteaseLyricJson = async (
  url: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> => {
  const { data, retry } = await fetchRetryableNetease(url, signal);
  if (data) return data;
  if (!retry) throw new Error('网易云歌词请求被拒绝');
  const linked = createLinkedAbort(signal, 5000);
  try {
    const resp = await fetch(url, { credentials: 'omit', signal: linked.signal });
    if (!resp.ok) { await resp.body?.cancel(); return null; }
    return asRecord(await resp.json());
  } catch {
    throwIfAborted(signal);
    return null;
  } finally { linked.cleanup(); }
};

const extractNeteaseLyricTracks = (data: Record<string, unknown> | null) => ({
  main: normalizeNeteaseLyricTrack(getLyricText(data?.lrc), true),
  translation: normalizeNeteaseLyricTrack(getLyricText(data?.tlyric), true),
  romanization: normalizeNeteaseLyricTrack(getLyricText(data?.romalrc), true),
  karaoke: normalizeNeteaseLyricTrack(
    getLyricText(data?.yrc) || getLyricText(data?.klyric),
    false,
  ),
});

const hasAnyLyricTrack = (tracks: ReturnType<typeof extractNeteaseLyricTracks>): boolean =>
  !!(tracks.main || tracks.translation || tracks.romanization || tracks.karaoke);

const mergeNeteaseLyricPayload = (tracks: ReturnType<typeof extractNeteaseLyricTracks>): string =>
  mergeLyricTracks({
    main: tracks.main,
    translation: tracks.translation,
    romanization: tracks.romanization,
    karaoke: tracks.karaoke,
    source: "netease",
  });

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const fetchNeteaseJsonWithRetry = async (
  url: string,
  isValid: (data: Record<string, unknown> | null) => boolean,
): Promise<Record<string, unknown> | null> => {
  const retryDelays = [180, 360, 720];

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    const { data, retry } = await fetchRetryableNetease(url);
    if (!retry) return null;
    if (isValid(data)) return data;
    const retryDelay = retryDelays[attempt];
    if (retryDelay !== undefined) {
      await wait(retryDelay);
    }
  }

  return null;
};

/**
 * 网易云搜索：cloudsearch/pc（未加密，支持分页）
 * @param keyword 搜索关键词
 * @param page    页码（从 1 开始）
 * @param limit   每页数量
 */
export const searchNetease = async (
  keyword: string,
  page: number,
  limit: number,
  signal?: AbortSignal,
): Promise<Song[]> => {
  const offset = (page - 1) * limit;
  const url = `https://music.163.com/api/cloudsearch/pc?s=${encodeURIComponent(keyword)}&type=1&offset=${offset}&limit=${limit}`;

  const data = asRecord(await proxyFetchJson(url, 8000, signal));
  const result = asRecord(data?.result);
  const songs = result?.songs;

  if (!Array.isArray(songs)) {
    if (data?.code === 200 && result?.songCount === 0) return [];
    throw new Error('网易云搜索响应不可用');
  }

  return songs.map((s: Record<string, unknown>) => {
    const ar = s.ar;
    const al = s.al;
    return {
      id: String(s.id),
      name: String(s.name ?? ""),
      artist: Array.isArray(ar) ? ar.map((a: Record<string, unknown>) => String(a.name ?? "")).join(", ") : "",
      album: typeof al === "object" && al !== null ? String((al as Record<string, unknown>).name ?? "") : "",
      pic: normalizeMusicUrl(typeof al === "object" && al !== null ? (al as Record<string, unknown>).picUrl as string : ""),
      source: "netease" as const,
      ...(getPlatformSongDuration(s, 'netease') ? { durationSeconds: getPlatformSongDuration(s, 'netease') } : {}),
    };
  });
};

/**
 * 网易云榜单列表：/api/toplist/detail
 * 返回所有可用排行榜的基本信息（ID、名称、封面）。
 */
export const getNeteaseTopLists = async (): Promise<TopList[]> => {
  const data = await fetchNeteaseJsonWithRetry(
    "https://music.163.com/api/toplist/detail",
    (value) => Array.isArray(value?.list),
  );
  const list = data?.list;

  if (!list || !Array.isArray(list)) return [];

  return list.map((item: Record<string, unknown>) => ({
    id: String(item.id),
    name: String(item.name ?? ""),
    updateFrequency: String(item.updateFrequency ?? ""),
    picUrl: normalizeMusicUrl(item.coverImgUrl as string || ""),
    coverImgUrl: normalizeMusicUrl(item.coverImgUrl as string || ""),
  }));
};

/**
 * 网易云榜单详情：/api/v6/playlist/detail
 * 获取指定榜单的前 30 首歌曲列表。
 * @param id 榜单 ID
 */
export const getNeteaseTopListDetail = async (
  id: string | number,
): Promise<Song[]> => {
  const url = `https://music.163.com/api/v6/playlist/detail?id=${id}&n=30`;
  const data = await fetchNeteaseJsonWithRetry(
    url,
    (value) => Array.isArray(asRecord(value?.playlist)?.tracks),
  );
  const tracks = asRecord(data?.playlist)?.tracks;

  if (!tracks || !Array.isArray(tracks)) return [];

  return tracks.map((s: Record<string, unknown>) => {
    const ar = s.ar;
    const al = s.al;
    return {
      id: String(s.id),
      name: String(s.name ?? ""),
      artist: Array.isArray(ar) ? ar.map((a: Record<string, unknown>) => String(a.name ?? "")).join(", ") : "",
      album: typeof al === "object" && al !== null ? String((al as Record<string, unknown>).name ?? "") : "",
      pic: normalizeMusicUrl(typeof al === "object" && al !== null ? (al as Record<string, unknown>).picUrl as string : ""),
      source: "netease" as const,
      ...(getPlatformSongDuration(s, 'netease') ? { durationSeconds: getPlatformSongDuration(s, 'netease') } : {}),
    };
  });
};

/**
 * 网易云歌词：优先使用 /api/song/lyric/v1 获取 yrc 逐字歌词。
 * 新版接口没有逐字轨道时，再回退旧 /api/song/lyric，避免遗漏旧接口仍可用的 yrc。
 * @param id 歌曲 ID
 */
export const fetchNeteaseLyrics = async (
  id: string | number,
  signal?: AbortSignal,
): Promise<string> => {
  try {
    const v1Data = await fetchNeteaseLyricJson(buildNeteaseLyricV1Url(id), signal);
    const v1Tracks = extractNeteaseLyricTracks(v1Data);

    if (v1Tracks.karaoke) {
      return mergeNeteaseLyricPayload(v1Tracks);
    }

    const legacyData = await fetchNeteaseLyricJson(buildNeteaseLyricLegacyUrl(id), signal);
    const legacyTracks = extractNeteaseLyricTracks(legacyData);

    if (legacyTracks.karaoke) {
      return mergeNeteaseLyricPayload(legacyTracks);
    }

    if (hasAnyLyricTrack(v1Tracks)) {
      return mergeNeteaseLyricPayload(v1Tracks);
    }

    return hasAnyLyricTrack(legacyTracks) ? mergeNeteaseLyricPayload(legacyTracks) : "";
  } catch {
    throwIfAborted(signal);
    return "";
  }
};
