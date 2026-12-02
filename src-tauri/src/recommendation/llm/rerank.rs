use std::{sync::Arc, time::Instant};

use parking_lot::Mutex;
use rusqlite::Connection;

use super::*;
use super::{
    cache::{cache_key, load_cache, save_cache},
    response::apply_llm_response,
};
use crate::recommendation::{
    model::{RecommendationItem, RecommendationQuery},
    prompt,
    provider::OpenAiCompatibleProvider,
};

struct PreparedEnhancement {
    context: LlmRequestContext,
    messages: Vec<Value>,
    cache_key: String,
    max_results: usize,
    candidate_count: usize,
}

pub async fn enhance_recommendations(
    conn: Arc<Mutex<Connection>>,
    provider: &OpenAiCompatibleProvider,
    query: &RecommendationQuery,
    local_items: Vec<RecommendationItem>,
    request_id: &str,
) -> LlmEnhancementResult {
    let context = match load_request_context_unlocked(
        Arc::clone(&conn),
        request_id.to_string(),
        local_items.len(),
        "context_error",
    )
    .await
    {
        Ok(context) => context,
        Err(error) => return LlmEnhancementResult::failed(local_items, error),
    };
    let prepared = build_prepared_enhancement(context, query, &local_items);
    let cache_key_for_lookup = prepared.cache_key.clone();
    let model_for_lookup = prepared.context.config.model.clone();
    let items_for_lookup = local_items.clone();
    let request_id_for_lookup = request_id.to_string();
    let max_results = prepared.max_results;
    let candidate_count = prepared.candidate_count;
    let cached = run_llm_blocking(Arc::clone(&conn), move |connection| {
        cached_enhancement(
            connection,
            &cache_key_for_lookup,
            &model_for_lookup,
            &items_for_lookup,
            max_results,
            &request_id_for_lookup,
            candidate_count,
        )
    })
    .await;
    match cached {
        Ok(Some(hit)) => return hit,
        Ok(None) => {}
        Err(error) => return LlmEnhancementResult::failed(local_items, error),
    }
    let started = Instant::now();
    let response = request_json_with_fallback(
        provider,
        &prepared.context.config,
        &prepared.context.api_key,
        prepared.messages,
    )
    .await;
    let request_id = request_id.to_string();
    let fallback = local_items.clone();
    run_llm_blocking(conn, move |connection| {
        let config = prepared.context.config;
        match response {
            Ok(content) => finish_enhancement(
                EnhancementCompletion {
                    conn: connection,
                    cache_key: &prepared.cache_key,
                    config: &config,
                    request_id: &request_id,
                    candidate_count: prepared.candidate_count,
                    latency_ms: started.elapsed().as_millis() as i64,
                },
                &content,
                local_items,
                prepared.max_results,
            ),
            Err(error) => {
                log_rerank_failure(
                    connection,
                    &request_id,
                    &config.model,
                    "request_failed",
                    prepared.candidate_count,
                    started.elapsed().as_millis() as i64,
                    &error,
                );
                LlmEnhancementResult::failed(local_items, error)
            }
        }
    })
    .await
    .unwrap_or_else(|error| LlmEnhancementResult::failed(fallback, error))
}

fn build_prepared_enhancement(
    context: LlmRequestContext,
    query: &RecommendationQuery,
    local_items: &[RecommendationItem],
) -> PreparedEnhancement {
    let max_candidates = context.config.max_candidates.min(local_items.len()).max(1);
    let max_results = context
        .config
        .max_results
        .min(query.limit.unwrap_or(30))
        .min(local_items.len())
        .max(1);
    let candidates = local_items
        .iter()
        .take(max_candidates)
        .cloned()
        .collect::<Vec<_>>();
    let messages = prompt::build_messages(
        query,
        &context.profile_tokens,
        &candidates,
        max_results.min(candidates.len()),
        context
            .config
            .upload_recent_events
            .then_some(context.recent_events.as_slice()),
    );
    let cache_key = cache_key(&context.config, &messages, max_results);
    PreparedEnhancement {
        context,
        messages,
        cache_key,
        max_results,
        candidate_count: candidates.len(),
    }
}

fn cached_enhancement(
    conn: &Connection,
    cache_key: &str,
    model: &str,
    local_items: &[RecommendationItem],
    max_results: usize,
    request_id: &str,
    candidate_count: usize,
) -> Option<LlmEnhancementResult> {
    let content = match load_cache(conn, cache_key) {
        Ok(content) => content?,
        Err(error) => {
            log::warn!("读取模型推荐缓存失败，继续请求模型: {}", error);
            return None;
        }
    };
    let Ok(items) = apply_llm_response(&content, local_items.to_vec(), max_results, request_id)
    else {
        log::warn!("模型推荐缓存内容无效，继续请求模型刷新缓存");
        return None;
    };
    log_llm_call(
        conn,
        LlmCallLog {
            request_id,
            model,
            status: "cache_hit",
            latency_ms: Some(0),
            candidate_count,
            result_count: items.len(),
            error_code: None,
        },
    );
    Some(LlmEnhancementResult::ok(items))
}

struct EnhancementCompletion<'a> {
    conn: &'a Connection,
    cache_key: &'a str,
    config: &'a crate::recommendation::model::LlmConfig,
    request_id: &'a str,
    candidate_count: usize,
    latency_ms: i64,
}

fn finish_enhancement(
    completion: EnhancementCompletion<'_>,
    content: &str,
    local_items: Vec<RecommendationItem>,
    max_results: usize,
) -> LlmEnhancementResult {
    match apply_llm_response(
        content,
        local_items.clone(),
        max_results,
        completion.request_id,
    ) {
        Ok(items) => {
            let guard = completion.conn;
            if let Err(error) = save_cache(guard, completion.cache_key, completion.config, content)
            {
                log::warn!("保存模型推荐缓存失败，本次结果仍正常返回: {}", error);
            }
            log_llm_call(
                guard,
                LlmCallLog {
                    request_id: completion.request_id,
                    model: &completion.config.model,
                    status: "ok",
                    latency_ms: Some(completion.latency_ms),
                    candidate_count: completion.candidate_count,
                    result_count: items.len(),
                    error_code: None,
                },
            );
            LlmEnhancementResult::ok(items)
        }
        Err(error) => {
            let sample = response_sample(content);
            log::warn!("模型重排失败: {}，响应样本: {}", error, sample);
            log_rerank_failure(
                completion.conn,
                completion.request_id,
                &completion.config.model,
                "invalid_json",
                completion.candidate_count,
                completion.latency_ms,
                &error,
            );
            LlmEnhancementResult::failed(local_items, error)
        }
    }
}

fn log_rerank_failure(
    conn: &Connection,
    request_id: &str,
    model: &str,
    status: &str,
    candidate_count: usize,
    latency_ms: i64,
    error: &str,
) {
    log_llm_call(
        conn,
        LlmCallLog {
            request_id,
            model,
            status,
            latency_ms: Some(latency_ms),
            candidate_count,
            result_count: 0,
            error_code: Some(error),
        },
    );
}
