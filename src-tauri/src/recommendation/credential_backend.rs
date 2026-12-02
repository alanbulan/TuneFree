use super::{CredentialId, CredentialStore};

#[cfg(all(windows, not(test)))]
const SERVICE: &str = "com.alanbulan.tunefree";
#[cfg(all(windows, not(test)))]
const ACCOUNT: &str = "llm-api-key-v1";
#[cfg(all(windows, not(test)))]
const LEGACY_SERVICE: &str = "TuneFree";
#[cfg(all(windows, not(test)))]
const LEGACY_ACCOUNT: &str = "openai-compatible-api-key";

pub(crate) struct SystemCredentialStore;

#[cfg(all(windows, not(test)))]
impl SystemCredentialStore {
    fn entry(id: CredentialId) -> Result<keyring::Entry, String> {
        let (service, account) = match id {
            CredentialId::Current => (SERVICE, ACCOUNT),
            CredentialId::Legacy => (LEGACY_SERVICE, LEGACY_ACCOUNT),
        };
        keyring::Entry::new(service, account).map_err(|error| format!("打开系统凭据失败: {error}"))
    }
}

#[cfg(all(windows, not(test)))]
impl CredentialStore for SystemCredentialStore {
    fn is_available(&self) -> bool {
        // 原生验收使用隔离数据库；凭据也必须隔离，不能读取、迁移或删除正式密钥。
        !crate::app::is_smoke_test()
    }

    fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
        match Self::entry(id)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("读取系统凭据失败: {error}")),
        }
    }

    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
        Self::entry(id)?
            .set_password(secret)
            .map_err(|error| format!("保存系统凭据失败: {error}"))
    }

    fn delete(&self, id: CredentialId) -> Result<(), String> {
        match Self::entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!("删除系统凭据失败: {error}")),
        }
    }
}

#[cfg(all(target_os = "macos", test))]
const _: fn(crate::credentials::CredentialKey) -> Result<bool, String> =
    crate::credentials::contains;

#[cfg(all(target_os = "macos", not(test)))]
fn key(id: CredentialId) -> crate::credentials::CredentialKey {
    use crate::credentials::CredentialKey;
    match id {
        CredentialId::Current => CredentialKey::Llm,
        CredentialId::Legacy => CredentialKey::LegacyLlm,
    }
}

#[cfg(all(target_os = "macos", not(test)))]
impl CredentialStore for SystemCredentialStore {
    fn is_available(&self) -> bool {
        !crate::app::is_smoke_test()
    }

    fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
        crate::credentials::load(key(id))
    }

    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
        crate::credentials::save(key(id), secret)
    }

    fn delete(&self, id: CredentialId) -> Result<(), String> {
        crate::credentials::delete(key(id))
    }

    fn contains(&self, id: CredentialId) -> Result<bool, String> {
        crate::credentials::contains(key(id))
    }
}

#[cfg(all(not(any(windows, target_os = "macos")), not(test)))]
impl CredentialStore for SystemCredentialStore {
    fn is_available(&self) -> bool {
        false
    }

    fn get(&self, _id: CredentialId) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _id: CredentialId, _secret: &str) -> Result<(), String> {
        Err("当前平台尚未配置系统凭据存储，无法保存模型 API Key".to_string())
    }

    fn delete(&self, _id: CredentialId) -> Result<(), String> {
        Err("当前平台尚未配置系统凭据存储，无法删除模型 API Key".to_string())
    }
}

#[cfg(test)]
pub(super) mod test_store {
    use std::collections::HashMap;
    use std::sync::OnceLock;

    use parking_lot::Mutex;

    use super::{CredentialId, CredentialStore, SystemCredentialStore};

    #[derive(Default)]
    pub(crate) struct InMemoryStoreState {
        pub(crate) values: HashMap<CredentialId, String>,
        pub(crate) fail_get: Option<String>,
        pub(crate) fail_set: Option<String>,
        pub(crate) fail_delete: Option<String>,
    }

    pub(crate) fn state() -> &'static Mutex<InMemoryStoreState> {
        static STORE: OnceLock<Mutex<InMemoryStoreState>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(InMemoryStoreState::default()))
    }

    impl CredentialStore for SystemCredentialStore {
        fn is_available(&self) -> bool {
            !crate::app::is_smoke_test()
        }

        fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
            let guard = state().lock();
            if let Some(error) = &guard.fail_get {
                return Err(error.clone());
            }
            Ok(guard.values.get(&id).cloned())
        }

        fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
            let mut guard = state().lock();
            if let Some(error) = &guard.fail_set {
                return Err(error.clone());
            }
            guard.values.insert(id, secret.to_string());
            Ok(())
        }

        fn delete(&self, id: CredentialId) -> Result<(), String> {
            let mut guard = state().lock();
            if let Some(error) = &guard.fail_delete {
                return Err(error.clone());
            }
            guard.values.remove(&id);
            Ok(())
        }
    }
}
