use super::*;
use crate::app::error::ErrorCode;
use crate::recommendation::{
    credential_store::test_fixture::Credentials,
    service::tests::{initialized_service, mock_app, LlmServer},
    RecommendationQuery,
};
use crate::test_support::config_input;
use serde_json::json;
use tauri::Manager;

#[tokio::test]
async fn commands_use_managed_state_and_cover_the_library_feedback_and_configuration_lifecycle() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let service = Arc::new(initialized_service(&app));
    app.manage(service.clone());
    let song: RecSong = serde_json::from_value(
        json!({"id":"1","source":"qq","name":"歌曲","artist":"歌手","album":""}),
    )
    .unwrap();
    assert!(sync_recommendation_library(
        app.state(),
        LibrarySnapshot {
            favorites: vec![song.clone()],
            playlists: vec![],
            queue: vec![],
            current_song: None,
            delta: None
        }
    )
    .await
    .unwrap());
    log_recommendation_event(
        app.state(),
        RecommendationEvent {
            event_type: "play_start".into(),
            song: Some(song.clone()),
            session_id: Some("command-test".into()),
            position_seconds: Some(0.0),
            duration_seconds: Some(300.0),
            quality: None,
            context: None,
        },
    )
    .await
    .unwrap();
    let job = service
        .start_recommendation_job(RecommendationQuery {
            limit: Some(5),
            seed: None,
            context: None,
        })
        .unwrap();
    assert_eq!(
        get_recommendation_job(app.state(), job.job_id.clone())
            .await
            .unwrap()
            .unwrap()
            .job_id,
        job.job_id
    );
    assert!(get_latest_recommendation_job(app.state())
        .await
        .unwrap()
        .is_some());
    assert!(refresh_recommendations(app.state())
        .await
        .unwrap()
        .is_some());
    assert!(get_similar_songs(app.state(), song.clone(), Some(2))
        .await
        .unwrap()
        .is_empty());
    save_recommendation_feedback(
        app.state(),
        RecommendationFeedback {
            request_id: job.job_id,
            song: song.clone(),
            action: "play".into(),
            recommendation_source: "local".into(),
            context: None,
        },
    )
    .await
    .unwrap();
    dismiss_recommendation(app.state(), song, Some("不喜欢".into()))
        .await
        .unwrap();
    rebuild_recommendation_index(app.state()).await.unwrap();
    verify_configuration_commands(&app).await;
}

#[tokio::test]
async fn uninitialized_service_and_panicked_workers_return_structured_errors() {
    let app = mock_app();
    app.manage(Arc::new(RecommendationService::new_deferred_mock(
        app.handle().clone(),
        reqwest::Client::new(),
    )));
    let event = RecommendationEvent {
        event_type: "play_start".into(),
        song: None,
        session_id: None,
        position_seconds: None,
        duration_seconds: None,
        quality: None,
        context: None,
    };
    assert_eq!(
        log_recommendation_event(app.state(), event)
            .await
            .unwrap_err()
            .code,
        ErrorCode::Busy
    );
    let error = run_recommendation_blocking::<(), _>(|| panic!("test worker failure"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
}

#[tokio::test]
async fn list_llm_models_rejects_foreign_origin_without_contacting_new_host() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let service = Arc::new(initialized_service(&app));
    app.manage(service);

    let saved_server = LlmServer::contents(&[]).await;
    save_llm_config(app.state(), config_input(&saved_server.base_url))
        .await
        .unwrap();

    let foreign_server = LlmServer::contents(&[]).await;
    let mut draft = config_input(&foreign_server.base_url);
    draft.api_key = None;
    let error = list_llm_models(app.state(), Some(draft), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidArgument);
    assert!(error.message.contains("API Key"));
    assert!(
        foreign_server.calls.lock().is_empty(),
        "更换 origin 且未填写新密钥时不得向新地址发送请求"
    );

    // 更换 origin 同时提供新密钥时允许通过，不会退回已保存密钥
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let new_base = format!("http://{}", listener.local_addr().unwrap());
    let seen_auth = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let seen_auth_clone = Arc::clone(&seen_auth);
    let route = axum::Router::new().route(
        "/v1/models",
        axum::routing::get(move |headers: axum::http::HeaderMap| {
            let auth = headers
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("")
                .to_string();
            seen_auth_clone.lock().push(auth);
            async { axum::Json(json!({"data": [{"id": "new-provider-model"}]})) }
        }),
    );
    let server_task = tokio::spawn(async move {
        axum::serve(listener, route).await.unwrap();
    });
    let mut with_new_key = config_input(&new_base);
    with_new_key.api_key = Some("brand-new-key".into());
    let models = list_llm_models(app.state(), Some(with_new_key), None)
        .await
        .unwrap();
    assert_eq!(models, vec!["new-provider-model"]);
    assert_eq!(*seen_auth.lock(), vec!["Bearer brand-new-key"]);
    server_task.abort();
}

#[tokio::test]
async fn context_search_validates_empty_keyword_and_cancels_superseded_requests() {
    let _credentials = Credentials::new().await;
    let app = mock_app();
    let service = Arc::new(initialized_service(&app));
    app.manage(service);

    let err = search_songs_by_context(app.state(), "   \n\t ".into(), None)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidArgument);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let first_started = Arc::new(tokio::sync::Notify::new());
    let first_started_clone = Arc::clone(&first_started);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls_clone = Arc::clone(&calls);
    let route = axum::Router::new().fallback(move || {
        let index = calls_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let notify = Arc::clone(&first_started_clone);
        async move {
            if index == 0 {
                notify.notify_one();
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            }
            axum::Json(json!({
                "choices": [{
                    "message": {
                        "content": r#"{"songs":[{"name":"晴天","artist":"周杰伦","reason":"雨后氛围"}]}"#
                    }
                }]
            }))
        }
    });
    let server_task = tokio::spawn(async move {
        axum::serve(listener, route).await.unwrap();
    });

    let mut cfg = config_input(&base);
    cfg.timeout_ms = Some(5_000);
    save_llm_config(app.state(), cfg).await.unwrap();

    let svc = Arc::clone(app.state::<Arc<RecommendationService>>().inner());
    let first_handle = tokio::spawn(async move {
        svc.search_songs_by_context("深夜失眠".into(), Some(5))
            .await
    });
    first_started.notified().await;

    let second = search_songs_by_context(app.state(), "晴天散步".into(), Some(5))
        .await
        .unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].name, "晴天");
    assert_eq!(
        first_handle.await.unwrap().unwrap_err().code,
        ErrorCode::Cancelled
    );
    server_task.abort();
}

async fn verify_configuration_commands(app: &tauri::App<tauri::test::MockRuntime>) {
    let server = LlmServer::contents(&[r#"{"ok":true}"#, r#"{"ok":true}"#, r#"{"ok":true}"#]).await;
    save_llm_config(app.state(), config_input(&server.base_url))
        .await
        .unwrap();
    assert!(get_llm_config(app.state()).await.unwrap().has_api_key);
    assert!(test_llm_provider(app.state(), None).await.unwrap().ok);
    assert!(
        test_llm_provider(app.state(), Some(config_input(&server.base_url)))
            .await
            .unwrap()
            .ok
    );
    let mut clear = config_input(&server.base_url);
    clear.clear_api_key = Some(true);
    assert!(
        test_llm_provider(app.state(), Some(clear.clone()))
            .await
            .unwrap()
            .ok
    );
    clear.api_key = None;
    assert!(
        !test_llm_provider(app.state(), Some(clear))
            .await
            .unwrap()
            .ok
    );
    assert_eq!(server.calls.lock().len(), 3);
    let stats = clear_recommendation_data(app.state()).await.unwrap();
    assert_eq!(stats.llm_cache_entries, 0);
    let cleared = get_latest_recommendation_job(app.state())
        .await
        .unwrap()
        .unwrap();
    assert!(cleared.items.is_empty());
    assert!(matches!(
        cleared.status,
        crate::recommendation::model::RecommendationJobStatus::Idle
    ));
}
