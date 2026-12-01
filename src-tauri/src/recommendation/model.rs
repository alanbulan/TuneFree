use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPortraitBasis {
    pub track_count: usize,
    pub library_track_count: usize,
    pub artist_count: usize,
    pub recent_play_count: Option<usize>,
    pub recent_track_count: Option<usize>,
    pub includes_recent_plays: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPortraitDimension {
    pub key: String,
    pub score: u8,
    pub reason: String,
    pub evidence_songs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPortrait {
    pub personality: String,
    pub tagline: String,
    pub summary: String,
    pub tags: Vec<String>,
    pub dimensions: Vec<ListeningPortraitDimension>,
    pub generated_at: i64,
    pub model: String,
    pub basis: ListeningPortraitBasis,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPortraitState {
    pub status: String,
    pub sample_tracks: usize,
    pub includes_recent_plays: bool,
    pub portrait: Option<ListeningPortrait>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecSong {
    pub id: serde_json::Value,
    pub source: String,
    pub name: String,
    pub artist: String,
    pub album: String,
    #[serde(default)]
    pub pic: Option<String>,
    #[serde(default)]
    pub pic_id: Option<String>,
    #[serde(default)]
    pub url_id: Option<String>,
    #[serde(default)]
    pub lyric_id: Option<String>,
    #[serde(default)]
    pub types: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationItem {
    pub song: RecSong,
    pub score: f64,
    pub reasons: Vec<String>,
    pub recommendation_source: String,
    pub request_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationQuery {
    pub limit: Option<usize>,
    pub seed: Option<RecSong>,
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecommendationJobStatus {
    Idle,
    Waiting,
    Running,
    Done,
    Error,
    Cancelled,
    Disabled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecommendationJobStage {
    Waiting,
    LocalRecall,
    DiscoveryPlan,
    PlatformSearch,
    CloudRerank,
    LocalOnly,
    Cached,
    Done,
    Error,
    Cancelled,
    Disabled,
    Cleared,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationJob {
    pub job_id: String,
    pub status: RecommendationJobStatus,
    pub stage: RecommendationJobStage,
    pub detail: String,
    pub items: Vec<RecommendationItem>,
    pub error: Option<String>,
    pub updated_at: i64,
    pub deadline_at: Option<i64>,
    pub local_count: usize,
    pub local_updated_at: i64,
    pub cloud_enabled: bool,
    pub result_updated_at: i64,
    pub next_refresh_at: Option<i64>,
}

#[cfg(test)]
mod job_contract_tests {
    use super::*;

    #[test]
    fn job_serializes_camel_case_fields_and_millisecond_deadline() {
        let job = RecommendationJob {
            job_id: "job-1".to_string(),
            status: RecommendationJobStatus::Running,
            stage: RecommendationJobStage::CloudRerank,
            detail: "running".to_string(),
            items: Vec::new(),
            error: None,
            updated_at: 1_700_000_000_000,
            deadline_at: Some(1_700_000_265_000),
            local_count: 0,
            local_updated_at: 1_700_000_000_000,
            cloud_enabled: true,
            result_updated_at: 0,
            next_refresh_at: None,
        };
        assert_eq!(
            serde_json::to_value(job).unwrap(),
            serde_json::json!({
                "jobId": "job-1", "status": "running", "stage": "cloud_rerank", "detail": "running",
                "items": [], "error": null, "updatedAt": 1_700_000_000_000_i64, "deadlineAt": 1_700_000_265_000_i64,
                "localCount": 0, "localUpdatedAt": 1_700_000_000_000_i64, "cloudEnabled": true,
                "resultUpdatedAt": 0, "nextRefreshAt": null
            })
        );
    }
}

/// Payload for the `recommendation-job-update` event. Never carries items:
/// the renderer re-fetches the full job once it sees `status == "done"`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationJobUpdatePayload {
    pub job_id: String,
    pub status: RecommendationJobStatus,
    pub stage: RecommendationJobStage,
    pub detail: Option<String>,
    pub updated_at: i64,
    pub next_refresh_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationEvent {
    pub event_type: String,
    pub song: Option<RecSong>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub position_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
    pub quality: Option<String>,
    pub context: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSnapshot {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub songs: Vec<RecSong>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySnapshot {
    #[serde(default)]
    pub favorites: Vec<RecSong>,
    #[serde(default)]
    pub playlists: Vec<PlaylistSnapshot>,
    #[serde(default)]
    pub queue: Vec<RecSong>,
    #[serde(default)]
    pub current_song: Option<RecSong>,
    #[serde(default)]
    pub delta: Option<LibraryDelta>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMembershipChange {
    pub container_type: String,
    pub container_id: String,
    pub track_key: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDelta {
    #[serde(default)]
    pub upsert_songs: Vec<RecSong>,
    #[serde(default)]
    pub added_memberships: Vec<LibraryMembershipChange>,
    #[serde(default)]
    pub removed_memberships: Vec<LibraryMembershipChange>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationFeedback {
    pub request_id: String,
    pub song: RecSong,
    pub action: String,
    pub recommendation_source: String,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentEventSummary {
    pub event_type: String,
    pub song_name: String,
    pub artist: String,
    pub age_bucket: String,
}

#[derive(Debug, Clone)]
pub struct Candidate {
    pub track_key: String,
    pub song: RecSong,
    pub local_score: f64,
    pub itemcf_score: f64,
    pub profile_score: f64,
    pub artist_match: f64,
    pub source_preference: f64,
    pub recent_penalty: f64,
    pub dismiss_penalty: f64,
    pub quality_bonus: f64,
    pub freshness_bonus: f64,
    pub diversity_seed_score: f64,
    pub reasons: Vec<String>,
    pub last_seen_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileToken {
    pub key: String,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfigView {
    pub local_recommendation_enabled: bool,
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub timeout_ms: u64,
    pub max_candidates: usize,
    pub max_results: usize,
    pub cache_ttl_seconds: i64,
    pub upload_recent_events: bool,
    pub has_api_key: bool,
    pub database_size_bytes: u64,
    pub llm_cache_entries: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LlmConfig {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub timeout_ms: u64,
    pub max_candidates: usize,
    pub max_results: usize,
    pub cache_ttl_seconds: i64,
    pub upload_recent_events: bool,
}

pub const DEFAULT_LLM_TIMEOUT_MS: u64 = 60_000;
pub const MAX_LLM_TIMEOUT_MS: u64 = 180_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmConfigInput {
    pub local_recommendation_enabled: Option<bool>,
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub timeout_ms: Option<u64>,
    pub max_candidates: Option<usize>,
    pub max_results: Option<usize>,
    pub cache_ttl_seconds: Option<i64>,
    pub upload_recent_events: Option<bool>,
    pub api_key: Option<String>,
    pub clear_api_key: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmProviderTestResult {
    pub ok: bool,
    pub status: String,
    pub latency_ms: Option<u64>,
    pub supports_json_object: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationMaintenanceStats {
    pub database_size_bytes: u64,
    pub llm_cache_entries: usize,
}
