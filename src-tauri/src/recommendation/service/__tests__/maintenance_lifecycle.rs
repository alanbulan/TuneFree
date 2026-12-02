use super::*;
use crate::recommendation::service::library::rebuild_cooccurrence_on_connection_with_hook;
use crate::recommendation::service::storage::{
    clear_recommendation_storage, load_latest_cloud_recommendation_job,
};
use crate::recommendation::service::tests::{initialized_service, mock_app};
use crate::test_support::TempDir;

fn insert_expired_event(service: &RecommendationService) {
    service.conn_handle().unwrap().lock().execute(
        "INSERT INTO play_events(event_type,session_id,weight,created_at) VALUES('play_complete','expired',4,1)", [],
    ).unwrap();
}

#[test]
fn scheduled_maintenance_uses_its_own_disk_connection_and_observes_the_interval() {
    let app = mock_app();
    let pending =
        RecommendationService::new_deferred_mock(app.handle().clone(), reqwest::Client::new());
    assert!(pending.run_maintenance_once().is_err());
    let memory = initialized_service(&app);
    insert_expired_event(&memory);
    assert!(memory.run_maintenance_once().unwrap());
    assert!(!memory.run_maintenance_once().unwrap());
    let directory = TempDir::new();
    let database = db::open_database_at(directory.0.join("library.sqlite")).unwrap();
    assert!(pending
        .db
        .set(DbHandle {
            conn: Arc::new(Mutex::new(database.conn)),
            path: database.path,
        })
        .is_ok());
    insert_expired_event(&pending);
    assert!(pending.run_maintenance_once().unwrap());
    assert!(!pending.run_maintenance_once().unwrap());
    let handle = pending.conn_handle().unwrap();
    let last_run: i64 = handle
        .lock()
        .query_row(
            "SELECT last_run_at FROM recommendation_maintenance WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(last_run > 0);
    // 磁盘库上的手动重建使用独立连接，与定期维护共享串行锁并正常完成。
    pending.rebuild_index().unwrap();
    drop(handle);
    drop(pending);
}

#[test]
fn maintenance_and_index_rebuild_are_serialized_without_overlapping() {
    let app = mock_app();
    let directory = TempDir::new();
    let database = db::open_database_at(directory.0.join("serialized.sqlite")).unwrap();
    let service =
        RecommendationService::new_deferred_mock(app.handle().clone(), reqwest::Client::new());
    assert!(service
        .db
        .set(DbHandle {
            conn: Arc::new(Mutex::new(database.conn)),
            path: database.path,
        })
        .is_ok());

    let guard = service.maintenance_lock.lock();
    let worker = service.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        worker.rebuild_index().unwrap();
        let _ = done_tx.send(());
    });
    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_millis(80))
            .is_err(),
        "持有维护锁期间，手动重建必须串行等待"
    );
    drop(guard);
    done_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("释放维护锁后，手动重建应立即完成");
    handle.join().unwrap();
}

#[test]
fn corrupted_saved_recommendations_do_not_prevent_loading_the_latest_job() {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    conn.execute(
        "INSERT INTO recommendation_result_snapshots(context,result_source,job_id,detail,items_json,created_at) VALUES('home','cloud','saved','done','invalid',1)", [],
    ).unwrap();
    let job = load_latest_cloud_recommendation_job(&conn, "home")
        .unwrap()
        .unwrap();
    assert_eq!(job.job_id, "saved");
    assert!(job.items.is_empty());
    assert!(matches!(job.status, RecommendationJobStatus::Done));
}

fn sample_song(id: &str, name: &str, artist: &str) -> RecSong {
    RecSong {
        id: serde_json::Value::String(id.into()),
        source: "netease".into(),
        name: name.into(),
        artist: artist.into(),
        album: "测试专辑".into(),
        pic: None,
        pic_id: None,
        url_id: None,
        lyric_id: None,
        types: None,
    }
}

fn log_play_event(conn: &Connection, event_type: &str, song: &RecSong, session_id: &str) {
    let inserted = events::insert_event(
        conn,
        &RecommendationEvent {
            event_type: event_type.into(),
            song: Some(song.clone()),
            session_id: Some(session_id.into()),
            position_seconds: Some(30.0),
            duration_seconds: Some(200.0),
            quality: Some("320k".into()),
            context: Some("home".into()),
        },
    )
    .unwrap();
    profile::update_profile_for_song(conn, song, events::event_weight(event_type), Some("320k"))
        .unwrap();
    if event_type == "play_start" {
        events::update_session_cooccurrence_for_event(conn, &inserted).unwrap();
    }
}

#[test]
fn maintenance_does_not_restore_old_profile_after_concurrent_clear_data() {
    let dir = TempDir::new();
    let database = db::open_database_at(dir.0.join("clear-race.sqlite")).unwrap();
    let main_conn = database.conn;
    let mut maint_conn = db::open_maintenance_connection(&database.path).unwrap();

    let old_a = sample_song("a", "旧歌A", "旧歌手甲");
    let old_b = sample_song("b", "旧歌B", "旧歌手乙");
    log_play_event(&main_conn, "play_start", &old_a, "playback:old");
    log_play_event(&main_conn, "play_complete", &old_a, "playback:old");
    log_play_event(&main_conn, "play_start", &old_b, "playback:old");

    let new_c = sample_song("c", "新歌C", "新歌手丙");
    let now = catalog::now_ms() + 1_000;
    let ran = run_recommendation_maintenance_with_hook(&mut maint_conn, now, || {
        clear_recommendation_storage(&main_conn).unwrap();
        // 模拟清空后紧接着产生一条新的播放记录，验证维护不会回写旧画像，也不会丢掉新记录。
        log_play_event(&main_conn, "play_complete", &new_c, "playback:new");
    })
    .unwrap();
    assert!(!ran, "清空数据后过期预聚合快照必须中止写入");

    let profile_keys: Vec<String> = main_conn
        .prepare("SELECT key FROM user_profile")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(
        profile_keys.iter().any(|key| key.contains("新歌手丙")),
        "清空后的新画像应保留: {:?}",
        profile_keys
    );
    assert!(
        profile_keys
            .iter()
            .all(|key| !key.contains("旧歌手甲") && !key.contains("旧歌手乙")),
        "清空前的旧画像绝不能被维护写回: {:?}",
        profile_keys
    );
    let cooccurrence_count: i64 = main_conn
        .query_row("SELECT COUNT(*) FROM item_cooccurrence", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(cooccurrence_count, 0, "清空前的旧共现绝不能被维护写回");
}

#[test]
fn clear_data_is_serialized_with_maintenance_lock() {
    let app = mock_app();
    let service = initialized_service(&app);
    let guard = service.maintenance_lock.lock();
    let worker = service.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        worker.clear_data().unwrap();
        let _ = done_tx.send(());
    });
    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_millis(80))
            .is_err(),
        "持有维护锁期间，clear_data 必须等待维护结束再清空"
    );
    drop(guard);
    done_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("释放维护锁后，clear_data 应立即完成");
    handle.join().unwrap();
}

#[test]
fn manual_index_rebuild_preserves_cooccurrence_added_during_aggregation() {
    let dir = TempDir::new();
    let database = db::open_database_at(dir.0.join("rebuild-tail.sqlite")).unwrap();
    let main_conn = database.conn;
    let mut maint_conn = db::open_maintenance_connection(&database.path).unwrap();

    let song_a = sample_song("a", "歌曲A", "歌手A");
    let song_b = sample_song("b", "歌曲B", "歌手B");
    let song_c = sample_song("c", "歌曲C", "歌手C");
    log_play_event(&main_conn, "play_start", &song_a, "playback:session-1");
    log_play_event(&main_conn, "play_start", &song_b, "playback:session-1");

    rebuild_cooccurrence_on_connection_with_hook(&mut maint_conn, || {
        // 模拟重建聚合与写事务之间新增播放记录。
        log_play_event(&main_conn, "play_start", &song_c, "playback:session-1");
    })
    .unwrap();

    let key_b = catalog::track_key(&song_b);
    let key_c = catalog::track_key(&song_c);
    let score: f64 = main_conn
        .query_row(
            "SELECT score FROM item_cooccurrence WHERE track_key = ?1 AND related_track_key = ?2",
            params![key_c, key_b],
            |row| row.get(0),
        )
        .expect("重建期间新增的歌曲关联必须保留在共现表中");
    assert!(score > 0.0);
}
