use rusqlite::{Connection, Transaction, TransactionBehavior};

use super::{catalog, events, model::DEFAULT_LLM_TIMEOUT_MS, privacy, profile};

const DERIVED_DATA_MIGRATION_VERSION: i64 = 2;
const EVENT_WEIGHT_MIGRATION_VERSION: i64 = 3;
const RECOMMENDATION_CLICK_MIGRATION_VERSION: i64 = 4;
const LIBRARY_PROFILE_MIGRATION_VERSION: i64 = 9;
const LOCAL_MATCH_MIGRATION_VERSION: i64 = 10;
#[path = "migration_api_key_origin.rs"]
mod api_key_origin;
#[path = "migration_timeout.rs"]
mod llm_timeout;
#[path = "migration_refresh.rs"]
mod refresh_state;
#[path = "migration_track_keys.rs"]
mod track_keys;

#[cfg(test)]
#[path = "__tests__/migrations.rs"]
mod boundary_tests;

#[cfg(test)]
#[path = "__tests__/migration_events.rs"]
mod tests;

#[cfg(test)]
#[path = "__tests__/migration_transactions.rs"]
mod transaction_tests;

/// Deferred rebuild of `user_profile` from the full event history.
pub const PENDING_REBUILD_PROFILE: &str = "profile";
/// Deferred rebuild of the session co-occurrence index.
pub const PENDING_REBUILD_COOCCURRENCE: &str = "cooccurrence";

const SCHEMA_SQL: &str = include_str!("migrations/2026-11-15_001_schema.sql");

pub fn run_migrations(conn: &Connection) -> rusqlite::Result<()> {
    conn.pragma_update(None, "secure_delete", "ON")?;
    conn.execute_batch(SCHEMA_SQL)?;

    conn.execute(
        "INSERT OR IGNORE INTO llm_config (
            id, enabled, base_url, model, timeout_ms, max_candidates, max_results,
            cache_ttl_seconds, upload_recent_events, updated_at
         ) VALUES (1, 0, '', '', ?1, 80, 30, 86400, 0, strftime('%s','now') * 1000)",
        [DEFAULT_LLM_TIMEOUT_MS as i64],
    )?;

    conn.execute(
        "INSERT OR IGNORE INTO recommendation_settings (
            id, enabled, updated_at
         ) VALUES (1, 1, strftime('%s','now') * 1000)",
        [],
    )?;

    if !column_exists(conn, "llm_config", "api_key")? {
        conn.execute(
            "ALTER TABLE llm_config ADD COLUMN api_key TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !column_exists(conn, "llm_config", "api_key_deleted")? {
        conn.execute(
            "ALTER TABLE llm_config ADD COLUMN api_key_deleted INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }

    // 顺序显式固定；文件日期表示 SQL 整理日期，历史版本号仍由数据库记录。
    run_derived_data_migration_v2(conn)?;
    run_event_weight_migration_v3(conn)?;
    run_recommendation_click_migration_v4(conn)?;
    llm_timeout::run_llm_timeout_migration_v5(conn)?;
    refresh_state::run_refresh_state_migration_v6(conn)?;
    api_key_origin::run_api_key_origin_migration_v7(conn)?;
    track_keys::run_track_key_migration_v8(conn)?;
    run_library_profile_migration_v9(conn)?;
    run_local_match_migration_v10(conn)?;

    Ok(())
}

fn run_local_match_migration_v10(conn: &Connection) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let applied: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [LOCAL_MATCH_MIGRATION_VERSION],
        |row| row.get(0),
    )?;
    if !applied {
        tx.execute_batch(include_str!("migrations/2026-12-14_010_local_matches.sql"))?;
        tx.execute(
            "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
            [LOCAL_MATCH_MIGRATION_VERSION, catalog::now_ms()],
        )?;
    }
    tx.commit()
}

fn run_library_profile_migration_v9(conn: &Connection) -> rusqlite::Result<()> {
    if !super::llm_config::load_recommendation_enabled(conn)? || library_profile_current(conn)? {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    ensure_library_profile_v9(&tx)?;
    tx.commit()
}

fn library_profile_current(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [LIBRARY_PROFILE_MIGRATION_VERSION],
        |row| row.get(0),
    )
}

pub(super) fn ensure_library_profile_v9(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    if library_profile_current(tx)? {
        return Ok(());
    }
    profile::rebuild_library_profile(tx)?;
    tx.execute_batch(include_str!(
        "migrations/2026-12-12_009_library_profile.sql"
    ))?;
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        [LIBRARY_PROFILE_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    Ok(())
}

fn run_event_weight_migration_v3(conn: &Connection) -> rusqlite::Result<()> {
    let already_applied = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [EVENT_WEIGHT_MIGRATION_VERSION],
        |row| row.get::<_, i64>(0),
    )? != 0;
    if already_applied {
        return Ok(());
    }

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(include_str!("migrations/2026-11-15_003_event_weights.sql"))?;
    mark_rebuild_pending(&tx, PENDING_REBUILD_PROFILE)?;
    mark_rebuild_pending(&tx, PENDING_REBUILD_COOCCURRENCE)?;
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        [EVENT_WEIGHT_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    tx.commit()
}

fn run_recommendation_click_migration_v4(conn: &Connection) -> rusqlite::Result<()> {
    let already_applied = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [RECOMMENDATION_CLICK_MIGRATION_VERSION],
        |row| row.get::<_, i64>(0),
    )? != 0;
    if already_applied {
        return Ok(());
    }

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute(
        include_str!("migrations/2026-11-15_004_recommendation_clicks.sql"),
        [],
    )?;
    mark_rebuild_pending(&tx, PENDING_REBUILD_PROFILE)?;
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        [RECOMMENDATION_CLICK_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    tx.commit()
}

fn run_derived_data_migration_v2(conn: &Connection) -> rusqlite::Result<()> {
    let already_applied = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [DERIVED_DATA_MIGRATION_VERSION],
        |row| row.get::<_, i64>(0),
    )? != 0;
    if already_applied {
        return Ok(());
    }

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    mark_rebuild_pending(&tx, PENDING_REBUILD_PROFILE)?;
    tx.execute_batch(include_str!(
        "migrations/2026-11-15_002_reset_derived_data.sql"
    ))?;
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        [DERIVED_DATA_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    tx.commit()
}

/// Records that a derived-data rebuild must run after startup. Kept in a table
/// (not memory) so a crash between migration and rebuild cannot lose the work.
/// Migrations mark instead of rebuilding inline so opening the database stays
/// fast; the service executes [`run_pending_rebuilds`] in the background.
fn mark_rebuild_pending(conn: &Connection, task: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO recommendation_pending_rebuilds (task, created_at) VALUES (?1, ?2)",
        rusqlite::params![task, catalog::now_ms()],
    )?;
    Ok(())
}

/// Executes and clears any pending derived-data rebuilds. Returns whether any
/// rebuild ran. Safe to call on every startup; a no-op costs one SELECT.
pub fn run_pending_rebuilds(conn: &Connection) -> rusqlite::Result<bool> {
    let pending = {
        let mut stmt = conn.prepare("SELECT task FROM recommendation_pending_rebuilds")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    if pending.is_empty() {
        return Ok(false);
    }

    let rebuild_profile = pending.iter().any(|task| task == PENDING_REBUILD_PROFILE);
    let rebuild_cooccurrence = pending
        .iter()
        .any(|task| task == PENDING_REBUILD_COOCCURRENCE);
    // 先在只读阶段把聚合计算放进内存，写事务只做快速替换，缩短 SQLite 写锁时间。
    let computed_profile = if rebuild_profile {
        Some(profile::compute_profile_from_events(conn, None, (0, None))?)
    } else {
        None
    };
    let computed_cooccurrence = if rebuild_cooccurrence {
        Some(events::compute_session_cooccurrence(conn, None, None)?)
    } else {
        None
    };

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if let Some(map) = computed_profile.as_ref() {
        profile::replace_user_profile(&tx, map)?;
    }
    if let Some(pairs) = computed_cooccurrence.as_ref() {
        events::replace_session_cooccurrence(&tx, pairs, catalog::now_ms())?;
    }
    tx.execute("DELETE FROM recommendation_pending_rebuilds", [])?;
    tx.commit()?;
    Ok(true)
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({})", table))?;
    let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for item in columns {
        if item? == column {
            return Ok(true);
        }
    }
    Ok(false)
}
