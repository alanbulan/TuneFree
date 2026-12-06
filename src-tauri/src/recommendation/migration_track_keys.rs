use std::collections::HashMap;

use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use super::{catalog, mark_rebuild_pending, PENDING_REBUILD_COOCCURRENCE, PENDING_REBUILD_PROFILE};

pub(super) const TRACK_KEY_MIGRATION_VERSION: i64 = 8;

#[cfg(test)]
#[path = "__tests__/track_key_migration.rs"]
mod tests;

fn key_without_catalog(old: &str) -> String {
    if let Some((source, id)) = old.split_once(':') {
        if !id.contains(':') {
            return catalog::track_key_parts(source, id);
        }
    }
    // 多个分隔符的孤立引用无法还原身份；无冒号命名空间与规范歌曲键不相交。
    format!("legacy-v8-{}", old.replace('%', "%25").replace(':', "%3A"))
}

pub(super) fn run_track_key_migration_v8(conn: &Connection) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let applied: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [TRACK_KEY_MIGRATION_VERSION],
        |row| row.get(0),
    )?;
    if applied {
        return tx.commit();
    }

    let keys = stage_key_map(&tx)?;

    let mut corrected_event_identity = false;
    {
        let mut stmt = tx.prepare(
            "SELECT id, track_key, source, source_id FROM play_events
            WHERE track_key IS NOT NULL AND source IS NOT NULL AND source_id IS NOT NULL",
        )?;
        let mut rows = stmt.query([])?;
        let mut insert = tx.prepare("INSERT INTO event_key_map_v8 VALUES (?1, ?2)")?;
        while let Some(row) = rows.next()? {
            let old: String = row.get(1)?;
            let key =
                catalog::track_key_parts(&row.get::<_, String>(2)?, &row.get::<_, String>(3)?);
            if keys.get(&old) != Some(&key) {
                corrected_event_identity = true;
                insert.execute(params![row.get::<_, i64>(0)?, key])?;
            }
        }
    }

    if corrected_event_identity || keys.iter().any(|(old, new)| old != new) {
        // 先复制再替换，避免新键占用尚未迁移的旧键，或 UPDATE 顺序导致重复转义。
        for (table, columns) in [
            ("tracks", &["track_key"][..]),
            ("library_membership", &["track_key"][..]),
            ("item_cooccurrence", &["track_key", "related_track_key"][..]),
            ("dismissed_recommendations", &["track_key"][..]),
            ("recommendation_feedback", &["track_key"][..]),
            ("play_events", &["track_key"][..]),
        ] {
            let staged = format!("{table}_keys_v8");
            tx.execute_batch(&format!(
                "CREATE TEMP TABLE {staged} AS SELECT * FROM {table}"
            ))?;
            for column in columns {
                tx.execute_batch(&format!(
                    "UPDATE {staged} SET {column} =
                (SELECT new_key FROM track_key_map_v8 WHERE old_key = {staged}.{column})
                WHERE {column} IS NOT NULL"
                ))?;
            }
            if table == "play_events" {
                tx.execute_batch(&format!(
                    "UPDATE {staged} SET track_key =
                (SELECT new_key FROM event_key_map_v8 WHERE id = {staged}.id)
                WHERE id IN (SELECT id FROM event_key_map_v8)"
                ))?;
            }
            tx.execute_batch(&format!(
            "DELETE FROM {table}; INSERT INTO {table} SELECT * FROM {staged}; DROP TABLE {staged};"
        ))?;
        }
        tx.execute_batch(
            "DELETE FROM recommendation_cache; DELETE FROM llm_recommendation_cache;",
        )?;
    }
    if corrected_event_identity {
        mark_rebuild_pending(&tx, PENDING_REBUILD_PROFILE)?;
        mark_rebuild_pending(&tx, PENDING_REBUILD_COOCCURRENCE)?;
    }
    tx.execute_batch("DROP TABLE track_key_map_v8; DROP TABLE event_key_map_v8;")?;
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        params![TRACK_KEY_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    tx.commit()
}

fn stage_key_map(conn: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    let mut keys = HashMap::<String, String>::new();
    {
        let mut stmt = conn.prepare("SELECT track_key, source, source_id FROM tracks")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (old, source, id) = row?;
            keys.insert(old, catalog::track_key_parts(&source, &id));
        }
    }
    conn.execute_batch(
        "CREATE TEMP TABLE track_key_map_v8 (old_key TEXT PRIMARY KEY, new_key TEXT NOT NULL);
        CREATE TEMP TABLE event_key_map_v8 (id INTEGER PRIMARY KEY, new_key TEXT NOT NULL);",
    )?;
    {
        let mut stmt = conn.prepare(
            "SELECT track_key FROM library_membership
            UNION SELECT track_key FROM play_events WHERE track_key IS NOT NULL
            UNION SELECT track_key FROM item_cooccurrence
            UNION SELECT related_track_key FROM item_cooccurrence
            UNION SELECT track_key FROM dismissed_recommendations
            UNION SELECT track_key FROM recommendation_feedback",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let old = row?;
            keys.entry(old.clone())
                .or_insert_with(|| key_without_catalog(&old));
        }
        let mut insert = conn.prepare("INSERT INTO track_key_map_v8 VALUES (?1, ?2)")?;
        for (old, new) in &keys {
            insert.execute(params![old, new])?;
        }
    }

    Ok(keys)
}
