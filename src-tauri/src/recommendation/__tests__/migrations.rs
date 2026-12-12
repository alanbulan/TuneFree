use super::llm_timeout::{run_llm_timeout_migration_v5, LLM_TIMEOUT_MIGRATION_VERSION};
use super::*;

#[test]
fn legacy_model_settings_gain_credential_columns_without_losing_saved_values() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE llm_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 0,
          base_url TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          timeout_ms INTEGER NOT NULL DEFAULT 8000,
          max_candidates INTEGER NOT NULL DEFAULT 80,
          max_results INTEGER NOT NULL DEFAULT 30,
          cache_ttl_seconds INTEGER NOT NULL DEFAULT 86400,
          upload_recent_events INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO llm_config(id, base_url, model, updated_at)
        VALUES (1, 'http://127.0.0.1:1', 'legacy-model', 1);",
    )
    .unwrap();
    run_migrations(&conn).unwrap();
    run_migrations(&conn).unwrap();
    let config: (String, String, String, i64) = conn
        .query_row(
            "SELECT base_url, model, api_key, api_key_deleted FROM llm_config WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        config,
        (
            "http://127.0.0.1:1".into(),
            "legacy-model".into(),
            String::new(),
            0
        )
    );
    let origin: String = conn
        .query_row(
            "SELECT api_key_origin FROM llm_config WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(origin, "http://127.0.0.1:1");
    assert!(!column_exists(&conn, "llm_config", "not_a_column").unwrap());
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM llm_config", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn rejected_defaults_do_not_mark_migrations_as_successful() {
    for table in ["llm_config", "recommendation_settings"] {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_SQL).unwrap();
        conn.execute_batch(&format!(
            "CREATE TRIGGER reject_default BEFORE INSERT ON {table}
             BEGIN SELECT RAISE(ABORT, 'settings unavailable'); END;"
        ))
        .unwrap();
        assert!(run_migrations(&conn).is_err());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM recommendation_schema_migrations",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
}

#[test]
fn unreadable_migration_metadata_is_reported_and_never_treated_as_applied() {
    let conn = Connection::open_in_memory().unwrap();
    assert!(run_derived_data_migration_v2(&conn).is_err());
    assert!(run_event_weight_migration_v3(&conn).is_err());
    assert!(run_recommendation_click_migration_v4(&conn).is_err());
    assert!(run_llm_timeout_migration_v5(&conn).is_err());
    assert!(mark_rebuild_pending(&conn, PENDING_REBUILD_PROFILE).is_err());
    assert!(run_pending_rebuilds(&conn).is_err());
    assert!(api_key_origin::run_api_key_origin_migration_v7(&conn).is_err());
}

#[test]
fn model_timeout_migration_upgrades_only_the_old_default_and_runs_once() {
    for previous_timeout in [8000, 15000, 120000] {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();
        conn.execute(
            "DELETE FROM recommendation_schema_migrations WHERE version = ?1",
            [LLM_TIMEOUT_MIGRATION_VERSION],
        )
        .unwrap();
        conn.execute(
            "UPDATE llm_config SET timeout_ms = ?1",
            [previous_timeout as i64],
        )
        .unwrap();
        run_migrations(&conn).unwrap();
        let timeout: i64 = conn
            .query_row("SELECT timeout_ms FROM llm_config", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            timeout,
            if previous_timeout == 8000 {
                DEFAULT_LLM_TIMEOUT_MS as i64
            } else {
                previous_timeout as i64
            }
        );
        conn.execute("UPDATE llm_config SET timeout_ms = 8000", [])
            .unwrap();
        run_migrations(&conn).unwrap();
        let chosen_timeout: i64 = conn
            .query_row("SELECT timeout_ms FROM llm_config", [], |row| row.get(0))
            .unwrap();
        assert_eq!(chosen_timeout, 8000);
    }
}

#[test]
fn profile_and_cooccurrence_rebuilds_can_be_resumed_independently() {
    for task in [PENDING_REBUILD_PROFILE, PENDING_REBUILD_COOCCURRENCE] {
        let conn = Connection::open_in_memory().unwrap();
        run_migrations(&conn).unwrap();
        conn.execute(
            "DELETE FROM recommendation_pending_rebuilds WHERE task != ?1",
            [task],
        )
        .unwrap();
        assert!(run_pending_rebuilds(&conn).unwrap());
        assert!(!run_pending_rebuilds(&conn).unwrap());
    }
}

#[test]
fn profile_upgrade_rebuilds_only_membership_data_once_across_database_reopens() {
    let dir = crate::test_support::TempDir::new();
    let path = dir.0.join("profile-upgrade.sqlite");
    let conn = Connection::open(&path).unwrap();
    run_migrations(&conn).unwrap();
    conn.execute_batch(
        "DELETE FROM recommendation_schema_migrations WHERE version = 9;
         DROP INDEX idx_library_profile_value_key;
         INSERT INTO tracks(track_key, source, source_id, name, artist, first_seen_at, last_seen_at)
         VALUES('qq:one', 'qq', 'one', '单曲', '歌手', 30, 31),
               ('qq:two', 'qq', 'two', '历史', '路人', 40, 41);
         INSERT INTO library_membership VALUES ('favorite','favorites','qq:one',10),
             ('playlist','list','qq:one',11);
         INSERT INTO user_profile VALUES ('event', 4.5, 12);
         INSERT INTO library_profile VALUES ('old', -0.6, 13);
         UPDATE recommendation_settings SET enabled = 0;",
    )
    .unwrap();
    run_migrations(&conn).unwrap();
    assert!(!library_profile_current(&conn).unwrap());
    assert_eq!(
        conn.query_row("SELECT key FROM library_profile", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "old"
    );
    conn.execute_batch(
        "UPDATE recommendation_settings SET enabled = 1;
         CREATE TRIGGER reject_profile BEFORE INSERT ON library_profile
         BEGIN SELECT RAISE(ABORT, 'test'); END;",
    )
    .unwrap();
    assert!(run_migrations(&conn).is_err());
    assert!(!library_profile_current(&conn).unwrap());
    assert_eq!(
        conn.query_row(
            "SELECT value FROM library_profile WHERE key = 'old'",
            [],
            |row| row.get::<_, f64>(0)
        )
        .unwrap(),
        -0.6
    );
    conn.execute_batch("DROP TRIGGER reject_profile").unwrap();
    run_migrations(&conn).unwrap();
    assert!(library_profile_current(&conn).unwrap());
    conn.execute_batch(
        "CREATE TRIGGER forbid_second_rebuild BEFORE DELETE ON library_profile
         BEGIN SELECT RAISE(ABORT, 'second rebuild'); END;",
    )
    .unwrap();
    drop(conn);
    let conn = Connection::open(path).unwrap();
    run_migrations(&conn).unwrap();
    let result: (f64, i64, f64, i64, i64) = conn
        .query_row(
            "SELECT
           (SELECT value FROM library_profile WHERE key = 'artist:歌手'),
           (SELECT COUNT(*) FROM library_profile WHERE key IN ('old', 'artist:路人')),
           (SELECT value FROM user_profile WHERE key = 'event'),
           (SELECT COUNT(*) FROM tracks),
           (SELECT COUNT(*) FROM library_membership)",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(result, (2.1, 0, 4.5, 2, 2));
}
