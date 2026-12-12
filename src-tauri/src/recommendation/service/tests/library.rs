use super::*;

impl From<LibraryDelta> for LibrarySnapshot {
    fn from(delta: LibraryDelta) -> Self {
        Self {
            delta: Some(delta),
            ..Default::default()
        }
    }
}

#[test]
fn colliding_legacy_identities_sync_and_remove_independently() {
    let mut conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let left = song("qq", "a:b", "left", "left artist");
    let right = song("qq:a", "b", "right", "right artist");
    let percent = song("qq", "a%3Ab", "percent", "percent artist");
    let snapshot = LibrarySnapshot {
        favorites: vec![left, right, percent],
        ..Default::default()
    };
    assert_eq!(commit_library(&mut conn, &snapshot).unwrap(), Some(true));
    assert_eq!(commit_library(&mut conn, &snapshot).unwrap(), Some(false));
    assert_eq!(
        catalog::get_track(&conn, "qq:a%3Ab").unwrap().unwrap().name,
        "left"
    );
    assert_eq!(
        catalog::get_track(&conn, "qq%3Aa:b").unwrap().unwrap().name,
        "right"
    );
    assert_eq!(
        catalog::get_track(&conn, "qq:a%253Ab")
            .unwrap()
            .unwrap()
            .name,
        "percent"
    );
    let delta = LibraryDelta {
        upsert_songs: Vec::new(),
        added_memberships: Vec::new(),
        removed_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".into(),
            container_id: "favorites".into(),
            track_key: "qq%3Aa:b".into(),
        }],
    };
    let removal = LibrarySnapshot::from(delta);
    commit_library(&mut conn, &removal).unwrap();
    commit_library(&mut conn, &removal).unwrap();
    let mut stmt = conn
        .prepare("SELECT track_key FROM library_membership ORDER BY track_key")
        .unwrap();
    let keys: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(keys, vec!["qq:a%253Ab", "qq:a%3Ab"]);
}

#[test]
fn library_sync_is_idempotent_and_removal_reverses_profile() {
    let mut conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let favorite = song("netease", "1", "收藏歌", "收藏歌手");
    let playlist_song = song("qq", "2", "歌单歌", "歌单歌手");
    let snapshot = LibrarySnapshot {
        favorites: vec![favorite.clone()],
        playlists: vec![PlaylistSnapshot {
            id: "playlist-1".to_string(),
            name: "测试歌单".to_string(),
            songs: vec![playlist_song.clone()],
        }],
        delta: None,
    };

    assert_eq!(commit_library(&mut conn, &snapshot).unwrap(), Some(true));
    let profile_before: Vec<(String, f64)> = {
        let mut stmt = conn
            .prepare("SELECT key, value FROM library_profile ORDER BY key")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    profile::update_profile_for_song(&conn, &favorite, 1.0, None).unwrap();
    let library_profile_after_behavior: Vec<(String, f64)> = {
        let mut stmt = conn
            .prepare("SELECT key, value FROM library_profile ORDER BY key")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    assert_eq!(profile_before, library_profile_after_behavior);
    let cooccurrence_before: i64 = conn
        .query_row("SELECT COUNT(*) FROM item_cooccurrence", [], |row| {
            row.get(0)
        })
        .unwrap();

    assert_eq!(commit_library(&mut conn, &snapshot).unwrap(), Some(false));
    let profile_after: Vec<(String, f64)> = {
        let mut stmt = conn
            .prepare("SELECT key, value FROM library_profile ORDER BY key")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    let cooccurrence_after: i64 = conn
        .query_row("SELECT COUNT(*) FROM item_cooccurrence", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(profile_before, profile_after);
    assert_eq!(cooccurrence_before, cooccurrence_after);

    let empty_snapshot = LibrarySnapshot::default();
    assert_eq!(
        commit_library(&mut conn, &empty_snapshot).unwrap(),
        Some(true)
    );
    let favorite_artist_value: Option<f64> = conn
        .query_row(
            "SELECT value FROM library_profile WHERE key = 'artist:收藏歌手'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap();
    assert!(favorite_artist_value.is_none());
}

#[test]
fn library_delta_updates_metadata_and_reverses_removed_membership() {
    let mut conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let original = song("netease", "1", "旧歌名", "旧歌手");
    let snapshot = LibrarySnapshot {
        favorites: vec![original.clone()],
        ..Default::default()
    };
    commit_library(&mut conn, &snapshot).unwrap();

    let updated = song("netease", "1", "新歌名", "新歌手");
    let update_delta = LibraryDelta {
        upsert_songs: vec![updated.clone()],
        added_memberships: Vec::new(),
        removed_memberships: Vec::new(),
    };
    assert_eq!(
        commit_library(&mut conn, &update_delta.into()).unwrap(),
        Some(true)
    );
    let stored = catalog::get_track(&conn, "netease:1").unwrap().unwrap();
    assert_eq!(stored.name, "新歌名");
    assert_eq!(stored.artist, "新歌手");
    let old_artist: Option<f64> = conn
        .query_row(
            "SELECT value FROM library_profile WHERE key = 'artist:旧歌手'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap();
    assert!(old_artist.is_none());

    let remove_delta = LibraryDelta {
        upsert_songs: Vec::new(),
        added_memberships: Vec::new(),
        removed_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".to_string(),
            container_id: "favorites".to_string(),
            track_key: "netease:1".to_string(),
        }],
    };
    assert_eq!(
        commit_library(&mut conn, &remove_delta.into()).unwrap(),
        Some(true)
    );
    let membership_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM library_membership", [], |row| {
            row.get(0)
        })
        .unwrap();
    let new_artist: Option<f64> = conn
        .query_row(
            "SELECT value FROM library_profile WHERE key = 'artist:新歌手'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap();
    assert_eq!(membership_count, 0);
    assert!(new_artist.is_none());
}

#[test]
fn large_playlist_is_recalled_without_materialized_quadratic_pairs() {
    let mut conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let songs = (0..1000)
        .map(|index| song("netease", &index.to_string(), &format!("歌{index}"), "歌手"))
        .collect::<Vec<_>>();
    let snapshot = LibrarySnapshot {
        favorites: Vec::new(),
        playlists: vec![PlaylistSnapshot {
            id: "large".to_string(),
            name: "大歌单".to_string(),
            songs: songs.clone(),
        }],
        delta: None,
    };
    commit_library(&mut conn, &snapshot).unwrap();
    let pair_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM item_cooccurrence", [], |row| {
            row.get(0)
        })
        .unwrap();
    let candidates = recall::collect_candidates(&conn, Some(&songs[0]), &[], 100).unwrap();

    assert_eq!(pair_count, 0);
    assert!(candidates.iter().any(|candidate| {
        candidate.track_key != "netease:0"
            && candidate
                .reasons
                .iter()
                .any(|reason| reason == "来自你的歌单共现")
    }));
}

fn profile_rows(conn: &Connection) -> Vec<(String, f64)> {
    conn.prepare("SELECT key, value FROM library_profile ORDER BY key")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn membership_changes_across_batches_match_a_rebuild_and_remove_all_contributions() {
    let mut conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let favorites = (0..500)
        .map(|index| song("qq", &index.to_string(), "单曲", &format!("歌手{index}")))
        .collect::<Vec<_>>();
    let tail = song("qq", "500", "单曲", "歌手500");
    let snapshot = LibrarySnapshot {
        playlists: vec![PlaylistSnapshot {
            id: "list".into(),
            name: "歌单".into(),
            songs: vec![favorites[0].clone(), tail],
        }],
        favorites,
        delta: None,
    };
    commit_library(&mut conn, &snapshot).unwrap();
    let initial = profile_rows(&conn);
    assert_eq!(
        initial
            .iter()
            .filter(|(key, _)| key.starts_with("artist:"))
            .count(),
        501
    );
    assert!(initial.contains(&("artist:歌手500".into(), 0.6)));
    assert!(initial.contains(&("artist:歌手0".into(), 2.1)));
    let edits = LibraryDelta {
        removed_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".into(),
            container_id: "favorites".into(),
            track_key: "qq:0".into(),
        }],
        upsert_songs: vec![song("qq", "500", "新单曲", "新歌手")],
        ..Default::default()
    };
    commit_library(&mut conn, &edits.into()).unwrap();
    let incremental = profile_rows(&conn);
    profile::rebuild_library_profile(&conn).unwrap();
    let rebuilt = profile_rows(&conn);
    assert_eq!(incremental.len(), rebuilt.len());
    for ((key, actual), (expected_key, expected)) in incremental.iter().zip(&rebuilt) {
        assert_eq!(key, expected_key);
        assert!(
            (actual - expected).abs() < 1e-8,
            "{key}: {actual} != {expected}"
        );
    }
    catalog::upsert_track(&conn, &song("qq", "500", "旧单曲", "旧歌手")).unwrap();
    commit_library(&mut conn, &LibrarySnapshot::default()).unwrap();
    assert!(profile_rows(&conn).is_empty());
}

#[test]
fn version_gaps_replays_and_reset_require_a_valid_baseline() {
    let app = mock_app();
    let service = initialized_service(&app);
    let conn = service.conn_handle().unwrap();
    let full = LibrarySnapshot {
        favorites: vec![song("qq", "1", "单曲", "歌手")],
        ..Default::default()
    };
    let delta = LibrarySnapshot::from(LibraryDelta {
        removed_memberships: vec![LibraryMembershipChange {
            container_type: "favorite".into(),
            container_id: "favorites".into(),
            track_key: "qq:1".into(),
        }],
        ..Default::default()
    });
    let sync = |snapshot: &LibrarySnapshot, session: &str, version, base| {
        service
            .sync_library(snapshot.clone(), session.into(), version, base)
            .unwrap()
    };
    assert!(!sync(&delta, "a", 3, Some(2)));
    assert!(sync(&full, "a", 1, None));
    assert!(!sync(&delta, "a", 3, Some(2)));
    assert!(!sync(&delta, "b", 2, Some(1)));
    assert!(!profile_rows(&conn.lock()).is_empty());
    assert!(sync(&delta, "a", 2, Some(1)));
    assert!(sync(&delta, "a", 2, Some(1)));
    assert!(!sync(&full, "a", 1, None));
    assert!(profile_rows(&conn.lock()).is_empty());
    assert!(sync(&full, "b", 0, None));
    assert!(!sync(&delta, "a", 3, Some(2)));
    service.clear_data().unwrap();
    assert!(!sync(&delta, "b", 1, Some(0)));
    assert!(profile_rows(&conn.lock()).is_empty());
    assert!(sync(&full, "b", 0, None));
    assert!(!profile_rows(&conn.lock()).is_empty());
}

#[test]
fn startup_errors_are_visible_and_warmup_retries_do_not_reapply_committed_data() {
    let app = mock_app();
    let service = initialized_service(&app);
    let conn = service.conn_handle().unwrap();
    let full = LibrarySnapshot {
        favorites: vec![song("qq", "1", "单曲", "歌手")],
        ..Default::default()
    };
    let sync = || service.sync_library(full.clone(), "test".into(), 1, None);
    let latest = || service.get_latest_recommendation_job().unwrap().unwrap();
    conn.lock()
        .execute_batch(
            "CREATE TRIGGER reject_library BEFORE INSERT ON library_membership
         BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
        )
        .unwrap();
    assert!(sync().is_err());
    assert!(profile_rows(&conn.lock()).is_empty());
    assert!(matches!(latest().status, RecommendationJobStatus::Error));
    conn.lock()
        .execute_batch(
            "DROP TRIGGER reject_library;
         ALTER TABLE recommendation_refresh_state RENAME TO hidden_refresh_state;",
        )
        .unwrap();
    assert!(sync().is_err());
    assert!(matches!(latest().status, RecommendationJobStatus::Error));
    assert!(!profile_rows(&conn.lock()).is_empty());
    conn.lock()
        .execute_batch(
            "ALTER TABLE hidden_refresh_state RENAME TO recommendation_refresh_state;
         UPDATE tracks SET name = '已提交';
         CREATE TRIGGER forbid_duplicate BEFORE INSERT ON tracks
         BEGIN SELECT RAISE(ABORT, 'duplicate write'); END;",
        )
        .unwrap();
    assert!(sync().unwrap());
    let job = latest();
    assert!(matches!(job.status, RecommendationJobStatus::Done));
    assert_eq!(job.items[0].song.name, "已提交");
    assert!(sync().unwrap());
    assert_eq!(job.job_id, latest().job_id);
}
