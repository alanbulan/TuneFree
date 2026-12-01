use serde::Deserialize;

use super::evidence::PortraitEvidence;
use crate::recommendation::{
    llm,
    model::{ListeningPortrait, ListeningPortraitDimension},
};

#[derive(Deserialize)]
struct Response {
    personality: String,
    tagline: String,
    summary: String,
    tags: Vec<String>,
    dimensions: Vec<ListeningPortraitDimension>,
}

pub fn parse_portrait(
    content: &str,
    evidence: &PortraitEvidence,
    model: &str,
    now: i64,
) -> Result<ListeningPortrait, String> {
    let invalid = || "AI 返回的听歌画像不完整，请重新生成".to_string();
    let mut result = llm::extract_json::<Response>(content).ok_or_else(invalid)?;
    if !valid_text(&result.personality, 4, 12)
        || !result.personality.ends_with('型')
        || !valid_text(&result.tagline, 4, 28)
        || !valid_text(&result.summary, 20, 140)
        || result.tags.len() != 3
        || result.tags.iter().any(|tag| !valid_text(tag, 2, 6))
        || result.dimensions.len() != 5
    {
        return Err(invalid());
    }
    let keys = ["melody", "rhythm", "emotion", "variety", "discovery"];
    for key in keys {
        let dimensions: Vec<_> = result
            .dimensions
            .iter()
            .filter(|item| item.key == key)
            .collect();
        if dimensions.len() != 1 {
            return Err(invalid());
        }
        let dimension = dimensions[0];
        if dimension.score > 100
            || !valid_text(&dimension.reason, 8, 100)
            || !(1..=3).contains(&dimension.evidence_songs.len())
            || dimension
                .evidence_songs
                .iter()
                .any(|name| !evidence.tracks.iter().any(|song| song.name == *name))
        {
            return Err(invalid());
        }
    }
    result
        .dimensions
        .sort_by_key(|item| keys.iter().position(|key| *key == item.key).unwrap_or(5));
    Ok(ListeningPortrait {
        personality: result.personality,
        tagline: result.tagline,
        summary: result.summary,
        tags: result.tags,
        dimensions: result.dimensions,
        generated_at: now,
        model: model.to_string(),
        basis: evidence.basis.clone(),
    })
}

fn valid_text(text: &str, min: usize, max: usize) -> bool {
    let length = text.trim().chars().count();
    (min..=max).contains(&length) && !text.chars().any(char::is_control)
}
