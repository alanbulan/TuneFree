use rusqlite::TransactionBehavior;

use super::*;

impl RecommendationService {
    pub fn save_feedback(&self, feedback: RecommendationFeedback) -> CommandResult<()> {
        let conn = self.conn_handle()?;
        let result = record_recommendation_feedback(&mut conn.lock(), &feedback)?;
        let Some(event_type) = result else {
            return Ok(());
        };
        if event_type == "dismiss" {
            self.invalidate_dismissal_and_schedule_refresh(&feedback.song);
        } else {
            self.handle_event_signal(event_type, events::event_weight(event_type));
        }
        Ok(())
    }

    pub(in crate::recommendation::service) fn remove_dismissed_from_jobs(&self, song: &RecSong) {
        let exclusions = exclusions::RecommendationExclusions::for_song(song);
        for job in self.recommendation_jobs.lock().values_mut() {
            job.items.retain(|item| exclusions.allows_item(item));
        }
    }
}

fn feedback_event_type(feedback: &RecommendationFeedback) -> CommandResult<&'static str> {
    match feedback.action.as_str() {
        "play" if feedback.recommendation_source == "hybrid" => Ok("llm_recommend_click"),
        "play" if feedback.context.as_deref() == Some("similar") => Ok("similar_click"),
        "play" => Ok("recommendation_click"),
        "dismiss" => Ok("dismiss"),
        _ => Err(CommandError::invalid_argument("不支持的推荐反馈动作")),
    }
}

fn record_dismissal(conn: &Connection, key: &str) -> CommandResult<()> {
    let now = catalog::now_ms();
    let expires_at = now + 14 * 24 * 60 * 60 * 1000;
    conn.execute(
        r#"
        INSERT INTO dismissed_recommendations (track_key, reason, created_at, expires_at)
        VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(track_key) DO UPDATE SET
          reason = excluded.reason,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at
        "#,
        params![key, "not_interested", now, expires_at],
    )
    .map_err(|error| CommandError::from_sqlite("保存不感兴趣失败", error))?;

    Ok(())
}

pub(super) fn record_recommendation_feedback(
    conn: &mut Connection,
    feedback: &RecommendationFeedback,
) -> CommandResult<Option<&'static str>> {
    let event_type = feedback_event_type(feedback)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启推荐反馈事务失败", error))?;
    if !recommendation_writes_enabled(&tx)? {
        return Ok(None);
    }
    let track_key = catalog::track_key(&feedback.song);
    if event_type == "dismiss"
        && tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM recommendation_feedback WHERE request_id = ?1 AND track_key = ?2 AND action = 'dismiss')",
                params![feedback.request_id, track_key],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|error| CommandError::from_sqlite("检查重复不感兴趣反馈失败", error))?
    {
        return Ok(None);
    }
    let event = RecommendationEvent {
        event_type: event_type.to_string(),
        song: Some(feedback.song.clone()),
        session_id: None,
        position_seconds: None,
        duration_seconds: None,
        quality: None,
        context: Some(
            feedback
                .context
                .as_deref()
                .unwrap_or("recommendation")
                .to_string(),
        ),
    };
    events::insert_event(&tx, &event)
        .map_err(|error| CommandError::from_sqlite("写入推荐反馈事件失败", error))?;
    profile::update_profile_for_song(&tx, &feedback.song, events::event_weight(event_type), None)
        .map_err(|error| CommandError::from_sqlite("更新推荐反馈画像失败", error))?;
    tx.execute(
        r#"
        INSERT INTO recommendation_feedback
          (request_id, track_key, action, recommendation_source, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5)
        "#,
        params![
            feedback.request_id,
            track_key,
            feedback.action,
            feedback.recommendation_source,
            catalog::now_ms(),
        ],
    )
    .map_err(|error| CommandError::from_sqlite("保存推荐反馈失败", error))?;

    if event_type == "dismiss" {
        record_dismissal(&tx, &track_key)?;
    }
    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交推荐反馈事务失败", error))?;
    Ok(Some(event_type))
}
