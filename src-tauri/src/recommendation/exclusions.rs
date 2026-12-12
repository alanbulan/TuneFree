use std::collections::HashSet;

use rusqlite::Connection;

use super::{
    catalog,
    model::{RecSong, RecommendationItem},
};

#[derive(Default)]
pub struct RecommendationExclusions {
    track_keys: HashSet<String>,
    identities: HashSet<(String, String)>,
}

impl RecommendationExclusions {
    pub fn for_song(song: &RecSong) -> Self {
        Self {
            track_keys: HashSet::from([catalog::track_key(song)]),
            identities: HashSet::from([catalog::song_identity(song)]),
        }
    }

    pub fn load(conn: &Connection, seed: Option<&RecSong>) -> rusqlite::Result<Self> {
        let now = catalog::now_ms();
        let mut exclusions = seed.map(Self::for_song).unwrap_or_default();
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT blocked.track_key, t.normalized_name, t.normalized_artist
            FROM (
                SELECT track_key FROM dismissed_recommendations WHERE expires_at > ?1
                UNION
                SELECT track_key FROM play_events
                WHERE track_key IS NOT NULL AND event_type = 'play_complete' AND created_at > ?2
            ) blocked LEFT JOIN tracks t ON t.track_key = blocked.track_key
            "#,
        )?;
        let recent_since = now - 2 * 60 * 60 * 1000;
        let mut rows = stmt.query([now, recent_since])?;
        while let Some(row) = rows.next()? {
            exclusions.track_keys.insert(row.get(0)?);
            if let Some(name) = row.get(1)? {
                exclusions.identities.insert((name, row.get(2)?));
            }
        }
        Ok(exclusions)
    }

    pub fn allows_song(&self, key: &str, song: &RecSong) -> bool {
        !self.track_keys.contains(key)
            && (self.identities.is_empty()
                || !self.identities.contains(&catalog::song_identity(song)))
    }

    pub fn allows_item(&self, item: &RecommendationItem) -> bool {
        self.allows_song(&catalog::track_key(&item.song), &item.song)
    }
}

pub fn filter_items(
    conn: &Connection,
    mut items: Vec<RecommendationItem>,
) -> rusqlite::Result<Vec<RecommendationItem>> {
    let exclusions = RecommendationExclusions::load(conn, None)?;
    items.retain(|item| exclusions.allows_item(item));
    Ok(items)
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    use serde_json::json;

    use super::*;
    use crate::recommendation::{catalog, migration, model::RecSong};

    fn item(source: &str, id: &str, name: &str) -> RecommendationItem {
        RecommendationItem {
            song: RecSong {
                id: json!(id),
                source: source.to_string(),
                name: name.to_string(),
                artist: "Artist".to_string(),
                album: String::new(),
                pic: None,
                pic_id: None,
                url_id: None,
                lyric_id: None,
                types: None,
            },
            score: 0.8,
            reasons: Vec::new(),
            recommendation_source: "hybrid".to_string(),
            request_id: "request".to_string(),
        }
    }

    #[test]
    fn dismissal_filters_same_song_across_sources() {
        let conn = Connection::open_in_memory().unwrap();
        migration::run_migrations(&conn).unwrap();
        let dismissed = item("netease", "1", "Same Song");
        let key = catalog::upsert_track(&conn, &dismissed.song).unwrap();
        conn.execute(
            "INSERT INTO dismissed_recommendations (track_key, created_at, expires_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![key, catalog::now_ms(), catalog::now_ms() + 60_000],
        )
        .unwrap();

        let filtered = filter_items(
            &conn,
            vec![
                dismissed,
                item("qq", "2", "Same Song"),
                item("qq", "3", "Other"),
            ],
        )
        .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].song.name, "Other");
    }

    #[test]
    fn song_identity_preserves_separator_boundaries_and_excludes_the_same_key() {
        let seed = item("qq", "1", "album:track");
        let mut other = item("qq", "2", "album");
        other.song.artist = "track:Artist".into();
        let blocked = RecommendationExclusions::for_song(&seed.song);
        assert!(blocked.allows_item(&other));
        assert!(!blocked.allows_item(&item("qq", "1", "renamed")));
        assert!(!blocked.allows_item(&item("kuwo", "3", " ALBUM:TRACK ")));
    }
}
