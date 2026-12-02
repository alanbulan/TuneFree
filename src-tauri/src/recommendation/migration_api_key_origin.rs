use rusqlite::{Connection, Transaction, TransactionBehavior};

use super::{catalog, column_exists, privacy};

pub(super) const API_KEY_ORIGIN_MIGRATION_VERSION: i64 = 7;

/// 为 `llm_config` 增加 `api_key_origin` 列，并将未记录 origin 的历史配置绑定到当前 `base_url`。
pub(super) fn run_api_key_origin_migration_v7(conn: &Connection) -> rusqlite::Result<()> {
    let already_applied: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM recommendation_schema_migrations WHERE version = ?1)",
        [API_KEY_ORIGIN_MIGRATION_VERSION],
        |row| row.get(0),
    )?;
    if already_applied {
        return Ok(());
    }

    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if !column_exists(&tx, "llm_config", "api_key_origin")? {
        tx.execute_batch(include_str!("migrations/2026-12-01_007_api_key_origin.sql"))?;
    }
    let (base_url, current_origin): (String, String) = tx.query_row(
        "SELECT base_url, api_key_origin FROM llm_config WHERE id = 1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if current_origin.trim().is_empty() && !base_url.trim().is_empty() {
        if let Ok(origin) = privacy::base_url_origin(&base_url) {
            tx.execute(
                "UPDATE llm_config SET api_key_origin = ?1 WHERE id = 1",
                [origin],
            )?;
        }
    }
    tx.execute(
        "INSERT INTO recommendation_schema_migrations (version, applied_at) VALUES (?1, ?2)",
        rusqlite::params![API_KEY_ORIGIN_MIGRATION_VERSION, catalog::now_ms()],
    )?;
    tx.commit()
}
