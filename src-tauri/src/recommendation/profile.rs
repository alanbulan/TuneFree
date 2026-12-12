use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};

use super::{
    catalog,
    model::{ProfileToken, RecSong},
};

const PROFILE_HALF_LIFE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const PROFILE_MIN_ABS_VALUE: f64 = 0.05;
const PROFILE_MAX_TOKENS: usize = 500;

pub fn update_profile_for_song(
    conn: &Connection,
    song: &RecSong,
    event_weight: f64,
    quality: Option<&str>,
) -> rusqlite::Result<()> {
    apply_profile_delta_at(conn, song, event_weight, quality, catalog::now_ms())?;
    prune_profile(conn)
}

pub fn add_library_profile_for_song(
    conn: &Connection,
    song: &RecSong,
    weight: f64,
    quality: Option<&str>,
) -> rusqlite::Result<()> {
    if weight == 0.0 {
        return Ok(());
    }

    let now = catalog::now_ms();
    let mut upsert = conn.prepare_cached(
        r#"
            INSERT INTO library_profile (key, value, updated_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(key) DO UPDATE SET
              value = library_profile.value + excluded.value,
              updated_at = excluded.updated_at
        "#,
    )?;
    for (key, token_weight) in catalog::extract_profile_tokens(song, quality) {
        upsert.execute(params![key, weight * token_weight, now])?;
    }
    Ok(())
}

pub fn clear_library_profile(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM library_profile", [])?;
    Ok(())
}

pub(super) fn apply_memberships(
    conn: &Connection,
    keys: &[String],
    direction: f64,
) -> rusqlite::Result<()> {
    for batch in keys.chunks(catalog::TRACK_LOOKUP_CHUNK_SIZE) {
        let places = std::iter::repeat_n("?", batch.len())
            .collect::<Vec<_>>()
            .join(",");
        apply_member_batch(
            conn,
            &format!("WHERE m.track_key IN ({places})"),
            batch,
            direction,
        )?;
    }
    if direction < 0.0 {
        conn.execute(
            "DELETE FROM library_profile WHERE value BETWEEN -1e-8 AND 1e-8",
            [],
        )?;
    }
    Ok(())
}

pub(super) fn rebuild_library_profile(conn: &Connection) -> rusqlite::Result<()> {
    clear_library_profile(conn)?;
    apply_member_batch(conn, "", &[], 1.0)
}

fn apply_member_batch(
    conn: &Connection,
    filter: &str,
    keys: &[String],
    direction: f64,
) -> rusqlite::Result<()> {
    let mut statement = conn.prepare_cached(&format!(
        "SELECT t.*, SUM(CASE m.container_type WHEN 'favorite' THEN 1.5 WHEN 'playlist' THEN 0.6 ELSE 0.0 END)
         AS membership_weight FROM library_membership m JOIN tracks t ON t.track_key = m.track_key
         {filter} GROUP BY m.track_key"
    ))?;
    let mut rows = statement.query(rusqlite::params_from_iter(keys))?;
    while let Some(row) = rows.next()? {
        let song = catalog::song_from_row(row)?;
        let weight: f64 = row.get("membership_weight")?;
        add_library_profile_for_song(conn, &song, direction * weight, None)?;
    }
    Ok(())
}

fn apply_profile_delta_at(
    conn: &Connection,
    song: &RecSong,
    event_weight: f64,
    quality: Option<&str>,
    updated_at: i64,
) -> rusqlite::Result<()> {
    if event_weight == 0.0 {
        return Ok(());
    }

    let mut select =
        conn.prepare_cached("SELECT value, updated_at FROM user_profile WHERE key = ?1")?;
    let mut upsert = conn.prepare_cached(
        r#"
        INSERT INTO user_profile (key, value, updated_at)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
        "#,
    )?;
    for (key, token_weight) in catalog::extract_profile_tokens(song, quality) {
        let delta = event_weight * token_weight;
        let current = select
            .query_row([&key], |row| {
                Ok((row.get::<_, f64>(0)?, row.get::<_, i64>(1)?))
            })
            .optional()?;
        let value = current
            .map(|(value, previous_at)| decayed_value(value, previous_at, updated_at))
            .unwrap_or(0.0)
            + delta;
        upsert.execute(params![key, value, updated_at])?;
    }

    Ok(())
}

fn decayed_value(value: f64, updated_at: i64, now: i64) -> f64 {
    let elapsed = now.saturating_sub(updated_at).max(0) as f64;
    value * 0.5_f64.powf(elapsed / PROFILE_HALF_LIFE_MS as f64)
}

/// 在内存中将单条播放事件折叠到画像映射，与 `apply_profile_delta_at` 衰减公式一致。
pub fn fold_profile_event(
    profile: &mut HashMap<String, (f64, i64)>,
    song: &RecSong,
    event_weight: f64,
    quality: Option<&str>,
    updated_at: i64,
) {
    if event_weight == 0.0 {
        return;
    }
    for (key, token_weight) in catalog::extract_profile_tokens(song, quality) {
        let delta = event_weight * token_weight;
        let value = profile
            .get(&key)
            .map(|&(prev_value, prev_at)| decayed_value(prev_value, prev_at, updated_at))
            .unwrap_or(0.0)
            + delta;
        profile.insert(key, (value, updated_at));
    }
}

/// 在只读查询阶段于内存中聚合事件画像，避免长时间持有 SQLite 写锁。
pub fn compute_profile_from_events(
    conn: &Connection,
    min_created_at: Option<i64>,
    id_range: (i64, Option<i64>),
) -> rusqlite::Result<HashMap<String, (f64, i64)>> {
    let (after_id, max_id) = id_range;
    let mut profile = HashMap::new();
    let mut stmt = conn.prepare_cached(
        r#"
        SELECT e.weight, e.quality, e.created_at, t.*
        FROM play_events e
        JOIN tracks t ON t.track_key = e.track_key
        WHERE e.track_key IS NOT NULL
          AND (?1 IS NULL OR e.created_at >= ?1)
          AND e.id > ?2
          AND (?3 IS NULL OR e.id <= ?3)
        ORDER BY e.created_at, e.id
        "#,
    )?;
    let rows = stmt.query_map(params![min_created_at, after_id, max_id], |row| {
        Ok((
            row.get::<_, f64>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, i64>(2)?,
            catalog::song_from_row(row)?,
        ))
    })?;
    for row in rows {
        let (weight, quality, created_at, song) = row?;
        fold_profile_event(&mut profile, &song, weight, quality.as_deref(), created_at);
    }
    Ok(profile)
}

/// 将内存聚合后的画像裁剪并一次性写入 `user_profile`（调用方位于短写事务内）。
pub fn replace_user_profile(
    conn: &Connection,
    profile: &HashMap<String, (f64, i64)>,
) -> rusqlite::Result<()> {
    let mut entries: Vec<(&str, f64, i64)> = profile
        .iter()
        .filter(|(_, (value, _))| value.abs() >= PROFILE_MIN_ABS_VALUE)
        .map(|(key, &(value, updated_at))| (key.as_str(), value, updated_at))
        .collect();
    entries.sort_by(|a, b| b.1.abs().total_cmp(&a.1.abs()).then_with(|| a.0.cmp(b.0)));
    entries.truncate(PROFILE_MAX_TOKENS);

    conn.execute("DELETE FROM user_profile", [])?;
    let mut insert = conn
        .prepare_cached("INSERT INTO user_profile (key, value, updated_at) VALUES (?1, ?2, ?3)")?;
    for (key, value, updated_at) in entries {
        insert.execute(params![key, value, updated_at])?;
    }
    Ok(())
}

pub fn rebuild_profile_from_events(conn: &Connection) -> rusqlite::Result<()> {
    let profile = compute_profile_from_events(conn, None, (0, None))?;
    replace_user_profile(conn, &profile)
}

pub fn prune_profile(conn: &Connection) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare_cached(
        "DELETE FROM user_profile WHERE key NOT IN (
            SELECT key FROM user_profile WHERE ABS(value) >= 0.05 ORDER BY ABS(value) DESC LIMIT 500
        )",
    )?;
    stmt.execute([])?;
    Ok(())
}

pub fn top_profile_tokens(conn: &Connection, limit: usize) -> rusqlite::Result<Vec<ProfileToken>> {
    let now = catalog::now_ms();
    let user_tokens = {
        let mut stmt = conn.prepare_cached("SELECT key, value, updated_at FROM user_profile")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, f64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let library_tokens = {
        let mut stmt = conn.prepare_cached(
            "SELECT key, value FROM library_profile WHERE key IN (
                SELECT key FROM user_profile UNION
                SELECT key FROM (SELECT key FROM library_profile ORDER BY value DESC, key LIMIT ?1)
             )",
        )?;
        let fetch_limit =
            i64::try_from(limit.saturating_add(user_tokens.len())).unwrap_or(i64::MAX);
        let rows = stmt.query_map([fetch_limit], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut combined = HashMap::<String, f64>::new();
    for (key, value, updated_at) in user_tokens {
        *combined.entry(key).or_default() += decayed_value(value, updated_at, now);
    }
    for (key, value) in library_tokens {
        *combined.entry(key).or_default() += value;
    }

    let mut tokens = combined
        .into_iter()
        .filter(|(_, value)| *value > 0.0)
        .map(|(key, value)| ProfileToken { key, value })
        .collect::<Vec<_>>();
    tokens.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.key.cmp(&b.key)));
    tokens.truncate(limit);
    Ok(tokens)
}

/// 预先把画像 token 索引为哈希表，排序多个候选时避免重复线性扫描。
pub struct ProfileScorer<'a> {
    weights: HashMap<&'a str, f64>,
    max_value: f64,
}

impl<'a> ProfileScorer<'a> {
    pub fn new(tokens: &'a [ProfileToken]) -> Self {
        let max_value = tokens
            .first()
            .map(|token| token.value.abs().max(1.0))
            .unwrap_or(1.0);
        let weights = tokens
            .iter()
            .map(|token| (token.key.as_str(), token.value))
            .collect();
        Self { weights, max_value }
    }

    pub fn score(&self, song: &RecSong) -> f64 {
        if self.weights.is_empty() {
            return 0.0;
        }
        let song_tokens = catalog::extract_profile_tokens(song, None);
        if song_tokens.is_empty() {
            return 0.0;
        }

        let mut score = 0.0;
        for (song_key, weight) in song_tokens {
            if let Some(&token_value) = self.weights.get(song_key.as_str()) {
                score += (token_value / self.max_value).clamp(0.0, 1.0) * weight;
            }
        }
        score.clamp(0.0, 1.0)
    }
}

pub fn profile_score(tokens: &[ProfileToken], song: &RecSong) -> f64 {
    ProfileScorer::new(tokens).score(song)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::recommendation::{migration, model::RecSong};

    fn connection() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        migration::run_migrations(&conn).unwrap();
        conn
    }

    fn song() -> RecSong {
        RecSong {
            id: Value::from(1),
            source: "netease".to_string(),
            name: "测试歌曲".to_string(),
            artist: "测试歌手".to_string(),
            album: "测试专辑".to_string(),
            pic: None,
            pic_id: None,
            url_id: None,
            lyric_id: None,
            types: None,
        }
    }

    #[test]
    fn top_tokens_apply_time_decay_from_updated_at() {
        let conn = connection();
        let now = catalog::now_ms();
        conn.execute(
            "INSERT INTO user_profile (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params!["artist:旧偏好", 8.0, now - PROFILE_HALF_LIFE_MS * 3],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_profile (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params!["artist:新偏好", 2.0, now],
        )
        .unwrap();

        let tokens = top_profile_tokens(&conn, 10).unwrap();

        assert_eq!(tokens[0].key, "artist:新偏好");
        let old = tokens
            .iter()
            .find(|token| token.key == "artist:旧偏好")
            .unwrap();
        assert!((old.value - 1.0).abs() < 0.01);
    }

    #[test]
    fn top_tokens_include_library_tails_promoted_by_events_and_skip_penalized_leaders() {
        let conn = connection();
        conn.execute_batch(
            "INSERT INTO library_profile VALUES
              ('artist:one',10,1), ('artist:two',9,1), ('artist:three',8,1),
              ('artist:four',7,1), ('artist:five',6,1), ('artist:six',5,1);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_profile VALUES ('artist:one',-20,?1), ('artist:six',9,?1)",
            [catalog::now_ms()],
        )
        .unwrap();
        let tokens = top_profile_tokens(&conn, 2).unwrap();
        assert_eq!(tokens.len(), 2);
        assert_eq!(tokens[0].key, "artist:six");
        assert!((tokens[0].value - 14.0).abs() < 0.01);
        assert_eq!(tokens[1].key, "artist:two");
    }

    #[test]
    fn profile_update_decays_stored_value_before_adding_delta() {
        let conn = connection();
        let now = catalog::now_ms();
        conn.execute(
            "INSERT INTO user_profile (key, value, updated_at) VALUES (?1, ?2, ?3)",
            params!["artist:测试歌手", 4.0, now - PROFILE_HALF_LIFE_MS],
        )
        .unwrap();

        update_profile_for_song(&conn, &song(), 1.0, None).unwrap();
        let value: f64 = conn
            .query_row(
                "SELECT value FROM user_profile WHERE key = 'artist:测试歌手'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        assert!((value - 3.0).abs() < 0.01);
    }

    #[test]
    fn memory_aggregated_rebuild_matches_incremental_profile_updates() {
        let conn = connection();
        let s = song();
        let key = catalog::upsert_track(&conn, &s).unwrap();
        let now = catalog::now_ms();
        for (offset, weight) in [(PROFILE_HALF_LIFE_MS, 4.0), (0, 1.0)] {
            conn.execute(
                "INSERT INTO play_events (event_type, track_key, session_id, weight, created_at) VALUES ('play_complete', ?1, 'playback:1', ?2, ?3)",
                params![key, weight, now - offset],
            )
            .unwrap();
        }
        rebuild_profile_from_events(&conn).unwrap();
        let value: f64 = conn
            .query_row(
                "SELECT value FROM user_profile WHERE key = 'artist:测试歌手'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!((value - 3.0).abs() < 0.01);
    }
}
