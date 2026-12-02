import { Song } from "../types";
import { FORBIDDEN_HEADERS } from "./config";
import { proxyFetch, proxyFetchJson, proxyFetchJsonWithValidator } from "./proxy";
import { qqMusicuFetch } from "./qq";
import { batchFetchKuwoCovers } from "./kuwo";
import { fixUrl, normalizeSongs } from "./utils";
import {
  PlaylistImportError,
  TUNEHUB_API_BASE,
  parsePlaylistImportInput,
  type ImportedPlaylistPayload,
  type PlaylistImportSource,
} from './playlistImportInput';

export {
  PLAYLIST_IMPORT_ERROR_MESSAGES,
  PLAYLIST_IMPORT_SOURCES,
  PlaylistImportError,
  TUNEHUB_API_BASE,
  getPlaylistImportErrorMessage,
  parsePlaylistImportInput,
  type ImportedPlaylistPayload,
  type PlaylistImportErrorCode,
} from './playlistImportInput';

// ==============================
// 在线歌单导入（与 Flutter 版 playlist_import_repository 对齐）
// 直连 netease / qq / kuwo 歌单接口，失败时回落 TuneHub methods 描述符。
// ==============================

// ==============================
// 直连：网易云歌单（v6 detail，tracks 截断时按 trackIds 分批补齐）
// ==============================

const NETEASE_SONG_DETAIL_BATCH = 100;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const asRecordArray = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

const neteaseSongFromTrack = (raw: unknown): Song => {
  const s = asRecord(raw) ?? {};
  const artists = Array.isArray(s.ar) ? s.ar : Array.isArray(s.artists) ? s.artists : [];
  const album = asRecord(s.al) ?? asRecord(s.album);
  return {
    id: String(s.id),
    name: String(s.name || ""),
    artist: artists.map((a) => String(asRecord(a)?.name ?? "")).join(", "),
    album: String(album?.name || ""),
    pic: fixUrl(String(album?.picUrl || "")),
    source: "netease" as const,
  };
};

const fetchNeteaseSongsByIds = async (ids: string[]): Promise<Song[]> => {
  const result: Song[] = [];
  for (let i = 0; i < ids.length; i += NETEASE_SONG_DETAIL_BATCH) {
    const batch = ids.slice(i, i + NETEASE_SONG_DETAIL_BATCH);
    try {
      const data = asRecord(await proxyFetchJson(
        `https://music.163.com/api/song/detail?ids=[${batch.join(",")}]`,
      ));
      const songs = data?.songs;
      if (Array.isArray(songs)) {
        result.push(...songs.map(neteaseSongFromTrack));
      }
    } catch {
      /* 跳过失败批次，部分结果依然可用 */
    }
  }
  return result;
};

const importNeteasePlaylist = async (
  id: string,
): Promise<ImportedPlaylistPayload | null> => {
  const data = asRecord(await proxyFetchJson(
    `https://music.163.com/api/v6/playlist/detail?id=${id}&n=1000`,
  ));
  const playlist = asRecord(data?.playlist);
  if (!playlist) return null;

  const tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
  const songs: Song[] = tracks.map(neteaseSongFromTrack);

  // tracks 被接口截断时，用 trackIds 走 song/detail 分批补齐
  const allTrackIds: string[] = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.map((t) => String(asRecord(t)?.id ?? "")).filter(Boolean)
    : [];
  if (allTrackIds.length > songs.length) {
    const existing = new Set(songs.map((s) => String(s.id)));
    const missing = allTrackIds.filter((tid) => !existing.has(tid));
    songs.push(...(await fetchNeteaseSongsByIds(missing)));
  }

  if (songs.length === 0) return null;
  return { name: String(playlist.name || id), songs };
};

// ==============================
// 直连：QQ 音乐歌单（srf_diss_info CgiGetDiss，单次最多 500 首）
// ==============================

const importQQPlaylist = async (
  id: string,
): Promise<ImportedPlaylistPayload | null> => {
  const numericId = /^\d+$/.test(id) ? Number(id) : id;
  const data = await qqMusicuFetch({
    module: "srf_diss_info.DissInfoServer",
    method: "CgiGetDiss",
    param: {
      disstid: numericId,
      dirid: 0,
      song_begin: 0,
      song_num: 500,
    },
  });
  if (!data) return null;

  const nested = asRecord(data.data);
  const list = asRecordArray(
    data.songlist ||
      data.songList ||
      nested?.songlist ||
      nested?.songList,
  );
  const songs = normalizeSongs(list, "qq");
  if (songs.length === 0) return null;

  const name =
    asRecord(data.dirinfo)?.title ||
    asRecord(data.dirInfo)?.title ||
    data.title ||
    data.name ||
    id;
  return { name: String(name), songs };
};

// ==============================
// 直连：酷我歌单（nplserver pl.svc，单引号 dict 容错）
// ==============================

const fetchTolerantJson = async (rawUrl: string): Promise<unknown> => {
  const resp = await proxyFetch(rawUrl);
  if (!resp) return null;
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    /* 继续尝试 */
  }
  try {
    return JSON.parse(text.replace(/'/g, '"'));
  } catch {
    /* 继续尝试 */
  }
  const m = text.match(/^\s*[\w.]+\s*\((.*)\)\s*;?\s*$/s);
  if (m?.[1]) {
    try {
      return JSON.parse(m[1]);
    } catch {
      /* 放弃 */
    }
  }
  return null;
};

const importKuwoPlaylist = async (
  id: string,
): Promise<ImportedPlaylistPayload | null> => {
  const data = asRecord(await fetchTolerantJson(
    `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=0&rn=500&encode=utf-8&keyset=pl2012&identity=kuwo`,
  ));
  if (!data) return null;

  const nested = asRecord(data.data);
  const list = asRecordArray(
    data.musiclist ||
      data.musicList ||
      data.list ||
      nested?.musiclist ||
      nested?.musicList ||
      nested?.list,
  );
  const songs = await batchFetchKuwoCovers(normalizeSongs(list, "kuwo"));
  if (songs.length === 0) return null;

  const name =
    data.title || data.name || asRecord(data.playlist)?.name || nested?.name || id;
  return { name: String(name), songs };
};

// ==============================
// TuneHub methods 兜底：拉取方法描述符 → 模板求值 → 执行实际请求
// 模板支持 {{id}}、{{parseInt(id)}}、{{a || b || 'c'}}
// ==============================

const evaluateTemplateExpression = (
  expression: string,
  variables: Record<string, string>,
): string | number => {
  const trimmed = expression.trim();

  if (trimmed.startsWith("parseInt(") && trimmed.endsWith(")")) {
    const key = trimmed.slice("parseInt(".length, -1).trim();
    const parsed = parseInt(variables[key] || "", 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  if (trimmed.includes("||")) {
    for (const segment of trimmed.split("||").map((s) => s.trim())) {
      const value = variables[segment];
      if (value) return value;
      const numeric = parseInt(segment, 10);
      if (!Number.isNaN(numeric) && /^\d+$/.test(segment)) return numeric;
      if (
        (segment.startsWith("'") && segment.endsWith("'")) ||
        (segment.startsWith('"') && segment.endsWith('"'))
      ) {
        return segment.slice(1, -1);
      }
    }
    return "";
  }

  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }

  return variables[trimmed] ?? "";
};

const replaceTemplates = (
  template: string,
  variables: Record<string, string>,
): string =>
  template.replace(/\{\{(.*?)\}\}/g, (_, expr: string) =>
    String(evaluateTemplateExpression(expr, variables)),
  );

const resolveTemplateValue = (
  value: unknown,
  variables: Record<string, string>,
): unknown => {
  if (typeof value === "string") {
    if (value.startsWith("{{") && value.endsWith("}}")) {
      return evaluateTemplateExpression(value.slice(2, -2), variables);
    }
    return replaceTemplates(value, variables);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateValue(item, variables));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        resolveTemplateValue(v, variables),
      ]),
    );
  }
  return value;
};

const extractImportSongList = (payload: unknown): Record<string, unknown>[] => {
  if (Array.isArray(payload)) return payload as Record<string, unknown>[];
  const record = asRecord(payload);
  if (!record) return [];

  const result = asRecord(record.result);
  const data = asRecord(record.data);
  const candidates = [
    record.tracks,
    record.songs,
    record.list,
    record.songlist,
    asRecord(record.playlist)?.tracks,
    result?.tracks,
    result?.songs,
    data?.songlist,
    data?.songList,
    asRecord(data?.song)?.list,
    asRecord(asRecord(record.toplist)?.data)?.songInfoList,
    record.musiclist,
    record.musicList,
    record.abslist,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate as Record<string, unknown>[];
    }
  }
  if (Array.isArray(record.data)) return record.data as Record<string, unknown>[];
  return [];
};

const extractImportPlaylistName = (payload: unknown): string | null => {
  const record = asRecord(payload);
  if (!record) return null;
  const candidate =
    record.name ||
    asRecord(record.info)?.name ||
    asRecord(record.playlist)?.name ||
    asRecord(record.data)?.name ||
    asRecord(record.result)?.name ||
    null;
  return candidate ? String(candidate) : null;
};

const importViaTuneHub = async (
  source: string,
  id: string,
): Promise<ImportedPlaylistPayload | null> => {
  const descriptorResp = await proxyFetchJsonWithValidator(
    `${TUNEHUB_API_BASE}/v1/methods/${source}/playlist`,
    {},
    (data): data is Record<string, unknown> => !!data && typeof data === "object",
  );
  const descriptor = asRecord(descriptorResp?.data);
  if (!descriptor) return null;

  const variables: Record<string, string> = { id };
  const method = String(descriptor.method || "GET").toUpperCase();

  let url = replaceTemplates(String(descriptor.url || ""), variables);
  if (!url) return null;
  const params = resolveTemplateValue(descriptor.params, variables);
  if (params && typeof params === "object") {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined) query.set(k, String(v));
    }
    const queryText = query.toString();
    if (queryText) url += (url.includes("?") ? "&" : "?") + queryText;
  }

  const headers: Record<string, string> = {};
  if (descriptor.headers && typeof descriptor.headers === "object") {
    for (const [k, v] of Object.entries(descriptor.headers)) {
      if (FORBIDDEN_HEADERS.includes(k.toLowerCase())) continue;
      headers[k] = replaceTemplates(String(v), variables);
    }
  }

  const body = resolveTemplateValue(descriptor.body, variables);
  const options: Omit<RequestInit, "credentials" | "mode"> = { method, headers };
  if (method !== "GET" && body !== null && body !== undefined) {
    const hasContentType = Object.keys(headers).some(
      (k) => k.toLowerCase() === "content-type",
    );
    if (typeof body === "string") {
      options.body = body;
    } else {
      options.body = JSON.stringify(body);
      if (!hasContentType) headers["Content-Type"] = "application/json";
    }
  }

  const resp = await proxyFetch(url, options);
  if (!resp) return null;
  const text = await resp.text();
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    const m = text.match(/^\s*[\w.]+\s*\((.*)\)\s*;?\s*$/s);
    if (m?.[1]) {
      try {
        payload = JSON.parse(m[1]);
      } catch {
        return null;
      }
    }
  }
  if (!payload) return null;

  const songs = normalizeSongs(extractImportSongList(payload), source);
  if (songs.length === 0) return null;
  return { name: String(extractImportPlaylistName(payload) || id), songs };
};

// ==============================
// 组合入口：直连优先 → TuneHub 兜底
// ==============================

const importDirect = (
  source: PlaylistImportSource,
  id: string,
): Promise<ImportedPlaylistPayload | null> => {
  if (source === "netease") return importNeteasePlaylist(id);
  if (source === "qq") return importQQPlaylist(id);
  return importKuwoPlaylist(id);
};

export const importPlaylist = async (
  source: string,
  input: string,
): Promise<ImportedPlaylistPayload> => {
  const parsed = parsePlaylistImportInput(source, input);

  let primaryError: unknown = null;
  try {
    const payload = await importDirect(parsed.source, parsed.id);
    if (payload && payload.songs.length > 0) return payload;
  } catch (error) {
    if (
      error instanceof PlaylistImportError &&
      error.code === "unsupportedSource"
    ) {
      throw error;
    }
    primaryError = error;
  }

  try {
    const payload = await importViaTuneHub(parsed.source, parsed.id);
    if (payload && payload.songs.length > 0) return payload;
  } catch (error) {
    console.warn("[PlaylistImport] TuneHub fallback failed:", error);
    if (primaryError) {
      throw new PlaylistImportError("network");
    }
  }

  throw new PlaylistImportError("emptyPlaylist");
};
