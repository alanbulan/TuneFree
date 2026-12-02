use crate::api::{read_bounded_bytes, BoundedReadError};
use crate::server::ServerState;
use axum::{
    body::{to_bytes, Body},
    extract::{Query, Request, State},
    http::{HeaderMap, HeaderName, Method, StatusCode},
    response::{IntoResponse, Response},
    RequestExt,
};
use serde::Deserialize;
use std::collections::HashSet;

const MAX_PROXY_REQUEST_BYTES: usize = 10 * 1024 * 1024;
const MAX_PROXY_API_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
/// 媒体流代理单次响应体上限（256 MiB），避免恶意或异常上游无限流式传输。
pub(crate) const MAX_PROXY_MEDIA_RESPONSE_BYTES: usize = 256 * 1024 * 1024;

const FORWARDED_REQUEST_HEADERS: [&str; 6] = [
    "content-type",
    "accept",
    "range",
    "if-range",
    "if-none-match",
    "if-modified-since",
];

const BLOCKED_RESPONSE_HEADERS: [&str; 13] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "set-cookie",
    "set-cookie2",
    "access-control-allow-origin",
    "access-control-allow-credentials",
];

fn collect_forwarded_request_headers(headers: &HeaderMap) -> HeaderMap {
    let mut forwarded = HeaderMap::new();
    for name in FORWARDED_REQUEST_HEADERS {
        if let Some(value) = headers.get(name) {
            forwarded.insert(HeaderName::from_static(name), value.clone());
        }
    }
    forwarded
}

fn connection_header_tokens(headers: &HeaderMap) -> HashSet<String> {
    headers
        .get_all("connection")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .collect()
}

fn should_forward_response_header(name: &HeaderName, connection_tokens: &HashSet<String>) -> bool {
    let normalized = name.as_str();
    !BLOCKED_RESPONSE_HEADERS.contains(&normalized)
        && !connection_tokens.contains(normalized)
        && !normalized.starts_with("access-control-")
}

/// 仅允许精确匹配的 API 主机（禁止泛子域访问 gdstudio / sayqz 等第三方服务）。
const EXACT_ALLOWED_HOSTS: [&str; 22] = [
    "music.163.com",
    "interface.music.163.com",
    "interface3.music.163.com",
    "u.y.qq.com",
    "c.y.qq.com",
    "shc.y.qq.com",
    "y.gtimg.cn",
    "search.kuwo.cn",
    "www.kuwo.cn",
    "artistpicserver.kuwo.cn",
    "kbangserver.kuwo.cn",
    "kwcdn.kuwo.cn",
    "mobi.kuwo.cn",
    "nmobi.kuwo.cn",
    "musicpay.kuwo.cn",
    "m.kuwo.cn",
    "music-api.gdstudio.xyz",
    "music.gdstudio.org",
    "music-api.gdstudio.org",
    "tunehub.sayqz.com",
    "complexsearch.kugou.com",
    "c.musicapp.migu.cn",
];

/// 允许精确匹配及点边界子域匹配的媒体 CDN 主机。
const SUFFIX_ALLOWED_HOSTS: [&str; 5] = [
    "kuwo.cn",
    "sycdn.kuwo.cn",
    "hdslb.com",
    "music.126.net",
    "qqmusic.qq.com",
];

/// Whitelist of host domains exposed by `/api/allowed-hosts` for frontend startup checks.
const ALLOWED_HOSTS: [&str; 27] = [
    "music.163.com",
    "interface.music.163.com",
    "interface3.music.163.com",
    "u.y.qq.com",
    "c.y.qq.com",
    "shc.y.qq.com",
    "y.gtimg.cn",
    "search.kuwo.cn",
    "www.kuwo.cn",
    "kuwo.cn",
    "artistpicserver.kuwo.cn",
    "kbangserver.kuwo.cn",
    "kwcdn.kuwo.cn",
    "mobi.kuwo.cn",
    "nmobi.kuwo.cn",
    "musicpay.kuwo.cn",
    "m.kuwo.cn",
    "music-api.gdstudio.xyz",
    "music.gdstudio.org",
    "music-api.gdstudio.org",
    "tunehub.sayqz.com",
    "complexsearch.kugou.com",
    "c.musicapp.migu.cn",
    "hdslb.com",
    "music.126.net",
    "qqmusic.qq.com",
    "sycdn.kuwo.cn",
];

/// Returns the proxy host whitelist for the `/api/allowed-hosts` endpoint,
/// letting the frontend self-check instead of keeping a manual copy.
pub(crate) fn allowed_hosts() -> &'static [&'static str] {
    &ALLOWED_HOSTS
}

fn matches_dot_boundary(host: &str, domain: &str) -> bool {
    host == domain
        || (host.len() > domain.len()
            && host.ends_with(domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
}

fn is_media_cdn_host(host: &str) -> bool {
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    SUFFIX_ALLOWED_HOSTS
        .iter()
        .any(|&allowed| matches_dot_boundary(&normalized, allowed))
}

/// Checks if `host` is in the allowed-hosts whitelist.
///
/// Exact API hosts match only verbatim; media CDN hosts match exact domains
/// and dot-boundary subdomains.
pub(crate) fn is_allowed_host(host: &str) -> bool {
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    EXACT_ALLOWED_HOSTS
        .iter()
        .any(|&allowed| normalized == allowed)
        || SUFFIX_ALLOWED_HOSTS
            .iter()
            .any(|&allowed| matches_dot_boundary(&normalized, allowed))
}

/// Query parameters for the CORS proxy endpoint.
#[derive(Deserialize)]
pub struct ProxyQuery {
    /// The target URL to proxy the request to.
    pub url: String,
}

fn collect_forwarded_response_headers(headers: &HeaderMap) -> HeaderMap {
    let mut response_headers = HeaderMap::new();
    let connection_tokens = connection_header_tokens(headers);
    for (k, v) in headers.iter() {
        if should_forward_response_header(k, &connection_tokens) {
            response_headers.append(k.clone(), v.clone());
        }
    }
    response_headers
}

fn upstream_referer(host: &str, parsed_url: &reqwest::Url) -> String {
    match host {
        "music-api.gdstudio.xyz" | "music.gdstudio.org" | "music-api.gdstudio.org" => {
            "https://music.gdstudio.org/".into()
        }
        h if matches_dot_boundary(h, "hdslb.com") => "https://www.bilibili.com/".into(),
        h if h == "u.y.qq.com" || h == "c.y.qq.com" || matches_dot_boundary(h, "y.qq.com") => {
            "https://y.qq.com/".into()
        }
        _ => parsed_url.origin().ascii_serialization(),
    }
}

async fn build_proxy_response(
    resp: reqwest::Response,
    parts: axum::http::request::Parts,
    streaming_media: bool,
    max_api_bytes: usize,
    max_media_bytes: usize,
) -> Response {
    let max_bytes = if streaming_media {
        max_media_bytes
    } else {
        max_api_bytes
    };
    if resp
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        log::warn!("Proxy response content-length exceeded limit ({max_bytes} bytes)");
        return (
            StatusCode::BAD_GATEWAY,
            "Proxy response exceeded size limit",
        )
            .into_response();
    }

    let status = resp.status();
    let response_headers = collect_forwarded_response_headers(resp.headers());
    let body = if streaming_media {
        // 复用挂载在路由上的 DefaultBodyLimit 限制流式媒体体上限，避免整首无损音频进内存。
        Request::from_parts(parts, Body::from_stream(resp.bytes_stream())).into_limited_body()
    } else {
        match read_bounded_bytes(resp, max_api_bytes).await {
            Ok(bytes) => Body::from(bytes),
            Err(BoundedReadError::TooLarge) => {
                log::warn!("Proxy API response exceeded size limit ({max_api_bytes} bytes)");
                return (
                    StatusCode::BAD_GATEWAY,
                    "Proxy response exceeded size limit",
                )
                    .into_response();
            }
            Err(BoundedReadError::Network(error)) => {
                log::warn!("Proxy upstream body read failed: {}", error.without_url());
                return (StatusCode::BAD_GATEWAY, "Proxy upstream request failed").into_response();
            }
        }
    };

    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = response_headers;
    response.into_response()
}

/// Handles CORS proxy requests by forwarding them to the target URL
/// and returning the response with bounded body sizes.
pub async fn handle_cors_proxy(
    State(state): State<ServerState>,
    Query(query): Query<ProxyQuery>,
    request: Request,
) -> Response {
    handle_cors_proxy_with_limits(
        state,
        query,
        request,
        MAX_PROXY_API_RESPONSE_BYTES,
        MAX_PROXY_MEDIA_RESPONSE_BYTES,
    )
    .await
}

async fn handle_cors_proxy_with_limits(
    state: ServerState,
    query: ProxyQuery,
    request: Request,
    max_api_bytes: usize,
    max_media_bytes: usize,
) -> Response {
    let (parts, req_body) = request.into_parts();
    let method = parts.method.clone();
    // Handle CORS preflight requests early
    if method == Method::OPTIONS {
        return (StatusCode::NO_CONTENT, "").into_response();
    }

    let parsed_url = match reqwest::Url::parse(&query.url) {
        Ok(u) => u,
        Err(_) => return (StatusCode::BAD_REQUEST, "Invalid target URL").into_response(),
    };
    if !matches!(parsed_url.scheme(), "http" | "https") {
        return (StatusCode::BAD_REQUEST, "Target URL must use http or https").into_response();
    }

    let host = match parsed_url.host_str() {
        Some(h) => h.trim_end_matches('.').to_ascii_lowercase(),
        None => return (StatusCode::BAD_REQUEST, "Target URL missing host").into_response(),
    };

    if !is_allowed_host(&host) {
        return (StatusCode::FORBIDDEN, format!("Host not allowed: {}", host)).into_response();
    }

    let body = if method != Method::GET && method != Method::HEAD {
        match to_bytes(req_body, MAX_PROXY_REQUEST_BYTES).await {
            Ok(bytes) => Some(bytes),
            Err(_) => {
                return (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Proxy request body too large",
                )
                    .into_response();
            }
        }
    } else {
        None
    };

    let mut req_builder = state
        .proxy_client
        .request(method.clone(), parsed_url.clone());

    for (name, value) in collect_forwarded_request_headers(&parts.headers) {
        if let Some(name) = name {
            req_builder = req_builder.header(name, value);
        }
    }

    req_builder = req_builder.header(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    );
    req_builder = req_builder.header("Referer", upstream_referer(&host, &parsed_url));

    if matches!(
        host.as_str(),
        "music-api.gdstudio.xyz" | "music.gdstudio.org" | "music-api.gdstudio.org"
    ) {
        req_builder = req_builder.header("Accept", "application/json,text/plain,*/*");
    }

    if let Some(body) = body {
        req_builder = req_builder.body(body);
    }

    match req_builder.send().await {
        Ok(resp) => {
            build_proxy_response(
                resp,
                parts,
                is_media_cdn_host(&host),
                max_api_bytes,
                max_media_bytes,
            )
            .await
        }
        Err(e) => {
            // reqwest error strings can embed upstream URLs and tokens; strip URL before logging.
            log::warn!("Proxy upstream request failed: {}", e.without_url());
            (StatusCode::BAD_GATEWAY, "Proxy upstream request failed").into_response()
        }
    }
}

#[cfg(test)]
#[path = "__tests__/proxy_http.rs"]
mod http_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn forwards_media_range_and_condition_headers_only() {
        let mut headers = HeaderMap::new();
        headers.insert("range", HeaderValue::from_static("bytes=1024-2047"));
        headers.insert("if-range", HeaderValue::from_static("etag-value"));
        headers.insert("cookie", HeaderValue::from_static("session=secret"));
        headers.insert("host", HeaderValue::from_static("127.0.0.1:3002"));
        headers.insert("x-tunefree-token", HeaderValue::from_static("local-token"));

        let forwarded = collect_forwarded_request_headers(&headers);

        assert_eq!(forwarded.get("range").unwrap(), "bytes=1024-2047");
        assert_eq!(forwarded.get("if-range").unwrap(), "etag-value");
        assert!(forwarded.get("cookie").is_none());
        assert!(forwarded.get("host").is_none());
        assert!(forwarded.get("x-tunefree-token").is_none());
    }

    #[test]
    fn proxy_query_ignores_local_token_parameter() {
        let uri: axum::http::Uri =
            "http://127.0.0.1:1/api/cors-proxy?token=abc123&url=https%3A%2F%2Fmusic.163.com%2Fsong%3Fid%3D1%26br%3D320"
                .parse()
                .unwrap();

        let Query(query) = Query::<ProxyQuery>::try_from_uri(&uri).unwrap();

        assert_eq!(query.url, "https://music.163.com/song?id=1&br=320");
    }

    #[test]
    fn preserves_partial_content_headers_and_filters_hop_by_hop_headers() {
        let connection_tokens = HashSet::new();
        assert!(should_forward_response_header(
            &HeaderName::from_static("content-range"),
            &connection_tokens,
        ));
        assert!(should_forward_response_header(
            &HeaderName::from_static("accept-ranges"),
            &connection_tokens,
        ));
        assert!(!should_forward_response_header(
            &HeaderName::from_static("transfer-encoding"),
            &connection_tokens,
        ));
        assert!(!should_forward_response_header(
            &HeaderName::from_static("set-cookie"),
            &connection_tokens,
        ));
        assert!(!should_forward_response_header(
            &HeaderName::from_static("access-control-allow-origin"),
            &connection_tokens,
        ));
    }

    #[test]
    fn filters_headers_named_by_connection() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "connection",
            HeaderValue::from_static("keep-alive, x-internal"),
        );
        let tokens = connection_header_tokens(&headers);

        assert!(!should_forward_response_header(
            &HeaderName::from_static("x-internal"),
            &tokens,
        ));
    }

    #[test]
    fn exact_hosts_reject_subdomains_and_suffix_hosts_require_dot_boundary() {
        for allowed in [
            "music-api.gdstudio.xyz",
            "music.gdstudio.org",
            "music-api.gdstudio.org",
            "tunehub.sayqz.com",
            "music.163.com",
            "m10.music.126.net",
            "stream.qqmusic.qq.com",
            "i0.hdslb.com",
            "newlyric.kuwo.cn",
            "audio.sycdn.kuwo.cn",
        ] {
            assert!(is_allowed_host(allowed), "{allowed} 应被允许");
        }
        for rejected in [
            "evil.music-api.gdstudio.xyz",
            "sub.music.gdstudio.org",
            "evil.tunehub.sayqz.com",
            "evil.music.163.com",
            "evil.u.y.qq.com",
            "evilkuwo.cn",
            "evil-hdslb.com",
            "127.0.0.1",
            "localhost",
        ] {
            assert!(!is_allowed_host(rejected), "{rejected} 不应被允许");
        }
    }

    #[test]
    fn forwarded_response_headers_append_multiple_values() {
        let mut headers = HeaderMap::new();
        headers.append("vary", HeaderValue::from_static("Origin"));
        headers.append("vary", HeaderValue::from_static("Accept-Encoding"));
        headers.append("set-cookie", HeaderValue::from_static("a=1"));
        let forwarded = collect_forwarded_response_headers(&headers);
        let vary_values: Vec<_> = forwarded
            .get_all("vary")
            .iter()
            .map(|value| value.to_str().unwrap())
            .collect();
        assert_eq!(vary_values, vec!["Origin", "Accept-Encoding"]);
        assert!(!forwarded.contains_key("set-cookie"));
    }
}
