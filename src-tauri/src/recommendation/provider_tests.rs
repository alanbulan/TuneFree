use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use axum::{extract::State, http::StatusCode, Json, Router};
use parking_lot::Mutex;
use serde_json::{json, Value};

use super::{LlmConfig, OpenAiCompatibleProvider};

type Reply = (u16, &'static str, u64);

#[test]
fn completion_finishing_reason_is_not_reported_as_bad_recommendation_json() {
    use super::ChatRequestOutcome;
    for (reason, text) in [("length", "截断"), ("content_filter", "拒绝")] {
        let result = OpenAiCompatibleProvider::completion_content(&json!({
            "choices": [{"finish_reason": reason, "message": {"content": "{\"items\":["}}]
        }));
        assert!(matches!(result, ChatRequestOutcome::Failed(message) if message.contains(text)));
    }
    assert!(
        matches!(OpenAiCompatibleProvider::completion_content(&json!({
        "choices": [{"finish_reason": "stop", "message": {"content": "  "}}]
    })), ChatRequestOutcome::Failed(message) if message.contains("空正文"))
    );
}

#[derive(Clone)]
struct MockState {
    calls: Arc<Mutex<Vec<Value>>>,
    replies: Arc<Mutex<VecDeque<Reply>>>,
}

struct MockServer {
    base_url: String,
    state: MockState,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handler(
    State(state): State<MockState>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    state.calls.lock().push(body);
    let (status, message, delay) = state.replies.lock().pop_front().unwrap_or((200, "", 0));
    tokio::time::sleep(Duration::from_millis(delay)).await;
    let body = if status == 200 {
        json!({"choices": [{"message": {"content": "{\"ok\":true}"}}]})
    } else {
        json!({"error": {"message": message}})
    };
    (StatusCode::from_u16(status).unwrap(), Json(body))
}

async fn server(replies: Vec<Reply>) -> MockServer {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let state = MockState {
        calls: Arc::default(),
        replies: Arc::new(Mutex::new(replies.into())),
    };
    let app = Router::new().fallback(handler).with_state(state.clone());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    MockServer {
        base_url,
        state,
        task,
    }
}

pub(super) fn config(base_url: &str, timeout_ms: u64) -> LlmConfig {
    LlmConfig {
        enabled: true,
        base_url: base_url.to_string(),
        model: "test-model".to_string(),
        timeout_ms,
        max_candidates: 10,
        max_results: 5,
        cache_ttl_seconds: 60,
        upload_recent_events: false,
    }
}

#[tokio::test]
async fn authentication_rate_limit_and_generic_errors_never_retry() {
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    for (status, message) in [
        (401, "invalid key"),
        (403, "forbidden"),
        (429, "rate limit"),
        (500, "internal error"),
        (400, "max_tokens is required"),
        (404, "model not found"),
    ] {
        let server = server(vec![(status, message, 0)]).await;
        let result = provider
            .test(&config(&server.base_url, 1000), "test-key")
            .await;
        assert!(!result.ok, "HTTP {status} 不应通过兼容重试伪装成成功");
        assert_eq!(
            server.state.calls.lock().len(),
            1,
            "HTTP {status} 只能请求一次"
        );
    }
}

#[tokio::test]
async fn only_explicit_json_format_errors_retry_without_response_format() {
    let server = server(vec![
        (400, "response_format json_object is not supported", 0),
        (200, "", 0),
    ])
    .await;
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    let result = provider
        .test(&config(&server.base_url, 1000), "test-key")
        .await;
    assert!(result.ok);
    assert!(!result.supports_json_object);
    let calls = server.state.calls.lock();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["response_format"]["type"], "json_object");
    assert!(calls[1].get("response_format").is_none());
}

#[tokio::test]
async fn a_request_timeout_does_not_trigger_compatibility_retry() {
    let server = server(vec![(200, "", 1000)]).await;
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    let result = provider
        .test(&config(&server.base_url, 100), "test-key")
        .await;
    assert!(!result.ok);
    let error = result.error.unwrap();
    assert!(error.contains("超时"));
    assert!(error.contains("高级参数"));
    assert!(!error.contains(&server.base_url));
    assert_eq!(server.state.calls.lock().len(), 1);
}

#[tokio::test]
async fn successful_connection_probe_and_slow_playlist_use_the_configured_body_deadline() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let playlist = r#"{"songs":[{"name":"晴天","artist":"周杰伦","reason":"雨天的回忆"}]}"#;
    let response = playlist.to_string();
    let server = tokio::spawn(async move {
        for (index, content) in [r#"{"ok":true}"#, response.as_str()].iter().enumerate() {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 8192];
            assert!(stream.read(&mut request).await.unwrap() > 0);
            let body = json!({"choices":[{"message":{"content":content},"finish_reason":"stop"}]})
                .to_string();
            let headers = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            stream.write_all(headers.as_bytes()).await.unwrap();
            stream.write_all(&body.as_bytes()[..1]).await.unwrap();
            if index == 1 {
                // 服务先返回响应头，但正文超过旧版 8 秒；不是 JSON 格式错误。
                tokio::time::sleep(Duration::from_millis(8200)).await;
            }
            stream.write_all(&body.as_bytes()[1..]).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(100))
        .build()
        .unwrap();
    let provider = OpenAiCompatibleProvider::new(client);
    let config = config(&base, super::super::model::DEFAULT_LLM_TIMEOUT_MS);
    assert!(provider.test(&config, "test-key").await.ok);
    let content = provider
        .chat_json(
            &config,
            "test-key",
            vec![json!({"role":"user","content":"下雨天的咖啡馆"})],
            true,
        )
        .await
        .unwrap();
    assert_eq!(content, playlist);
    server.await.unwrap();
}

#[tokio::test]
async fn body_read_timeouts_are_reported_as_timeouts_without_retrying() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n{")
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(200), listener.accept())
                .await
                .is_err(),
            "正文超时后不能重试请求"
        );
    });
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    let result = provider.test(&config(&base, 80), "test-key").await;
    assert!(!result.ok);
    let error = result.error.unwrap();
    assert!(error.contains("超时"), "{error}");
    assert!(!error.contains("decoding"), "{error}");
    server.await.unwrap();
}

#[tokio::test]
async fn endpoint_and_role_compatibility_share_the_call_deadline() {
    let server = server(vec![
        (404, "route not found", 80),
        (400, "system role is not supported", 80),
        (200, "", 1000),
    ])
    .await;
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    let started = std::time::Instant::now();
    let result = provider
        .chat_json(
            &config(&server.base_url, 300),
            "test-key",
            vec![
                json!({"role": "system", "content": "JSON only"}),
                json!({"role": "user", "content": "test"}),
            ],
            true,
        )
        .await;
    assert!(result.is_err());
    assert!(
        started.elapsed() < Duration::from_millis(430),
        "兼容请求不得重新获得完整时限"
    );
    let calls = server.state.calls.lock();
    assert_eq!(calls.len(), 3);
    assert!(calls[2]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .all(|message| message["role"] != "system"));
}

#[test]
fn full_endpoints_and_system_only_prompts_keep_their_original_meaning() {
    assert_eq!(
        OpenAiCompatibleProvider::chat_completion_urls("https://model.test/v1/chat/completions"),
        ["https://model.test/v1/chat/completions"]
    );
    assert!(OpenAiCompatibleProvider::messages_without_system_role(&[
        json!({"role":"user","content":"问题"})
    ])
    .is_none());
    assert_eq!(
        OpenAiCompatibleProvider::messages_without_system_role(&[
            json!({"role":"system","content":"系统指令"}),
            json!({"role":"assistant","content":"回答"})
        ])
        .unwrap(),
        [
            json!({"role":"user","content":"系统指令"}),
            json!({"role":"assistant","content":"回答"})
        ]
    );
    let error: super::ProviderError = "请求失败".to_string().into();
    assert_eq!(error.to_string(), "请求失败");
    assert!(!error.json_object_unsupported);
}

#[tokio::test]
async fn malformed_and_truncated_response_bodies_are_reported_without_retrying() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for (body, declared_length, expected) in [
        ("not-json", 8, "不是 JSON"),
        ("{}", 2, "缺少 choices"),
        ("x", 1000, "读取模型响应失败"),
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).await.unwrap() > 0);
            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {declared_length}\r\nConnection: close\r\n\r\n{body}");
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
        let result = provider.test(&config(&base, 1000), "test-key").await;
        assert!(!result.ok);
        assert!(result.error.unwrap().contains(expected));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn exhausted_endpoint_and_system_role_compatibility_return_the_last_error() {
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    for replies in [
        vec![(404, "route not found", 0), (404, "route not found", 0)],
        vec![(400, "system role is not supported", 0)],
    ] {
        let expected_calls = replies.len();
        let server = server(replies).await;
        let error = provider
            .chat_json(
                &config(&server.base_url, 1000),
                "test-key",
                vec![json!({"role":"user","content":"test"})],
                true,
            )
            .await
            .unwrap_err();
        assert!(error.message.contains("not found") || error.message.contains("not supported"));
        assert_eq!(server.state.calls.lock().len(), expected_calls);
    }
}

#[tokio::test]
async fn oversized_response_body_is_rejected_for_declared_length_and_chunked_streams() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // 1) Content-Length 声明超过 8 MB 时直接拒绝，不必读完响应体。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        let declared = super::body::MAX_RESPONSE_BYTES + 1;
        let response =
            format!("HTTP/1.1 200 OK\r\nContent-Length: {declared}\r\nConnection: close\r\n\r\n");
        let _ = stream.write_all(response.as_bytes()).await;
    });
    let provider = OpenAiCompatibleProvider::new(reqwest::Client::new());
    let result = provider.test(&config(&base, 2000), "test-key").await;
    assert!(!result.ok);
    assert!(result.error.unwrap().contains("8 MB"));
    server.await.unwrap();

    // 2) 分块传输无 Content-Length 时同样在超过上限后立即中止读取。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let chunk_server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        assert!(stream.read(&mut request).await.unwrap() > 0);
        let _ = stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n\
                  10\r\n0123456789abcdef\r\n\
                  10\r\n0123456789abcdef\r\n\
                  0\r\n\r\n",
            )
            .await;
    });
    let response = reqwest::Client::new().get(url).send().await.unwrap();
    let err = super::body::read_bounded_text(response, 20).await;
    assert!(matches!(err, Err(super::body::BoundedBodyError::TooLarge)));
    chunk_server.await.unwrap();
}
