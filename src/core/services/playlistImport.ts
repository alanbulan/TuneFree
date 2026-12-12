import type { Song } from "../types";
import { FORBIDDEN_HEADERS } from "./config";
import { proxyFetch, proxyFetchJson, proxyFetchJsonWithValidator } from "./proxy";
import { qqMusicuFetch } from "./qq";
import { parseKuwoResponse } from "./kuwo";
import { findId, fixUrl, normalizeSongs } from "./utils";
import { getPlatformSongDuration } from './songDuration';
import { stripRuntimeSongFields } from './songStorage';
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

const NETEASE_SONG_DETAIL_BATCH = 100;
const PAGE_SIZE = 500;
const MAX_SONGS = 10_000;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const asRecordArray = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

const totalCount = (raw: unknown): number | undefined => {
  if (raw === null || raw === undefined) return undefined;
  const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > MAX_SONGS) {
    throw new PlaylistImportError('remoteFormat');
  }
  return count;
};

const playlistResult = (
  name: string, songs: Song[], missing: number | null, unavailable: number, duplicates: number,
  retry?: () => Promise<ImportedPlaylistPayload>,
): ImportedPlaylistPayload => {
  if (missing === 0 && !unavailable && !duplicates) return { name, songs };
  return { name, songs, gaps: { missing, unavailable, duplicates, retry } };
};

const neteaseSongFromTrack = (track: Record<string, unknown>): Song | null => {
  if (!track.name || Number(asRecord(track.privilege)?.st ?? track.st) < 0) return null;
  const artists = asRecordArray(track.ar ?? track.artists);
  const album = asRecord(track.al ?? track.album);
  return {
    id: String(track.id),
    name: String(track.name),
    artist: artists.map((artist) => artist?.name).join(", "),
    album: String(album?.name || ""),
    pic: fixUrl(String(album?.picUrl || "")),
    source: "netease",
    durationSeconds: getPlatformSongDuration(track, 'netease'),
  };
};

const importNeteasePlaylist = (id: string, playlist: Record<string, unknown>) => {
  const tracks = asRecordArray(playlist.tracks);
  const order = asRecordArray(playlist.trackIds);
  const expected = totalCount(playlist.trackCount);
  const ids = (order.length ? order : tracks).map((item) => String(item?.id));
  const total = expected ?? ids.length;
  if (ids.length > MAX_SONGS || ids.some((key) => !/^[1-9]\d*$/.test(key))) throw new PlaylistImportError('remoteFormat');
  const keys = [...new Set(ids)];
  const byId = new Map<string, Song | null>();
  for (const track of tracks) if (track) byId.set(String(track.id), neteaseSongFromTrack(track));

  const complete = async (): Promise<ImportedPlaylistPayload> => {
    const pending = keys.filter((key) => !byId.has(key));
    for (let start = 0; start < pending.length; start += NETEASE_SONG_DETAIL_BATCH) {
      const batch = pending.slice(start, start + NETEASE_SONG_DETAIL_BATCH);
      const details = asRecord(await proxyFetchJson(
        `https://music.163.com/api/song/detail?ids=[${batch.join(',')}]`,
      ).catch(() => null));
      const requested = new Set(batch);
      for (const track of asRecordArray(details?.songs)) {
        const key = String(track?.id);
        if (requested.has(key)) byId.set(key, neteaseSongFromTrack(track));
      }
    }
    const songs: Song[] = [];
    let unavailable = 0;
    for (const key of keys) {
      const track = byId.get(key);
      if (track) songs.push(track);
      else if (track === null) unavailable++;
    }
    const unresolved = keys.length - songs.length - unavailable;
    const missing = total < ids.length || (!order.length && expected === undefined)
      ? null : total - ids.length + unresolved;
    return playlistResult(String(playlist.name || id), songs, missing, unavailable, ids.length - keys.length,
      unresolved ? complete : undefined);
  };
  return complete();
};

const unwrapJsonp = (text: string) => text.match(/^\s*[\w.]+\s*\((.*)\)\s*;?\s*$/s)?.[1] ?? text;

const fetchPage = async (source: 'qq' | 'kuwo', id: string, offset: number, page: number) => {
  if (source === 'qq') {
    return qqMusicuFetch({
      module: 'srf_diss_info.DissInfoServer', method: 'CgiGetDiss',
      param: { disstid: /^\d+$/.test(id) ? Number(id) : id, dirid: 0, song_begin: offset, song_num: PAGE_SIZE },
    });
  }
  const response = await proxyFetch(
    `https://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=${page}&rn=${PAGE_SIZE}&encode=utf-8&keyset=pl2012&identity=kuwo`,
  );
  return response?.ok ? asRecord(parseKuwoResponse(unwrapJsonp(await response.text()))) : null;
};

const importSongs = (rows: Record<string, unknown>[], source: string): Song[] => {
  const valid = rows.flatMap((row) => {
    const track = asRecord(row?.songInfo ?? row?.data ?? row);
    if (!track || !(track.name || track.title || track.songname)) return [];
    const key = findId(track, source);
    if (!key || !/^[\w-]+$/.test(key)) return [];
    if (source === 'kuwo') {
      const rid = key.replace(/^MUSIC_/, '');
      return /^[1-9]\d*$/.test(rid) ? [{ ...track, rid }] : [];
    }
    return [track];
  });
  return normalizeSongs(valid, source).map(stripRuntimeSongFields);
};

const importPaged = (source: 'qq' | 'kuwo', id: string) => {
  const songs = new Map<string, Song>();
  let name = id;
  let total: number | undefined;
  let unavailable = 0;
  let duplicates = 0;
  let offset = 0;
  let page = 0;
  const resume = async (): Promise<ImportedPlaylistPayload> => {
    const interrupted = () => playlistResult(name, [...songs.values()], total && total > offset ? total - offset : null,
      unavailable, duplicates, resume);
    while (page < 100 && offset < MAX_SONGS) {
      const data = await fetchPage(source, id, offset, page).catch((error) => {
        if (!page) throw error;
        return null;
      });
      if (!data) return interrupted();
      const nested = asRecord(data.data);
      const info = asRecord(data.dirinfo ?? data.dirInfo ?? nested?.dirinfo);
      const nextTotal = totalCount(data.total_song_num ?? nested?.total_song_num ?? info?.songnum ?? data.total ?? nested?.total);
      if (total !== undefined && nextTotal !== undefined && total !== nextTotal) return interrupted();
      total ??= nextTotal;
      if (!page) name = String(info?.title || data.title || data.name || asRecord(data.playlist)?.name || nested?.name || id);
      const raw = data.songlist ?? data.songList ?? nested?.songlist ?? nested?.songList ?? data.musiclist ?? data.musicList
        ?? data.list ?? nested?.musiclist ?? nested?.musicList ?? nested?.list;
      if (!Array.isArray(raw)) return interrupted();
      const rows = asRecordArray(raw);
      const more = data.hasmore ?? nested?.hasmore;
      const hasMore = more === true || more === 1 || more === '1';
      if (!rows.length && (hasMore || total !== undefined && offset < total)) return interrupted();
      if (offset + rows.length > (total ?? MAX_SONGS)) return interrupted();
      const batch = importSongs(rows, source);
      if (batch.length && batch.every((song) => songs.has(String(song.id)))) return interrupted();
      unavailable += rows.length - batch.length;
      for (const song of batch) {
        const key = String(song.id);
        if (songs.has(key)) duplicates++;
        else songs.set(key, song);
      }
      offset += rows.length;
      page++;
      if (total !== undefined ? offset === total : !hasMore && (more !== undefined || rows.length < PAGE_SIZE)) {
        const unverified = hasMore || (total === undefined && more === undefined && rows.length > 0);
        return playlistResult(name, [...songs.values()], unverified ? null : 0, unavailable, duplicates);
      }
    }
    return playlistResult(name, [...songs.values()], total === undefined ? null : total - offset, unavailable, duplicates);
  };
  return resume();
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
  if (!resp?.ok) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(unwrapJsonp(await resp.text()));
  } catch {
    return null;
  }
  const record = asRecord(payload);
  const playlist = asRecord(record?.playlist);
  if (source === 'netease' && Array.isArray(playlist?.trackIds)) return importNeteasePlaylist(id, playlist);
  const rows = extractImportSongList(payload);
  const songs = importSongs(rows, source);
  if (songs.length === 0) return null;
  const unique = new Map(songs.map((song) => [song.id, song]));
  const total = totalCount(record?.total ?? record?.total_song_num ?? playlist?.trackCount);
  return playlistResult(extractImportPlaylistName(payload) || id, [...unique.values()],
    total !== undefined && total >= rows.length ? total - rows.length : null, rows.length - songs.length, songs.length - unique.size);
};

// ==============================
// 组合入口：直连优先 → TuneHub 兜底
// ==============================

const importDirect = async (source: PlaylistImportSource, id: string): Promise<ImportedPlaylistPayload | null> => {
  if (source !== 'netease') return importPaged(source, id);
  const data = asRecord(await proxyFetchJson(`https://music.163.com/api/v6/playlist/detail?id=${id}&n=1000`));
  const playlist = asRecord(data?.playlist);
  return playlist ? importNeteasePlaylist(id, playlist) : null;
};

export const importPlaylist = async (
  source: string,
  input: string,
): Promise<ImportedPlaylistPayload> => {
  const parsed = parsePlaylistImportInput(source, input);

  let primaryError: unknown = null;
  try {
    const payload = await importDirect(parsed.source, parsed.id);
    if (payload && (payload.songs.length || payload.gaps?.missing || payload.gaps?.unavailable)) return payload;
  } catch (error) {
    if (error instanceof PlaylistImportError) throw error;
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
