use super::*;
use axum::{body::to_bytes, extract::Request, Router};
use parking_lot::Mutex;
use std::sync::Arc;

#[test]
fn bundled_api_urls_use_non_streaming_targets() {
    for source in [
        include_str!("../../../../src/core/services/config.ts"),
        include_str!("../../../../src/core/services/kuwo.ts"),
        include_str!("../../../../src/core/services/kuwoCovers.ts"),
        include_str!("../../../../src/core/services/netease.ts"),
        include_str!("../../../../src/core/services/qq.ts"),
        include_str!("../../../../src/core/services/migu.ts"),
        include_str!("../../../../src/core/services/kugou.ts"),
        include_str!("../../../../src/core/services/playlistImport.ts"),
        include_str!("../../../../src/core/services/playlistImportInput.ts"),
    ] {
        let targets: Vec<_> = source
            .split(['\'', '"', '`'])
            .filter_map(|token| {
                token
                    .strip_prefix("https://")
                    .or_else(|| token.strip_prefix("http://"))
                    .and_then(|target| target.split_once('/'))
                    .map(|(host, _)| host)
            })
            .collect();
        assert!(!targets.is_empty());
        for host in targets {
            assert!(
                matches!(
                    target_kind(host),
                    Some(TargetKind::Api | TargetKind::Binary)
                ),
                "missing bounded API policy for {host}"
            );
        }
    }
}

#[test]
fn media_policy_covers_streaming_hosts_but_not_kuwo_apis() {
    for host in [
        "audio.kwcdn.kuwo.cn",
        "audio.sycdn.kuwo.cn",
        "kwcdn.kuwo.cn",
        "m10.music.126.net",
        "i0.hdslb.com",
        "stream.qqmusic.qq.com",
    ] {
        assert_eq!(target_kind(host), Some(TargetKind::Media));
    }
    assert_eq!(target_kind("newlyric.kuwo.cn"), Some(TargetKind::Binary));
    assert_eq!(target_kind("search.kuwo.cn."), Some(TargetKind::Api));
    assert_eq!(target_kind("nplserver.kuwo.cn"), Some(TargetKind::Api));
    assert_eq!(target_kind("kuwo.cn"), Some(TargetKind::Api));
}

fn build_request(method: Method, headers: HeaderMap, body: Vec<u8>) -> Request {
    let mut builder = Request::builder().method(method).uri("/api/cors-proxy");
    for (name, value) in &headers {
        builder = builder.header(name, value);
    }
    builder.body(Body::from(body)).unwrap()
}

#[tokio::test]
async fn proxy_streams_partial_content_and_limits_forwarded_headers() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Router::new().fallback(move |request: Request| {
        let recorded = recorded.clone();
        async move {
            let (parts, body) = request.into_parts();
            recorded.lock().push((parts.method, parts.headers));
            let body = to_bytes(body, 4096).await.unwrap();
            let mut response = (StatusCode::PARTIAL_CONTENT, body).into_response();
            let response_headers = response.headers_mut();
            response_headers.append("content-range", "bytes 0-3/10".parse().unwrap());
            response_headers.append("etag", "version-1".parse().unwrap());
            response_headers.append("vary", "Accept".parse().unwrap());
            response_headers.append("vary", "Range".parse().unwrap());
            response_headers.append("set-cookie", "secret=1".parse().unwrap());
            response_headers.append("connection", "x-private".parse().unwrap());
            response_headers.append("x-private", "hidden".parse().unwrap());
            response_headers.append(
                "access-control-allow-origin",
                "https://upstream.test".parse().unwrap(),
            );
            response
        }
    });
    let server = tokio::spawn(async move {
        axum::serve(listener, upstream).await.unwrap();
    });
    for (host, referer) in [
        (
            "music-api.gdstudio.xyz",
            "https://music.gdstudio.org/".to_string(),
        ),
        ("i0.hdslb.com", "https://www.bilibili.com/".to_string()),
        ("u.y.qq.com", "https://y.qq.com/".to_string()),
        (
            "music.163.com",
            format!("http://music.163.com:{}", address.port()),
        ),
        (
            "m10.music.126.net",
            format!("http://m10.music.126.net:{}", address.port()),
        ),
        (
            "stream.qqmusic.qq.com",
            format!("http://stream.qqmusic.qq.com:{}", address.port()),
        ),
        (
            "audio.sycdn.kuwo.cn",
            format!("http://audio.sycdn.kuwo.cn:{}", address.port()),
        ),
    ] {
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve(host, address)
            .build()
            .unwrap();
        let state = ServerState {
            api_client: client.clone(),
            proxy_client: client.clone(),
            source_proxy_client: client,
            token: "local-token".into(),
            port: 0,
        };
        let response = handle_cors_proxy(
            State(state),
            Query(ProxyQuery {
                url: format!("http://{host}:{}/audio", address.port()),
            }),
            build_request(Method::POST, proxy_request_headers(), b"data".to_vec()),
        )
        .await;
        assert_filtered_response(response).await;
        assert_forwarded_request(&calls, host, &referer);
    }
    assert_eq!(calls.lock().len(), 7);
    server.abort();
}

fn assert_forwarded_request(calls: &Mutex<Vec<(Method, HeaderMap)>>, host: &str, referer: &str) {
    let guard = calls.lock();
    let (method, forwarded) = guard.last().unwrap();
    assert_eq!(method, Method::POST);
    assert_eq!(forwarded["referer"], referer);
    assert_eq!(forwarded["range"], "bytes=0-3");
    assert!(!forwarded.contains_key("cookie"));
    assert!(!forwarded.contains_key("x-tunefree-token"));
    if host.starts_with("music-api") {
        assert_eq!(forwarded["accept"], "application/json,text/plain,*/*");
    }
}

#[tokio::test]
async fn proxy_keeps_signed_query_and_binary_range_bytes() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Router::new().fallback(move |request: Request| {
        let recorded = recorded.clone();
        async move {
            recorded
                .lock()
                .push((request.uri().to_string(), request.headers().clone()));
            (
                StatusCode::PARTIAL_CONTENT,
                [
                    ("content-type", "audio/mpeg"),
                    ("content-range", "bytes 1024-1027/4096"),
                    ("accept-ranges", "bytes"),
                ],
                axum::body::Bytes::from_static(&[0, 255, 128, 42]),
            )
                .into_response()
        }
    });
    let server = tokio::spawn(async move {
        axum::serve(listener, upstream).await.unwrap();
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("m10.music.126.net", address)
        .build()
        .unwrap();
    let state = ServerState {
        api_client: client.clone(),
        proxy_client: client.clone(),
        source_proxy_client: client,
        token: "fixture-token".into(),
        port: 0,
    };
    let signature = "/a%2Fb.mp3?sig=a%2Fb+c&key=x%26y&empty=&key=second";
    let target = format!("http://m10.music.126.net:{}{signature}", address.port());
    let encoded = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("url", &target)
        .finish();
    let uri: axum::http::Uri =
        format!("http://127.0.0.1:1/api/cors-proxy?token=fixture-token&{encoded}")
            .parse()
            .unwrap();
    let query = Query::<ProxyQuery>::try_from_uri(&uri).unwrap();
    let mut headers = proxy_request_headers();
    headers.insert("range", "bytes=1024-1027".parse().unwrap());
    headers.insert("if-range", "signed-etag".parse().unwrap());
    let response = handle_cors_proxy(
        State(state),
        query,
        build_request(Method::GET, headers, Vec::new()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["content-type"], "audio/mpeg");
    assert_eq!(response.headers()["content-range"], "bytes 1024-1027/4096");
    assert_eq!(response.headers()["accept-ranges"], "bytes");
    assert_eq!(
        to_bytes(response.into_body(), 4096).await.unwrap().as_ref(),
        &[0, 255, 128, 42]
    );
    let guard = calls.lock();
    assert_eq!(guard[0].0, signature);
    assert_eq!(guard[0].1["range"], "bytes=1024-1027");
    assert_eq!(guard[0].1["if-range"], "signed-etag");
    assert!(!guard[0].1.contains_key("x-tunefree-token"));
    assert!(!guard[0].1.contains_key("cookie"));
    server.abort();
}

#[tokio::test]
async fn proxy_rejects_invalid_targets_and_preflight_does_not_contact_upstream() {
    let client = reqwest::Client::new();
    let state = ServerState {
        api_client: client.clone(),
        proxy_client: client.clone(),
        source_proxy_client: client,
        token: "token".into(),
        port: 0,
    };
    for (url, expected) in [
        ("not a url", StatusCode::BAD_REQUEST),
        ("file:///secret", StatusCode::BAD_REQUEST),
        ("ftp://music.163.com/song.mp3", StatusCode::BAD_REQUEST),
        ("http://localhost/private", StatusCode::FORBIDDEN),
        (
            "https://evil.music-api.gdstudio.xyz/api.php",
            StatusCode::FORBIDDEN,
        ),
        ("https://sub.tunehub.sayqz.com/api", StatusCode::FORBIDDEN),
    ] {
        let response = handle_cors_proxy(
            State(state.clone()),
            Query(ProxyQuery { url: url.into() }),
            build_request(Method::GET, HeaderMap::new(), Vec::new()),
        )
        .await;
        assert_eq!(response.status(), expected, "unexpected status for {url}");
    }
    let response = handle_cors_proxy(
        State(state),
        Query(ProxyQuery {
            url: "not a url".into(),
        }),
        build_request(Method::OPTIONS, HeaderMap::new(), Vec::new()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn proxy_enforces_response_body_size_caps() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Router::new().fallback(|| async { (StatusCode::OK, "0123456789abcdef") });
    let server = tokio::spawn(async move {
        axum::serve(listener, upstream).await.unwrap();
    });
    for (host, max_api, max_media) in [
        ("music-api.gdstudio.xyz", 8, 64),
        ("search.kuwo.cn", 8, 64),
        ("newlyric.kuwo.cn", 8, 64),
        ("kwcdn.kuwo.cn", 64, 8),
        ("m10.music.126.net", 64, 8),
    ] {
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve(host, address)
            .build()
            .unwrap();
        let state = ServerState {
            api_client: client.clone(),
            proxy_client: client.clone(),
            source_proxy_client: client,
            token: "local-token".into(),
            port: 0,
        };
        let response = handle_cors_proxy_with_limits(
            state,
            Query(ProxyQuery {
                url: format!("http://{host}:{}/oversize", address.port()),
            })
            .0,
            build_request(Method::GET, HeaderMap::new(), Vec::new()),
            max_api,
            max_media,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    }
    server.abort();

    // 无 Content-Length 的分块响应也必须在读体阶段被上限截断。
    let chunked_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let chunked_address = chunked_listener.local_addr().unwrap();
    let chunked_server = tokio::spawn(async move {
        let (mut stream, _) = chunked_listener.accept().await.unwrap();
        let mut request = [0_u8; 4096];
        let _ = stream.read(&mut request).await;
        let _ = stream
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n0123456789abcdef\r\n0\r\n\r\n")
            .await;
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("search.kuwo.cn", chunked_address)
        .build()
        .unwrap();
    let state = ServerState {
        api_client: client.clone(),
        proxy_client: client.clone(),
        source_proxy_client: client,
        token: "local-token".into(),
        port: 0,
    };
    let response = handle_cors_proxy_with_limits(
        state,
        ProxyQuery {
            url: format!("http://search.kuwo.cn:{}/chunked", chunked_address.port()),
        },
        build_request(Method::GET, HeaderMap::new(), Vec::new()),
        8,
        64,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    chunked_server.await.unwrap();
}

#[tokio::test]
async fn redirected_media_obeys_api_limit_and_large_error_keeps_status() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = Router::new().fallback(move |request: Request| async move {
        match request.uri().path() {
            "/redirect" => {
                let target = format!("http://search.kuwo.cn:{}/result", address.port());
                (StatusCode::FOUND, [("location", target)]).into_response()
            }
            "/limited" => (StatusCode::TOO_MANY_REQUESTS, "rate limit").into_response(),
            _ => (StatusCode::OK, "0123456789abcdef").into_response(),
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("audio.sycdn.kuwo.cn", address)
        .resolve("search.kuwo.cn", address)
        .build()
        .unwrap();
    let state = ServerState {
        api_client: client.clone(),
        proxy_client: client.clone(),
        source_proxy_client: client,
        token: "local-token".into(),
        port: 0,
    };
    for (path, expected) in [
        ("redirect", StatusCode::BAD_GATEWAY),
        ("limited", StatusCode::TOO_MANY_REQUESTS),
    ] {
        let response = handle_cors_proxy_with_limits(
            state.clone(),
            ProxyQuery {
                url: format!("http://audio.sycdn.kuwo.cn:{}/{path}", address.port()),
            },
            build_request(Method::GET, HeaderMap::new(), Vec::new()),
            8,
            64,
        )
        .await;
        assert_eq!(response.status(), expected);
        if expected == StatusCode::TOO_MANY_REQUESTS {
            assert!(to_bytes(response.into_body(), 8).await.unwrap().is_empty());
        }
    }
    server.abort();
}

fn proxy_request_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in [
        ("range", "bytes=0-3"),
        ("cookie", "session=secret"),
        ("x-tunefree-token", "local-token"),
    ] {
        headers.insert(
            HeaderName::from_bytes(name.as_bytes()).unwrap(),
            value.parse().unwrap(),
        );
    }
    headers
}

async fn assert_filtered_response(response: axum::response::Response) {
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["content-range"], "bytes 0-3/10");
    assert_eq!(response.headers()["etag"], "version-1");
    let vary_values: Vec<_> = response
        .headers()
        .get_all("vary")
        .iter()
        .map(|value| value.to_str().unwrap())
        .collect();
    assert_eq!(vary_values, vec!["Accept", "Range"]);
    for header in [
        "set-cookie",
        "x-private",
        "connection",
        "access-control-allow-origin",
    ] {
        assert!(!response.headers().contains_key(header));
    }
    assert_eq!(to_bytes(response.into_body(), 4096).await.unwrap(), "data");
}
