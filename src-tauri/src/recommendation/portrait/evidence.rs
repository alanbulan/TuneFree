use rusqlite::{params, Connection};
use serde::Serialize;

use crate::recommendation::model::ListeningPortraitBasis;

const WINDOW_MS: i64 = 30 * 24 * 60 * 60 * 1000;
// Only successful starts count. Progress milestones, seeks and completion signals
// cannot establish listening time and are deliberately excluded.
const TRACKS_SQL: &str = r#"
WITH plays AS (
    SELECT track_key, COUNT(*) AS starts FROM play_events
    WHERE ?1 AND event_type = 'play_start' AND created_at >= ?2 AND created_at <= ?3
    GROUP BY track_key
), library AS (
    SELECT track_key, MAX(container_type = 'favorite') AS favorite
    FROM library_membership WHERE container_type IN ('favorite', 'playlist') GROUP BY track_key
), known AS (
    SELECT MIN(t.name) AS name, MIN(t.artist) AS artist, MIN(t.album) AS album,
           t.normalized_name, t.normalized_artist,
           MAX(l.track_key IS NOT NULL) AS saved, MAX(COALESCE(l.favorite, 0)) AS favorite,
           SUM(COALESCE(p.starts, 0)) AS starts
    FROM tracks t LEFT JOIN plays p ON p.track_key = t.track_key
    LEFT JOIN library l ON l.track_key = t.track_key
    WHERE (l.track_key IS NOT NULL OR p.track_key IS NOT NULL) AND TRIM(t.name) <> ''
    GROUP BY t.normalized_name, t.normalized_artist
)
"#;

#[derive(Debug, Clone, Serialize)]
pub struct PortraitTrack {
    pub name: String,
    pub artist: String,
    pub album: String,
    pub saved: bool,
    pub favorite: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recent_starts: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct PortraitEvidence {
    pub basis: ListeningPortraitBasis,
    pub tracks: Vec<PortraitTrack>,
}

pub fn load_evidence(
    conn: &Connection,
    include_recent: bool,
    now: i64,
) -> rusqlite::Result<PortraitEvidence> {
    let query = format!(
        "{TRACKS_SQL} SELECT COUNT(*), COALESCE(SUM(saved), 0),
        COALESCE(SUM(starts), 0), COALESCE(SUM(starts > 0), 0),
        COUNT(DISTINCT NULLIF(normalized_artist, '')) FROM known"
    );
    let basis = conn.query_row(
        &query,
        params![include_recent, now - WINDOW_MS, now],
        |row| {
            Ok(ListeningPortraitBasis {
                track_count: row.get::<_, i64>(0)?.max(0) as usize,
                library_track_count: row.get::<_, i64>(1)?.max(0) as usize,
                recent_play_count: if include_recent {
                    Some(row.get::<_, i64>(2)?.max(0) as usize)
                } else {
                    None
                },
                recent_track_count: if include_recent {
                    Some(row.get::<_, i64>(3)?.max(0) as usize)
                } else {
                    None
                },
                artist_count: row.get::<_, i64>(4)?.max(0) as usize,
                includes_recent_plays: include_recent,
            })
        },
    )?;
    let query = format!("{TRACKS_SQL} SELECT name, artist, album, saved, favorite, starts
        FROM known ORDER BY starts DESC, favorite DESC, saved DESC, normalized_name, normalized_artist LIMIT 24");
    let mut stmt = conn.prepare(&query)?;
    let tracks = stmt
        .query_map(params![include_recent, now - WINDOW_MS, now], |row| {
            Ok(PortraitTrack {
                name: bounded(row.get(0)?),
                artist: bounded(row.get(1)?),
                album: bounded(row.get(2)?),
                saved: row.get(3)?,
                favorite: row.get(4)?,
                recent_starts: if include_recent {
                    Some(row.get::<_, i64>(5)?.max(0) as usize)
                } else {
                    None
                },
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(PortraitEvidence { basis, tracks })
}

fn bounded(value: String) -> String {
    value.trim().chars().take(120).collect()
}
