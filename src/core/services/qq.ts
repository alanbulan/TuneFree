import { Song, TopList } from "../types";
import { mergeLyricTracks } from "../utils/lyrics";
import { buildLocalServerHeaders, SELF_HOSTED_PROXY } from "./config";
import { createLinkedAbort, getProxies, throwIfAborted } from "./proxy";
import { fixUrl } from "./utils";
import { getPlatformSongDuration } from './songDuration';

// ==============================
// QQ 音乐 直连接口
// 统一通过 u.y.qq.com/cgi-bin/musicu.fcg 端点（移动客户端标识 ct=11）
// 直接通过 CORS 代理调用
// ==============================

/** musicu.fcg 请求公共头（模拟移动客户端） */
const QQ_COMM = {
  ct: 11,
  cv: 1003006,
  v: 1003006,
  os_ver: "12",
  phonetype: 0,
  buildnum: 166,
  tmeLoginType: 2,
} as const;

const MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
/** 经典桌面搜索接口：未登录即可返回结果（musicu 的搜索已不再可用）。 */
const SEARCH_URL = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const formatQQSingers = (singers: unknown): string =>
  Array.isArray(singers)
    ? singers.map((si) => String(asRecord(si)?.name ?? "")).join(", ")
    : "";

const decodeQQBase64 = (value: unknown): string => {
  if (typeof value !== "string" || !value) return "";

  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
};

const decodeXmlEntities = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const extractQrcLyricContent = (xml: string): string => {
  const content = xml.match(/\bLyricContent="([\s\S]*?)"\s*\/?>/)?.[1];
  return content ? decodeXmlEntities(content) : xml;
};

const decodeQQEncryptedQrc = async (value: unknown): Promise<string> => {
  if (typeof value !== "string" || !value) return "";

  try {
    if (!/^[a-fA-F0-9]+$/.test(value) || value.length % 16 !== 0) return "";
    // 动态加载 qrc-decoder，避免其自带的 pako@2 与主包的 pako@3 同时打进首屏包。
    const { decryptQrc } = await import("qrc-decoder");
    const decrypted = decryptQrc(value);
    return decrypted ? extractQrcLyricContent(decrypted) : "";
  } catch {
    return "";
  }
};

/**
 * 通用 QQ 音乐 musicu.fcg 请求封装。
 * 自动包裹 comm 头，通过代理列表轮询，返回 data.req.data（code=0 时）。
 * 失败或 code !== 0 时返回 null。
 *
 * @param reqBody  req 字段内容（module、method、param）
 */
export const qqMusicuFetch = async (
  reqBody: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> => {
  const body = {
    comm: QQ_COMM,
    req: reqBody,
  };
  const proxies = getProxies();

  for (const proxy of proxies) {
    const linked = createLinkedAbort(signal, 8000);
    try {
      const finalUrl = `${proxy}${encodeURIComponent(MUSICU_URL)}`;
      const isSelfProxy = proxy === SELF_HOSTED_PROXY;

      const resp = await fetch(finalUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(isSelfProxy ? buildLocalServerHeaders() : {}),
        },
        body: JSON.stringify(body),
        ...(isSelfProxy ? {} : { mode: "cors" as RequestMode }),
        credentials: "omit",
        signal: linked.signal,
      });

      if (!resp.ok) { await resp.body?.cancel(); continue; }
      const data = asRecord(await resp.json());
      const req = asRecord(data?.req);
      if (req?.code === 0) return asRecord(req.data);
    } catch {
      throwIfAborted(signal);
      /* 继续下一个代理 */
    } finally {
      linked.cleanup();
    }
  }

  return null;
};

/**
 * 搜索专用请求封装（GET + 查询串，同样走代理轮询）。
 *
 * 搜索**不能**用 `musicu.fcg`：该端点现在对未登录请求一律返回空列表
 * （移动端 comm 更是直接 2001），因此 `searchQQ` 会一直抛错、QQ 整个音源
 * 在聚合搜索里消失。经典桌面接口 `client_search_cp` 无需登录即有完整结果，
 * 且返回的字段（songmid / songid / strMediaMid / albummid）与解析链路一致。
 */
const qqSearchFetch = async (
  params: Record<string, string | number>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> => {
  const query = new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)]),
  ).toString();
  const target = `${SEARCH_URL}?${query}`;

  // 上游用业务码表达拒绝（例如 2001 表示匿名请求不被接受）。换代理不会改变这个
  // 结果，但代理本身也可能回一个带 code 的错误体，所以不立刻中断轮询，
  // 而是记下来，等所有代理都试完再带着码报错。
  let businessError: Error | null = null;

  for (const proxy of getProxies()) {
    const linked = createLinkedAbort(signal, 8000);
    try {
      const finalUrl = `${proxy}${encodeURIComponent(target)}`;
      const isSelfProxy = proxy === SELF_HOSTED_PROXY;

      const resp = await fetch(finalUrl, {
        method: "GET",
        headers: {
          ...(isSelfProxy ? buildLocalServerHeaders() : {}),
        },
        ...(isSelfProxy ? {} : { mode: "cors" as RequestMode }),
        credentials: "omit",
        signal: linked.signal,
      });

      if (!resp.ok) { await resp.body?.cancel(); continue; }
      const data = asRecord(await resp.json());
      const payload = asRecord(data?.data);
      if (data?.code === 0 && payload) return payload;
      if (typeof data?.code === "number" && data.code !== 0) {
        businessError = new Error(`QQ 音乐搜索失败（业务码 ${data.code}）`);
      }
    } catch {
      throwIfAborted(signal);
      /* 继续下一个代理 */
    } finally {
      linked.cleanup();
    }
  }

  if (businessError) throw businessError;
  return null;
};

// ==============================
// 搜索
// ==============================

/**
 * QQ 音乐搜索：使用 musicu.fcg DoSearchForQQMusicDesktop（移动客户端标识）。
 * 返回标准化的 Song 列表，封面通过 albumMid 构造高清 URL。
 *
 * @param keyword 搜索关键词
 * @param page    页码（从 1 开始）
 * @param limit   每页数量
 */
export const searchQQ = async (
  keyword: string,
  page: number,
  limit: number,
  signal?: AbortSignal,
): Promise<Song[]> => {
  const data = await qqSearchFetch({
    format: "json",
    p: page,
    n: limit,
    w: keyword,
  }, signal);

  const songSection = asRecord(data?.song);
  const songs = songSection?.list;
  if (!Array.isArray(songs)) {
    if (songSection?.totalnum === 0) return [];
    throw new Error('QQ 音乐搜索响应不可用');
  }

  return songs.map((raw) => {
    const s = asRecord(raw) ?? {};
    const albummid = typeof s.albummid === "string" ? s.albummid : "";
    const durationSeconds = getPlatformSongDuration(s, 'qq');
    return {
      id: String(s.songmid || s.songid || ""),
      lyricId: s.songid ? String(s.songid) : undefined,
      // strMediaMid 才是媒体文件 MID，解析播放地址时必须用它。
      strMediaMid: typeof s.strMediaMid === "string" ? s.strMediaMid
        : typeof s.media_mid === "string" ? s.media_mid
        : undefined,
      name: String(s.songname || ""),
      artist: formatQQSingers(s.singer),
      album: String(s.albumname || ""),
      pic: albummid
        ? fixUrl(
            `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albummid}.jpg`,
          )
        : "",
      source: "qq" as const,
      ...(durationSeconds ? { durationSeconds } : {}),
    };
  });
};

// ==============================
// 排行榜
// ==============================

/**
 * QQ 音乐榜单列表：通过 musicToplist.ToplistInfoServer GetAll 接口。
 * 响应包含 group 数组，每组有 toplist 子数组，展平后返回。
 */
export const getQQTopLists = async (): Promise<TopList[]> => {
  const data = await qqMusicuFetch({
    module: "musicToplist.ToplistInfoServer",
    method: "GetAll",
    param: {},
  });
  if (!data) return [];

  const groups = Array.isArray(data.group)
    ? data.group
    : Array.isArray(data.groupList)
      ? data.groupList
      : [];
  const allLists: TopList[] = [];

  for (const rawGroup of groups) {
    const g = asRecord(rawGroup) ?? {};
    const toplists = Array.isArray(g.toplist)
      ? g.toplist
      : Array.isArray(g.topList)
        ? g.topList
        : Array.isArray(g.list)
          ? g.list
          : [];
    for (const rawItem of toplists) {
      const item = asRecord(rawItem) ?? {};
      const cover = String(item.frontPicUrl || item.headPicUrl || item.musichallPicUrl || "");
      allLists.push({
        id: String(item.topId),
        name: String(item.title || item.name || ""),
        updateFrequency: String(item.period || ""),
        picUrl: fixUrl(cover),
        coverImgUrl: fixUrl(cover),
      });
    }
  }

  return allLists;
};

/**
 * QQ 音乐榜单详情：通过 musicToplist.ToplistInfoServer GetDetail 接口。
 * 获取指定榜单前 100 首歌曲（API 最大值）。
 *
 * @param topId 榜单 ID
 */
export const getQQTopListDetail = async (
  topId: string | number,
): Promise<Song[]> => {
  const data = await qqMusicuFetch({
    module: "musicToplist.ToplistInfoServer",
    method: "GetDetail",
    param: { topId: Number(topId), offset: 0, num: 100 },
  });
  if (!data) return [];

  // songInfoList 可能在 data.data 或直接在 data 下
  const nested = asRecord(data.data);
  const songs = nested?.songInfoList ?? data.songInfoList;

  if (!Array.isArray(songs) || songs.length === 0) return [];

  return songs.map((raw) => {
    const s = asRecord(raw) ?? {};
    const file = asRecord(s.file);
    const album = asRecord(s.album);
    const albumMid = typeof album?.mid === "string" ? album.mid : "";
    const durationSeconds = getPlatformSongDuration(s, 'qq');
    return {
      id: String(s.mid || s.id || ""),
      lyricId: s.id ? String(s.id) : undefined,
      strMediaMid: typeof file?.media_mid === 'string' ? file.media_mid : undefined,
      name: String(s.title || s.name || ""),
      artist: formatQQSingers(s.singer),
      album: String(album?.title || album?.name || ""),
      pic: albumMid
        ? fixUrl(
            `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumMid}.jpg`,
          )
        : "",
      source: "qq" as const,
      ...(durationSeconds ? { durationSeconds } : {}),
    };
  });
};

// ==============================
// 歌词
// ==============================

/**
 * QQ 音乐歌词：通过 musicu.fcg music.musichallSong.PlayLyricInfo 接口。
 * 返回 Base64 解码后的 LRC 文本（原文 + 译文，如有）。
 *
 * 注意：旧版 fcg_query_lyric_new 接口在 CORS 代理下返回 -1310 错误，
 * 必须使用此 musicu.fcg 统一接口。
 *
 * @param id 歌曲 MID（字母数字格式，如 "002Zkt5S2z8JZx"）
 */
export const fetchQQLyrics = async (
  id: string | number,
  signal?: AbortSignal,
): Promise<string> => {
  try {
    const numericId = /^\d+$/.test(String(id)) ? Number(id) : 0;
    const data = await qqMusicuFetch({
      module: "music.musichallSong.PlayLyricInfo",
      method: "GetPlayLyricInfo",
      param: {
        songMID: String(id),
        songID: numericId,
        crypt: 0,
        qrc: 1,
        trans: 1,
        roma: 1,
      },
    }, signal);

    if (!data) return "";

    const encryptedQrc = typeof data.qrc === "number" && data.qrc === 1;
    const karaoke = encryptedQrc ? await decodeQQEncryptedQrc(data.lyric) : "";
    const main = karaoke || decodeQQBase64(data.lyric);
    const trans = decodeQQBase64(data.trans);
    const romanization = decodeQQBase64(data.roma);

    return mergeLyricTracks({
      main,
      translation: trans,
      romanization,
      karaoke,
      source: "qq",
    });
  } catch {
    throwIfAborted(signal);
    return "";
  }
};
