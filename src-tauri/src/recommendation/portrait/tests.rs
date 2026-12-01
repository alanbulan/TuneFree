use super::*;
use crate::recommendation::{catalog, migration, model::RecSong};

fn database() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    conn
}

fn track(conn: &Connection, source: &str, id: usize) -> String {
    let song: RecSong =
        serde_json::from_value(json!({"id":id,"source":source,"name":format!("歌曲{id}"),
        "artist":format!("歌手{id}"),"album":"专辑","pic":"private-media-url"}))
        .unwrap();
    catalog::upsert_track(conn, &song).unwrap()
}

fn sample(conn: &Connection) -> PortraitEvidence {
    for id in 0..5 {
        let key = track(conn, "qq", id);
        conn.execute(
            "INSERT INTO library_membership VALUES ('favorite','favorites',?1,0)",
            [key],
        )
        .unwrap();
    }
    evidence::load_evidence(conn, false, catalog::now_ms()).unwrap()
}

fn response() -> Value {
    json!({"personality":"旋律收藏型","tagline":"让熟悉的旋律陪你走远","summary":"你在曲库里留下了多种旋律的足迹，偏好清晰的音乐表达。当前样本还比较有限，这是一份随音乐积累而变化的趣味画像。",
        "tags":["旋律优先","多元尝试","温柔氛围"],
        "dimensions":(["melody","rhythm","emotion","variety","discovery"].map(|key| json!({"key":key,"score":60,"reason":"根据曲库中的歌曲样本解读，当前证据有限。","evidenceSongs":["歌曲0"]})))})
}

#[test]
fn evidence_deduplicates_platforms_respects_privacy_and_window() {
    let conn = database();
    let key = track(&conn, "qq", 0);
    let other = track(&conn, "netease", 0);
    for key in [&key, &other] {
        conn.execute(
            "INSERT INTO library_membership VALUES ('favorite','favorites',?1,0)",
            [key],
        )
        .unwrap();
    }
    let now = 40 * 24 * 60 * 60 * 1000_i64;
    for (kind, time) in [
        ("play_start", now),
        ("play_start", now - 30 * 86400000),
        ("play_start", now - 30 * 86400000 - 1),
        ("play_start", now + 1),
        ("play_30s", now),
        ("play_complete", now),
        ("skip_early", now),
    ] {
        conn.execute("INSERT INTO play_events(event_type,track_key,session_id,weight,created_at) VALUES (?1,?2,'playback:one',1,?3)",
            params![kind, key, time]).unwrap();
    }
    let private = evidence::load_evidence(&conn, false, now).unwrap();
    assert_eq!(private.basis.track_count, 1);
    assert_eq!(private.basis.library_track_count, 1);
    assert_eq!(private.basis.recent_play_count, None);
    let payload = privacy::redact_portrait_evidence(&private).to_string();
    for secret in [
        "recent_",
        "private-media",
        "session",
        "qq:",
        "pic",
        "position",
    ] {
        assert!(!payload.contains(secret));
    }
    let enabled = evidence::load_evidence(&conn, true, now).unwrap();
    assert_eq!(enabled.basis.recent_play_count, Some(2));
    assert_eq!(enabled.basis.recent_track_count, Some(1));
    assert_eq!(enabled.tracks[0].recent_starts, Some(2));
}

#[test]
fn listening_only_data_is_excluded_when_upload_is_disabled() {
    let conn = database();
    let key = track(&conn, "qq", 0);
    conn.execute("INSERT INTO play_events(event_type,track_key,session_id,weight,created_at) VALUES ('play_start',?1,'x',1,100)", [key]).unwrap();
    assert_eq!(
        evidence::load_evidence(&conn, false, 100)
            .unwrap()
            .basis
            .track_count,
        0
    );
    assert_eq!(
        evidence::load_evidence(&conn, true, 100)
            .unwrap()
            .basis
            .track_count,
        1
    );
}

#[test]
fn rejects_fabricated_evidence_invalid_scores_and_missing_axes() {
    let conn = database();
    let evidence = sample(&conn);
    let valid = response();
    assert!(parse_portrait(&format!("```json\n{valid}\n```"), &evidence, "model", 1).is_ok());
    for (field, value) in [
        ("score", json!(101)),
        ("score", json!(-1)),
        ("score", json!(42.5)),
        ("evidenceSongs", json!(["不存在的歌"])),
        ("key", json!("fake")),
    ] {
        let mut invalid = valid.clone();
        invalid["dimensions"][0][field] = value;
        assert!(parse_portrait(&invalid.to_string(), &evidence, "model", 1).is_err());
    }
    assert!(parse_portrait("not json", &evidence, "model", 1).is_err());
}

#[test]
fn cache_is_config_bound_expires_and_is_cleared_with_recommendation_data() {
    let conn = database();
    let evidence = sample(&conn);
    let mut config = crate::recommendation::llm_config::load_config(&conn).unwrap();
    let result = parse_portrait(&response().to_string(), &evidence, "model", 100).unwrap();
    save_portrait(&conn, &config, &result).unwrap();
    assert!(load_state(&conn, &config, true, true, 100)
        .unwrap()
        .portrait
        .is_some());
    assert!(load_state(&conn, &config, false, true, 100)
        .unwrap()
        .portrait
        .is_none());
    assert_eq!(
        load_state(&conn, &config, true, false, 100).unwrap().status,
        "disabled"
    );
    assert!(load_state(&conn, &config, true, true, CACHE_TTL_MS + 101)
        .unwrap()
        .portrait
        .is_none());
    config.upload_recent_events = true;
    assert!(load_state(&conn, &config, true, true, 100)
        .unwrap()
        .portrait
        .is_none());
    // Shares recommendation_cache, which the existing clear operation deletes.
    conn.execute("DELETE FROM recommendation_cache", [])
        .unwrap();
    assert!(load_state(&conn, &config, true, true, 100)
        .unwrap()
        .portrait
        .is_none());
}
