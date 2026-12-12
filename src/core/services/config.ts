import type { LocalServerInfo } from "../ipc/types";

/** GD Studio 音源 API 地址（搜索 / 播放链接 / 歌词 / 封面） */
export const GD_STUDIO_API_BASE = "https://music-api.gdstudio.xyz/api.php";

/**
 * 代理透传时需要过滤掉的请求头列表。
 * 浏览器禁止 JS 设置这些头，CORS 代理转发时也必须跳过，
 * 否则会触发目标服务器的安全拦截或导致预检失败。
 */
export const FORBIDDEN_HEADERS = [
  "user-agent",
  "referer",
  "host",
  "origin",
  "cookie",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "connection",
  "content-length",
];

export type { LocalServerInfo };

/** 本地服务器令牌请求头（<audio> 等无法设头的场景改用 `token` 查询参数）。 */
export const LOCAL_SERVER_TOKEN_HEADER = "x-tunefree-token";

let endpoint = { base: 'http://127.0.0.1:3002', token: '' };

/** 用后端 `get_local_server_info` 的结果刷新所有本地服务器 URL 与令牌。 */
export const setLocalServerInfo = (info: LocalServerInfo): void => {
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) {
    throw new Error(`Invalid local server port: ${info.port}`);
  }

  endpoint = { base: `http://127.0.0.1:${info.port}`, token: info.token };
};

export const getLocalServerBase = (): string => endpoint.base;

export const localMediaUrl = (target: string): string =>
  `${endpoint.base}/api/cors-proxy?token=${encodeURIComponent(endpoint.token)}&url=${encodeURIComponent(target)}`;

/**
 * 发往本地服务器的 fetch 统一附加的请求头。
 * 浏览器 dev 环境 token 为空时不附加，避免无谓的 CORS 预检。
 */
export const buildLocalServerHeaders = (): Record<string, string> =>
  endpoint.token ? { [LOCAL_SERVER_TOKEN_HEADER]: endpoint.token } : {};
