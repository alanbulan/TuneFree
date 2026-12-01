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
        let conn = conn.lock();
        let mut state = portrait_state(&conn)?;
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
        let service = self.clone();
        let (config, api_key, evidence, generation) = run_recommendation_blocking(move || {
            let conn = service.conn_handle()?;
            let conn = conn.lock();
            let state = portrait_state(&conn)?;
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
            let config = llm_config::load_config(&conn)?;
            let api_key = llm_config::get_api_key(&conn).map_err(CommandError::internal)?;
            if api_key.is_empty() {
                return Err(CommandError::new(
                    ErrorCode::LlmConfigInvalid,
                    "请先保存模型 API Key",
                ));
            }
            let evidence = portrait::evidence::load_evidence(
                &conn,
                config.upload_recent_events,
                catalog::now_ms(),
            )?;
            Ok((
                config,
                api_key,
                evidence,
                service.portrait_generation.load(Ordering::SeqCst),
            ))
        })
        .await?;
        let messages = portrait::build_messages(&evidence);
        let response = llm::request_json_with_fallback(&self.provider, &config, &api_key, messages)
            .await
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
}

fn portrait_state(conn: &Connection) -> CommandResult<ListeningPortraitState> {
    let enabled = llm_config::load_recommendation_enabled(conn)?;
    let config = llm_config::load_config(conn)?;
    let configured = enabled
        && config.enabled
        && !config.base_url.is_empty()
        && !config.model.is_empty()
        && credential_store::has_api_key(conn).map_err(|error| {
            CommandError::new(ErrorCode::CredentialUnavailable, error.to_string())
        })?;
    portrait::load_state(conn, &config, configured, enabled, catalog::now_ms())
        .map_err(CommandError::from)
}
