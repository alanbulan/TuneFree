use super::*;
use axum::{extract::Request, http::StatusCode, response::IntoResponse, Router};
use parking_lot::Mutex;

#[tokio::test]
async fn redirects_follow_allowed_hosts_and_reject_private_targets_and_loops() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let router = Router::new().fallback(move |request: Request| {
        let recorded = recorded.clone();
        async move {
            let path = request.uri().path();
            recorded.lock().push(path.to_string());
            let target = match path {
                "/follow" => format!("http://music.163.com:{}/audio", address.port()),
                "/forbidden" => format!("http://127.0.0.1:{}/private", address.port()),
                "/loop" => format!("http://music.163.com:{}/loop", address.port()),
                _ => return (StatusCode::OK, "audio").into_response(),
            };
            (StatusCode::FOUND, [("location", target)]).into_response()
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("music.163.com", address)
        .redirect(proxy_redirect_policy())
        .build()
        .unwrap();
    let base = format!("http://music.163.com:{}", address.port());
    let audio = client.get(format!("{base}/follow")).send().await.unwrap();
    assert_eq!(audio.text().await.unwrap(), "audio");
    for path in ["forbidden", "loop"] {
        assert!(client
            .get(format!("{base}/{path}"))
            .send()
            .await
            .unwrap_err()
            .is_redirect());
    }
    assert!(!calls.lock().iter().any(|path| path == "/private"));
    assert_eq!(
        calls.lock().iter().filter(|path| *path == "/loop").count(),
        10
    );
    server.abort();
}

#[tokio::test]
async fn download_redirects_follow_public_targets_and_reject_private_targets_and_loops() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let router = Router::new().fallback(move |request: Request| {
        let recorded = recorded.clone();
        async move {
            let path = request.uri().path();
            recorded.lock().push(path.to_string());
            let target = match path {
                "/public" => format!("http://cdn.example.test:{}/audio", address.port()),
                "/loopback" => format!("http://127.0.0.1:{}/private", address.port()),
                "/localhost" => format!("http://localhost:{}/private", address.port()),
                "/lan" => "http://192.168.1.10/private".to_string(),
                "/metadata" => "http://169.254.169.254/latest/meta-data".to_string(),
                "/file" => "file:///etc/passwd".to_string(),
                "/loop" => format!("http://cdn.example.test:{}/loop", address.port()),
                _ => return (StatusCode::OK, "audio-bytes").into_response(),
            };
            (StatusCode::FOUND, [("location", target)]).into_response()
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("cdn.example.test", address)
        .redirect(download_redirect_policy())
        .build()
        .unwrap();
    let base = format!("http://cdn.example.test:{}", address.port());
    let audio = client.get(format!("{base}/public")).send().await.unwrap();
    assert_eq!(audio.text().await.unwrap(), "audio-bytes");
    for path in ["loopback", "localhost", "lan", "metadata", "loop"] {
        assert!(
            client
                .get(format!("{base}/{path}"))
                .send()
                .await
                .unwrap_err()
                .is_redirect(),
            "{path} 重定向必须被拦截"
        );
    }
    // reqwest 不会跟随非 http(s) 协议的 Location，直接停留在 302（由下载器按非 2xx 拒绝）。
    let non_http = client.get(format!("{base}/file")).send().await.unwrap();
    assert_eq!(non_http.status(), StatusCode::FOUND);
    assert!(!calls.lock().iter().any(|path| path == "/private"));
    assert_eq!(
        calls.lock().iter().filter(|path| *path == "/loop").count(),
        5
    );
    server.abort();
}

#[tokio::test]
async fn hardened_download_and_proxy_clients_block_loopback_dns_resolution() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        axum::serve(listener, Router::new().fallback(|| async { "secret" }))
            .await
            .unwrap();
    });
    for client in [build_download_client(), build_proxy_client()] {
        assert!(client
            .get(format!("http://localhost:{port}/secret"))
            .send()
            .await
            .is_err());
    }
    server.abort();
}
