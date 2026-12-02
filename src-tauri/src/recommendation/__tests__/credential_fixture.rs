use super::*;

static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) struct Credentials {
    _lock: tokio::sync::MutexGuard<'static, ()>,
}

impl Credentials {
    pub(crate) async fn new() -> Self {
        let guard = Self {
            _lock: LOCK.lock().await,
        };
        guard.clear();
        guard
    }

    pub(crate) fn clear(&self) {
        let mut guard = test_store::state().lock();
        guard.values.clear();
        guard.fail_get = None;
        guard.fail_set = None;
        guard.fail_delete = None;
    }

    pub(crate) fn set_fail_get(&self, message: Option<&str>) {
        test_store::state().lock().fail_get = message.map(str::to_string);
    }

    pub(crate) fn set_fail_set(&self, message: Option<&str>) {
        test_store::state().lock().fail_set = message.map(str::to_string);
    }

    pub(crate) fn set_fail_delete(&self, message: Option<&str>) {
        test_store::state().lock().fail_delete = message.map(str::to_string);
    }
}

impl Drop for Credentials {
    fn drop(&mut self) {
        self.clear();
    }
}

#[tokio::test]
async fn malformed_system_secret_is_reported_without_preventing_settings_from_loading() {
    let credentials = Credentials::new().await;
    let conn = Connection::open_in_memory().unwrap();
    crate::recommendation::migration::run_migrations(&conn).unwrap();
    credentials.set_fail_get(Some("读取系统凭据失败: invalid utf-8"));
    assert!(SystemCredentialStore
        .get(CredentialId::Current)
        .unwrap_err()
        .contains("读取系统凭据失败"));
    let view = crate::recommendation::llm_config::view_config(&conn, 0, None).unwrap();
    assert!(!view.has_api_key);
    assert!(view.local_recommendation_enabled);
}
