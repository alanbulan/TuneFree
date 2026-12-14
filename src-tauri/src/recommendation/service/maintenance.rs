use rusqlite::TransactionBehavior;

use super::*;

#[cfg(test)]
#[path = "__tests__/maintenance_lifecycle.rs"]
mod lifecycle_tests;

/// 启动后延迟 5 分钟再执行首次定期维护，避开冷启动期的曲库同步与首轮推荐预热。
const MAINTENANCE_INITIAL_DELAY_MS: u64 = 5 * 60 * 1000;

impl RecommendationService {
    pub(super) fn schedule_maintenance(&self) {
        let service = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(
                MAINTENANCE_INITIAL_DELAY_MS,
            ))
            .await;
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

    /// 维护在独立的第二个连接上执行，并与迁移重建/手动重建串行化：
    /// WAL 模式下与全局连接并存，内存降级模式退回全局连接。
    pub(super) fn run_maintenance_once(&self) -> Result<bool, String> {
        let _maintenance_guard = self.maintenance_lock.lock();
        let handle = self.db_handle().map_err(|error| error.message.clone())?;
        if handle.path.as_os_str().is_empty() {
            let mut guard = handle.conn.lock();
            return run_recommendation_maintenance(&mut guard);
        }
        let mut conn = db::open_maintenance_connection(&handle.path)?;
        run_recommendation_maintenance(&mut conn)
    }
}

fn run_recommendation_maintenance(conn: &mut Connection) -> Result<bool, String> {
    run_recommendation_maintenance_at(conn, catalog::now_ms())
}

pub(super) fn run_recommendation_maintenance_at(
    conn: &mut Connection,
    now: i64,
) -> Result<bool, String> {
    run_recommendation_maintenance_with_hook(conn, now, || {})
}

pub(super) fn run_recommendation_maintenance_with_hook<F>(
    conn: &mut Connection,
    now: i64,
    before_commit_tx: F,
) -> Result<bool, String>
where
    F: FnOnce(),
{
    if !maintenance_due(conn, now)? {
        return Ok(false);
    }

    let cutoff = now - PLAY_EVENT_RETENTION_MS;
    // 在只读快照事务里一次性读取水位、计数与聚合结果，缩短 SQLite 写锁持有时间，
    // 并保证 3 次只读查询看到同一份一致快照。
    let (snapshot_max_id, snapshot_retained_count, mut profile_map, cooccurrence_map) = {
        let read_tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|error| format!("开启推荐维护只读快照失败: {}", error))?;
        let snapshot_max_id: i64 = read_tx
            .query_row("SELECT COALESCE(MAX(id), 0) FROM play_events", [], |row| {
                row.get(0)
            })
            .map_err(|error| format!("读取播放事件水位失败: {}", error))?;
        let snapshot_retained_count: i64 = read_tx
            .query_row(
                "SELECT COUNT(*) FROM play_events WHERE id <= ?1 AND created_at >= ?2",
                params![snapshot_max_id, cutoff],
                |row| row.get(0),
            )
            .map_err(|error| format!("读取保留期播放事件数量失败: {}", error))?;
        let profile_map = profile::compute_profile_from_events(
            &read_tx,
            Some(cutoff),
            (0, Some(snapshot_max_id)),
        )
        .map_err(|error| format!("聚合保留期推荐画像失败: {}", error))?;
        let cooccurrence_map =
            events::compute_session_cooccurrence(&read_tx, Some(cutoff), Some(snapshot_max_id))
                .map_err(|error| format!("聚合保留期共现失败: {}", error))?;
        (
            snapshot_max_id,
            snapshot_retained_count,
            profile_map,
            cooccurrence_map,
        )
    };
    before_commit_tx();

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| format!("开启推荐维护事务失败: {}", error))?;
    if !maintenance_due(&tx, now)? {
        return Ok(false);
    }
    // `play_events.id` 为 AUTOINCREMENT；若聚合期间用户清空了推荐数据，快照水位内
    // 的保留期事件数必然减少，立即放弃本轮维护以免把旧画像和旧共现写回数据库。
    let current_retained_count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM play_events WHERE id <= ?1 AND created_at >= ?2",
            params![snapshot_max_id, cutoff],
            |row| row.get(0),
        )
        .map_err(|error| format!("校验保留期播放事件数量失败: {}", error))?;
    if current_retained_count != snapshot_retained_count {
        return Ok(false);
    }
    let (removed_events, removed_dismissals) = prune_retained_data(&tx, now)?;
    prune_result_snapshots(&tx, now)?;
    apply_tail_events_and_replace(
        &tx,
        now,
        cutoff,
        snapshot_max_id,
        &mut profile_map,
        &cooccurrence_map,
    )?;
    prune_orphan_tracks(&tx, cutoff)?;
    save_maintenance_time(&tx, now)?;
    tx.commit()
        .map_err(|error| format!("提交推荐维护事务失败: {}", error))?;
    Ok(removed_events > 0 || removed_dismissals > 0)
}

fn apply_tail_events_and_replace(
    tx: &Connection,
    now: i64,
    cutoff: i64,
    snapshot_max_id: i64,
    profile_map: &mut HashMap<String, (f64, i64)>,
    cooccurrence_map: &HashMap<(String, String), f64>,
) -> Result<(), String> {
    // 补齐聚合阶段与开启写事务之间新到达的极少量尾部事件，保证派生表与事件表完全一致。
    let tail_events = {
        let mut stmt = tx
            .prepare_cached(
                r#"
                SELECT e.id, e.event_type, e.track_key, e.session_id, e.weight, e.quality, e.created_at, t.*
                FROM play_events e
                JOIN tracks t ON t.track_key = e.track_key
                WHERE e.id > ?1 AND e.created_at >= ?2 AND e.track_key IS NOT NULL
                ORDER BY e.created_at, e.id
                "#,
            )
            .map_err(|error| format!("准备尾部事件查询失败: {}", error))?;
        let rows = stmt
            .query_map(params![snapshot_max_id, cutoff], |row| {
                Ok((
                    events::InsertedRecommendationEvent {
                        id: row.get(0)?,
                        track_key: row.get(2)?,
                        session_id: row.get(3)?,
                        song: None,
                    },
                    row.get::<_, String>(1)?,
                    row.get::<_, f64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)?,
                    catalog::song_from_row(row)?,
                ))
            })
            .map_err(|error| format!("读取尾部事件失败: {}", error))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| format!("解析尾部事件失败: {}", error))?
    };

    for (_, _, weight, quality, created_at, song) in &tail_events {
        profile::fold_profile_event(profile_map, song, *weight, quality.as_deref(), *created_at);
    }
    profile::replace_user_profile(tx, profile_map)
        .map_err(|error| format!("写入保留期推荐画像失败: {}", error))?;
    events::replace_session_cooccurrence(tx, cooccurrence_map, now)
        .map_err(|error| format!("写入保留期共现失败: {}", error))?;
    for (inserted, event_type, _, _, _, _) in &tail_events {
        if event_type == "play_start" {
            events::update_session_cooccurrence_for_event(tx, inserted)
                .map_err(|error| format!("补齐尾部共现失败: {}", error))?;
        }
    }
    Ok(())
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

fn prune_orphan_tracks(conn: &Connection, cutoff: i64) -> Result<(), String> {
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
          AND NOT EXISTS (
            SELECT 1 FROM local_track_matches m WHERE m.platform_track_key = tracks.track_key
          )
        "#,
        [cutoff],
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
