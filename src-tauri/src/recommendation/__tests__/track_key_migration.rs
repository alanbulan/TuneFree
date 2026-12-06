use super::*;
use rusqlite::types::Value;

fn legacy_database() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    super::super::run_migrations(&conn).unwrap();
    conn.execute(
        "DELETE FROM recommendation_schema_migrations WHERE version = 8",
        [],
    )
    .unwrap();
    conn.execute_batch("DELETE FROM recommendation_pending_rebuilds;
        INSERT INTO tracks (track_key, source, source_id, name, artist, album, first_seen_at, last_seen_at)
        VALUES ('qq:a:b', 'qq', 'a:b', 'colon', 'artist', 'album', 11, 12),
               ('qq:a%3Ab', 'qq', 'a%3Ab', 'percent', 'artist', 'album', 21, 22),
               ('qq:plain', 'qq', 'plain', 'plain', 'artist', 'album', 31, 32);
        INSERT INTO library_membership VALUES ('favorite', 'favorites', 'qq:a:b', 13),
            ('favorite', 'favorites', 'qq:a%3Ab', 23), ('playlist', 'lost', 'orphan:x:y', 33);
        INSERT INTO item_cooccurrence VALUES ('qq:a:b', 'qq:a%3Ab', 2.5, 14),
            ('qq:a%3Ab', 'qq:a:b', 3.5, 24);
        INSERT INTO dismissed_recommendations VALUES ('qq:a:b', 'skip', 15, 999),
            ('qq:a%3Ab', 'hide', 25, 1000), ('orphan:x:y', 'lost', 35, 1001);
        INSERT INTO recommendation_feedback VALUES (1, 'r', 'qq:a:b', 'like', 'local', 16),
            (2, 'r', 'qq:a%3Ab', 'dislike', 'llm', 26), (3, 'r', 'orphan:x:y', 'dislike', 'llm', 36);
        INSERT INTO play_events (event_type, track_key, source, source_id, session_id, weight, created_at)
        VALUES ('play_start', 'qq:a:b', 'qq', 'a:b', 'playback:1', 1, 17),
            ('play_start', 'qq:a:b', 'qq:a', 'b', 'playback:1', 1, 18),
            ('play_start', 'qq:a%3Ab', NULL, NULL, 'playback:1', 1, 27),
            ('play_start', 'orphan:x:y', NULL, NULL, 'playback:1', 1, 37),
            ('page_view', NULL, NULL, NULL, 'view:1', 1, 38);
        INSERT INTO recommendation_cache VALUES ('portrait', '{}', 40);
        INSERT INTO llm_recommendation_cache VALUES ('c', 'm', 'h', '{}', 41, 99);
        INSERT INTO recommendation_result_snapshots (context, result_source, job_id, detail, items_json, created_at)
            VALUES ('home', 'local', 'j', '', '[]', 42);
        INSERT INTO user_profile VALUES ('artist:artist', 8.5, 43);
        INSERT INTO library_profile VALUES ('artist:artist', 9.5, 44);
        UPDATE llm_config SET api_key='fixture-only', api_key_origin='https://fixture.test', updated_at=45;
        UPDATE recommendation_settings SET enabled=0, updated_at=46;").unwrap();
    conn
}

fn rows(conn: &Connection, sql: &str) -> Vec<Vec<Value>> {
    let mut statement = conn.prepare(sql).unwrap();
    let columns = statement.column_count();
    statement
        .query_map([], |row| (0..columns).map(|index| row.get(index)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn snapshot(conn: &Connection) -> Vec<Vec<Vec<Value>>> {
    [
        "tracks",
        "library_membership",
        "item_cooccurrence",
        "dismissed_recommendations",
        "recommendation_feedback",
        "play_events",
        "recommendation_cache",
        "llm_recommendation_cache",
        "recommendation_result_snapshots",
        "user_profile",
        "library_profile",
        "llm_config",
        "recommendation_settings",
        "recommendation_pending_rebuilds",
        "recommendation_schema_migrations",
    ]
    .map(|table| rows(conn, &format!("SELECT * FROM {table} ORDER BY rowid")))
    .to_vec()
}

#[test]
fn ordinary_orphan_keys_keep_their_identity_and_saved_caches() {
    let conn = Connection::open_in_memory().unwrap();
    super::super::run_migrations(&conn).unwrap();
    conn.execute_batch(
        "DELETE FROM recommendation_schema_migrations WHERE version=8;
        INSERT INTO recommendation_feedback VALUES (9, 'r', 'qq:orphan', 'like', 'local', 1);
        INSERT INTO recommendation_cache VALUES ('portrait', '{}', 40);",
    )
    .unwrap();
    run_track_key_migration_v8(&conn).unwrap();
    assert_eq!(
        rows(&conn, "SELECT track_key FROM recommendation_feedback"),
        vec![vec!["qq:orphan".to_string().into()]]
    );
    assert_eq!(
        rows(&conn, "SELECT COUNT(*) FROM recommendation_cache"),
        vec![vec![1.into()]]
    );
    assert_eq!(key_without_catalog("qq:a%3Ab"), "qq:a%253Ab");
    assert_eq!(key_without_catalog("qq:orphan"), "qq:orphan");
    assert!(!key_without_catalog("ambiguous:a:b").contains(':'));
}

#[test]
fn remaps_key_chains_both_pair_ends_and_independent_event_identities() {
    let conn = legacy_database();
    let preserved = [
        "recommendation_result_snapshots",
        "user_profile",
        "library_profile",
        "llm_config",
        "recommendation_settings",
    ]
    .map(|table| rows(&conn, &format!("SELECT * FROM {table}")));
    run_track_key_migration_v8(&conn).unwrap();
    assert_eq!(rows(&conn, "SELECT track_key, source, source_id, name, first_seen_at, last_seen_at FROM tracks ORDER BY first_seen_at"),
        vec![vec!["qq:a%3Ab".to_string().into(), "qq".to_string().into(), "a:b".to_string().into(), "colon".to_string().into(), 11.into(), 12.into()],
             vec!["qq:a%253Ab".to_string().into(), "qq".to_string().into(), "a%3Ab".to_string().into(), "percent".to_string().into(), 21.into(), 22.into()],
             vec!["qq:plain".to_string().into(), "qq".to_string().into(), "plain".to_string().into(), "plain".to_string().into(), 31.into(), 32.into()]]);
    assert_eq!(rows(&conn, "SELECT track_key, related_track_key, score, updated_at FROM item_cooccurrence ORDER BY updated_at"),
        vec![vec!["qq:a%3Ab".to_string().into(), "qq:a%253Ab".to_string().into(), 2.5.into(), 14.into()],
             vec!["qq:a%253Ab".to_string().into(), "qq:a%3Ab".to_string().into(), 3.5.into(), 24.into()]]);
    let orphan: String = conn
        .query_row(
            "SELECT track_key FROM library_membership WHERE container_id='lost'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!orphan.contains(':'));
    assert_eq!(
        rows(&conn, "SELECT track_key FROM play_events ORDER BY id"),
        vec![
            vec!["qq:a%3Ab".to_string().into()],
            vec!["qq%3Aa:b".to_string().into()],
            vec!["qq:a%253Ab".to_string().into()],
            vec![orphan.clone().into()],
            vec![Value::Null]
        ]
    );
    for table in [
        "library_membership",
        "dismissed_recommendations",
        "recommendation_feedback",
    ] {
        assert_eq!(
            rows(
                &conn,
                &format!("SELECT track_key FROM {table} ORDER BY rowid")
            ),
            vec![
                vec!["qq:a%3Ab".to_string().into()],
                vec!["qq:a%253Ab".to_string().into()],
                vec![orphan.clone().into()]
            ]
        );
    }

    assert_eq!(
        preserved,
        [
            "recommendation_result_snapshots",
            "user_profile",
            "library_profile",
            "llm_config",
            "recommendation_settings"
        ]
        .map(|table| rows(&conn, &format!("SELECT * FROM {table}")))
    );
    let migrated = snapshot(&conn);
    super::super::run_migrations(&conn).unwrap();
    assert_eq!(snapshot(&conn), migrated);
}

#[test]
fn invalidates_derived_caches_and_queues_corrected_event_rebuilds() {
    let conn = legacy_database();
    run_track_key_migration_v8(&conn).unwrap();
    assert_eq!(
        rows(&conn, "SELECT COUNT(*) FROM llm_recommendation_cache"),
        vec![vec![0.into()]]
    );
    assert_eq!(
        rows(&conn, "SELECT COUNT(*) FROM recommendation_cache"),
        vec![vec![0.into()]]
    );
    assert_eq!(
        rows(
            &conn,
            "SELECT task FROM recommendation_pending_rebuilds ORDER BY task"
        ),
        vec![
            vec!["cooccurrence".to_string().into()],
            vec!["profile".to_string().into()]
        ]
    );
}

#[test]
fn any_failed_stage_rolls_back_then_retries_without_double_encoding() {
    for table in [
        "tracks",
        "library_membership",
        "item_cooccurrence",
        "play_events",
        "recommendation_schema_migrations",
    ] {
        let conn = legacy_database();
        let original = snapshot(&conn);
        conn.execute_batch(&format!("CREATE TRIGGER reject_stage BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'fixture'); END;")).unwrap();
        assert!(run_track_key_migration_v8(&conn).is_err(), "{table}");
        assert_eq!(snapshot(&conn), original, "{table}");
        conn.execute_batch("DROP TRIGGER reject_stage").unwrap();
        run_track_key_migration_v8(&conn).unwrap();
        let migrated = snapshot(&conn);
        run_track_key_migration_v8(&conn).unwrap();
        assert_eq!(snapshot(&conn), migrated);
    }
}

#[test]
fn migration_survives_a_database_close_and_reopen() {
    let path = std::env::temp_dir().join(format!(
        "tunefree-key-migration-{}-{}.sqlite",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let conn = legacy_database();
    conn.execute("VACUUM INTO ?1", [path.to_str().unwrap()])
        .unwrap();
    drop(conn);
    let conn = Connection::open(&path).unwrap();
    super::super::run_migrations(&conn).unwrap();
    let migrated = snapshot(&conn);
    drop(conn);
    let conn = Connection::open(&path).unwrap();
    super::super::run_migrations(&conn).unwrap();
    assert_eq!(snapshot(&conn), migrated);
    assert_eq!(
        conn.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    drop(conn);
    std::fs::remove_file(path).unwrap();
}
