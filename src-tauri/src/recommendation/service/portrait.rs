use super::*;
use crate::{
    app::error::ErrorCode,
    recommendation::{
        credential_store,
        model::{ListeningPortrait, ListeningPortraitState},
        portrait,
    },
};

impl RecommendationService {
    pub fn get_listening_portrait(&self) -> CommandResult<ListeningPortraitState> {
        let conn = self.conn_handle()?;
        let mut state = portrait_state_unlocked(&conn)?;
        if state.status == "ready" && self.portrait_request.try_lock().is_err() {
            state.status = "generating".to_string();
        }
        Ok(state)
    }

    pub async fn generate_listening_portrait(&self) -> CommandResult<ListeningPortrait> {
        if crate::app::is_smoke_test() {
            return Err(CommandError::cancelled("冒烟测试不调用云端模型"));
        }
        let _request = self
            .portrait_request
            .try_lock()
            .map_err(|_| CommandError::busy("听歌画像正在生成，请稍候"))?;
        let mut cancel_rx = {
            let mut current = self.portrait_cancel.lock();
            self.ensure_not_clearing()?;
            let (sender, receiver) = watch::channel(false);
            *current = sender;
            receiver
        };
        let (config, api_key, evidence, generation) = self.prepare_portrait_request().await?;
        let messages = portrait::build_messages(&evidence);
        let request = llm::request_json_with_fallback(&self.provider, &config, &api_key, messages);
        let response = jobs::cloud::with_cancellation(&mut cancel_rx, request)
            .await
            .ok_or_else(|| CommandError::cancelled("设置或数据已变化，请重新生成画像"))?
            .map_err(|error| CommandError::new(ErrorCode::LlmRequestFailed, error))?;
        let result =
            portrait::parse_portrait(&response, &evidence, &config.model, catalog::now_ms())
                .map_err(|error| CommandError::new(ErrorCode::LlmRequestFailed, error))?;
        let service = self.clone();
        run_recommendation_blocking(move || {
            let conn = service.conn_handle()?;
            let conn = conn.lock();
            if service.portrait_generation.load(Ordering::SeqCst) != generation {
                return Err(CommandError::cancelled("设置或数据已变化，请重新生成画像"));
            }
            portrait::save_portrait(&conn, &config, &result).map_err(CommandError::database)?;
            Ok(result)
        })
        .await
    }

    async fn prepare_portrait_request(
        &self,
    ) -> CommandResult<(
        crate::recommendation::model::LlmConfig,
        String,
        portrait::evidence::PortraitEvidence,
        u64,
    )> {
        let service = self.clone();
        run_recommendation_blocking(move || {
            let conn = service.conn_handle()?;
            let state = portrait_state_unlocked(&conn)?;
            match state.status.as_str() {
                "disabled" => {
                    return Err(CommandError::new(
                        ErrorCode::RecommendationDisabled,
                        "请先启用音乐推荐",
                    ))
                }
                "unconfigured" => {
                    return Err(CommandError::new(
                        ErrorCode::LlmConfigInvalid,
                        "请先配置并启用 AI 精选",
                    ))
                }
                "insufficient" => {
                    return Err(CommandError::invalid_argument(
                        "至少收藏或收听 5 首不同歌曲后再生成画像",
                    ))
                }
                _ => {}
            }
            // 读取配置与画像样本后立即释放数据库锁，再访问系统钥匙串读取 API Key。
            let (config, evidence, generation) = {
                let guard = conn.lock();
                let config = llm_config::load_config(&guard)?;
                let evidence = portrait::evidence::load_evidence(
                    &guard,
                    config.upload_recent_events,
                    catalog::now_ms(),
                )?;
                (
                    config,
                    evidence,
                    service.portrait_generation.load(Ordering::SeqCst),
                )
            };
            let api_key = llm_config::read_bound_api_key_unlocked(&conn, &config.base_url)?;
            if api_key.trim().is_empty() {
                return Err(CommandError::new(
                    ErrorCode::LlmConfigInvalid,
                    "请先保存模型 API Key",
                ));
            }
            Ok((config, api_key, evidence, generation))
        })
        .await
    }
}

/// 释放数据库锁后再检查系统凭据存在状态，避免 macOS 钥匙串阻塞整个推荐模块。
fn portrait_state_unlocked(conn: &Mutex<Connection>) -> CommandResult<ListeningPortraitState> {
    let (enabled, config, credential_state) = {
        let guard = conn.lock();
        let enabled = llm_config::load_recommendation_enabled(&guard)?;
        let config = llm_config::load_config(&guard)?;
        let credential_state =
            credential_store::load_db_credential_state(&guard).map_err(CommandError::database)?;
        (enabled, config, credential_state)
    };
    let configured = enabled
        && config.enabled
        && !config.base_url.is_empty()
        && !config.model.is_empty()
        && credential_store::has_api_key_from_state(&credential_state)
            .map_err(|error| CommandError::new(ErrorCode::CredentialUnavailable, error))?;
    let guard = conn.lock();
    portrait::load_state(&guard, &config, configured, enabled, catalog::now_ms())
        .map_err(CommandError::from)
}
