use parking_lot::{Mutex, RwLock};
use rusqlite::{Connection, OptionalExtension};

#[path = "llm_config_save.rs"]
mod save;
pub use save::save_config;
pub(crate) use save::save_config_unlocked;
#[cfg(test)]
use save::{credential_error, save_config_unlocked_with_store, save_config_with_store};

/// 串行化密钥写入并阻止读取端在「校验 origin」与「读取钥匙串」之间跨切换窗口读到新服务的密钥。
/// 锁序严格固定为 `CREDENTIAL_LOCK -> conn`，绝不在持 `conn` 锁期间等待钥匙串 I/O。
pub(super) static CREDENTIAL_LOCK: RwLock<()> = RwLock::new(());

use super::{
    credential_store::{self, CredentialStore, DbCredentialState, SystemCredentialStore},
    model::{LlmConfig, LlmConfigInput, LlmConfigView, DEFAULT_LLM_TIMEOUT_MS, MAX_LLM_TIMEOUT_MS},
    privacy,
};
use crate::app::error::{CommandError, CommandResult};

pub(crate) const ORIGIN_MISMATCH_MESSAGE: &str =
    "API 根地址已更换，为保护密钥安全，请重新输入新地址对应的 API Key";

pub(crate) struct SavedKeyBinding {
    pub(crate) base_url: String,
    pub(crate) api_key_origin: String,
    pub(crate) credential_state: DbCredentialState,
}

impl SavedKeyBinding {
    /// 历史配置尚未记录 `api_key_origin` 时，按当前已保存的 `base_url` 绑定来源。
    pub(crate) fn bound_origin(&self) -> Option<String> {
        let stored = self.api_key_origin.trim();
        if !stored.is_empty() {
            return Some(stored.to_string());
        }
        let base_url = self.base_url.trim();
        if base_url.is_empty() {
            return None;
        }
        privacy::base_url_origin(base_url).ok()
    }
}

pub fn load_config(conn: &Connection) -> rusqlite::Result<LlmConfig> {
    conn.query_row(
        "SELECT enabled, base_url, model, timeout_ms, max_candidates, max_results, cache_ttl_seconds, upload_recent_events FROM llm_config WHERE id = 1",
        [],
        |row| {
            Ok(LlmConfig {
                enabled: row.get::<_, i64>(0)? != 0,
                base_url: row.get(1)?,
                model: row.get(2)?,
                timeout_ms: row.get::<_, i64>(3)?.clamp(1000, MAX_LLM_TIMEOUT_MS as i64) as u64,
                max_candidates: row.get::<_, i64>(4)?.clamp(1, 120) as usize,
                max_results: row.get::<_, i64>(5)?.clamp(1, 50) as usize,
                cache_ttl_seconds: row.get::<_, i64>(6)?.max(60),
                upload_recent_events: row.get::<_, i64>(7)? != 0,
            })
        },
    )
}

pub(crate) fn load_saved_key_binding(
    conn: &Connection,
) -> rusqlite::Result<Option<SavedKeyBinding>> {
    conn.query_row(
        "SELECT base_url, api_key_origin, api_key_deleted, api_key FROM llm_config WHERE id = 1",
        [],
        |row| {
            Ok(SavedKeyBinding {
                base_url: row.get(0)?,
                api_key_origin: row.get(1)?,
                credential_state: DbCredentialState {
                    deleted: row.get::<_, i64>(2)? != 0,
                    legacy_secret: row.get(3)?,
                },
            })
        },
    )
    .optional()
}

pub fn config_from_input(input: &LlmConfigInput) -> LlmConfig {
    LlmConfig {
        enabled: input.enabled,
        base_url: input.base_url.trim().to_string(),
        model: input.model.trim().to_string(),
        timeout_ms: input
            .timeout_ms
            .unwrap_or(DEFAULT_LLM_TIMEOUT_MS)
            .clamp(1000, MAX_LLM_TIMEOUT_MS),
        max_candidates: input.max_candidates.unwrap_or(80).clamp(1, 120),
        max_results: input.max_results.unwrap_or(30).clamp(1, 50),
        cache_ttl_seconds: input
            .cache_ttl_seconds
            .unwrap_or(86400)
            .clamp(60, 7 * 24 * 60 * 60),
        upload_recent_events: input.upload_recent_events.unwrap_or(false),
    }
}

struct ConfigViewDbSnapshot {
    config: LlmConfig,
    local_recommendation_enabled: bool,
    credential_state: DbCredentialState,
    llm_cache_entries: usize,
}

fn load_config_view_db_snapshot(conn: &Connection) -> CommandResult<ConfigViewDbSnapshot> {
    let config =
        load_config(conn).map_err(|error| CommandError::from_sqlite("读取模型配置失败", error))?;
    let local_recommendation_enabled = load_recommendation_enabled(conn)
        .map_err(|error| CommandError::from_sqlite("读取推荐开关失败", error))?;
    let credential_state =
        credential_store::load_db_credential_state(conn).unwrap_or(DbCredentialState {
            deleted: false,
            legacy_secret: String::new(),
        });
    let llm_cache_entries = conn
        .query_row("SELECT COUNT(*) FROM llm_recommendation_cache", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap_or(0)
        .max(0) as usize;
    Ok(ConfigViewDbSnapshot {
        config,
        local_recommendation_enabled,
        credential_state,
        llm_cache_entries,
    })
}

fn build_config_view(
    snapshot: ConfigViewDbSnapshot,
    has_api_key: bool,
    database_size_bytes: u64,
    last_error: Option<String>,
) -> LlmConfigView {
    LlmConfigView {
        local_recommendation_enabled: snapshot.local_recommendation_enabled,
        enabled: snapshot.config.enabled,
        base_url: snapshot.config.base_url,
        model: snapshot.config.model,
        timeout_ms: snapshot.config.timeout_ms,
        max_candidates: snapshot.config.max_candidates,
        max_results: snapshot.config.max_results,
        cache_ttl_seconds: snapshot.config.cache_ttl_seconds,
        upload_recent_events: snapshot.config.upload_recent_events,
        has_api_key,
        database_size_bytes,
        llm_cache_entries: snapshot.llm_cache_entries,
        last_error,
    }
}

pub fn view_config(
    conn: &Connection,
    database_size_bytes: u64,
    last_error: Option<String>,
) -> Result<LlmConfigView, String> {
    let snapshot = load_config_view_db_snapshot(conn).map_err(|error| error.message)?;
    // 配置和启动同步只读取凭据存在状态，macOS 不解密密钥或触发迁移。
    let has_api_key = credential_store::has_api_key_from_state(&snapshot.credential_state)
        .unwrap_or_else(|error| {
            log::warn!("读取 API Key 状态失败，按未配置处理: {}", error);
            false
        });
    Ok(build_config_view(
        snapshot,
        has_api_key,
        database_size_bytes,
        last_error,
    ))
}

/// 读取配置视图时先释放数据库锁，再查询系统凭据存在状态。
pub(crate) fn view_config_unlocked(
    conn: &Mutex<Connection>,
    database_size_bytes: u64,
    last_error: Option<String>,
) -> CommandResult<LlmConfigView> {
    let snapshot = {
        let guard = conn.lock();
        load_config_view_db_snapshot(&guard)?
    };
    let has_api_key = credential_store::has_api_key_from_state(&snapshot.credential_state)
        .unwrap_or_else(|error| {
            log::warn!("读取 API Key 状态失败，按未配置处理: {}", error);
            false
        });
    Ok(build_config_view(
        snapshot,
        has_api_key,
        database_size_bytes,
        last_error,
    ))
}

/// 校验目标 `base_url` 与已保存密钥绑定的 origin 一致，防止把旧密钥发往新地址。
pub(crate) fn ensure_origin_matches(
    binding: &SavedKeyBinding,
    base_url: &str,
) -> CommandResult<()> {
    let request_origin =
        privacy::base_url_origin(base_url).map_err(CommandError::invalid_argument)?;
    if binding.bound_origin().as_deref() != Some(request_origin.as_str()) {
        return Err(CommandError::invalid_argument(ORIGIN_MISMATCH_MESSAGE));
    }
    Ok(())
}

/// 在 `CREDENTIAL_LOCK` 读锁保护下原子完成「加载绑定 origin -> 校验目标地址 -> 读取钥匙串」，
/// 避免服务切换期间旧请求拿到新服务的密钥，同时全程不在钥匙串 I/O 期间持有数据库锁。
pub(crate) fn read_bound_api_key_unlocked(
    conn: &Mutex<Connection>,
    base_url: &str,
) -> CommandResult<String> {
    read_bound_api_key_unlocked_with_store(conn, &SystemCredentialStore, base_url)
}

pub(crate) fn read_bound_api_key_unlocked_with_store(
    conn: &Mutex<Connection>,
    store: &impl CredentialStore,
    base_url: &str,
) -> CommandResult<String> {
    let _cred_read = CREDENTIAL_LOCK.read();
    read_bound_api_key_under_lock(conn, store, base_url)
}

fn read_bound_api_key_under_lock(
    conn: &Mutex<Connection>,
    store: &impl CredentialStore,
    base_url: &str,
) -> CommandResult<String> {
    let binding = {
        let guard = conn.lock();
        load_saved_key_binding(&guard)
            .map_err(|error| CommandError::from_sqlite("读取模型密钥来源失败", error))?
    };
    let Some(binding) = binding else {
        return Ok(String::new());
    };
    let has_saved_key =
        credential_store::has_api_key_from_state_with_store(&binding.credential_state, store)
            .map_err(CommandError::internal)?;
    if !has_saved_key {
        return Ok(String::new());
    }
    ensure_origin_matches(&binding, base_url)?;
    credential_store::get_api_key_unlocked_with_store(conn, store).map_err(CommandError::internal)
}

/// 解析模型请求实际使用的配置与密钥：读取完 DB 后立刻释放锁，再在凭据读锁下校验 origin 并读取钥匙串。
pub(crate) fn resolve_provider_config_unlocked(
    conn: &Mutex<Connection>,
    input: Option<LlmConfigInput>,
) -> CommandResult<(LlmConfig, String)> {
    resolve_provider_config_unlocked_with_store(conn, &SystemCredentialStore, input)
}

pub(crate) fn resolve_provider_config_unlocked_with_store(
    conn: &Mutex<Connection>,
    store: &impl CredentialStore,
    input: Option<LlmConfigInput>,
) -> CommandResult<(LlmConfig, String)> {
    let explicit_key = input
        .as_ref()
        .and_then(|value| value.api_key.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let clear_key = input
        .as_ref()
        .and_then(|value| value.clear_api_key)
        .unwrap_or(false);

    if let Some(ref draft) = input {
        let config = config_from_input(draft);
        if clear_key {
            return Ok((config, explicit_key.unwrap_or_default()));
        }
        if let Some(api_key) = explicit_key {
            return Ok((config, api_key));
        }
        if config.base_url.trim().is_empty() {
            return Ok((config, String::new()));
        }
        let api_key = read_bound_api_key_unlocked_with_store(conn, store, &config.base_url)?;
        return Ok((config, api_key));
    }

    let _cred_read = CREDENTIAL_LOCK.read();
    let config = {
        let guard = conn.lock();
        load_config(&guard).map_err(|error| CommandError::from_sqlite("读取模型配置失败", error))?
    };
    if config.base_url.trim().is_empty() {
        return Ok((config, String::new()));
    }
    let api_key = read_bound_api_key_under_lock(conn, store, &config.base_url)?;
    Ok((config, api_key))
}

pub fn load_recommendation_enabled(conn: &Connection) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT enabled FROM recommendation_settings WHERE id = 1",
        [],
        |row| Ok(row.get::<_, i64>(0)? != 0),
    )
}

pub fn get_api_key(conn: &Connection) -> Result<String, String> {
    credential_store::get_api_key(conn)
}

#[cfg(test)]
#[path = "__tests__/llm_config.rs"]
mod tests;
