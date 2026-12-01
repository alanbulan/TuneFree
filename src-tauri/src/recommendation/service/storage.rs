use super::library::rebuild_cooccurrence_index;
use super::*;

#[cfg(all(test, windows))]
#[path = "__tests__/maintenance_lifecycle.rs"]
mod lifecycle_tests;

impl RecommendationService {
    pub fn get_llm_config(&self) -> CommandResult<LlmConfigView> {
        let conn = self.conn_handle()?;
        let conn = conn.lock();
        llm_config::view_config(
            &conn,
            self.database_size_bytes(),
            // 后台推荐错误由任务状态提供，避免设置保留上一轮后台错误。
            self.last_llm_error.lock().clone(),
        )
        .map_err(CommandError::database)
    }

    pub fn save_llm_config(&self, config: LlmConfigInput) -> CommandResult<()> {
        let conn = self.conn_handle()?;
        {
            let conn = conn.lock();
            llm_config::save_config(&conn, config)?;
            self.portrait_generation.fetch_add(1, Ordering::SeqCst);
            conn.execute(
                "DELETE FROM recommendation_cache WHERE cache_key = ?1",
                [crate::recommendation::portrait::CACHE_KEY],
            )?;
        }
        self.initial_library_synced.store(false, Ordering::SeqCst);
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
        #[cfg(target_os = "macos")]
        crate::credentials::retry_failed_access();
        let (config, api_key) = self.provider_config(input).await?;
        let result = self.provider.test(&config, &api_key).await;
        *self.last_llm_error.lock() = result.error.clone();
        Ok(result)
    }

    pub async fn list_llm_models(
        &self,
        input: Option<LlmConfigInput>,
        retry_access: bool,
    ) -> CommandResult<Vec<String>> {
        if crate::app::is_smoke_test() {
            return Err(CommandError::cancelled("冒烟测试不调用云端模型"));
        }
        #[cfg(target_os = "macos")]
        if retry_access {
            crate::credentials::retry_failed_access();
        }
        #[cfg(not(target_os = "macos"))]
        let _ = retry_access;
        let (config, api_key) = self.provider_config(input).await?;
        self.provider
            .list_models(&config, &api_key)
            .await
            .map_err(CommandError::network)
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
        let conn = self.conn_handle()?;
        let request_id = format!("context-{}", catalog::now_ms());
        let limit = limit.unwrap_or(12).clamp(1, 30);
        let result =
            llm::build_context_songs(conn, &self.provider, &keyword, limit, &request_id).await;
        *self.last_llm_error.lock() = result.error.clone();
        match result.error {
            Some(error) if result.songs.is_empty() => Err(CommandError::network(error)),
            _ => Ok(result.songs),
        }
    }

    async fn provider_config(
        &self,
        input: Option<LlmConfigInput>,
    ) -> CommandResult<(crate::recommendation::model::LlmConfig, String)> {
        let conn_handle = self.conn_handle()?;
        run_recommendation_blocking(move || {
            let input_ref = input.as_ref();
            let config = if let Some(input) = input.clone() {
                llm_config::config_from_input(&input)
            } else {
                let conn = conn_handle.lock();
                llm_config::load_config(&conn)
                    .map_err(|e| CommandError::database(format!("读取模型配置失败: {}", e)))?
            };
            let api_key = if input_ref
                .and_then(|value| value.clear_api_key)
                .unwrap_or(false)
            {
                input_ref
                    .and_then(|value| value.api_key.as_deref())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("")
                    .to_string()
            } else {
                match input_ref
                    .and_then(|value| value.api_key.as_deref())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    Some(api_key) => api_key.to_string(),
                    None => {
                        let conn = conn_handle.lock();
                        llm_config::get_api_key(&conn).map_err(CommandError::internal)?
                    }
                }
            };
            Ok((config, api_key))
        })
        .await
    }

    pub fn clear_data(&self) -> CommandResult<RecommendationMaintenanceStats> {
        let conn_handle = self.conn_handle()?;
        // 清理期间禁止发布新任务，取消信号与 generation 变更不会被新通道绕过。
        let cancel = self.cloud_cancel.lock();
        let cancelled_jobs = super::jobs::invalidate_recommendation_state(
            &self.recommendation_generation,
            &self.recommendation_jobs,
            &self.dynamic_refresh_pending,
        );
        let _ = cancel.send(true);
        let clear_result = {
            let conn = conn_handle.lock();
            self.portrait_generation.fetch_add(1, Ordering::SeqCst);
            clear_recommendation_storage(&conn)
        };
        if let Err(error) = clear_result {
            for payload in cancelled_jobs {
                super::jobs::emit_cancelled_job(self.app_handle(), payload);
            }
            return Err(CommandError::database(format!(
                "清空推荐数据失败: {}",
                error
            )));
        }
        self.recommendation_jobs.lock().clear();
        self.dynamic_refresh_pending.store(false, Ordering::SeqCst);
        self.last_dynamic_refresh_at.store(0, Ordering::SeqCst);
        self.last_cloud_refresh_at.store(0, Ordering::SeqCst);
        self.cloud_refresh_requested.store(false, Ordering::SeqCst);
        self.initial_library_synced.store(false, Ordering::SeqCst);
        self.weak_signal_count.store(0, Ordering::SeqCst);
        *self.last_llm_error.lock() = None;
        *self.last_recommendation_error.lock() = None;
        let mut job = super::jobs::cleared_job();
        if !self.is_recommendation_enabled() {
            job.status = RecommendationJobStatus::Disabled;
            job.stage = RecommendationJobStage::Disabled;
            job.detail = "推荐已关闭".into();
        }
        *self.current_job_id.lock() = Some(job.job_id.clone());
        self.recommendation_jobs
            .lock()
            .insert(job.job_id.clone(), job.clone());
        super::jobs::emit_state_job(self.app_handle(), &job);
        drop(cancel);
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

    pub(super) fn schedule_maintenance(&self) {
        let service = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let worker = service.clone();
                let result =
                    tauri::async_runtime::spawn_blocking(move || worker.run_maintenance_once())
                        .await;
                match result {
                    Ok(Ok(true)) => {
                        log::info!("推荐数据库定期维护已完成并更新推荐状态");
                        let worker = service.clone();
                        if let Err(error) = run_recommendation_blocking(move || {
                            worker.invalidate_and_schedule_refresh("推荐数据定期维护");
                            Ok(())
                        })
                        .await
                        {
                            log::error!("更新维护后的推荐状态失败: {}", error);
                        }
                    }
                    Ok(Ok(false)) => {}
                    Ok(Err(error)) => log::error!("推荐数据库定期维护失败: {}", error),
                    Err(error) => log::error!("推荐数据库维护任务异常: {}", error),
                }
                tokio::time::sleep(std::time::Duration::from_millis(MAINTENANCE_POLL_MS)).await;
            }
        });
    }

    /// 维护在独立的第二个连接上执行：WAL 模式下与全局连接并存，
    /// 全程不占用全局连接锁。内存降级模式没有磁盘路径，退回全局连接。
    fn run_maintenance_once(&self) -> Result<bool, String> {
        let handle = self.db_handle().map_err(|error| error.message.clone())?;
        if handle.path.as_os_str().is_empty() {
            let mut guard = handle.conn.lock();
            return run_recommendation_maintenance(&mut guard);
        }
        let mut conn = db::open_maintenance_connection(&handle.path)?;
        run_recommendation_maintenance(&mut conn)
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
) -> Result<(), String> {
    let items_json =
        serde_json::to_string(items).map_err(|e| format!("序列化云端推荐结果失败: {}", e))?;
    conn.execute(
        r#"
        INSERT INTO recommendation_result_snapshots (
          context, result_source, job_id, detail, items_json, created_at
        ) VALUES (?1, 'cloud', ?2, ?3, ?4, ?5)
        "#,
        params![context, job_id, detail, items_json, catalog::now_ms()],
    )
    .map(|_| ())
    .map_err(|e| format!("保存云端推荐结果失败: {}", e))
}

pub(super) fn clear_recommendation_storage(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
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
        DELETE FROM llm_recommendation_cache;
        DELETE FROM llm_calls;
        UPDATE recommendation_refresh_state SET preference_changed_at = 0, cloud_attempted_at = 0 WHERE id = 1;
        "#,
    )?;
    tx.commit()
}

fn run_recommendation_maintenance(conn: &mut Connection) -> Result<bool, String> {
    run_recommendation_maintenance_at(conn, catalog::now_ms())
}

pub(super) fn run_recommendation_maintenance_at(
    conn: &mut Connection,
    now: i64,
) -> Result<bool, String> {
    if !maintenance_due(conn, now)? {
        return Ok(false);
    }
    let tx = conn
        .transaction()
        .map_err(|error| format!("开启推荐维护事务失败: {}", error))?;
    let (removed_events, removed_dismissals) = prune_retained_data(&tx, now)?;
    prune_result_snapshots(&tx, now)?;
    rebuild_retained_indexes(&tx, now)?;
    save_maintenance_time(&tx, now)?;
    tx.commit()
        .map_err(|error| format!("提交推荐维护事务失败: {}", error))?;
    Ok(removed_events > 0 || removed_dismissals > 0)
}

fn maintenance_due(conn: &Connection, now: i64) -> Result<bool, String> {
    let last_run_at = conn
        .query_row(
            "SELECT last_run_at FROM recommendation_maintenance WHERE id = 1",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|error| format!("读取推荐维护时间失败: {}", error))?
        .unwrap_or(0);
    Ok(now.saturating_sub(last_run_at) >= MAINTENANCE_INTERVAL_MS)
}

fn prune_retained_data(conn: &Connection, now: i64) -> Result<(usize, usize), String> {
    let removed_play_events = conn
        .execute(
            "DELETE FROM play_events WHERE created_at < ?1",
            [now - PLAY_EVENT_RETENTION_MS],
        )
        .map_err(|error| format!("清理历史播放事件失败: {}", error))?;
    conn.execute(
        "DELETE FROM recommendation_feedback WHERE created_at < ?1",
        [now - FEEDBACK_RETENTION_MS],
    )
    .map_err(|error| format!("清理历史推荐反馈失败: {}", error))?;
    conn.execute(
        "DELETE FROM llm_calls WHERE created_at < ?1",
        [now - LLM_CALL_RETENTION_MS],
    )
    .map_err(|error| format!("清理模型调用日志失败: {}", error))?;
    conn.execute(
        "DELETE FROM recommendation_cache WHERE generated_at < ?1",
        [now - RESULT_SNAPSHOT_RETENTION_MS],
    )
    .map_err(|error| format!("清理历史本地推荐缓存失败: {}", error))?;
    conn.execute(
        "DELETE FROM llm_recommendation_cache WHERE expires_at <= ?1",
        [now],
    )
    .map_err(|error| format!("清理过期模型缓存失败: {}", error))?;
    let removed_dismissals = conn
        .execute(
            "DELETE FROM dismissed_recommendations WHERE expires_at <= ?1",
            [now],
        )
        .map_err(|error| format!("清理过期不感兴趣记录失败: {}", error))?;
    Ok((removed_play_events, removed_dismissals))
}

fn prune_result_snapshots(conn: &Connection, now: i64) -> Result<(), String> {
    conn.execute(
        "DELETE FROM recommendation_result_snapshots WHERE created_at < ?1",
        [now - RESULT_SNAPSHOT_RETENTION_MS],
    )
    .map_err(|error| format!("清理过期推荐结果失败: {}", error))?;
    conn.execute(
        r#"
        DELETE FROM recommendation_result_snapshots
        WHERE id IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY context, result_source
                     ORDER BY created_at DESC, id DESC
                   ) AS row_number
            FROM recommendation_result_snapshots
          ) ranked
          WHERE row_number > ?1
        )
        "#,
        [RESULT_SNAPSHOT_LIMIT],
    )
    .map_err(|error| format!("清理历史推荐结果失败: {}", error))?;
    Ok(())
}

fn rebuild_retained_indexes(conn: &Connection, now: i64) -> Result<(), String> {
    profile::rebuild_profile_from_events(conn)
        .map_err(|error| format!("重建保留期推荐画像失败: {}", error))?;
    rebuild_cooccurrence_index(conn).map_err(|error| format!("重建保留期共现失败: {}", error))?;
    conn.execute(
        r#"
        DELETE FROM tracks
        WHERE last_seen_at < ?1
          AND NOT EXISTS (
            SELECT 1 FROM library_membership m WHERE m.track_key = tracks.track_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM play_events e WHERE e.track_key = tracks.track_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM recommendation_feedback f WHERE f.track_key = tracks.track_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM dismissed_recommendations d WHERE d.track_key = tracks.track_key
          )
        "#,
        [now - PLAY_EVENT_RETENTION_MS],
    )
    .map_err(|error| format!("清理孤立推荐歌曲失败: {}", error))?;
    Ok(())
}

fn save_maintenance_time(conn: &Connection, now: i64) -> Result<(), String> {
    conn.execute(
        r#"
        INSERT INTO recommendation_maintenance (id, last_run_at)
        VALUES (1, ?1)
        ON CONFLICT(id) DO UPDATE SET last_run_at = excluded.last_run_at
        "#,
        [now],
    )
    .map(|_| ())
    .map_err(|error| format!("保存推荐维护时间失败: {}", error))
}
