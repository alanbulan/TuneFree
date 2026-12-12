use rusqlite::{Transaction, TransactionBehavior};

use super::*;

struct ClearingReset<'a>(&'a AtomicBool);

impl Drop for ClearingReset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn flight_fingerprint(config: &crate::recommendation::model::LlmConfig, api_key: &str) -> String {
    let key_hash = format!("{:x}", md5::compute(api_key));
    format!(
        "{}|{}|{}|{}",
        config.base_url.trim(),
        config.model.trim(),
        config.timeout_ms,
        key_hash
    )
}

impl RecommendationService {
    pub fn get_llm_config(&self) -> CommandResult<LlmConfigView> {
        let conn = self.conn_handle()?;
        let last_error = self.last_llm_error.lock().clone();
        // 数据库锁在读取配置后立即释放，再查询系统凭据存在状态。
        llm_config::view_config_unlocked(&conn, self.database_size_bytes(), last_error)
    }

    pub fn save_llm_config(&self, config: LlmConfigInput) -> CommandResult<()> {
        let conn = self.conn_handle()?;
        let mut sync = self.library_sync.lock();
        let disabled = config.local_recommendation_enabled == Some(false);
        llm_config::save_config_unlocked(&conn, config, |tx| {
            self.portrait_generation.fetch_add(1, Ordering::SeqCst);
            tx.execute(
                "DELETE FROM recommendation_cache WHERE cache_key = ?1",
                [crate::recommendation::portrait::CACHE_KEY],
            )
            .map(|_| ())
            .map_err(|error| CommandError::from_sqlite("清理听歌画像缓存失败", error))
        })?;
        self.cancel_inflight_llm_commands();
        if disabled {
            *sync = library::LibrarySync::default();
            *self.initial_sync_error.lock() = None;
            self.initial_library_synced.store(false, Ordering::SeqCst);
        }
        self.invalidate_and_schedule_refresh("推荐配置更新");
        Ok(())
    }

    pub async fn test_llm_provider(
        &self,
        input: Option<LlmConfigInput>,
    ) -> CommandResult<LlmProviderTestResult> {
        if crate::app::is_smoke_test() {
            return Err(CommandError::cancelled("冒烟测试不调用云端模型"));
        }
        #[cfg(all(target_os = "macos", not(test)))]
        crate::credentials::retry_failed_access();
        let (config, api_key) = self.provider_config(input).await?;
        let key = flight_fingerprint(&config, &api_key);
        let provider = self.provider.clone();
        let last_error = Arc::clone(&self.last_llm_error);
        self.provider_test_flight
            .execute(key, move || async move {
                let result = provider.test(&config, &api_key).await;
                *last_error.lock() = result.error.clone();
                Ok(result)
            })
            .await
    }

    pub async fn list_llm_models(
        &self,
        input: Option<LlmConfigInput>,
        retry_access: bool,
    ) -> CommandResult<Vec<String>> {
        if crate::app::is_smoke_test() {
            return Err(CommandError::cancelled("冒烟测试不调用云端模型"));
        }
        #[cfg(all(target_os = "macos", not(test)))]
        if retry_access {
            crate::credentials::retry_failed_access();
        }
        #[cfg(any(not(target_os = "macos"), test))]
        let _ = retry_access;
        let (config, api_key) = self.provider_config(input).await?;
        let key = flight_fingerprint(&config, &api_key);
        let provider = self.provider.clone();
        self.models_flight
            .execute(key, move || async move {
                provider
                    .list_models(&config, &api_key)
                    .await
                    .map_err(CommandError::network)
            })
            .await
    }

    /// 语境搜歌：用用户自己配置的 OpenAI 兼容模型给出歌名 + 歌手。
    ///
    /// 只返回「推荐哪几首」，具体歌曲数据由前端拿这些名字去各音乐平台搜索，
    /// 因此封面、id、播放地址全部来自真实平台，不依赖模型编造。
    pub async fn search_songs_by_context(
        &self,
        keyword: String,
        limit: Option<usize>,
    ) -> CommandResult<Vec<llm::ContextSongSuggestion>> {
        if crate::app::is_smoke_test() {
            return Err(CommandError::cancelled("冒烟测试不调用云端模型"));
        }
        let normalized =
            llm::normalize_context_keyword(&keyword).map_err(CommandError::invalid_argument)?;
        let limit = limit.unwrap_or(12).clamp(1, llm::MAX_CONTEXT_RESULTS);
        let conn = self.conn_handle()?;
        let provider = self.provider.clone();
        let last_error = Arc::clone(&self.last_llm_error);
        let flight_key = (normalized.clone(), limit);
        self.context_search_flight
            .execute(flight_key, move || async move {
                self.ensure_not_clearing()?;
                let request_id = format!("context-{}", catalog::now_ms());
                let result =
                    llm::build_context_songs(conn, &provider, &normalized, limit, &request_id)
                        .await;
                *last_error.lock() = result.error.clone();
                match result.error {
                    Some(error) if result.songs.is_empty() => Err(CommandError::network(error)),
                    _ => Ok(result.songs),
                }
            })
            .await
    }

    async fn provider_config(
        &self,
        input: Option<LlmConfigInput>,
    ) -> CommandResult<(crate::recommendation::model::LlmConfig, String)> {
        let conn_handle = self.conn_handle()?;
        run_recommendation_blocking(move || {
            llm_config::resolve_provider_config_unlocked(&conn_handle, input)
        })
        .await
    }

    pub fn clear_data(&self) -> CommandResult<RecommendationMaintenanceStats> {
        let conn_handle = self.conn_handle()?;

        // `cloud_cancel` 只保护纯内存状态：先标记 clearing、作废在途任务并立刻释锁，
        // 避免在持锁期间执行 SQLite 清理 I/O。
        let cancelled_jobs = {
            let cancel = self.cloud_cancel.lock();
            if self.clearing.swap(true, Ordering::SeqCst) {
                return Err(CommandError::busy("推荐数据正在清理"));
            }
            let cancelled_jobs = super::jobs::invalidate_recommendation_state(
                &self.recommendation_generation,
                &self.recommendation_jobs,
                &self.dynamic_refresh_pending,
            );
            let _ = cancel.send(true);
            cancelled_jobs
        };
        let clearing_guard = ClearingReset(&self.clearing);
        self.cancel_inflight_llm_commands();
        let mut sync = self.library_sync.lock();

        let clear_result = {
            let _maintenance_guard = self.maintenance_lock.lock();
            let conn = conn_handle.lock();
            self.portrait_generation.fetch_add(1, Ordering::SeqCst);
            clear_recommendation_storage(&conn)
                .map(|()| llm_config::load_recommendation_enabled(&conn).unwrap_or(false))
        };
        let enabled = match clear_result {
            Ok(enabled) => enabled,
            Err(error) => {
                drop(clearing_guard);
                for payload in cancelled_jobs {
                    super::jobs::emit_cancelled_job(self.app_handle(), payload);
                }
                return Err(CommandError::from_sqlite("清空推荐数据失败", error));
            }
        };

        let mut job = super::jobs::cleared_job();
        if !enabled {
            job.status = RecommendationJobStatus::Disabled;
            job.stage = RecommendationJobStage::Disabled;
            job.detail = "推荐已关闭".into();
        }
        {
            let _cancel = self.cloud_cancel.lock();
            self.recommendation_jobs.lock().clear();
            self.dynamic_refresh_pending.store(false, Ordering::SeqCst);
            self.last_dynamic_refresh_at.store(0, Ordering::SeqCst);
            self.last_cloud_refresh_at.store(0, Ordering::SeqCst);
            self.last_preference_changed_at.store(0, Ordering::SeqCst);
            self.cloud_refresh_requested.store(false, Ordering::SeqCst);
            *sync = library::LibrarySync::default();
            self.initial_library_synced.store(false, Ordering::SeqCst);
            self.weak_signal_count.store(0, Ordering::SeqCst);
            *self.last_llm_error.lock() = None;
            *self.last_recommendation_error.lock() = None;
            *self.initial_sync_error.lock() = None;
            *self.current_job_id.lock() = Some(job.job_id.clone());
            self.recommendation_jobs
                .lock()
                .insert(job.job_id.clone(), job.clone());
            super::jobs::emit_state_job(self.app_handle(), &job);
            drop(clearing_guard);
        }
        drop(sync);
        Ok(self.maintenance_stats())
    }

    fn maintenance_stats(&self) -> RecommendationMaintenanceStats {
        let llm_cache_entries = self
            .conn_handle()
            .ok()
            .and_then(|conn| {
                let conn = conn.lock();
                conn.query_row("SELECT COUNT(*) FROM llm_recommendation_cache", [], |row| {
                    row.get::<_, i64>(0)
                })
                .ok()
            })
            .unwrap_or(0)
            .max(0) as usize;
        RecommendationMaintenanceStats {
            database_size_bytes: self.database_size_bytes(),
            llm_cache_entries,
        }
    }

    fn database_size_bytes(&self) -> u64 {
        self.db_handle()
            .ok()
            .and_then(|handle| std::fs::metadata(&handle.path).ok())
            .map(|meta| meta.len())
            .unwrap_or(0)
    }
}

pub(super) fn load_latest_cloud_recommendation_job(
    conn: &Connection,
    context: &str,
) -> rusqlite::Result<Option<RecommendationJob>> {
    conn.query_row(
        r#"
        SELECT job_id, detail, items_json, created_at
        FROM recommendation_result_snapshots
        WHERE context = ?1 AND result_source = 'cloud'
        ORDER BY created_at DESC
        LIMIT 1
        "#,
        params![context],
        |row| {
            let job_id: String = row.get(0)?;
            let detail: String = row.get(1)?;
            let items_json: String = row.get(2)?;
            let updated_at: i64 = row.get(3)?;
            let items = serde_json::from_str::<Vec<RecommendationItem>>(&items_json)
                .unwrap_or_else(|error| {
                    log::warn!("解析云端推荐快照失败，按空结果降级: {}", error);
                    Vec::new()
                });
            Ok(RecommendationJob {
                job_id,
                status: RecommendationJobStatus::Done,
                stage: RecommendationJobStage::Done,
                detail,
                items,
                error: None,
                updated_at,
                deadline_at: None,
                local_count: 0,
                local_updated_at: 0,
                cloud_enabled: true,
                result_updated_at: updated_at,
                next_refresh_at: None,
            })
        },
    )
    .optional()
}

pub(super) fn save_cloud_recommendation_result(
    conn: &Connection,
    context: &str,
    job_id: &str,
    detail: &str,
    items: &[RecommendationItem],
) -> Result<i64, String> {
    let items_json =
        serde_json::to_string(items).map_err(|e| format!("序列化云端推荐结果失败: {}", e))?;
    let created_at = catalog::now_ms();
    conn.execute(
        r#"
        INSERT INTO recommendation_result_snapshots (
          context, result_source, job_id, detail, items_json, created_at
        ) VALUES (?1, 'cloud', ?2, ?3, ?4, ?5)
        "#,
        params![context, job_id, detail, items_json, created_at],
    )
    .map(|_| created_at)
    .map_err(|e| format!("保存云端推荐结果失败: {}", e))
}

pub(super) fn clear_recommendation_storage(conn: &Connection) -> rusqlite::Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(
        r#"
        DELETE FROM play_events;
        DELETE FROM user_profile;
        DELETE FROM library_profile;
        DELETE FROM item_cooccurrence;
        DELETE FROM library_membership;
        DELETE FROM recommendation_cache;
        DELETE FROM recommendation_result_snapshots;
        DELETE FROM dismissed_recommendations;
        DELETE FROM recommendation_feedback;
        DELETE FROM tracks;
        DELETE FROM llm_recommendation_cache;
        DELETE FROM llm_calls;
        UPDATE recommendation_refresh_state SET preference_changed_at = 0, cloud_attempted_at = 0 WHERE id = 1;
        "#,
    )?;
    tx.commit()
}
