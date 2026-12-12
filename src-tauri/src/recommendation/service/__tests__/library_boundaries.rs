use super::*;
use crate::app::error::ErrorCode;
use serde_json::json;

fn database() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    conn
}

fn song(id: &str) -> RecSong {
    serde_json::from_value(json!({
        "id": id, "source":"qq", "name":id, "artist":"歌手", "album":"专辑"
    }))
    .unwrap()
}

fn track_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM tracks", [], |row| row.get(0))
        .unwrap()
}

#[test]
fn invalid_delta_memberships_are_rejected_before_mutating_the_library() {
    for (kind, container, key) in [
        ("queue", "queue", "qq:1"),
        ("favorite", " ", "qq:1"),
        ("playlist", "list", " "),
    ] {
        for is_removal in [false, true] {
            let mut conn = database();
            let member = LibraryMembershipChange {
                container_type: kind.into(),
                container_id: container.into(),
                track_key: key.into(),
            };
            let delta = LibraryDelta {
                upsert_songs: vec![song("1")],
                added_memberships: if is_removal {
                    vec![]
                } else {
                    vec![member.clone()]
                },
                removed_memberships: if is_removal { vec![member] } else { vec![] },
            };
            let error = commit_library(&mut conn, &LibrarySnapshot::from(delta)).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidArgument);
            assert!(error.message.contains("成员参数无效"));
            assert_eq!(track_count(&conn), 0);
        }
    }
}

#[test]
fn a_membership_cannot_reference_a_song_missing_from_both_the_database_and_delta() {
    let mut conn = database();
    let delta = LibraryDelta {
        upsert_songs: vec![song("present")],
        added_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".into(),
            container_id: "favorites".into(),
            track_key: "qq:missing".into(),
        }],
        removed_memberships: vec![],
    };
    let error = commit_library(&mut conn, &LibrarySnapshot::from(delta)).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidArgument);
    assert!(error.message.contains("缺少歌曲信息"));
    assert_eq!(track_count(&conn), 0);
}

#[test]
fn repeat_additions_preserve_membership_time_and_count_the_song_once() {
    let mut conn = database();
    let delta = LibrarySnapshot::from(LibraryDelta {
        upsert_songs: vec![song("same")],
        added_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".into(),
            container_id: "favorites".into(),
            track_key: "qq:same".into(),
        }],
        ..Default::default()
    });
    commit_library(&mut conn, &delta).unwrap();
    conn.execute("UPDATE library_membership SET updated_at = 42", [])
        .unwrap();
    commit_library(&mut conn, &delta).unwrap();
    let result: (i64, f64) = conn.query_row(
        "SELECT updated_at, (SELECT value FROM library_profile WHERE key = 'artist:歌手') FROM library_membership",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(result, (42, 1.5));
}

#[test]
fn a_rejected_profile_rolls_back_all_tracks_and_memberships() {
    let mut conn = database();
    conn.execute_batch(
        "CREATE TRIGGER reject_profile BEFORE INSERT ON library_profile
         BEGIN SELECT RAISE(ABORT, 'profile unavailable'); END;",
    )
    .unwrap();
    let snapshot = LibrarySnapshot {
        favorites: vec![song("favorite")],
        ..Default::default()
    };
    let error = commit_library(&mut conn, &snapshot).unwrap_err();
    assert_eq!(error.code, ErrorCode::Database);
    assert!(!error.message.contains("profile unavailable"));
    assert_eq!(track_count(&conn), 0);
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM library_membership", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn a_legacy_queue_cannot_reintroduce_listening_history_on_full_sync() {
    let mut conn = database();
    let snapshot = serde_json::from_value(json!({
        "favorites": [song("favorite")], "playlists": [],
        "queue": [song("queued")], "currentSong": song("current")
    }))
    .unwrap();
    assert_eq!(commit_library(&mut conn, &snapshot).unwrap(), Some(true));
    assert_eq!(track_count(&conn), 1);
    assert!(catalog::get_track(&conn, "qq:favorite").unwrap().is_some());
}

#[test]
fn old_unrecognized_memberships_do_not_contribute_preference_weight() {
    let mut conn = database();
    catalog::upsert_track(&conn, &song("old")).unwrap();
    conn.execute(
        "INSERT INTO library_membership VALUES('queue','old-queue','qq:old',1)",
        [],
    )
    .unwrap();
    assert_eq!(
        commit_library(&mut conn, &LibrarySnapshot::default()).unwrap(),
        Some(true)
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM library_profile", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(track_count(&conn), 1);
}

#[test]
fn wal_concurrent_read_then_write_fails_with_deferred_and_passes_with_immediate() {
    let dir = crate::test_support::TempDir::new();
    let path = dir.0.join("wal-concurrency.sqlite");
    let mut conn_one = db::open_database_at(path.clone()).unwrap().conn;
    let mut conn_two = db::open_maintenance_connection(&path).unwrap();

    // 1) WAL 模式下 DEFERRED 事务先读后写，若中间另一连接提交了写入，升级写锁会立刻报 SQLITE_BUSY。
    {
        let deferred_tx = conn_one
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .unwrap();
        let _count: i64 = deferred_tx
            .query_row("SELECT COUNT(*) FROM library_membership", [], |row| {
                row.get(0)
            })
            .unwrap();
        catalog::upsert_track(&conn_two, &song("from-conn-two")).unwrap();
        let upgrade_error =
            catalog::upsert_track(&deferred_tx, &song("from-deferred")).unwrap_err();
        assert!(
            crate::app::error::is_sqlite_busy(&upgrade_error),
            "DEFERRED 读写升级遇到并发提交应报 SQLITE_BUSY，实际: {:?}",
            upgrade_error
        );
    }

    let (locked_tx, locked_rx) = std::sync::mpsc::channel();
    let writer_thread = std::thread::spawn(move || {
        let tx = conn_two
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        catalog::upsert_track(&tx, &song("concurrent-writer")).unwrap();
        let _ = locked_tx.send(());
        std::thread::sleep(std::time::Duration::from_millis(80));
        tx.commit().unwrap();
    });

    locked_rx.recv().unwrap();
    let snapshot = LibrarySnapshot {
        favorites: vec![song("from-immediate-sync")],
        ..Default::default()
    };
    assert_eq!(
        commit_library(&mut conn_one, &snapshot).unwrap(),
        Some(true)
    );
    writer_thread.join().unwrap();

    assert!(catalog::get_track(&conn_one, "qq:concurrent-writer")
        .unwrap()
        .is_some());
    assert!(catalog::get_track(&conn_one, "qq:from-immediate-sync")
        .unwrap()
        .is_some());
}
