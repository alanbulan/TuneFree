use super::*;

impl RecommendationService {
    pub(crate) fn with_matched_history(
        &self,
        local: &RecSong,
        platform: &RecSong,
        undo: bool,
        persist: impl FnOnce() -> CommandResult<()>,
    ) -> CommandResult<()> {
        let handle = self.conn_handle()?;
        let changed = {
            let _maintenance = self.maintenance_lock.lock();
            self.ensure_not_clearing()?;
            let mut conn = handle.lock();
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut changed = remap_history(&tx, local, platform, undo)?;
            if undo {
                changed |= tx.execute(
                    "DELETE FROM local_track_matches WHERE local_track_key = ?1 AND platform_track_key = ?2",
                    params![catalog::track_key(local), catalog::track_key(platform)],
                )? > 0;
                delete_unused_track(&tx, &catalog::track_key(platform))?;
            } else {
                catalog::upsert_track(&tx, platform)?;
                changed |= tx.execute(
                    "INSERT INTO local_track_matches (
                        local_track_key, platform_track_key, local_source_id,
                        platform_source, platform_source_id, platform_song_json, matched_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(local_track_key) DO UPDATE SET
                        platform_track_key = excluded.platform_track_key,
                        local_source_id = excluded.local_source_id,
                        platform_source = excluded.platform_source,
                        platform_source_id = excluded.platform_source_id,
                        platform_song_json = excluded.platform_song_json,
                        matched_at = excluded.matched_at",
                    params![
                        catalog::track_key(local),
                        catalog::track_key(platform),
                        catalog::id_to_string(&local.id),
                        platform.source,
                        catalog::id_to_string(&platform.id),
                        serde_json::to_string(platform)?,
                        catalog::now_ms(),
                    ],
                )? > 0;
            }
            persist()?;
            tx.commit()?;
            changed
        };
        if changed {
            self.portrait_generation.fetch_add(1, Ordering::SeqCst);
            self.invalidate_and_schedule_refresh("本地歌曲匹配更新");
        }
        Ok(())
    }
}

fn remap_history(
    conn: &Connection,
    local: &RecSong,
    platform: &RecSong,
    undo: bool,
) -> rusqlite::Result<bool> {
    let (from, to) = if undo {
        (platform, local)
    } else {
        (local, platform)
    };
    let local_id = catalog::id_to_string(&local.id);
    let old_key = catalog::track_key(from);
    let count = conn.execute(
        "UPDATE play_events SET track_key = ?1, source = ?2, source_id = ?3,
            original_local_id = CASE WHEN ?4 THEN NULL ELSE ?5 END
         WHERE track_key = ?6 AND ((?4 AND original_local_id = ?5)
            OR (NOT ?4 AND source = 'local' AND source_id = ?5 AND original_local_id IS NULL))",
        params![
            catalog::track_key(to),
            to.source,
            catalog::id_to_string(&to.id),
            undo,
            local_id,
            old_key
        ],
    )?;
    if count == 0 {
        return Ok(false);
    }
    catalog::upsert_track(conn, to)?;
    delete_unused_track(conn, &old_key)?;
    profile::rebuild_profile_from_events(conn)?;
    library::rebuild_cooccurrence_index(conn)?;
    conn.execute_batch("DELETE FROM recommendation_cache; DELETE FROM llm_recommendation_cache;")?;
    Ok(true)
}

fn delete_unused_track(conn: &Connection, key: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM tracks WHERE track_key = ?1
          AND NOT EXISTS (SELECT 1 FROM play_events WHERE track_key = ?1)
          AND NOT EXISTS (SELECT 1 FROM library_membership WHERE track_key = ?1)
          AND NOT EXISTS (SELECT 1 FROM recommendation_feedback WHERE track_key = ?1)
          AND NOT EXISTS (SELECT 1 FROM dismissed_recommendations WHERE track_key = ?1)
          AND NOT EXISTS (SELECT 1 FROM local_track_matches WHERE platform_track_key = ?1)",
        [key],
    )?;
    Ok(())
}
