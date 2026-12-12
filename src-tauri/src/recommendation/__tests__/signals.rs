use super::*;
use rusqlite::{params, Connection};
use serde_json::json;

fn database() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    conn
}
fn song(id: usize) -> RecSong {
    serde_json::from_value(json!({"id":id,"source":"qq","name":format!("歌曲 {id}"),"artist":"共同歌手","album":"共同专辑"})).unwrap()
}
fn event(id: usize, kind: &str) -> RecommendationEvent {
    serde_json::from_value(
        json!({"eventType":kind,"song":song(id),"sessionId":"playback:local-test"}),
    )
    .unwrap()
}
fn pairs(conn: &Connection) -> Vec<(String, String, f64)> {
    conn.prepare("SELECT track_key, related_track_key, score FROM item_cooccurrence ORDER BY track_key, related_track_key").unwrap()
        .query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap()
        .collect::<rusqlite::Result<_>>().unwrap()
}

#[test]
fn incremental_session_updates_match_rebuild_for_replays_window_limits_and_session_gaps() {
    let conn = database();
    let sequence = [0, 1, 2, 3, 4, 5, 6, 6, 7, 8];
    let now = catalog::now_ms();
    for (index, id) in sequence.into_iter().enumerate() {
        let inserted = events::insert_event(&conn, &event(id, "play_start")).unwrap();
        let timestamp = if index == 9 {
            now + 60 * 60 * 1000
        } else {
            now + index as i64 * 60000
        };
        conn.execute(
            "UPDATE play_events SET created_at=?1 WHERE id=?2",
            params![timestamp, inserted.id],
        )
        .unwrap();
        events::update_session_cooccurrence_for_event(&conn, &inserted).unwrap();
    }
    let expected = pairs(&conn);
    assert!(expected.len() > 10);
    assert!(expected
        .iter()
        .all(|(a, b, _)| a != b && a != "qq:8" && b != "qq:8"));
    conn.execute("DELETE FROM item_cooccurrence", []).unwrap();
    events::rebuild_session_cooccurrence(&conn).unwrap();
    assert_eq!(pairs(&conn), expected);
    let no_song: RecommendationEvent =
        serde_json::from_value(json!({"eventType":"quality_change"})).unwrap();
    let inserted = events::insert_event(&conn, &no_song).unwrap();
    events::update_session_cooccurrence_for_event(&conn, &inserted).unwrap();
    assert_eq!(events::event_count(&conn).unwrap(), 11);
}

#[test]
fn recent_summaries_use_coarse_age_buckets_and_do_not_include_zero_weight_events() {
    let conn = database();
    let now = catalog::now_ms();
    for (id, age) in [
        0,
        2 * 60 * 60 * 1000,
        2 * 24 * 60 * 60 * 1000,
        8 * 24 * 60 * 60 * 1000,
    ]
    .into_iter()
    .enumerate()
    {
        let inserted = events::insert_event(&conn, &event(id, "favorite_add")).unwrap();
        conn.execute(
            "UPDATE play_events SET created_at=?1 WHERE id=?2",
            params![now - age, inserted.id],
        )
        .unwrap();
    }
    events::insert_event(&conn, &event(5, "quality_change")).unwrap();
    assert!(events::recent_event_summaries(&conn, 0).unwrap().is_empty());
    assert_eq!(
        events::recent_event_summaries(&conn, 10)
            .unwrap()
            .iter()
            .map(|item| item.age_bucket.as_str())
            .collect::<Vec<_>>(),
        ["within_hour", "today", "within_week", "older"]
    );
}

#[test]
fn local_ranking_respects_seed_quality_and_exclusions_with_deterministic_ties() {
    let conn = database();
    let mut seed = song(0);
    seed.types = Some(vec!["FLAC".into(), " ".into()]);
    assert_eq!(catalog::quality_bonus(&seed), 1.0);
    assert!(catalog::extract_profile_tokens(&seed, None)
        .iter()
        .any(|(token, _)| token == "type:flac"));
    for id in 0..5 {
        catalog::upsert_track(&conn, &song(id)).unwrap();
    }
    catalog::upsert_track(&conn, &seed).unwrap();
    profile::add_library_profile_for_song(&conn, &seed, 0.0, None).unwrap();
    profile::add_library_profile_for_song(&conn, &seed, 1.0, Some("flac")).unwrap();
    conn.execute(
        "UPDATE tracks SET last_seen_at=0 WHERE track_key='qq:4'",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO dismissed_recommendations(track_key,created_at,expires_at) VALUES('qq:1',0,?1)",[catalog::now_ms()+60000]).unwrap();
    events::insert_event(&conn, &event(2, "play_complete")).unwrap();
    let tokens = profile::top_profile_tokens(&conn, 30).unwrap();
    let candidates = recall::collect_candidates(&conn, None, &tokens, 10).unwrap();
    assert_eq!(candidates.len(), 3);
    assert!(candidates
        .iter()
        .all(|item| item.track_key != "qq:1" && item.track_key != "qq:2"));
    let ranked = rank::rank_candidates(candidates, Some(&seed), &tokens);
    assert_eq!(ranked.len(), 3);
    assert!(ranked
        .iter()
        .all(|item| item.track_key != "qq:1" && item.track_key != "qq:2"));
    assert_eq!(ranked[0].quality_bonus, 1.0);
    assert!(ranked
        .iter()
        .all(|item| item.artist_match == 1.0 && item.source_preference == 1.0));
    assert_eq!(
        ranked
            .iter()
            .find(|item| item.track_key == "qq:4")
            .unwrap()
            .freshness_bonus,
        0.0
    );
    let mut low = seed;
    low.types = Some(vec!["mp3".into()]);
    assert_eq!(catalog::quality_bonus(&low), 0.0);
    for id in [json!(u64::MAX), json!(1.5), json!(true), json!(null)] {
        assert_eq!(catalog::id_to_string(&id), id.to_string());
    }
}

#[test]
fn completed_recordings_are_skipped_across_sources_for_two_hours() {
    let conn = database();
    let mut alternate = song(1);
    alternate.source = "netease".into();
    catalog::upsert_track(&conn, &alternate).unwrap();
    catalog::upsert_track(&conn, &song(2)).unwrap();
    let completed = events::insert_event(&conn, &event(1, "play_complete")).unwrap();
    let candidates = recall::collect_candidates(&conn, None, &[], 10).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].track_key, "qq:2");
    conn.execute(
        "UPDATE play_events SET created_at = ?1 WHERE id = ?2",
        params![catalog::now_ms() - 2 * 60 * 60 * 1000, completed.id],
    )
    .unwrap();
    let restored = recall::collect_candidates(&conn, None, &[], 10).unwrap();
    assert_eq!(restored.len(), 3);
}

#[test]
fn a_dismissed_match_cannot_distort_other_scores_or_tie_breaking() {
    let conn = database();
    let seed = song(0);
    for index in 1..=3 {
        catalog::upsert_track(&conn, &song(index)).unwrap();
    }
    conn.execute_batch(
        "INSERT INTO item_cooccurrence VALUES ('qq:0', 'qq:1', 100, 0),
         ('qq:0', 'qq:2', 2, 0), ('qq:0', 'qq:3', 2, 0)",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO dismissed_recommendations(track_key,created_at,expires_at) VALUES('qq:1',0,?1)",
        [catalog::now_ms() + 60_000],
    )
    .unwrap();
    let candidates = recall::collect_candidates(&conn, Some(&seed), &[], 10).unwrap();
    let ranked = rank::rank_candidates(candidates, Some(&seed), &[]);
    assert_eq!(ranked.len(), 2);
    assert_eq!(ranked[0].track_key, "qq:2");
    assert_eq!(ranked[1].track_key, "qq:3");
    assert!(ranked.iter().all(|candidate| candidate.itemcf_score == 1.0));
}
