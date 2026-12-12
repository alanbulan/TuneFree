use super::super::meta::read_downloads_json;
use super::super::test_fixture::Downloads;
use super::*;
use crate::app::error::ErrorCode;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tauri::{Listener, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TEST_AUDIO_HOST: &str = "audio.test";

fn fixture_for(address: Option<SocketAddr>) -> Downloads {
    let fixture = Downloads::new();
    let mut builder = reqwest::Client::builder().no_proxy();
    if let Some(address) = address {
        builder = builder.resolve(TEST_AUDIO_HOST, address);
    }
    fixture.app.manage(DownloadClient(builder.build().unwrap()));
    fixture.app.manage(DownloadTaskRegistry::default());
    fixture
}

fn metadata() -> DownloadMetadataInput {
    DownloadMetadataInput {
        song: json!({"id":"1", "source":"qq", "name":"本机下载测试"}),
        quality: "320k".into(),
    }
}

#[tokio::test]
async fn pre_registration_cancellation_prevents_network_and_disk_work() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let fixture = fixture_for(Some(address));
    let url = format!("http://{TEST_AUDIO_HOST}:{}/cancel", address.port());
    assert!(!cancel_download(fixture.app.state(), "pending".to_owned()).unwrap());
    let result = tokio::time::timeout(
        Duration::from_secs(1),
        download(&fixture, &url, "cancelled.mp3", "pending"),
    )
    .await
    .unwrap();
    assert_eq!(result.err().unwrap().code, ErrorCode::Cancelled);
    assert!(
        tokio::time::timeout(Duration::from_millis(25), listener.accept())
            .await
            .is_err()
    );
    assert_eq!(std::fs::read_dir(&fixture.dir.0).unwrap().count(), 0);
}

#[tokio::test]
async fn repeated_download_preparation_sweeps_only_once_per_directory() {
    let fixture = fixture_for(None);
    let dir = &fixture.dir.0;
    let abandoned = || {
        let staged = StagedDownload::create(dir, "old.mp3").unwrap();
        let partial = std::fs::read_dir(dir)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let backup = dir.join("backup");
        std::fs::rename(&partial, &backup).unwrap();
        drop(staged);
        std::fs::rename(backup, &partial).unwrap();
        partial
    };
    let registry = fixture.app.state::<DownloadTaskRegistry>();
    let first = abandoned();
    let prepare = || {
        prepare_download_paths(
            fixture.app.handle().clone(),
            "new.mp3".to_owned(),
            &registry,
            SystemTime::now() + Duration::from_secs(7200),
        )
    };
    drop(prepare().await.unwrap());
    assert!(!first.exists());
    let second = abandoned();
    for _ in 1..10 {
        drop(prepare().await.unwrap());
    }
    assert!(second.exists());
}

async fn response_server(
    response: &'static [u8],
) -> (SocketAddr, String, tokio::task::JoinHandle<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let url = format!("http://{TEST_AUDIO_HOST}:{}/track", address.port());
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = vec![0; 4096];
        let read = stream.read(&mut request).await.unwrap();
        stream.write_all(response).await.unwrap();
        String::from_utf8(request[..read].to_vec()).unwrap()
    });
    (address, url, task)
}

async fn download(
    fixture: &Downloads,
    url: &str,
    filename: &str,
    id: &str,
) -> CommandResult<DownloadedFile> {
    let client = fixture.app.state::<DownloadClient>();
    let registry = fixture.app.state::<DownloadTaskRegistry>();
    download_song_to_local_inner(
        fixture.app.handle().clone(),
        &client.0,
        &registry,
        url.into(),
        filename.into(),
        id.into(),
        metadata(),
    )
    .await
}

#[tokio::test]
async fn successful_command_commits_audio_metadata_and_progress_then_releases_the_task() {
    let (address, url, server) =
        response_server(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\naudio")
            .await;
    let fixture = fixture_for(Some(address));
    let progress = Arc::new(parking_lot::Mutex::new(Vec::<Value>::new()));
    let received = progress.clone();
    let listener = fixture.app.listen(DOWNLOAD_PROGRESS_EVENT, move |event| {
        received
            .lock()
            .push(serde_json::from_str(event.payload()).unwrap());
    });
    let result = download(&fixture, &url, "track.mp3", "download:ok")
        .await
        .unwrap();
    let request = server.await.unwrap();
    assert!(request.to_ascii_lowercase().contains("user-agent: mozilla"));
    assert_eq!(std::fs::read(&result.filepath).unwrap(), b"audio");
    assert_eq!(result.filename, "track.mp3");
    let records = read_downloads_json(&fixture.dir.0).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].quality, "320k");
    let progress = progress.lock();
    assert_eq!(progress.first().unwrap()["progress"], 0);
    assert_eq!(progress.last().unwrap()["progress"], 100);
    assert!(progress
        .iter()
        .all(|event| event["taskId"] == "download:ok" && event["url"] == url));
    let registry = fixture.app.state::<DownloadTaskRegistry>();
    assert!(registry.tasks.lock().is_empty());
    assert_eq!(std::fs::read_dir(&fixture.dir.0).unwrap().count(), 2);
    assert!(!cancel_download(fixture.app.state(), "download:ok".into()).unwrap());
    fixture.app.unlisten(listener);
}

#[tokio::test]
async fn local_proxy_url_is_unwrapped_before_downloading_without_leaking_token() {
    let (address, upstream_url, server) =
        response_server(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\naudio")
            .await;
    let fixture = fixture_for(Some(address));
    let progress = Arc::new(parking_lot::Mutex::new(Vec::<Value>::new()));
    let received = progress.clone();
    let listener = fixture.app.listen(DOWNLOAD_PROGRESS_EVENT, move |event| {
        received
            .lock()
            .push(serde_json::from_str(event.payload()).unwrap());
    });
    let encoded_upstream = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("token", "secret-local-token")
        .append_pair("url", &upstream_url)
        .finish();
    let proxied = format!("http://127.0.0.1:43210/api/cors-proxy?{encoded_upstream}");
    let result = download(&fixture, &proxied, "unwrapped.mp3", "download:unwrap")
        .await
        .unwrap();
    let request = server.await.unwrap();
    assert!(!request.contains("secret-local-token"));
    assert_eq!(std::fs::read(&result.filepath).unwrap(), b"audio");
    assert!(progress.lock().iter().all(|event| {
        let emitted = event["url"].as_str().unwrap();
        emitted == upstream_url && !emitted.contains("secret-local-token")
    }));
    fixture.app.unlisten(listener);
}

#[tokio::test]
async fn command_rejects_invalid_inputs_ssrf_targets_http_failures_and_incomplete_responses() {
    let fixture = fixture_for(None);
    for (url, filename, id) in [
        ("bad-url", "track.mp3", "valid"),
        ("file:///secret", "track.mp3", "valid"),
        ("http://127.0.0.1:8080/secret", "track.mp3", "valid"),
        ("http://localhost/secret", "track.mp3", "valid"),
        ("http://192.168.1.1/lan", "track.mp3", "valid"),
        (
            "http://169.254.169.254/latest/meta-data",
            "track.mp3",
            "valid",
        ),
        (
            "http://127.0.0.1:43210/api/cors-proxy?token=t&url=http%3A%2F%2F127.0.0.1%3A9%2Fsecret",
            "track.mp3",
            "valid",
        ),
        ("http://audio.test/song", "track.mp3", "bad/id"),
        ("http://audio.test/song", "../track.mp3", "valid"),
    ] {
        assert_eq!(
            download(&fixture, url, filename, id)
                .await
                .err()
                .unwrap()
                .code,
            ErrorCode::InvalidArgument,
            "should reject {url} / {filename} / {id}"
        );
    }
    for response in [
        &b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n"[..],
        &b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nx"[..],
    ] {
        let (address, url, server) = response_server(response).await;
        let failed_fixture = fixture_for(Some(address));
        assert_eq!(
            download(&failed_fixture, &url, "failed.mp3", "download:failed")
                .await
                .err()
                .unwrap()
                .code,
            ErrorCode::DownloadFailed
        );
        server.await.unwrap();
        assert!(read_downloads_json(&failed_fixture.dir.0)
            .unwrap()
            .is_empty());
        assert_eq!(std::fs::read_dir(&failed_fixture.dir.0).unwrap().count(), 0);
        assert!(failed_fixture
            .app
            .state::<DownloadTaskRegistry>()
            .tasks
            .lock()
            .is_empty());
    }
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_addr = closed.local_addr().unwrap();
    let url = format!("http://{TEST_AUDIO_HOST}:{}/dead", closed_addr.port());
    drop(closed);
    let closed_fixture = fixture_for(Some(closed_addr));
    assert_eq!(
        download(&closed_fixture, &url, "failed.mp3", "download:failed")
            .await
            .err()
            .unwrap()
            .code,
        ErrorCode::DownloadFailed
    );
    assert!(read_downloads_json(&closed_fixture.dir.0)
        .unwrap()
        .is_empty());
    assert_eq!(std::fs::read_dir(&closed_fixture.dir.0).unwrap().count(), 0);
    assert!(closed_fixture
        .app
        .state::<DownloadTaskRegistry>()
        .tasks
        .lock()
        .is_empty());
}

#[tokio::test]
async fn metadata_failure_preserves_the_completed_audio_and_reports_its_name() {
    let (address, url, server) =
        response_server(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\naudio")
            .await;
    let fixture = fixture_for(Some(address));
    std::fs::write(fixture.dir.0.join("downloads.json"), b"broken json").unwrap();
    let error = download(&fixture, &url, "kept.mp3", "download:metadata")
        .await
        .err()
        .unwrap();
    server.await.unwrap();
    assert_eq!(error.code, ErrorCode::Io);
    assert!(error.message.contains("kept.mp3"));
    assert!(error.message.contains("音频已保存"));
    assert_eq!(
        std::fs::read(fixture.dir.0.join("kept.mp3")).unwrap(),
        b"audio"
    );
    assert_eq!(
        std::fs::read(fixture.dir.0.join("downloads.json")).unwrap(),
        b"broken json"
    );
}

#[tokio::test]
async fn cancel_command_aborts_a_request_waiting_for_headers_and_releases_registration() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let url = format!("http://{TEST_AUDIO_HOST}:{}/slow", address.port());
    let fixture = fixture_for(Some(address));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        started_tx.send(()).unwrap();
        std::future::pending::<()>().await;
    });
    let work = download(&fixture, &url, "cancelled.mp3", "download:cancel");
    let cancellation = async {
        started_rx.await.unwrap();
        assert!(cancel_download(fixture.app.state(), "download:cancel".into()).unwrap());
    };
    let (result, ()) = tokio::join!(work, cancellation);
    server.abort();
    assert_eq!(result.err().unwrap().code, ErrorCode::Cancelled);
    assert!(fixture
        .app
        .state::<DownloadTaskRegistry>()
        .tasks
        .lock()
        .is_empty());
    assert_eq!(std::fs::read_dir(&fixture.dir.0).unwrap().count(), 0);
    assert_eq!(
        cancel_download(fixture.app.state(), "bad/id".into())
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
}
