use parking_lot::Mutex;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use super::{
    config_from_input, load_saved_key_binding, SavedKeyBinding, CREDENTIAL_LOCK,
    ORIGIN_MISMATCH_MESSAGE,
};
use crate::app::error::{CommandError, CommandResult, ErrorCode};
use crate::recommendation::{
    catalog,
    credential_store::{
        self, CredentialBackup, CredentialStore, CredentialStoreError, SystemCredentialStore,
    },
    model::{LlmConfig, LlmConfigInput},
    privacy,
};

pub(super) fn credential_error(error: CredentialStoreError) -> CommandError {
    match error {
        CredentialStoreError::Unavailable(message) => {
            CommandError::new(ErrorCode::CredentialUnavailable, message)
        }
        CredentialStoreError::Failure(message) => CommandError::internal(message),
    }
}

fn validate_config(config: &mut LlmConfig) -> Result<(), String> {
    if !config.base_url.is_empty() {
        config.base_url = privacy::validate_base_url(&config.base_url)?;
    }
    Ok(())
}

fn retry_macos_credential_access(input: &LlmConfigInput) {
    #[cfg(all(target_os = "macos", not(test)))]
    if input.clear_api_key.unwrap_or(false)
        || input
            .api_key
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
    {
        crate::credentials::retry_failed_access();
    }
    #[cfg(any(not(target_os = "macos"), test))]
    let _ = input;
}

pub fn save_config(conn: &Connection, input: LlmConfigInput) -> CommandResult<()> {
    retry_macos_credential_access(&input);
    save_config_with_store(conn, &SystemCredentialStore, input)
}

/// 异步命令使用的保存入口：钥匙串 I/O 全程不持有 `conn` 锁与 SQLite 写事务，仅在最终落库时短持锁。
pub(crate) fn save_config_unlocked<F>(
    conn: &Mutex<Connection>,
    input: LlmConfigInput,
    after_update: F,
) -> CommandResult<()>
where
    F: FnOnce(&Transaction<'_>) -> CommandResult<()>,
{
    retry_macos_credential_access(&input);
    save_config_unlocked_with_store(conn, &SystemCredentialStore, input, after_update)
}

struct PreparedSave {
    config: LlmConfig,
    clear_key: bool,
    new_key: Option<String>,
    requested_origin: String,
    local_recommendation_enabled: Option<bool>,
}

fn prepare_save(input: LlmConfigInput) -> CommandResult<PreparedSave> {
    let mut config = config_from_input(&input);
    validate_config(&mut config)
        .map_err(|message| CommandError::new(ErrorCode::LlmConfigInvalid, message))?;
    let clear_key = input.clear_api_key.unwrap_or(false);
    let new_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let requested_origin = if config.base_url.is_empty() {
        String::new()
    } else {
        privacy::base_url_origin(&config.base_url)
            .map_err(|message| CommandError::new(ErrorCode::LlmConfigInvalid, message))?
    };
    Ok(PreparedSave {
        config,
        clear_key,
        new_key,
        requested_origin,
        local_recommendation_enabled: input.local_recommendation_enabled,
    })
}

fn next_api_key_origin(
    previous: Option<&SavedKeyBinding>,
    store: &impl CredentialStore,
    requested_origin: &str,
    clear_key: bool,
    has_new_key: bool,
) -> CommandResult<String> {
    if clear_key {
        return Ok(String::new());
    }
    if has_new_key {
        return Ok(requested_origin.to_string());
    }
    let Some(binding) = previous else {
        return Ok(String::new());
    };
    let bound = binding.bound_origin().unwrap_or_default();
    let has_saved_key =
        credential_store::has_api_key_from_state_with_store(&binding.credential_state, store)
            .unwrap_or(false);
    if has_saved_key && !requested_origin.is_empty() && bound != requested_origin {
        return Err(CommandError::invalid_argument(ORIGIN_MISMATCH_MESSAGE));
    }
    Ok(bound)
}

const PENDING_ORIGIN_SENTINEL: &str = "__pending__";

/// 切换到不同 origin 并写入新密钥前，需先在 DB 写入待定哨兵：
/// 即使在「钥匙串已写入新密钥」与「配置事务提交」之间发生崩溃，或提交失败后回滚钥匙串也失败，
/// 重启后旧 `base_url` 仍因 origin 不匹配被拦截，绝不会把新密钥发往旧服务。
fn needs_pending_origin_guard(previous: Option<&SavedKeyBinding>, prepared: &PreparedSave) -> bool {
    if prepared.clear_key || prepared.new_key.is_none() {
        return false;
    }
    let Some(binding) = previous else {
        return false;
    };
    binding.bound_origin().as_deref() != Some(prepared.requested_origin.as_str())
}

fn set_api_key_origin(conn: &Connection, origin: &str) -> CommandResult<()> {
    conn.execute(
        "UPDATE llm_config SET api_key_origin = ?1 WHERE id = 1",
        params![origin],
    )
    .map(|_| ())
    .map_err(|error| CommandError::from_sqlite("更新模型密钥来源绑定失败", error))
}

struct StagedError {
    error: CommandError,
    restored: bool,
}

fn stage_credential_only(
    store: &impl CredentialStore,
    prepared: &PreparedSave,
    had_plaintext: bool,
) -> Result<(Option<CredentialBackup>, bool), StagedError> {
    if prepared.clear_key {
        let backup =
            credential_store::stage_delete_api_key(store).map_err(|failure| StagedError {
                error: credential_error(failure.error),
                restored: failure.restored,
            })?;
        return Ok((backup, true));
    }
    if let Some(api_key) = prepared.new_key.as_deref() {
        let backup = credential_store::stage_save_api_key(store, api_key).map_err(|failure| {
            StagedError {
                error: credential_error(failure.error),
                restored: failure.restored,
            }
        })?;
        return Ok((Some(backup), had_plaintext));
    }
    Ok((None, false))
}

fn save_recommendation_enabled(conn: &Connection, enabled: bool) -> CommandResult<()> {
    conn.execute(
        r#"
        INSERT INTO recommendation_settings (id, enabled, updated_at)
        VALUES (1, ?1, ?2)
        ON CONFLICT(id) DO UPDATE SET
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
        "#,
        params![if enabled { 1 } else { 0 }, catalog::now_ms()],
    )
    .map(|_| ())
    .map_err(|error| CommandError::from_sqlite("保存推荐开关失败", error))
}

fn commit_config_tx<F>(
    conn: &Connection,
    prepared: &PreparedSave,
    next_origin: &str,
    after_update: F,
) -> CommandResult<()>
where
    F: FnOnce(&Transaction<'_>) -> CommandResult<()>,
{
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启保存模型配置事务失败", error))?;
    let now = catalog::now_ms();
    tx.execute(
        r#"
        INSERT INTO llm_config (
          id, enabled, base_url, model, timeout_ms, max_candidates, max_results,
          cache_ttl_seconds, upload_recent_events, api_key_origin, updated_at
        ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        ON CONFLICT(id) DO UPDATE SET
          enabled = excluded.enabled,
          base_url = excluded.base_url,
          model = excluded.model,
          timeout_ms = excluded.timeout_ms,
          max_candidates = excluded.max_candidates,
          max_results = excluded.max_results,
          cache_ttl_seconds = excluded.cache_ttl_seconds,
          upload_recent_events = excluded.upload_recent_events,
          api_key_origin = excluded.api_key_origin,
          updated_at = excluded.updated_at
        "#,
        params![
            if prepared.config.enabled { 1 } else { 0 },
            prepared.config.base_url,
            prepared.config.model,
            prepared.config.timeout_ms as i64,
            prepared.config.max_candidates as i64,
            prepared.config.max_results as i64,
            prepared.config.cache_ttl_seconds,
            if prepared.config.upload_recent_events {
                1
            } else {
                0
            },
            next_origin,
            now,
        ],
    )
    .map_err(|error| CommandError::from_sqlite("保存模型配置失败", error))?;

    if prepared.clear_key || prepared.new_key.is_some() {
        tx.execute(
            "UPDATE llm_config SET api_key = '', api_key_deleted = ?1, updated_at = ?2 WHERE id = 1",
            params![i64::from(prepared.clear_key), now],
        )
        .map_err(|error| CommandError::from_sqlite("更新 API Key 迁移状态失败", error))?;
    }
    if let Some(enabled) = prepared.local_recommendation_enabled {
        save_recommendation_enabled(&tx, enabled)?;
    }
    after_update(&tx)?;
    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交模型配置事务失败", error))
}

pub(crate) fn save_config_with_store(
    conn: &Connection,
    store: &impl CredentialStore,
    input: LlmConfigInput,
) -> CommandResult<()> {
    let prepared = prepare_save(input)?;
    let _cred_write = CREDENTIAL_LOCK.write();
    let previous = load_saved_key_binding(conn)
        .map_err(|error| CommandError::from_sqlite("保存模型配置失败", error))?;
    let next_origin = next_api_key_origin(
        previous.as_ref(),
        store,
        &prepared.requested_origin,
        prepared.clear_key,
        prepared.new_key.is_some(),
    )?;
    let had_plaintext = previous
        .as_ref()
        .is_some_and(|binding| !binding.credential_state.legacy_secret.trim().is_empty());
    let mark_pending = needs_pending_origin_guard(previous.as_ref(), &prepared);
    let previous_raw_origin = previous
        .as_ref()
        .map(|binding| binding.api_key_origin.as_str())
        .unwrap_or("");
    if mark_pending {
        set_api_key_origin(conn, PENDING_ORIGIN_SENTINEL)?;
    }

    let (backup, should_vacuum) = match stage_credential_only(store, &prepared, had_plaintext) {
        Ok(staged) => staged,
        Err(failure) => {
            if mark_pending && failure.restored {
                let _ = set_api_key_origin(conn, previous_raw_origin);
            }
            return Err(failure.error);
        }
    };
    if let Err(error) = commit_config_tx(conn, &prepared, &next_origin, |_| Ok(())) {
        let restored = match backup.as_ref() {
            Some(saved) => credential_store::restore_backup(store, saved).is_ok(),
            None => true,
        };
        if mark_pending && restored {
            let _ = set_api_key_origin(conn, previous_raw_origin);
        }
        return Err(error);
    }
    if should_vacuum {
        if let Err(error) = credential_store::vacuum_after_credential_delete(conn) {
            log::warn!("删除凭据后清理数据库空闲页失败: {}", error);
        }
    }
    Ok(())
}

pub(crate) fn save_config_unlocked_with_store<F>(
    conn: &Mutex<Connection>,
    store: &impl CredentialStore,
    input: LlmConfigInput,
    after_update: F,
) -> CommandResult<()>
where
    F: FnOnce(&Transaction<'_>) -> CommandResult<()>,
{
    let prepared = prepare_save(input)?;
    let _cred_write = CREDENTIAL_LOCK.write();
    let previous = {
        let guard = conn.lock();
        load_saved_key_binding(&guard)
            .map_err(|error| CommandError::from_sqlite("保存模型配置失败", error))?
    };
    let next_origin = next_api_key_origin(
        previous.as_ref(),
        store,
        &prepared.requested_origin,
        prepared.clear_key,
        prepared.new_key.is_some(),
    )?;
    let had_plaintext = previous
        .as_ref()
        .is_some_and(|binding| !binding.credential_state.legacy_secret.trim().is_empty());
    let mark_pending = needs_pending_origin_guard(previous.as_ref(), &prepared);
    let previous_raw_origin = previous
        .as_ref()
        .map(|binding| binding.api_key_origin.as_str())
        .unwrap_or("");
    if mark_pending {
        let guard = conn.lock();
        set_api_key_origin(&guard, PENDING_ORIGIN_SENTINEL)?;
    }

    let (backup, should_vacuum) = match stage_credential_only(store, &prepared, had_plaintext) {
        Ok(staged) => staged,
        Err(failure) => {
            if mark_pending && failure.restored {
                let guard = conn.lock();
                let _ = set_api_key_origin(&guard, previous_raw_origin);
            }
            return Err(failure.error);
        }
    };
    let commit_result = {
        let guard = conn.lock();
        commit_config_tx(&guard, &prepared, &next_origin, after_update)
    };
    if let Err(error) = commit_result {
        let restored = match backup.as_ref() {
            Some(saved) => credential_store::restore_backup(store, saved).is_ok(),
            None => true,
        };
        if mark_pending && restored {
            let guard = conn.lock();
            let _ = set_api_key_origin(&guard, previous_raw_origin);
        }
        return Err(error);
    }
    if should_vacuum {
        let guard = conn.lock();
        if let Err(error) = credential_store::vacuum_after_credential_delete(&guard) {
            log::warn!("删除凭据后清理数据库空闲页失败: {}", error);
        }
    }
    Ok(())
}
