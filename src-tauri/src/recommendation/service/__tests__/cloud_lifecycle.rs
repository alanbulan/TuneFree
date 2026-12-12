use super::*;
use crate::recommendation::credential_store::test_fixture::Credentials;
use crate::recommendation::service::tests::{initialized_service, mock_app, LlmServer};
use crate::test_support::{config_input, https::HttpsServer};
use serde_json::json;

fn prepared_task(app: &tauri::App<tauri::test::MockRuntime>, base_url: &str) -> CloudJobTask {
    let service = initialized_service(app);
    let conn = service.conn_handle().unwrap();
    let song: RecSong = serde_json::from_value(json!({
        "id":"1", "source":"qq", "name":"本地歌曲", "artist":"歌手", "album":"专辑"
    }))
    .unwrap();
    catalog::upsert_track(&conn.lock(), &song).unwrap();
    llm_config::save_config(&conn.lock(), config_input(base_url)).unwrap();
    service.initial_library_synced.store(true, Ordering::SeqCst);
    let prepared = service
        .prepare_recommendation_job(RecommendationQuery {
            limit: Some(3),
            seed: None,
            context: Some("home".into()),
        })
        .unwrap();
    service
        .recommendation_jobs
        .lock()
        .insert(prepared.job.job_id.clone(), prepared.job);
    prepared.task.unwrap()
}

fn current_job(task: &CloudJobTask) -> RecommendationJob {
    task.jobs.lock().get(&task.job_id).unwrap().clone()
}

#[tokio::test]
async fn delayed_publication_keeps_the_persisted_result_timestamp() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let task = prepared_task(&app, "http://127.0.0.1:1");
    let publication = task.publication.lock();
    let worker = task.clone();
    let saving = std::thread::spawn(move || persist_success(&worker, worker.local.clone()));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let saved = loop {
        let saved = super::super::super::storage::load_latest_cloud_recommendation_job(
            &task.conn.lock(),
            "home",
        )
        .unwrap();
        if let Some(saved) = saved {
            if catalog::now_ms() > saved.result_updated_at {
                break Some(saved);
            }
        }
        if std::time::Instant::now() >= deadline {
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    drop(publication);
    saving.join().unwrap();
    let saved = saved.expect("结果应先落库，再等待发布锁");
    let completed = current_job(&task);
    assert!(matches!(completed.status, RecommendationJobStatus::Done));
    assert_eq!(completed.items.len(), saved.items.len());
    assert_eq!(completed.result_updated_at, saved.result_updated_at);
    assert!(completed.updated_at > saved.result_updated_at);
}

#[tokio::test]
async fn terminal_jobs_ignore_late_snapshot_writes_and_error_callbacks() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let task = prepared_task(&app, "http://127.0.0.1:1");
    task.jobs.lock().get_mut(&task.job_id).unwrap().status = RecommendationJobStatus::Error;
    *task.last_llm_error.lock() = Some("本轮超时".into());
    persist_success(&task, task.local.clone());
    task.fail("迟到失败", "不应覆盖".into(), vec![]);
    assert_eq!(
        task.conn
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM recommendation_result_snapshots",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(*task.last_llm_error.lock(), Some("本轮超时".into()));
    assert!(matches!(
        current_job(&task).status,
        RecommendationJobStatus::Error
    ));
}

#[test]
fn background_errors_stay_with_jobs_instead_of_overwriting_provider_errors() {
    let app = mock_app();
    let service = initialized_service(&app);
    *service.last_recommendation_error.lock() = Some("后台推荐超时".into());
    assert!(service.get_llm_config().unwrap().last_error.is_none());
    *service.last_llm_error.lock() = Some("连接测试失败".into());
    assert_eq!(
        service.get_llm_config().unwrap().last_error,
        Some("连接测试失败".into())
    );
    *service.last_recommendation_error.lock() = None;
    assert_eq!(
        service.get_llm_config().unwrap().last_error,
        Some("连接测试失败".into())
    );
}

#[tokio::test]
async fn verified_platform_discovery_is_merged_ranked_and_persisted() {
    let _credentials = Credentials::new().await;
    let model = LlmServer::contents(&[
        r#"{"queries":[{"keyword":"新歌手","source":"qq","reason":"歌手偏好"}]}"#,
        r#"{"items":[{"track_key":"qq:2","rank":1,"reason":"发现新歌"}]}"#,
    ])
    .await;
    let platform = HttpsServer::start(json!([{
        "host":"u.y.qq.com", "path":"/cgi-bin/musicu.fcg",
        "body":json!({"req":{"data":{"body":{"song":{"list":[{
            "mid":"2", "name":"真实新歌", "singer":[{"name":"新歌手"}]
        }]}}}}}).to_string()
    }]));
    let app = mock_app();
    let mut task = prepared_task(&app, &model.base_url);
    *task.last_llm_error.lock() = Some("上轮模型错误".into());
    task.client = platform.client.clone();
    let (_sender, receiver) = watch::channel(false);
    run_cloud_job(task.clone(), receiver).await;
    let job = current_job(&task);
    assert!(matches!(job.status, RecommendationJobStatus::Done));
    assert_eq!(job.items[0].song.name, "真实新歌");
    assert_eq!(platform.calls().len(), 1);
    assert_eq!(model.calls.lock().len(), 2);
    assert!(task.last_llm_error.lock().is_none());
    assert!(job.deadline_at.is_none());
}

#[tokio::test]
async fn dismissed_recordings_never_reach_cloud_reranking_or_replace_live_versions() {
    let _credentials = Credentials::new().await;
    let model = LlmServer::contents(&[
        r#"{"queries":[{"keyword":"新歌手","source":"qq","reason":"歌手偏好"}]}"#,
        r#"{"items":[{"track_key":"qq:live","rank":1,"reason":"现场版"}]}"#,
    ])
    .await;
    let platform = HttpsServer::start(json!([{
        "host":"u.y.qq.com", "path":"/cgi-bin/musicu.fcg",
        "body":json!({"req":{"data":{"body":{"song":{"list":[
            {"mid":"blocked", "name":"同一首歌", "singer":[{"name":"新歌手"}]},
            {"mid":"live", "name":"同一首歌 (Live)", "singer":[{"name":"新歌手"}]}
        ]}}}}}).to_string()
    }]));
    let app = mock_app();
    let mut task = prepared_task(&app, &model.base_url);
    task.client = platform.client.clone();
    let dismissed: RecSong = serde_json::from_value(json!({
        "id":"other", "source":"netease", "name":"同一首歌", "artist":"新歌手", "album":"专辑"
    }))
    .unwrap();
    {
        let guard = task.conn.lock();
        let key = catalog::upsert_track(&guard, &dismissed).unwrap();
        guard.execute(
            "INSERT INTO dismissed_recommendations(track_key,created_at,expires_at) VALUES(?1,0,?2)",
            params![key, catalog::now_ms() + 60_000],
        ).unwrap();
    }
    let (_sender, receiver) = watch::channel(false);
    run_cloud_job(task.clone(), receiver).await;
    let job = current_job(&task);
    assert!(matches!(job.status, RecommendationJobStatus::Done));
    assert_eq!(job.items[0].song.name, "同一首歌 (Live)");
    assert!(job.items.iter().all(|item| item.song.id != "blocked"));
    let calls = model.calls.lock();
    assert_eq!(calls.len(), 2);
    let payload = calls[1].to_string();
    assert!(payload.contains("qq:live"));
    assert!(!payload.contains("qq:blocked"));
}

#[tokio::test]
async fn failed_reranking_preserves_the_previous_result_or_local_candidates() {
    let _credentials = Credentials::new().await;
    for has_previous_result in [false, true] {
        let server = LlmServer::contents(&[r#"{"queries":[]}"#, "invalid ranking"]).await;
        let app = mock_app();
        let mut task = prepared_task(&app, &server.base_url);
        let mut previous = task.local[0].clone();
        previous.request_id = "previous-result".into();
        if has_previous_result {
            task.fallback_items = vec![previous];
        }
        let (_sender, receiver) = watch::channel(false);
        run_cloud_job(task.clone(), receiver).await;
        let job = current_job(&task);
        assert!(matches!(job.status, RecommendationJobStatus::Error));
        assert_eq!(job.items.len(), 1);
        assert_eq!(
            job.items[0].request_id == "previous-result",
            has_previous_result
        );
        assert!(job.error.is_some());
        assert!(task.last_llm_error.lock().is_some());
        assert_eq!(server.calls.lock().len(), 2);
    }
}

#[tokio::test]
async fn an_empty_verified_candidate_set_does_not_issue_a_reranking_request() {
    let _credentials = Credentials::new().await;
    let server = LlmServer::contents(&[r#"{"queries":[]}"#]).await;
    let app = mock_app();
    let mut task = prepared_task(&app, &server.base_url);
    task.fallback_items = task.local.clone();
    task.local.clear();
    let (_sender, receiver) = watch::channel(false);
    run_cloud_job(task.clone(), receiver).await;
    let job = current_job(&task);
    assert!(matches!(job.status, RecommendationJobStatus::Error));
    assert_eq!(job.items.len(), 1);
    assert!(job.detail.contains("没有可用于重排"));
    assert_eq!(server.calls.lock().len(), 1);
}

#[tokio::test]
async fn cancellation_and_expired_generations_cannot_overwrite_newer_jobs() {
    let _credentials = Credentials::new().await;
    let server = LlmServer::contents(&[r#"{"queries":[]}"#]).await;
    let app = mock_app();
    let task = prepared_task(&app, &server.base_url);
    let (_sender, receiver) = watch::channel(true);
    run_cloud_job(task.clone(), receiver).await;
    assert!(server.calls.lock().is_empty());
    task.generation_state.fetch_add(1, Ordering::SeqCst);
    task.fail("旧任务", "不得覆盖".into(), vec![]);
    persist_success(&task, vec![]);
    let (_sender, receiver) = watch::channel(false);
    run_cloud_job(task.clone(), receiver).await;
    assert!(matches!(
        current_job(&task).status,
        RecommendationJobStatus::Running
    ));
    assert!(task.last_llm_error.lock().is_none());
    assert!(server.calls.lock().is_empty(), "失效任务不应发出云端请求");
}

#[tokio::test]
async fn the_total_deadline_stops_a_stalled_provider_and_preserves_fallback_items() {
    let _credentials = Credentials::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app = mock_app();
    let mut task = prepared_task(&app, &format!("http://{}", listener.local_addr().unwrap()));
    task.total_timeout_ms = 10;
    task.fallback_items = task.local.clone();
    let (_sender, receiver) = watch::channel(false);
    run_cloud_job(task.clone(), receiver).await;
    let job = current_job(&task);
    assert!(matches!(job.status, RecommendationJobStatus::Error));
    assert_eq!(job.items.len(), 1);
    assert!(job.error.unwrap().contains("总时限"));
}

#[tokio::test]
async fn storage_failures_keep_completed_results_but_never_bypass_exclusions() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let task = prepared_task(&app, "http://127.0.0.1:1");
    task.conn
        .lock()
        .execute_batch("DROP TABLE recommendation_result_snapshots")
        .unwrap();
    persist_success(&task, task.local.clone());
    assert!(matches!(
        current_job(&task).status,
        RecommendationJobStatus::Done
    ));
    assert_eq!(current_job(&task).items.len(), 1);
    assert!(task
        .last_llm_error
        .lock()
        .as_ref()
        .unwrap()
        .contains("保存云端推荐结果失败"));
    persist_success(&task, vec![]);
    assert_eq!(current_job(&task).items.len(), 1);
    task.jobs.lock().clear();
    persist_success(&task, vec![]);
    assert!(task.jobs.lock().is_empty());
    task.conn
        .lock()
        .execute_batch("DROP TABLE dismissed_recommendations")
        .unwrap();
    assert!(filter_merged_candidates(&task, vec![]).is_empty());
}
