use super::jobs::new_request_id;
use super::*;

impl RecommendationService {
    pub fn similar_songs(
        &self,
        song: RecSong,
        limit: Option<usize>,
    ) -> CommandResult<Vec<RecommendationItem>> {
        let query = RecommendationQuery {
            limit,
            seed: Some(song),
            context: Some("similar".to_string()),
        };
        self.local_recommendations(&query, "local")
    }

    pub(super) fn local_recommendations(
        &self,
        query: &RecommendationQuery,
        recommendation_source: &str,
    ) -> CommandResult<Vec<RecommendationItem>> {
        let handle = self.conn_handle()?;
        let request_id = new_request_id();
        let (candidates, profile_tokens) = {
            let conn = handle.lock();
            let profile_tokens = profile::top_profile_tokens(&conn, 30)
                .map_err(|error| CommandError::from_sqlite("读取本地推荐画像失败", error))?;
            let candidates =
                recall::collect_candidates(&conn, query.seed.as_ref(), &profile_tokens, 500)
                    .map_err(|error| CommandError::from_sqlite("召回推荐候选失败", error))?;
            (candidates, profile_tokens)
        };
        let candidates = rank::rank_candidates(candidates, query.seed.as_ref(), &profile_tokens);
        let limit = query.limit.unwrap_or(30).clamp(1, 50);
        let candidates = rerank::mmr(candidates, limit);
        Ok(rerank::to_items(
            candidates,
            &request_id,
            recommendation_source,
        ))
    }
}

pub(super) fn merge_discovery_candidates(
    mut local_items: Vec<RecommendationItem>,
    discovered: Vec<discovery::DiscoveredSong>,
    request_id: &str,
    llm_candidate_window: usize,
    exclusions: &exclusions::RecommendationExclusions,
) -> Vec<RecommendationItem> {
    local_items.retain(|item| exclusions.allows_item(item));
    let discovery_items = discovered
        .into_iter()
        .filter(|item| exclusions.allows_song(&catalog::track_key(&item.song), &item.song))
        .map(|item| discovery_item(item, request_id))
        .collect::<Vec<_>>();
    let candidate_window = llm_candidate_window.clamp(1, MERGED_CANDIDATE_LIMIT);
    let discovery_target = discovery_window_target(candidate_window, discovery_items.len());
    let local_anchor = local_anchor_limit(candidate_window, discovery_target);
    let mut merger = CandidateMerger::default();
    let mut local = local_items.into_iter();
    let mut discovery = discovery_items.into_iter();
    merger.extend(local.by_ref().take(local_anchor));
    merger.extend(discovery.by_ref().take(discovery_target));
    merger.extend(
        local
            .by_ref()
            .take(LOCAL_HEAD_CANDIDATE_LIMIT.saturating_sub(local_anchor)),
    );
    merger.extend(discovery);
    merger.extend(local);
    merger.items
}

fn discovery_item(item: discovery::DiscoveredSong, request_id: &str) -> RecommendationItem {
    RecommendationItem {
        song: item.song,
        score: 0.45,
        reasons: vec![
            discovery::discovery_reason(&item.reason),
            "平台搜索验证".to_string(),
        ],
        recommendation_source: "discovery".to_string(),
        request_id: request_id.to_string(),
    }
}

fn discovery_window_target(candidate_window: usize, discovery_count: usize) -> usize {
    if discovery_count == 0 {
        0
    } else {
        (candidate_window / 2).max(1).min(discovery_count)
    }
}

fn local_anchor_limit(candidate_window: usize, discovery_target: usize) -> usize {
    if discovery_target == 0 {
        LOCAL_HEAD_CANDIDATE_LIMIT.min(candidate_window)
    } else {
        candidate_window
            .saturating_sub(discovery_target)
            .min(LOCAL_HEAD_CANDIDATE_LIMIT)
    }
}

#[derive(Default)]
struct CandidateMerger {
    items: Vec<RecommendationItem>,
    track_keys: HashSet<String>,
    identities: HashSet<(String, String)>,
}

impl CandidateMerger {
    fn extend(&mut self, items: impl IntoIterator<Item = RecommendationItem>) {
        for item in items {
            if self.items.len() >= MERGED_CANDIDATE_LIMIT {
                break;
            }
            let track_key = catalog::track_key(&item.song);
            let identity = catalog::song_identity(&item.song);
            if self.track_keys.insert(track_key) && self.identities.insert(identity) {
                self.items.push(item);
            }
        }
    }
}
