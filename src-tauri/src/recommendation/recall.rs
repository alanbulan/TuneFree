use std::collections::{hash_map::Entry, HashMap};

use rusqlite::{params, Connection};

use super::{
    catalog,
    exclusions::RecommendationExclusions,
    model::{Candidate, ProfileToken, RecSong},
};

/// 画像召回最多遍历前 12 个最强偏好 token，避免长尾 token 反复查表。
const MAX_PROFILE_RECALL_TOKENS: usize = 12;

struct CandidatePool {
    by_key: HashMap<String, Candidate>,
    exclusions: RecommendationExclusions,
    max_candidates: usize,
}

impl CandidatePool {
    fn source_limit(&self, percent: usize) -> usize {
        let quota = self.max_candidates.saturating_mul(percent).div_ceil(100);
        self.max_candidates
            .min(self.by_key.len().saturating_add(quota))
    }

    fn add(
        &mut self,
        key: String,
        song: RecSong,
        last_seen_at: i64,
        reason: &str,
        limit: usize,
    ) -> Option<&mut Candidate> {
        let full = self.by_key.len() >= limit;
        let candidate = match self.by_key.entry(key) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                if full || !self.exclusions.allows_song(entry.key(), &song) {
                    return None;
                }
                let track_key = entry.key().clone();
                entry.insert(Candidate {
                    track_key,
                    song,
                    local_score: 0.0,
                    itemcf_score: 0.0,
                    profile_score: 0.0,
                    artist_match: 0.0,
                    source_preference: 0.0,
                    quality_bonus: 0.0,
                    freshness_bonus: 0.0,
                    diversity_seed_score: 0.0,
                    reasons: Vec::new(),
                    last_seen_at,
                })
            }
        };
        if !candidate.reasons.iter().any(|item| item == reason) {
            candidate.reasons.push(reason.to_string());
        }
        Some(candidate)
    }
}

pub fn collect_candidates(
    conn: &Connection,
    seed: Option<&RecSong>,
    profile_tokens: &[ProfileToken],
    max_candidates: usize,
) -> rusqlite::Result<Vec<Candidate>> {
    if max_candidates == 0 {
        return Ok(Vec::new());
    }

    let mut pool = CandidatePool {
        by_key: HashMap::new(),
        exclusions: RecommendationExclusions::load(conn, seed)?,
        max_candidates,
    };
    collect_recent_tracks(conn, &mut pool)?;

    if let Some(seed_song) = seed {
        collect_seed_matches(conn, &mut pool, seed_song)?;
        collect_item_cooccurrence(conn, &mut pool, seed_song)?;
        collect_playlist_cooccurrence(conn, &mut pool, seed_song)?;
    }

    collect_positive_tracks(conn, &mut pool)?;
    collect_profile_tracks(conn, &mut pool, profile_tokens)?;

    Ok(pool.by_key.into_values().collect())
}

fn collect_recent_tracks(conn: &Connection, pool: &mut CandidatePool) -> rusqlite::Result<()> {
    let limit = pool.source_limit(35);
    let mut stmt = conn.prepare_cached("SELECT * FROM tracks ORDER BY last_seen_at DESC")?;
    let mut rows = stmt.query([])?;
    while pool.by_key.len() < limit {
        let Some(row) = rows.next()? else { break };
        pool.add(
            row.get("track_key")?,
            catalog::song_from_row(row)?,
            row.get("last_seen_at")?,
            "来自你的资料库",
            limit,
        );
    }
    Ok(())
}

fn collect_seed_matches(
    conn: &Connection,
    pool: &mut CandidatePool,
    seed: &RecSong,
) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached(
        "SELECT * FROM tracks WHERE normalized_artist = ?1 OR source = ?2 ORDER BY last_seen_at DESC LIMIT 120",
    )?;
    let rows = stmt.query_map(
        params![
            catalog::normalize_text(&seed.artist),
            catalog::normalize_text(&seed.source)
        ],
        |row| {
            Ok((
                row.get::<_, String>("track_key")?,
                catalog::song_from_row(row)?,
                row.get::<_, i64>("last_seen_at")?,
            ))
        },
    )?;
    let limit = pool.source_limit(15);
    for row in rows {
        if pool.by_key.len() >= limit {
            break;
        }
        let (key, song, last_seen_at) = row?;
        pool.add(key, song, last_seen_at, "和当前播放歌曲风格相近", limit);
    }
    Ok(())
}

fn collect_item_cooccurrence(
    conn: &Connection,
    pool: &mut CandidatePool,
    seed: &RecSong,
) -> rusqlite::Result<()> {
    collect_scored_tracks(
        conn,
        pool,
        r#"SELECT t.*, c.score AS recall_score FROM item_cooccurrence c
           JOIN tracks t ON t.track_key = c.related_track_key
           WHERE c.track_key = ?1 ORDER BY c.score DESC LIMIT 100"#,
        &catalog::track_key(seed),
        "来自你的连续播放偏好",
    )
}

fn collect_playlist_cooccurrence(
    conn: &Connection,
    pool: &mut CandidatePool,
    seed: &RecSong,
) -> rusqlite::Result<()> {
    collect_scored_tracks(
        conn,
        pool,
        r#"SELECT t.*, COUNT(DISTINCT related.container_id) AS recall_score
           FROM library_membership seed_membership
           JOIN library_membership related ON related.container_type = 'playlist'
             AND related.container_id = seed_membership.container_id
             AND related.track_key != seed_membership.track_key
           JOIN tracks t ON t.track_key = related.track_key
           WHERE seed_membership.container_type = 'playlist' AND seed_membership.track_key = ?1
           GROUP BY related.track_key ORDER BY recall_score DESC, t.last_seen_at DESC LIMIT 100"#,
        &catalog::track_key(seed),
        "来自你的歌单共现",
    )
}

fn collect_scored_tracks(
    conn: &Connection,
    pool: &mut CandidatePool,
    sql: &str,
    seed_key: &str,
    reason: &str,
) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([seed_key], |row| {
        Ok((
            row.get::<_, String>("track_key")?,
            catalog::song_from_row(row)?,
            row.get::<_, i64>("last_seen_at")?,
            row.get::<_, f64>("recall_score")?,
        ))
    })?;
    let limit = pool.source_limit(15);
    for row in rows {
        let (key, song, last_seen_at, score) = row?;
        if let Some(candidate) = pool.add(key, song, last_seen_at, reason, limit) {
            candidate.itemcf_score = candidate.itemcf_score.max(score);
        }
    }
    Ok(())
}

fn collect_positive_tracks(conn: &Connection, pool: &mut CandidatePool) -> rusqlite::Result<()> {
    let limit = pool.source_limit(10);
    if pool.by_key.len() >= limit {
        return Ok(());
    }
    let keys = recent_positive_track_keys(conn, 120)?;
    let mut tracks = catalog::get_tracks(conn, keys.iter().map(String::as_str))?;
    let now = catalog::now_ms();
    for key in keys {
        if pool.by_key.len() >= limit {
            break;
        }
        if let Some(song) = tracks.remove(&key) {
            pool.add(key, song, now, "来自你的播放和收藏偏好", limit);
        }
    }
    Ok(())
}

/// 构造 UTF-8 前缀扫描上界，使 SQLite 范围条件可命中 `idx_tracks_artist` 索引。
fn prefix_upper_bound(prefix: &str) -> String {
    format!("{prefix}\u{10FFFF}")
}

fn query_profile_token_tracks(
    conn: &Connection,
    kind: &str,
    value: &str,
) -> rusqlite::Result<Vec<(String, RecSong, i64)>> {
    if value.is_empty() {
        return Ok(Vec::new());
    }
    let map_row = |row: &rusqlite::Row<'_>| {
        let key: String = row.get("track_key")?;
        let last_seen_at: i64 = row.get("last_seen_at")?;
        Ok((key, catalog::song_from_row(row)?, last_seen_at))
    };
    match kind {
        "artist" => {
            let upper = prefix_upper_bound(value);
            let mut stmt = conn.prepare_cached(
                "SELECT * FROM tracks WHERE normalized_artist >= ?1 AND normalized_artist <= ?2 ORDER BY last_seen_at DESC LIMIT 80",
            )?;
            let rows = stmt.query_map(params![value, upper], map_row)?;
            rows.collect()
        }
        "source" => {
            let mut stmt = conn.prepare_cached(
                "SELECT * FROM tracks WHERE source = ?1 ORDER BY last_seen_at DESC LIMIT 80",
            )?;
            let rows = stmt.query_map([value], map_row)?;
            rows.collect()
        }
        "keyword" => {
            let upper = prefix_upper_bound(value);
            let mut stmt = conn.prepare_cached(
                "SELECT * FROM tracks WHERE normalized_name >= ?1 AND normalized_name <= ?2 ORDER BY last_seen_at DESC LIMIT 80",
            )?;
            let rows = stmt.query_map(params![value, upper], map_row)?;
            rows.collect()
        }
        "album" => {
            let mut stmt = conn.prepare_cached(
                "SELECT * FROM tracks WHERE lower(trim(album)) = ?1 ORDER BY last_seen_at DESC LIMIT 80",
            )?;
            let rows = stmt.query_map([value], map_row)?;
            rows.collect()
        }
        _ => Ok(Vec::new()),
    }
}

fn collect_profile_tracks(
    conn: &Connection,
    pool: &mut CandidatePool,
    profile_tokens: &[ProfileToken],
) -> rusqlite::Result<()> {
    let limit = pool.source_limit(20);
    for token in profile_tokens.iter().take(MAX_PROFILE_RECALL_TOKENS) {
        if pool.by_key.len() >= limit {
            break;
        }
        let Some((kind, value)) = token.key.split_once(':') else {
            continue;
        };
        if !matches!(kind, "artist" | "album" | "source" | "keyword") {
            continue;
        }
        for (key, song, last_seen_at) in query_profile_token_tracks(conn, kind, value)? {
            pool.add(key, song, last_seen_at, "因为你常听相近风格", limit);
            if pool.by_key.len() >= limit {
                break;
            }
        }
    }
    Ok(())
}

fn recent_positive_track_keys(conn: &Connection, limit: usize) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare_cached(
        r#"
        SELECT track_key, SUM(weight) AS total_weight
        FROM play_events
        WHERE track_key IS NOT NULL
        GROUP BY track_key
        HAVING total_weight > 0
        ORDER BY MAX(created_at) DESC, total_weight DESC
        LIMIT ?1
        "#,
    )?;
    let rows = stmt.query_map([limit as i64], |row| row.get(0))?;
    rows.collect()
}

#[cfg(test)]
#[path = "__tests__/recall.rs"]
mod tests;
