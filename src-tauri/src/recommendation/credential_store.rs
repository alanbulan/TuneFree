#[path = "credential_backend.rs"]
mod backend;

use parking_lot::Mutex;
use rusqlite::{params, Connection};

use super::catalog;
#[cfg(test)]
use backend::test_store;
pub(crate) use backend::SystemCredentialStore;

/// Error surfaced by write operations on the credential store.
///
/// `Unavailable` means the platform has no credential backend at all (only
/// `set` reports it — reads degrade to the plaintext fallback instead), so the
/// caller can map it to `ErrorCode::CredentialUnavailable`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialStoreError {
    Unavailable(String),
    Failure(String),
}

impl std::fmt::Display for CredentialStoreError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(message) | Self::Failure(message) => formatter.write_str(message),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum CredentialId {
    Current,
    Legacy,
}

pub(crate) trait CredentialStore {
    /// Whether this platform has a real credential backend. When false, reads
    /// fall back to the database plaintext and writes fail fast.
    fn is_available(&self) -> bool {
        true
    }
    fn get(&self, id: CredentialId) -> Result<Option<String>, String>;
    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String>;
    fn delete(&self, id: CredentialId) -> Result<(), String>;
    fn contains(&self, id: CredentialId) -> Result<bool, String> {
        self.get(id)
            .map(|secret| secret.is_some_and(|value| !value.trim().is_empty()))
    }
}

pub(crate) struct DbCredentialState {
    pub(crate) deleted: bool,
    pub(crate) legacy_secret: String,
}

pub(crate) struct CredentialBackup {
    available: bool,
    current: Option<String>,
    legacy: Option<String>,
}

pub fn get_api_key(conn: &Connection) -> Result<String, String> {
    get_api_key_with_store(conn, &SystemCredentialStore)
}

pub fn save_api_key(conn: &Connection, secret: &str) -> Result<(), CredentialStoreError> {
    #[cfg(all(target_os = "macos", not(test)))]
    crate::credentials::retry_failed_access();
    save_api_key_with_store(conn, &SystemCredentialStore, secret)
}

pub fn delete_api_key(conn: &Connection) -> Result<(), CredentialStoreError> {
    #[cfg(all(target_os = "macos", not(test)))]
    crate::credentials::retry_failed_access();
    delete_api_key_with_store(conn, &SystemCredentialStore)
}

pub fn has_api_key(conn: &Connection) -> Result<bool, String> {
    has_api_key_with_store(conn, &SystemCredentialStore)
}

pub(crate) fn load_db_credential_state(conn: &Connection) -> Result<DbCredentialState, String> {
    conn.query_row(
        "SELECT api_key_deleted, api_key FROM llm_config WHERE id = 1",
        [],
        |row| {
            Ok(DbCredentialState {
                deleted: row.get::<_, i64>(0)? != 0,
                legacy_secret: row.get(1)?,
            })
        },
    )
    .map_err(|error| format!("读取 API Key 状态失败: {error}"))
}

pub(crate) fn has_api_key_from_state(state: &DbCredentialState) -> Result<bool, String> {
    has_api_key_from_state_with_store(state, &SystemCredentialStore)
}

pub(crate) fn has_api_key_from_state_with_store(
    state: &DbCredentialState,
    store: &impl CredentialStore,
) -> Result<bool, String> {
    if state.deleted {
        return Ok(false);
    }
    if store.is_available()
        && (store.contains(CredentialId::Current)? || store.contains(CredentialId::Legacy)?)
    {
        return Ok(true);
    }
    Ok(!state.legacy_secret.trim().is_empty())
}

fn has_api_key_with_store(conn: &Connection, store: &impl CredentialStore) -> Result<bool, String> {
    let state = load_db_credential_state(conn)?;
    has_api_key_from_state_with_store(&state, store)
}

pub(crate) fn get_api_key_with_store(
    conn: &Connection,
    store: &impl CredentialStore,
) -> Result<String, String> {
    let state = load_db_credential_state(conn)?;
    if state.deleted {
        return Ok(String::new());
    }
    if !store.is_available() {
        return Ok(state.legacy_secret);
    }
    if let Some(secret) = store.get(CredentialId::Current)? {
        return Ok(secret);
    }
    if let Some(secret) = store.get(CredentialId::Legacy)? {
        migrate_secret(
            || clear_legacy_secret_and_vacuum(conn, false),
            store,
            &secret,
            CredentialId::Legacy,
        )?;
        return Ok(secret);
    }
    if state.legacy_secret.trim().is_empty() {
        return Ok(String::new());
    }
    migrate_secret(
        || clear_legacy_secret_and_vacuum(conn, false),
        store,
        &state.legacy_secret,
        CredentialId::Current,
    )?;
    Ok(state.legacy_secret)
}

/// 读取 API Key 时不在钥匙串 I/O 期间持有数据库锁。
pub(crate) fn get_api_key_unlocked_with_store(
    conn: &Mutex<Connection>,
    store: &impl CredentialStore,
) -> Result<String, String> {
    let state = {
        let guard = conn.lock();
        load_db_credential_state(&guard)?
    };
    if state.deleted {
        return Ok(String::new());
    }
    if !store.is_available() {
        return Ok(state.legacy_secret);
    }
    if let Some(secret) = store.get(CredentialId::Current)? {
        return Ok(secret);
    }
    if let Some(secret) = store.get(CredentialId::Legacy)? {
        migrate_secret(
            || {
                let guard = conn.lock();
                clear_legacy_secret_and_vacuum(&guard, false)
            },
            store,
            &secret,
            CredentialId::Legacy,
        )?;
        return Ok(secret);
    }
    if state.legacy_secret.trim().is_empty() {
        return Ok(String::new());
    }
    migrate_secret(
        || {
            let guard = conn.lock();
            clear_legacy_secret_and_vacuum(&guard, false)
        },
        store,
        &state.legacy_secret,
        CredentialId::Current,
    )?;
    Ok(state.legacy_secret)
}

fn migrate_secret(
    clear_db: impl FnOnce() -> Result<(), String>,
    store: &impl CredentialStore,
    secret: &str,
    source: CredentialId,
) -> Result<(), String> {
    let previous = store.get(CredentialId::Current)?;
    set_and_verify(store, secret).inspect_err(|_| {
        let _ = restore_entry(store, CredentialId::Current, previous.as_deref());
    })?;
    if source == CredentialId::Legacy {
        if let Err(error) = store.delete(CredentialId::Legacy) {
            restore_entry(store, CredentialId::Current, previous.as_deref())?;
            return Err(error);
        }
        clear_db().inspect_err(|_| {
            let _ = restore_entry(store, CredentialId::Legacy, Some(secret));
            let _ = restore_entry(store, CredentialId::Current, previous.as_deref());
        })?;
    } else if let Err(error) = clear_db() {
        restore_entry(store, CredentialId::Current, previous.as_deref())?;
        return Err(error);
    }
    Ok(())
}

pub(crate) fn capture_backup(store: &impl CredentialStore) -> Result<CredentialBackup, String> {
    if !store.is_available() {
        return Ok(CredentialBackup {
            available: false,
            current: None,
            legacy: None,
        });
    }
    Ok(CredentialBackup {
        available: true,
        current: store.get(CredentialId::Current)?,
        legacy: store.get(CredentialId::Legacy)?,
    })
}

pub(crate) fn restore_backup(
    store: &impl CredentialStore,
    backup: &CredentialBackup,
) -> Result<(), String> {
    if !backup.available {
        return Ok(());
    }
    restore_entry(store, CredentialId::Current, backup.current.as_deref())?;
    restore_entry(store, CredentialId::Legacy, backup.legacy.as_deref())
}

pub(crate) struct StageCredentialError {
    pub(crate) error: CredentialStoreError,
    /// `true` 表示钥匙串未改动或已成功恢复为旧值；`false` 表示旧值未能恢复，上层不得撤销待定哨兵。
    pub(crate) restored: bool,
}

/// 仅在系统凭据存储中写入并校验新密钥，不在钥匙串 I/O 期间持有数据库锁或事务。
pub(crate) fn stage_save_api_key(
    store: &impl CredentialStore,
    secret: &str,
) -> Result<CredentialBackup, StageCredentialError> {
    if !store.is_available() {
        return Err(StageCredentialError {
            error: CredentialStoreError::Unavailable(
                "当前平台尚未配置系统凭据存储，无法保存模型 API Key".to_string(),
            ),
            restored: true,
        });
    }
    let backup = capture_backup(store).map_err(|error| StageCredentialError {
        error: CredentialStoreError::Failure(error),
        restored: true,
    })?;
    let apply = || -> Result<(), String> {
        set_and_verify(store, secret)?;
        store.delete(CredentialId::Legacy)?;
        Ok(())
    };
    if let Err(error) = apply() {
        let restored = restore_backup(store, &backup).is_ok();
        return Err(StageCredentialError {
            error: CredentialStoreError::Failure(error),
            restored,
        });
    }
    Ok(backup)
}

/// 仅在系统凭据存储中删除密钥，不在钥匙串 I/O 期间持有数据库锁或事务。
pub(crate) fn stage_delete_api_key(
    store: &impl CredentialStore,
) -> Result<Option<CredentialBackup>, StageCredentialError> {
    if !store.is_available() {
        return Ok(None);
    }
    let backup = capture_backup(store).map_err(|error| StageCredentialError {
        error: CredentialStoreError::Failure(error),
        restored: true,
    })?;
    let apply = || -> Result<(), String> {
        store.delete(CredentialId::Current)?;
        store.delete(CredentialId::Legacy)?;
        Ok(())
    };
    if let Err(error) = apply() {
        let restored = restore_backup(store, &backup).is_ok();
        return Err(StageCredentialError {
            error: CredentialStoreError::Failure(error),
            restored,
        });
    }
    Ok(Some(backup))
}

pub(crate) fn save_api_key_with_store(
    conn: &Connection,
    store: &impl CredentialStore,
    secret: &str,
) -> Result<(), CredentialStoreError> {
    if !store.is_available() {
        return Err(CredentialStoreError::Unavailable(
            "当前平台尚未配置系统凭据存储，无法保存模型 API Key".to_string(),
        ));
    }
    save_api_key_available(conn, store, secret).map_err(CredentialStoreError::Failure)
}

fn save_api_key_available(
    conn: &Connection,
    store: &impl CredentialStore,
    secret: &str,
) -> Result<(), String> {
    let previous = store.get(CredentialId::Current)?;
    set_and_verify(store, secret).inspect_err(|_| {
        let _ = restore_entry(store, CredentialId::Current, previous.as_deref());
    })?;
    if let Err(error) = clear_legacy_secret_and_vacuum(conn, false) {
        restore_entry(store, CredentialId::Current, previous.as_deref())?;
        return Err(error);
    }
    if let Err(error) = store.delete(CredentialId::Legacy) {
        restore_entry(store, CredentialId::Current, previous.as_deref())?;
        return Err(error);
    }
    Ok(())
}

pub(crate) fn delete_api_key_with_store(
    conn: &Connection,
    store: &impl CredentialStore,
) -> Result<(), CredentialStoreError> {
    // 删除在无后端平台上仍需生效：密钥只可能存在于数据库明文里。
    if !store.is_available() {
        return clear_legacy_secret_and_vacuum(conn, true).map_err(CredentialStoreError::Failure);
    }
    delete_api_key_available(conn, store).map_err(CredentialStoreError::Failure)
}

fn delete_api_key_available(conn: &Connection, store: &impl CredentialStore) -> Result<(), String> {
    let current = store.get(CredentialId::Current)?;
    let legacy = store.get(CredentialId::Legacy)?;
    store.delete(CredentialId::Current)?;
    if let Err(error) = store.delete(CredentialId::Legacy) {
        restore_entry(store, CredentialId::Current, current.as_deref())?;
        return Err(error);
    }
    if let Err(error) = clear_legacy_secret_and_vacuum(conn, true) {
        restore_entry(store, CredentialId::Current, current.as_deref())?;
        restore_entry(store, CredentialId::Legacy, legacy.as_deref())?;
        return Err(error);
    }
    Ok(())
}

fn set_and_verify(store: &impl CredentialStore, secret: &str) -> Result<(), String> {
    store.set(CredentialId::Current, secret)?;
    if store.get(CredentialId::Current)?.as_deref() == Some(secret) {
        Ok(())
    } else {
        Err("API Key 已提交保存，但系统凭据校验失败".to_string())
    }
}

fn restore_entry(
    store: &impl CredentialStore,
    id: CredentialId,
    secret: Option<&str>,
) -> Result<(), String> {
    match secret {
        Some(value) => store.set(id, value),
        None => store.delete(id),
    }
}

fn clear_legacy_secret(conn: &Connection, deleted: bool) -> Result<(), String> {
    conn.execute(
        "UPDATE llm_config SET api_key = '', api_key_deleted = ?1, updated_at = ?2 WHERE id = 1",
        params![i64::from(deleted), catalog::now_ms()],
    )
    .map(|_| ())
    .map_err(|error| format!("更新 API Key 迁移状态失败: {error}"))
}

fn clear_legacy_secret_and_vacuum(conn: &Connection, deleted: bool) -> Result<(), String> {
    let had_plaintext = load_db_credential_state(conn)
        .map(|state| !state.legacy_secret.is_empty())
        .unwrap_or(false);
    clear_legacy_secret(conn, deleted)?;
    if (deleted || had_plaintext) && conn.is_autocommit() {
        vacuum_after_credential_delete(conn)?;
    }
    Ok(())
}

/// 删除明文凭据后在事务外回收空闲页并截断 WAL，避免旧密钥残留磁盘页。
pub(crate) fn vacuum_after_credential_delete(conn: &Connection) -> Result<(), String> {
    if !conn.is_autocommit() {
        return Ok(());
    }
    conn.pragma_update(None, "secure_delete", "ON")
        .map_err(|error| format!("启用数据库安全删除失败: {error}"))?;
    conn.execute_batch("VACUUM")
        .map_err(|error| format!("清理数据库空闲页失败: {error}"))?;
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
    Ok(())
}

#[cfg(test)]
fn load_legacy_secret(conn: &Connection) -> Result<String, String> {
    Ok(load_db_credential_state(conn)?.legacy_secret)
}

#[cfg(test)]
fn is_explicitly_deleted(conn: &Connection) -> Result<bool, String> {
    Ok(load_db_credential_state(conn)?.deleted)
}

#[cfg(test)]
#[path = "credential_store_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "__tests__/credential_fixture.rs"]
pub(crate) mod test_fixture;
