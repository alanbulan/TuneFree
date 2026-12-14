mod candidates;
mod feedback;
mod jobs;
mod library;
mod llm_flight;
mod local_match;
mod maintenance;
mod portrait;
mod storage;

#[cfg(test)]
pub(crate) mod tests;

#[cfg(test)]
#[path = "__tests__/background.rs"]
mod background_tests;

#[cfg(test)]
#[path = "__tests__/event_transactions.rs"]
mod event_transaction_tests;

#[cfg(test)]
#[path = "__tests__/consent.rs"]
mod consent_tests;

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc, OnceLock,
    },
};

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use tauri::Emitter;
use tokio::sync::watch;

use super::{
    catalog, db, discovery, events, exclusions, llm, llm_config, migration,
    model::{
        LibraryDelta, LibraryMembershipChange, LibrarySnapshot, LlmConfigInput, LlmConfigView,
        LlmProviderTestResult, RecSong, RecommendationEvent, RecommendationFeedback,
        RecommendationItem, RecommendationJob, RecommendationJobStage, RecommendationJobStatus,
        RecommendationJobUpdatePayload, RecommendationMaintenanceStats, RecommendationQuery,
    },
    profile,
    provider::OpenAiCompatibleProvider,
    rank, recall, rerank,
};
use crate::app::error::{CommandError, CommandResult};
use crate::app::run_recommendation_blocking;
use llm_flight::SingleFlightSlot;

const RECOMMENDATION_JOB_TTL_MS: i64 = 2 * 60 * 60 * 1000;
const DISCOVERY_QUERY_LIMIT: usize = 6;
const DISCOVERY_RESULTS_PER_SOURCE: usize = 4;
const DISCOVERY_CANDIDATE_LIMIT: usize = 48;
const LOCAL_HEAD_CANDIDATE_LIMIT: usize = 20;
const MERGED_CANDIDATE_LIMIT: usize = 100;
const DYNAMIC_REFRESH_DEBOUNCE_MS: u64 = 20 * 1000;
const DYNAMIC_REFRESH_MIN_INTERVAL_MS: i64 = 3 * 60 * 1000;
const DYNAMIC_REFRESH_RUNNING_RETRY_MS: u64 = 30 * 1000;
const CLOUD_REFRESH_MIN_INTERVAL_MS: i64 = 3 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;
const MAINTENANCE_POLL_MS: u64 = 60 * 60 * 1000;
const PLAY_EVENT_RETENTION_MS: i64 = 180 * 24 * 60 * 60 * 1000;
const FEEDBACK_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const LLM_CALL_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const RESULT_SNAPSHOT_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const RESULT_SNAPSHOT_LIMIT: i64 = 20;
/// 契约 §7.9：弱信号累计到该数量才允许触发一次动态刷新。
const WEAK_SIGNAL_REFRESH_THRESHOLD: u64 = 20;

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct LibraryMembershipKey {
    container_type: String,
    container_id: String,
    track_key: String,
}

/// 隔离生产 `Wry` 句柄与测试 `MockRuntime` 句柄，让全部服务测试在 macOS / Windows 均可脱离主线程运行。
#[derive(Clone)]
pub(super) enum AppRuntime {
    Wry(tauri::AppHandle),
    #[cfg(test)]
    Mock(tauri::AppHandle<tauri::test::MockRuntime>),
}

impl AppRuntime {
    pub(super) fn emit<S: serde::Serialize + Clone>(
        &self,
        event: &str,
        payload: S,
    ) -> tauri::Result<()> {
        match self {
            Self::Wry(app) => app.emit(event, payload),
            #[cfg(test)]
            Self::Mock(app) => app.emit(event, payload),
        }
    }

    fn open_database(&self) -> Result<db::RecommendationDatabase, String> {
        match self {
            Self::Wry(app) => db::open_database(app),
            #[cfg(test)]
            Self::Mock(app) => db::open_database(app),
        }
    }
}

/// Database state published once background initialization finishes.
pub(super) struct DbHandle {
    pub(super) conn: Arc<Mutex<Connection>>,
    pub(super) path: PathBuf,
}

#[derive(Clone)]
pub struct RecommendationService {
    app: AppRuntime,
    client: reqwest::Client,
    provider: OpenAiCompatibleProvider,
    db: Arc<OnceLock<DbHandle>>,
    init_started: Arc<AtomicBool>,
    maintenance_lock: Arc<Mutex<()>>,
    clearing: Arc<AtomicBool>,
    last_llm_error: Arc<Mutex<Option<String>>>,
    last_recommendation_error: Arc<Mutex<Option<String>>>,
    initial_sync_error: Arc<Mutex<Option<String>>>,
    recommendation_jobs: Arc<Mutex<HashMap<String, RecommendationJob>>>,
    dynamic_refresh_pending: Arc<AtomicBool>,
    last_dynamic_refresh_at: Arc<AtomicI64>,
    last_cloud_refresh_at: Arc<AtomicI64>,
    last_preference_changed_at: Arc<AtomicI64>,
    cloud_refresh_requested: Arc<AtomicBool>,
    library_sync: Arc<Mutex<library::LibrarySync>>,
    initial_library_synced: Arc<AtomicBool>,
    current_job_id: Arc<Mutex<Option<String>>>,
    recommendation_generation: Arc<AtomicU64>,
    weak_signal_count: Arc<AtomicU64>,
    cloud_cancel: Arc<Mutex<watch::Sender<bool>>>,
    portrait_generation: Arc<AtomicU64>,
    portrait_request: Arc<tokio::sync::Mutex<()>>,
    portrait_cancel: Arc<Mutex<watch::Sender<bool>>>,
    models_flight: Arc<SingleFlightSlot<String, Vec<String>>>,
    provider_test_flight: Arc<SingleFlightSlot<String, LlmProviderTestResult>>,
    context_search_flight: Arc<SingleFlightSlot<(String, usize), Vec<llm::ContextSongSuggestion>>>,
}

impl RecommendationService {
    /// Cheap constructor: stores handles only, never touches the database, so
    /// it is safe to call on the Tauri setup thread.
    pub fn new_deferred(app: tauri::AppHandle, client: reqwest::Client) -> Self {
        Self::new_with_runtime(AppRuntime::Wry(app), client)
    }

    #[cfg(test)]
    pub(crate) fn new_deferred_mock(
        app: tauri::AppHandle<tauri::test::MockRuntime>,
        client: reqwest::Client,
    ) -> Self {
        Self::new_with_runtime(AppRuntime::Mock(app), client)
    }

    fn new_with_runtime(app: AppRuntime, client: reqwest::Client) -> Self {
        Self {
            app,
            client: client.clone(),
            provider: OpenAiCompatibleProvider::new(client),
            db: Arc::new(OnceLock::new()),
            init_started: Arc::new(AtomicBool::new(false)),
            maintenance_lock: Arc::new(Mutex::new(())),
            clearing: Arc::new(AtomicBool::new(false)),
            last_llm_error: Arc::new(Mutex::new(None)),
            last_recommendation_error: Arc::new(Mutex::new(None)),
            initial_sync_error: Arc::new(Mutex::new(None)),
            recommendation_jobs: Arc::new(Mutex::new(HashMap::new())),
            dynamic_refresh_pending: Arc::new(AtomicBool::new(false)),
            last_dynamic_refresh_at: Arc::new(AtomicI64::new(0)),
            last_cloud_refresh_at: Arc::new(AtomicI64::new(0)),
            last_preference_changed_at: Arc::new(AtomicI64::new(0)),
            cloud_refresh_requested: Arc::new(AtomicBool::new(false)),
            library_sync: Arc::default(),
            initial_library_synced: Arc::new(AtomicBool::new(false)),
            current_job_id: Arc::new(Mutex::new(None)),
            recommendation_generation: Arc::new(AtomicU64::new(1)),
            weak_signal_count: Arc::new(AtomicU64::new(0)),
            cloud_cancel: Arc::new(Mutex::new(watch::channel(false).0)),
            portrait_generation: Arc::new(AtomicU64::new(0)),
            portrait_request: Arc::new(tokio::sync::Mutex::new(())),
            portrait_cancel: Arc::new(Mutex::new(watch::channel(false).0)),
            models_flight: Arc::new(SingleFlightSlot::default()),
            provider_test_flight: Arc::new(SingleFlightSlot::default()),
            context_search_flight: Arc::new(SingleFlightSlot::default()),
        }
    }

    /// Opens the database, runs migrations, executes deferred rebuilds and
    /// starts the warmup job — all off the setup thread. Idempotent.
    pub fn initialize_in_background(self: &Arc<Self>) {
        if self.init_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let app = service.app.clone();
            let opened =
                tauri::async_runtime::spawn_blocking(move || open_database_with_fallback(&app))
                    .await;
            let database = match opened {
                Ok(Some(database)) => database,
                Ok(None) => return,
                Err(error) => {
                    log::error!("推荐数据库初始化任务异常: {}", error);
                    return;
                }
            };
            let handle = DbHandle {
                conn: Arc::new(Mutex::new(database.conn)),
                path: database.path,
            };
            if service.db.set(handle).is_err() {
                return;
            }
            service.run_pending_rebuilds_in_background().await;
            service.schedule_maintenance();
            let warmup = (*service).clone();
            match tauri::async_runtime::spawn_blocking(move || {
                warmup.start_startup_recommendation_job()
            })
            .await
            {
                Ok(Err(error)) => log::error!("启动智能推荐预热失败: {}", error),
                Err(error) => log::error!("推荐预热任务异常: {}", error),
                Ok(Ok(_)) => {}
            }
            let _ = service.app.emit("recommendation-ready", ());
        });
    }

    /// 迁移标记的画像/共现重建：与定期维护、手动重建串行执行，不占用全局连接锁。
    async fn run_pending_rebuilds_in_background(&self) {
        let Some(handle) = self.db.get() else {
            return;
        };
        let path = handle.path.clone();
        let conn = Arc::clone(&handle.conn);
        let maintenance_lock = Arc::clone(&self.maintenance_lock);
        let result = tauri::async_runtime::spawn_blocking(move || {
            let _maintenance_guard = maintenance_lock.lock();
            if path.as_os_str().is_empty() {
                return migration::run_pending_rebuilds(&conn.lock());
            }
            match db::open_maintenance_connection(&path) {
                Ok(rebuild_conn) => migration::run_pending_rebuilds(&rebuild_conn),
                Err(error) => {
                    log::warn!("打开重建连接失败，退回全局连接: {}", error);
                    migration::run_pending_rebuilds(&conn.lock())
                }
            }
        })
        .await;
        match result {
            Ok(Ok(true)) => log::info!("迁移遗留的推荐画像重建已在后台完成"),
            Ok(Ok(false)) => {}
            Ok(Err(error)) => log::error!("后台重建推荐画像失败: {}", error),
            Err(error) => log::error!("后台重建推荐画像任务异常: {}", error),
        }
    }

    pub(super) fn db_handle(&self) -> Result<&DbHandle, CommandError> {
        require_db(&self.db)
    }

    pub(super) fn conn_handle(&self) -> Result<Arc<Mutex<Connection>>, CommandError> {
        Ok(Arc::clone(&self.db_handle()?.conn))
    }

    pub(super) fn app_handle(&self) -> &AppRuntime {
        &self.app
    }

    pub(super) fn cancel_inflight_llm_commands(&self) {
        let _ = self.portrait_cancel.lock().send(true);
        self.context_search_flight.cancel_current();
    }

    fn ensure_not_clearing(&self) -> CommandResult<()> {
        if self.clearing.load(Ordering::SeqCst) {
            return Err(CommandError::cancelled("推荐数据正在清理"));
        }
        Ok(())
    }

    pub fn log_event(&self, event: RecommendationEvent) -> CommandResult<()> {
        let conn = self.conn_handle()?;
        let weight = events::event_weight(&event.event_type);
        {
            let mut conn = conn.lock();
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| CommandError::from_sqlite("开启推荐事件事务失败", error))?;
            if !recommendation_writes_enabled(&tx)? {
                return Ok(());
            }
            let inserted = events::insert_event(&tx, &event)
                .map_err(|error| CommandError::from_sqlite("写入推荐事件失败", error))?;
            if let Some(song) = &inserted.song {
                profile::update_profile_for_song(&tx, song, weight, event.quality.as_deref())
                    .map_err(|error| CommandError::from_sqlite("更新推荐画像失败", error))?;
            }
            if event.event_type == "play_start" {
                events::update_session_cooccurrence_for_event(&tx, &inserted)
                    .map_err(|error| CommandError::from_sqlite("更新播放共现失败", error))?;
            }
            tx.commit()
                .map_err(|error| CommandError::from_sqlite("提交推荐事件事务失败", error))?;
        }
        self.handle_event_signal(&event.event_type, weight);
        Ok(())
    }

    /// 明确偏好可以取消云任务；普通点击和收听只累积本地画像。
    /// 云端是否重新请求还需检查结果有效期与独立的请求冷却。
    fn handle_event_signal(&self, event_type: &str, weight: f64) {
        if weight == 0.0 {
            return;
        }
        if is_strong_signal(event_type) {
            self.invalidate_and_schedule_refresh("用户行为更新");
            return;
        }
        let weak_count = self.weak_signal_count.fetch_add(1, Ordering::SeqCst) + 1;
        let elapsed =
            catalog::now_ms().saturating_sub(self.last_dynamic_refresh_at.load(Ordering::SeqCst));
        if should_refresh_for_weak_signals(weak_count, elapsed) {
            self.weak_signal_count.store(0, Ordering::SeqCst);
            self.schedule_dynamic_recommendation_refresh("弱信号累计");
        }
    }

    #[cfg(test)]
    pub(super) fn cancel_inflight_cloud_job(&self) {
        let _ = self.cloud_cancel.lock().send(true);
    }
}

fn recommendation_writes_enabled(conn: &Connection) -> CommandResult<bool> {
    llm_config::load_recommendation_enabled(conn)
        .map_err(|error| CommandError::from_sqlite("读取推荐开关失败", error))
}

/// Gate shared by every method that needs the database: before background
/// initialization publishes the handle, callers get `Busy` instead of blocking.
pub(super) fn require_db(db: &OnceLock<DbHandle>) -> Result<&DbHandle, CommandError> {
    db.get()
        .ok_or_else(|| CommandError::busy("推荐服务正在初始化，请稍候"))
}

/// 契约 §7.9 的强信号集合：明确的偏好表达才值得作废在途云任务。
pub(super) fn is_strong_signal(event_type: &str) -> bool {
    matches!(
        event_type,
        "favorite_add" | "favorite_remove" | "playlist_add" | "dismiss" | "skip_early"
    )
}

pub(super) fn should_refresh_for_weak_signals(
    weak_count: u64,
    elapsed_since_refresh_ms: i64,
) -> bool {
    weak_count >= WEAK_SIGNAL_REFRESH_THRESHOLD
        || elapsed_since_refresh_ms >= DYNAMIC_REFRESH_MIN_INTERVAL_MS
}

fn open_database_with_fallback(app: &AppRuntime) -> Option<db::RecommendationDatabase> {
    match app.open_database() {
        Ok(database) => Some(database),
        Err(error) => {
            log::error!("推荐数据库不可用，使用内存降级模式: {}", error);
            let conn = Connection::open_in_memory()
                .map_err(|error| log::error!("创建内存推荐数据库失败: {}", error))
                .ok()?;
            migration::run_migrations(&conn)
                .map_err(|error| log::error!("初始化内存推荐数据库失败: {}", error))
                .ok()?;
            Some(db::RecommendationDatabase {
                conn,
                path: PathBuf::new(),
            })
        }
    }
}

#[cfg(test)]
use candidates::merge_discovery_candidates;
#[cfg(test)]
use feedback::record_recommendation_feedback;
#[cfg(test)]
use jobs::cloud::{cloud_job_timeout_ms, with_cancellation};
#[cfg(test)]
use jobs::{invalidate_recommendation_state, is_current_generation};
#[cfg(test)]
use library::{commit_library, rebuild_cooccurrence_index};
#[cfg(test)]
use maintenance::run_recommendation_maintenance_at;
#[cfg(test)]
use storage::{
    clear_recommendation_storage, load_latest_cloud_recommendation_job,
    save_cloud_recommendation_result,
};
