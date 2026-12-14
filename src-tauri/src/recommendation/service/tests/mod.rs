mod candidates;
mod feedback;
mod jobs;
mod library;
mod lifecycle;
mod storage;

use std::collections::VecDeque;

use axum::{extract::State, http::StatusCode, Json, Router};
use serde_json::{json, Value};

use super::*;
use crate::recommendation::model::{PlaylistSnapshot, RecommendationEvent};

pub(crate) fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
    tauri::test::mock_app()
}

pub(crate) fn test_connection(service: &RecommendationService) -> Arc<Mutex<Connection>> {
    service.conn_handle().unwrap()
}

pub(crate) fn initialized_service(
    app: &tauri::App<tauri::test::MockRuntime>,
) -> RecommendationService {
    let service =
        RecommendationService::new_deferred_mock(app.handle().clone(), reqwest::Client::new());
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    assert!(service
        .db
        .set(DbHandle {
            conn: Arc::new(Mutex::new(conn)),
            path: PathBuf::new()
        })
        .is_ok());
    service
}

#[derive(Clone)]
struct ServerState {
    calls: Arc<Mutex<Vec<Value>>>,
    replies: Arc<Mutex<VecDeque<(StatusCode, Value)>>>,
}

pub(crate) struct LlmServer {
    pub(crate) base_url: String,
    pub(crate) calls: Arc<Mutex<Vec<Value>>>,
    task: tokio::task::JoinHandle<()>,
}

impl LlmServer {
    pub(crate) async fn start(replies: Vec<(u16, Value)>) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let state = ServerState {
            calls: Arc::default(),
            replies: Arc::new(Mutex::new(
                replies
                    .into_iter()
                    .map(|(status, body)| (StatusCode::from_u16(status).unwrap(), body))
                    .collect(),
            )),
        };
        let calls = state.calls.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, Router::new().fallback(reply).with_state(state))
                .await
                .unwrap();
        });
        Self {
            base_url,
            calls,
            task,
        }
    }

    pub(crate) async fn contents(contents: &[&str]) -> Self {
        Self::start(
            contents
                .iter()
                .map(|content| (200, json!({"choices":[{"message":{"content":content}}]})))
                .collect(),
        )
        .await
    }
}

async fn reply(
    State(state): State<ServerState>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    state.calls.lock().push(body);
    let (status, response) = state
        .replies
        .lock()
        .pop_front()
        .expect("模型请求次数超出测试约定");
    (status, Json(response))
}

impl Drop for LlmServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn song(source: &str, id: &str, name: &str, artist: &str) -> RecSong {
    RecSong {
        id: Value::String(id.to_string()),
        source: source.to_string(),
        name: name.to_string(),
        artist: artist.to_string(),
        album: "测试专辑".to_string(),
        pic: None,
        pic_id: None,
        url_id: None,
        lyric_id: None,
        types: None,
    }
}

fn recommendation_item(source: &str, id: &str, name: &str) -> RecommendationItem {
    RecommendationItem {
        song: RecSong {
            id: Value::String(id.to_string()),
            source: source.to_string(),
            name: name.to_string(),
            artist: "测试歌手".to_string(),
            album: "测试专辑".to_string(),
            pic: None,
            pic_id: None,
            url_id: None,
            lyric_id: None,
            types: None,
        },
        score: 0.8,
        reasons: vec!["本地候选".to_string()],
        recommendation_source: "local".to_string(),
        request_id: "req-test".to_string(),
    }
}

fn discovered_song(id: &str, name: &str) -> discovery::DiscoveredSong {
    discovery::DiscoveredSong {
        song: RecSong {
            id: Value::String(id.to_string()),
            source: "netease".to_string(),
            name: name.to_string(),
            artist: "新歌手".to_string(),
            album: "新专辑".to_string(),
            pic: None,
            pic_id: None,
            url_id: None,
            lyric_id: None,
            types: None,
        },
        reason: "云端发现".to_string(),
    }
}
