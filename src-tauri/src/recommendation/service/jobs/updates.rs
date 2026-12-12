use super::*;

impl RecommendationService {
    pub(super) fn publish_recommendation_job(
        &self,
        prepared: PreparedJob,
    ) -> CommandResult<RecommendationJob> {
        // 候选计算不持有 `cloud_cancel`；锁内仅操作纯内存状态与事件发布，
        // 数据库写入在释放锁之后执行，避免任何 I/O 阻塞发布锁。
        let job = prepared.job;
        let launched = {
            let mut cancel = self.cloud_cancel.lock();
            self.ensure_not_clearing()?;
            let cancel_rx = {
                let mut jobs = self.recommendation_jobs.lock();
                if self.recommendation_generation.load(Ordering::SeqCst) != prepared.generation {
                    return Err(CommandError::cancelled("推荐请求已过期"));
                }
                if let Some(running) = jobs
                    .values()
                    .find(|job| matches!(job.status, RecommendationJobStatus::Running))
                {
                    return Ok(running.clone());
                }
                let receiver = prepared.task.as_ref().map(|_| {
                    let (sender, receiver) = watch::channel(false);
                    *cancel = sender;
                    receiver
                });
                jobs.insert(job.job_id.clone(), job.clone());
                receiver
            };
            *self.current_job_id.lock() = Some(job.job_id.clone());
            self.last_dynamic_refresh_at
                .store(job.local_updated_at, Ordering::SeqCst);
            self.weak_signal_count.store(0, Ordering::SeqCst);
            // 在释放发布锁前发出初始状态，避免覆盖随后发出的失效通知。
            emit_job_update(self.app_handle(), &job);
            if let (Some(task), Some(cancel_rx)) = (prepared.task, cancel_rx) {
                let now = catalog::now_ms();
                self.last_cloud_refresh_at.store(now, Ordering::SeqCst);
                self.cloud_refresh_requested.store(false, Ordering::SeqCst);
                Some((task, cancel_rx, now))
            } else {
                if matches!(job.status, RecommendationJobStatus::Waiting)
                    && job.next_refresh_at.is_some()
                {
                    self.cloud_refresh_requested.store(true, Ordering::SeqCst);
                } else if !job.cloud_enabled {
                    // 本地完成同样消费本次刷新请求，弱信号不能永久绕过本地冷却。
                    self.cloud_refresh_requested.store(false, Ordering::SeqCst);
                }
                None
            }
        };

        if let Some((task, cancel_rx, now)) = launched {
            let conn = task.conn.lock();
            if self.recommendation_generation.load(Ordering::SeqCst) != prepared.generation {
                return Err(CommandError::cancelled("推荐请求已过期"));
            }
            if let Err(error) = conn.execute(
                "UPDATE recommendation_refresh_state SET cloud_attempted_at = MAX(cloud_attempted_at, ?1) WHERE id = 1",
                [now],
            ) {
                log::warn!("保存云端推荐尝试时间失败: {}", error);
            }
            drop(conn);
            tauri::async_runtime::spawn(run_cloud_job(task, cancel_rx));
        }
        Ok(job)
    }
}

pub(super) fn job_update_payload(job: &RecommendationJob) -> RecommendationJobUpdatePayload {
    RecommendationJobUpdatePayload {
        job_id: job.job_id.clone(),
        status: job.status.clone(),
        stage: job.stage.clone(),
        detail: Some(job.detail.clone()),
        updated_at: job.updated_at,
        next_refresh_at: job.next_refresh_at,
    }
}

/// 契约 §4.3：状态事件不携带 items，前端在 done 后重新拉取完整结果。
pub(in crate::recommendation::service) fn emit_job_payload(
    app: &AppRuntime,
    payload: RecommendationJobUpdatePayload,
) {
    if let Err(error) = app.emit("recommendation-job-update", payload) {
        log::warn!("推送推荐任务状态事件失败: {}", error);
    }
}

pub(in crate::recommendation::service) fn emit_job_update(
    app: &AppRuntime,
    job: &RecommendationJob,
) {
    emit_job_payload(app, job_update_payload(job));
}

/// Target state applied to a running job by `update_recommendation_job`.
pub(super) struct JobTransition {
    pub(super) status: RecommendationJobStatus,
    pub(super) stage: RecommendationJobStage,
    pub(super) detail: String,
    pub(super) items: Option<Vec<RecommendationItem>>,
    pub(super) error: Option<String>,
}

/// Marks a still-running job as entering `stage` with a new detail text.
pub(super) fn mark_job_stage(
    app: &AppRuntime,
    jobs: &Arc<Mutex<HashMap<String, RecommendationJob>>>,
    job_id: &str,
    stage: RecommendationJobStage,
    detail: &str,
) {
    update_recommendation_job(
        app,
        jobs,
        job_id,
        JobTransition {
            status: RecommendationJobStatus::Running,
            stage,
            detail: detail.to_string(),
            items: None,
            error: None,
        },
    );
}

pub(super) fn update_recommendation_job(
    app: &AppRuntime,
    jobs: &Arc<Mutex<HashMap<String, RecommendationJob>>>,
    job_id: &str,
    transition: JobTransition,
) {
    let payload = {
        let mut jobs = jobs.lock();
        let Some(job) = jobs.get_mut(job_id) else {
            return;
        };
        if !matches!(&job.status, RecommendationJobStatus::Running) {
            return;
        }
        job.status = transition.status;
        if !matches!(job.status, RecommendationJobStatus::Running) {
            job.deadline_at = None;
        }
        job.stage = transition.stage;
        job.detail = transition.detail;
        if let Some(items) = transition.items {
            job.items = items;
        }
        job.error = transition.error;
        job.updated_at = catalog::now_ms();
        job_update_payload(job)
    };
    emit_job_payload(app, payload);
}
