use serde_json::Value;

use super::*;
use crate::recommendation::migration;

fn song(index: usize) -> RecSong {
    RecSong {
        id: Value::from(index),
        source: "netease".to_string(),
        name: format!("歌曲 {index}"),
        artist: "共同歌手".to_string(),
        album: "测试专辑".to_string(),
        pic: None,
        pic_id: None,
        url_id: None,
        lyric_id: None,
        types: None,
    }
}

#[test]
fn candidate_limit_applies_to_all_recall_sources() {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let songs = (0..300).map(song).collect::<Vec<_>>();
    for item in &songs {
        catalog::upsert_track(&conn, item).unwrap();
    }

    let candidates = collect_candidates(&conn, Some(&songs[0]), &[], 25).unwrap();

    assert!(candidates.len() <= 25);
    assert!(collect_candidates(&conn, Some(&songs[0]), &[], 0)
        .unwrap()
        .is_empty());
}

#[test]
fn artist_profile_recall_uses_normalized_artist_index_and_stops_at_token_cap() {
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();

    let plan: Vec<String> = conn
        .prepare(
            "EXPLAIN QUERY PLAN SELECT * FROM tracks WHERE normalized_artist >= ?1 AND normalized_artist <= ?2 ORDER BY last_seen_at DESC LIMIT 80",
        )
        .unwrap()
        .query_map(params!["周杰伦", prefix_upper_bound("周杰伦")], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(
        plan.iter().any(|step| step.contains("idx_tracks_artist")),
        "歌手画像召回应命中 idx_tracks_artist 索引，实际计划: {:?}",
        plan
    );

    let mut prefix_song = song(1);
    prefix_song.artist = "周杰伦 / 费玉清".into();
    let mut tail_song = song(2);
    tail_song.artist = "尾部歌手".into();
    catalog::upsert_track(&conn, &prefix_song).unwrap();
    catalog::upsert_track(&conn, &tail_song).unwrap();

    let mut tokens: Vec<ProfileToken> = (0..MAX_PROFILE_RECALL_TOKENS)
        .map(|index| ProfileToken {
            key: if index == 0 {
                "artist:周杰伦".into()
            } else {
                format!("artist:不存在歌手{index}")
            },
            value: 10.0 - index as f64 * 0.1,
        })
        .collect();
    tokens.push(ProfileToken {
        key: "artist:尾部歌手".into(),
        value: 0.5,
    });

    let mut pool = CandidatePool {
        by_key: HashMap::new(),
        exclusions: RecommendationExclusions::default(),
        max_candidates: 50,
    };
    collect_profile_tracks(&conn, &mut pool, &tokens).unwrap();
    assert!(pool.by_key.contains_key("netease:1"));
    assert!(
        !pool.by_key.contains_key("netease:2"),
        "超过 token 上限的尾部偏好不应继续扫表"
    );
}
