use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(any(windows, target_os = "macos"))]
#[path = "https.rs"]
pub(crate) mod https;

pub(crate) fn config_input(base_url: &str) -> crate::recommendation::model::LlmConfigInput {
    crate::recommendation::model::LlmConfigInput {
        local_recommendation_enabled: Some(true),
        enabled: true,
        base_url: base_url.into(),
        model: "test-model".into(),
        timeout_ms: Some(1000),
        max_candidates: Some(8),
        max_results: Some(3),
        cache_ttl_seconds: Some(60),
        upload_recent_events: Some(false),
        api_key: Some("test-only-key".into()),
        clear_api_key: Some(false),
    }
}

pub(crate) struct TempDir(pub(crate) std::path::PathBuf);

impl TempDir {
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "tunefree-isolated-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        assert!(self.0.starts_with(std::env::temp_dir()));
        assert!(self
            .0
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("tunefree-isolated-"));
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
