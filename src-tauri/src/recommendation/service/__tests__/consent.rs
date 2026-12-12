use super::*;
use crate::recommendation::credential_store::test_fixture::Credentials;
use crate::recommendation::service::tests::{mock_app, LlmServer};
use crate::test_support::{config_input, TempDir};
use serde_json::json;
use std::time::Duration;

fn open(app: &tauri::App<tauri::test::MockRuntime>, directory: &TempDir) -> RecommendationService {
    let service =
        RecommendationService::new_deferred_mock(app.handle().clone(), reqwest::Client::new());
    let database = db::open_database_at(directory.0.join("consent.sqlite")).unwrap();
    assert!(service
        .db
        .set(DbHandle {
            conn: Arc::new(Mutex::new(database.conn)),
            path: database.path,
        })
        .is_ok());
    service
}

async fn close(service: RecommendationService) {
    let mut conn = service.conn_handle().unwrap();
    service
        .recommendation_generation
        .fetch_add(1, Ordering::SeqCst);
    service.cancel_inflight_cloud_job();
    drop(service);
    let deadline = Duration::from_millis(DYNAMIC_REFRESH_DEBOUNCE_MS + 5_000);
    tokio::time::timeout(deadline, async {
        while Arc::get_mut(&mut conn).is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("重开或删除测试库前，后台推荐任务必须释放 SQLite 连接");
}

fn play(name: &str) -> RecommendationEvent {
    serde_json::from_value(json!({
        "eventType": "play_start",
        "song": {"id":name, "source":"qq", "name":name, "artist":name, "album":"专辑"}
    }))
    .unwrap()
}

fn favorites() -> LibrarySnapshot {
    LibrarySnapshot {
        favorites: vec![play("favorite").song.unwrap()],
        playlists: vec![],
        delta: None,
    }
}

#[tokio::test]
async fn clear_and_reconcile_excludes_play_only_history_from_real_model_payloads() {
    let _credentials = Credentials::new().await;
    let server = LlmServer::contents(&[
        r#"{"queries":[]}"#,
        r#"{"items":[{"track_key":"qq:favorite","rank":1,"reason":"收藏偏好"}]}"#,
    ])
    .await;
    let app = mock_app();
    let directory = TempDir::new();
    let service = open(&app, &directory);
    service.log_event(play("private-history")).unwrap();
    service
        .sync_library(favorites(), "test".into(), 0, None)
        .unwrap();
    let mut config = config_input(&server.base_url);
    config.upload_recent_events = Some(true);
    llm_config::save_config(&service.conn_handle().unwrap().lock(), config).unwrap();
    service.clear_data().unwrap();
    assert!(service
        .get_latest_recommendation_job()
        .unwrap()
        .unwrap()
        .items
        .is_empty());
    service
        .sync_library(favorites(), "test".into(), 0, None)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while matches!(
            service
                .get_latest_recommendation_job()
                .unwrap()
                .unwrap()
                .status,
            RecommendationJobStatus::Running
        ) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let job = service.get_latest_recommendation_job().unwrap().unwrap();
    assert_eq!(job.items.len(), 1);
    assert_eq!(job.items[0].song.name, "favorite");
    {
        let calls = server.calls.lock();
        assert_eq!(calls.len(), 2);
        for call in calls.iter() {
            let body = call.to_string();
            assert!(body.contains("favorite"));
            assert!(!body.contains("private-history"));
        }
    }
    close(service).await;
    let reopened = open(&app, &directory);
    let conn = reopened.conn_handle().unwrap();
    let guard = conn.lock();
    assert!(catalog::get_track(&guard, "qq:private-history")
        .unwrap()
        .is_none());
    assert!(catalog::get_track(&guard, "qq:favorite").unwrap().is_some());
}

#[tokio::test]
async fn config_save_preserves_the_library_until_disabled_and_stays_disabled_after_restart() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let directory = TempDir::new();
    let service = open(&app, &directory);
    service
        .sync_library(favorites(), "test".into(), 0, None)
        .unwrap();
    let mut config = config_input("http://127.0.0.1:1");
    config.api_key = None;
    config.enabled = false;
    service.save_llm_config(config.clone()).unwrap();
    assert!(service.initial_library_synced.load(Ordering::SeqCst));
    config.local_recommendation_enabled = Some(false);
    let conn = service.conn_handle().unwrap();
    conn.lock().execute_batch("CREATE TRIGGER reject_switch BEFORE UPDATE ON recommendation_settings BEGIN SELECT RAISE(ABORT, 'blocked'); END;").unwrap();
    assert!(service.save_llm_config(config.clone()).is_err());
    assert!(
        service
            .get_llm_config()
            .unwrap()
            .local_recommendation_enabled
    );
    assert!(service.initial_library_synced.load(Ordering::SeqCst));
    conn.lock()
        .execute_batch("DROP TRIGGER reject_switch")
        .unwrap();
    service.save_llm_config(config.clone()).unwrap();
    assert!(!service.initial_library_synced.load(Ordering::SeqCst));
    drop(conn);
    close(service).await;
    let reopened = open(&app, &directory);
    assert!(
        !reopened
            .get_llm_config()
            .unwrap()
            .local_recommendation_enabled
    );
    reopened.log_event(play("after-restart")).unwrap();
    let conn = reopened.conn_handle().unwrap();
    assert!(catalog::get_track(&conn.lock(), "qq:after-restart")
        .unwrap()
        .is_none());
    assert!(catalog::get_track(&conn.lock(), "qq:favorite")
        .unwrap()
        .is_some());
    config.local_recommendation_enabled = Some(true);
    reopened.save_llm_config(config).unwrap();
    assert!(reopened
        .sync_library(favorites(), "restart".into(), 0, None)
        .unwrap());
    reopened.log_event(play("allowed")).unwrap();
    assert!(catalog::get_track(&conn.lock(), "qq:allowed")
        .unwrap()
        .is_some());
    drop(conn);
    close(reopened).await;
}
