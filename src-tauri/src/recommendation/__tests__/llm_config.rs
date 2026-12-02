use super::*;
use crate::app::error::ErrorCode;
use crate::recommendation::{
    credential_store::{test_fixture::Credentials, CredentialId, CredentialStoreError},
    db, migration,
};
use crate::test_support::{config_input, TempDir};

#[tokio::test]
async fn configuration_clamps_values_and_round_trips_isolated_system_credentials() {
    let _credentials = Credentials::new().await;
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let mut input = config_input(" https://example.test/v1/ ");
    input.model = " test-model ".into();
    input.timeout_ms = Some(1_000_000);
    input.max_candidates = Some(0);
    input.max_results = Some(100);
    input.cache_ttl_seconds = Some(0);
    input.upload_recent_events = Some(true);
    save_config(&conn, input).unwrap();
    let view = view_config(&conn, 4096, Some("旧请求失败".into())).unwrap();
    assert!(
        view.enabled
            && view.local_recommendation_enabled
            && view.has_api_key
            && view.upload_recent_events
    );
    assert_eq!(view.timeout_ms, MAX_LLM_TIMEOUT_MS);
    assert_eq!(view.max_candidates, 1);
    assert_eq!(view.max_results, 50);
    assert_eq!(view.cache_ttl_seconds, 60);
    assert_eq!(view.database_size_bytes, 4096);
    assert_eq!(view.last_error.as_deref(), Some("旧请求失败"));
    assert_eq!(view.model, "test-model");
    assert!(view.base_url.starts_with("https://example.test"));
    assert_eq!(get_api_key(&conn).unwrap(), "test-only-key");
    let mut replace = config_input("https://example.test/v1");
    replace.api_key = Some("  replacement-key  ".into());
    save_config(&conn, replace.clone()).unwrap();
    replace.api_key = Some("  ".into());
    save_config(&conn, replace).unwrap();
    assert_eq!(get_api_key(&conn).unwrap(), "replacement-key");
    let plaintext: String = conn
        .query_row("SELECT api_key FROM llm_config WHERE id = 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(plaintext.is_empty());
    let mut clear = config_input("");
    clear.clear_api_key = Some(true);
    clear.enabled = false;
    clear.local_recommendation_enabled = Some(false);
    save_config(&conn, clear).unwrap();
    assert!(!load_recommendation_enabled(&conn).unwrap());
    assert_eq!(get_api_key(&conn).unwrap(), "");
    assert!(!view_config(&conn, 0, None).unwrap().has_api_key);
    let mut blank = config_input("");
    blank.api_key = Some("  ".into());
    blank.local_recommendation_enabled = None;
    save_config(&conn, blank).unwrap();
    assert_eq!(get_api_key(&conn).unwrap(), "");
}

#[tokio::test]
async fn configuration_errors_are_typed_and_missing_cache_does_not_hide_settings() {
    let _credentials = Credentials::new().await;
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    let error = save_config(&conn, config_input("file:///secret")).unwrap_err();
    assert_eq!(error.code, ErrorCode::LlmConfigInvalid);
    conn.execute_batch("DROP TABLE llm_recommendation_cache")
        .unwrap();
    assert_eq!(view_config(&conn, 0, None).unwrap().llm_cache_entries, 0);
    conn.execute_batch("DROP TABLE recommendation_settings")
        .unwrap();
    assert!(view_config(&conn, 0, None)
        .unwrap_err()
        .contains("推荐开关"));
    assert_eq!(
        save_config(&conn, config_input("")).unwrap_err().code,
        ErrorCode::Database
    );
    conn.execute_batch("DROP TABLE llm_config").unwrap();
    assert!(view_config(&conn, 0, None)
        .unwrap_err()
        .contains("模型配置"));
    assert_eq!(
        save_config(&conn, config_input("")).unwrap_err().code,
        ErrorCode::Database
    );
    assert_eq!(
        credential_error(CredentialStoreError::Unavailable("未安装".into())).code,
        ErrorCode::CredentialUnavailable
    );
    assert_eq!(
        credential_error(CredentialStoreError::Failure("被拒绝".into())).code,
        ErrorCode::Internal
    );
}

#[tokio::test]
async fn failing_credential_store_rolls_back_config_without_leaving_half_saved_state() {
    let credentials = Credentials::new().await;
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();

    let initial = config_input("https://service-a.example/v1");
    save_config(&conn, initial).unwrap();

    credentials.set_fail_set(Some("钥匙串写入被拒绝"));
    let mut updated = config_input("https://service-b.example/v1");
    updated.model = "new-model".into();
    updated.api_key = Some("new-secret".into());
    updated.local_recommendation_enabled = Some(false);
    let error = save_config(&conn, updated).unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);

    credentials.set_fail_set(None);
    let loaded = load_config(&conn).unwrap();
    assert_eq!(loaded.base_url, "https://service-a.example/v1");
    assert_eq!(loaded.model, "test-model");
    assert!(load_recommendation_enabled(&conn).unwrap());
    assert_eq!(get_api_key(&conn).unwrap(), "test-only-key");

    credentials.set_fail_delete(Some("钥匙串删除失败"));
    let mut clear = config_input("https://service-b.example/v1");
    clear.clear_api_key = Some(true);
    clear.model = "cleared-model".into();
    assert!(save_config(&conn, clear).is_err());

    credentials.set_fail_delete(None);
    let after_failed_delete = load_config(&conn).unwrap();
    assert_eq!(after_failed_delete.base_url, "https://service-a.example/v1");
    assert_eq!(after_failed_delete.model, "test-model");
    assert_eq!(get_api_key(&conn).unwrap(), "test-only-key");
}

#[tokio::test]
async fn saved_api_key_is_bound_to_its_origin_across_provider_and_save_calls() {
    let _credentials = Credentials::new().await;
    let conn = Mutex::new(Connection::open_in_memory().unwrap());
    migration::run_migrations(&conn.lock()).unwrap();

    save_config(&conn.lock(), config_input("https://service-a.example/v1")).unwrap();

    // 1) 同 origin 不同路径允许复用已保存密钥
    let mut same_origin = config_input("https://service-a.example/v2/chat");
    same_origin.api_key = None;
    let (cfg, key) = resolve_provider_config_unlocked(&conn, Some(same_origin.clone())).unwrap();
    assert_eq!(cfg.base_url, "https://service-a.example/v2/chat");
    assert_eq!(key, "test-only-key");
    save_config(&conn.lock(), same_origin).unwrap();

    // 2) 更换 host 或端口且未提供新密钥时必须拒绝（InvalidArgument），禁止泄露旧密钥
    for foreign in [
        "https://service-b.example/v1",
        "https://service-a.example:8443/v1",
        "http://127.0.0.1:11434/v1",
    ] {
        let mut changed = config_input(foreign);
        changed.api_key = None;
        let error = resolve_provider_config_unlocked(&conn, Some(changed.clone())).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument);
        assert!(error.message.contains("API Key"));

        let save_err = save_config(&conn.lock(), changed).unwrap_err();
        assert_eq!(save_err.code, ErrorCode::InvalidArgument);
        assert!(save_err.message.contains("API Key"));
    }

    // 3) 更换地址同时提供新密钥时允许使用并更新绑定 origin
    let mut with_new_key = config_input("https://service-b.example/v1");
    with_new_key.api_key = Some("service-b-key".into());
    let (_, key) = resolve_provider_config_unlocked(&conn, Some(with_new_key.clone())).unwrap();
    assert_eq!(key, "service-b-key");
    save_config(&conn.lock(), with_new_key).unwrap();

    let mut reuse_b = config_input("https://service-b.example/v2");
    reuse_b.api_key = None;
    let (_, key) = resolve_provider_config_unlocked(&conn, Some(reuse_b)).unwrap();
    assert_eq!(key, "service-b-key");
}

#[tokio::test]
async fn legacy_config_without_stored_origin_is_bound_to_its_current_base_url() {
    let _credentials = Credentials::new().await;
    let conn = Mutex::new(Connection::open_in_memory().unwrap());
    migration::run_migrations(&conn.lock()).unwrap();
    save_config(&conn.lock(), config_input("https://legacy.example/v1")).unwrap();
    // 模拟未写入 api_key_origin 的老库记录
    conn.lock()
        .execute("UPDATE llm_config SET api_key_origin = '' WHERE id = 1", [])
        .unwrap();

    let mut same = config_input("https://legacy.example/v2");
    same.api_key = None;
    assert_eq!(
        resolve_provider_config_unlocked(&conn, Some(same))
            .unwrap()
            .1,
        "test-only-key"
    );

    let mut different = config_input("https://attacker.example/v1");
    different.api_key = None;
    assert_eq!(
        resolve_provider_config_unlocked(&conn, Some(different))
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
}

#[tokio::test]
async fn failed_commit_after_keychain_write_compensates_previous_secret() {
    let _credentials = Credentials::new().await;
    let conn = Connection::open_in_memory().unwrap();
    migration::run_migrations(&conn).unwrap();
    save_config(&conn, config_input("https://service-a.example/v1")).unwrap();
    assert_eq!(get_api_key(&conn).unwrap(), "test-only-key");

    conn.execute_batch(
        "CREATE TABLE config_commit_parent (id INTEGER PRIMARY KEY);
         CREATE TABLE config_commit_child (
           parent_id INTEGER REFERENCES config_commit_parent(id) DEFERRABLE INITIALLY DEFERRED
         );
         CREATE TRIGGER fail_config_commit AFTER UPDATE ON llm_config
         BEGIN INSERT INTO config_commit_child VALUES (1); END;",
    )
    .unwrap();

    let mut replacement = config_input("https://service-b.example/v1");
    replacement.api_key = Some("replacement-secret".into());
    let error = save_config(&conn, replacement).unwrap_err();
    assert_eq!(error.code, ErrorCode::Database);
    assert_eq!(
        load_config(&conn).unwrap().base_url,
        "https://service-a.example/v1"
    );
    assert_eq!(
        get_api_key(&conn).unwrap(),
        "test-only-key",
        "事务提交失败后必须回滚补偿旧密钥"
    );
}

struct HookedStore {
    secret: Mutex<Option<String>>,
    on_set: Mutex<Option<Box<dyn Fn() + Send>>>,
}

impl CredentialStore for HookedStore {
    fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
        Ok(match id {
            CredentialId::Current => self.secret.lock().clone(),
            CredentialId::Legacy => None,
        })
    }

    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
        if id == CredentialId::Current {
            *self.secret.lock() = Some(secret.to_string());
            if let Some(hook) = self.on_set.lock().take() {
                hook();
            }
        }
        Ok(())
    }

    fn delete(&self, id: CredentialId) -> Result<(), String> {
        if id == CredentialId::Current {
            *self.secret.lock() = None;
        }
        Ok(())
    }
}

#[test]
fn concurrent_service_switch_never_leaks_new_key_or_holds_db_write_lock() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    };

    let dir = TempDir::new();
    let database = db::open_database_at(dir.0.join("llm-lock.sqlite")).unwrap();
    let db_path = database.path.clone();
    let conn = Arc::new(Mutex::new(database.conn));
    let store = Arc::new(HookedStore {
        secret: Mutex::new(None),
        on_set: Mutex::new(None),
    });

    let mut initial = config_input("https://service-a.example/v1");
    initial.api_key = Some("secret-a".into());
    save_config_unlocked_with_store(&conn, store.as_ref(), initial, |_| Ok(())).unwrap();

    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let db_writable_during_keychain = Arc::new(AtomicBool::new(false));
    let conn_check = Arc::clone(&conn);
    let writable_flag = Arc::clone(&db_writable_during_keychain);
    *store.on_set.lock() = Some(Box::new(move || {
        let mutex_free = conn_check.try_lock().is_some();
        let second_conn = db::open_maintenance_connection(&db_path).unwrap();
        let write_ok = second_conn
            .execute(
                "INSERT INTO play_events(event_type, session_id, weight, created_at) VALUES ('play_start', 'playback:s', 1.0, 1)",
                [],
            )
            .is_ok();
        writable_flag.store(mutex_free && write_ok, Ordering::SeqCst);
        let _ = entered_tx.send(());
        let _ = release_rx.recv();
    }));

    let conn_writer = Arc::clone(&conn);
    let store_writer = Arc::clone(&store);
    let writer = std::thread::spawn(move || {
        let mut switch = config_input("https://service-b.example/v1");
        switch.api_key = Some("secret-b".into());
        save_config_unlocked_with_store(&conn_writer, store_writer.as_ref(), switch, |_| Ok(()))
            .unwrap();
    });

    entered_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap();
    assert!(
        db_writable_during_keychain.load(Ordering::SeqCst),
        "钥匙串 I/O 期间不得持有数据库连接锁或 SQLite 写锁"
    );

    let conn_reader = Arc::clone(&conn);
    let store_reader = Arc::clone(&store);
    let (reader_tx, reader_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut draft_a = config_input("https://service-a.example/v1");
        draft_a.api_key = None;
        let _ = reader_tx.send(resolve_provider_config_unlocked_with_store(
            &conn_reader,
            store_reader.as_ref(),
            Some(draft_a),
        ));
    });

    assert!(reader_rx
        .recv_timeout(std::time::Duration::from_millis(60))
        .is_err());
    release_tx.send(()).unwrap();
    writer.join().unwrap();
    let err = reader_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .unwrap()
        .expect_err("旧服务 A 绝不能拿到已切换至服务 B 的新密钥");
    reader.join().unwrap();

    assert_eq!(err.code, ErrorCode::InvalidArgument);
    assert_eq!(err.message, ORIGIN_MISMATCH_MESSAGE);
}

struct FailRestoreStore {
    secret: Mutex<Option<String>>,
    fail_second_set: Mutex<bool>,
}

impl CredentialStore for FailRestoreStore {
    fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
        Ok(match id {
            CredentialId::Current => self.secret.lock().clone(),
            CredentialId::Legacy => None,
        })
    }

    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
        if id == CredentialId::Current {
            let mut fail = self.fail_second_set.lock();
            if *fail && secret == "secret-a" {
                return Err("钥匙串回滚失败".into());
            }
            *self.secret.lock() = Some(secret.to_string());
            if secret == "secret-b" {
                *fail = true;
            }
        }
        Ok(())
    }

    fn delete(&self, id: CredentialId) -> Result<(), String> {
        if id == CredentialId::Current {
            *self.secret.lock() = None;
        }
        Ok(())
    }
}

#[test]
fn interrupted_service_switch_leaves_pending_origin_so_new_key_never_reaches_old_service() {
    let conn = Mutex::new(Connection::open_in_memory().unwrap());
    migration::run_migrations(&conn.lock()).unwrap();
    let store = FailRestoreStore {
        secret: Mutex::new(None),
        fail_second_set: Mutex::new(false),
    };

    let mut initial = config_input("https://service-a.example/v1");
    initial.api_key = Some("secret-a".into());
    save_config_unlocked_with_store(&conn, &store, initial, |_| Ok(())).unwrap();

    // 模拟 Phase 1（写 __pending__）与 Phase 2（钥匙串写入 secret-b）已成功，
    // 但在 Phase 3 提交新 base_url 时失败且钥匙串回滚也失败（等价于中途崩溃）。
    conn.lock()
        .execute_batch(
            "CREATE TABLE switch_parent (id INTEGER PRIMARY KEY);
             CREATE TABLE switch_child (
               parent_id INTEGER REFERENCES switch_parent(id) DEFERRABLE INITIALLY DEFERRED
             );
             CREATE TRIGGER fail_base_url_commit AFTER UPDATE OF base_url ON llm_config
             BEGIN INSERT INTO switch_child VALUES (1); END;",
        )
        .unwrap();

    let mut switch = config_input("https://service-b.example/v1");
    switch.api_key = Some("secret-b".into());
    let err = save_config_unlocked_with_store(&conn, &store, switch, |_| Ok(())).unwrap_err();
    assert_eq!(err.code, ErrorCode::Database);

    // 钥匙串已是 secret-b，DB 仍是 service-a，但 api_key_origin 保持待定哨兵：
    // 读取已保存的 service-a 配置绝不能拿到 secret-b。
    assert_eq!(
        store.get(CredentialId::Current).unwrap().as_deref(),
        Some("secret-b")
    );
    assert_eq!(
        load_config(&conn.lock()).unwrap().base_url,
        "https://service-a.example/v1"
    );
    let leak_err = resolve_provider_config_unlocked_with_store(&conn, &store, None).unwrap_err();
    assert_eq!(leak_err.code, ErrorCode::InvalidArgument);
    assert_eq!(leak_err.message, ORIGIN_MISMATCH_MESSAGE);

    // 用户重新保存并输入新密钥后可正常恢复绑定。
    conn.lock()
        .execute_batch("DROP TRIGGER fail_base_url_commit;")
        .unwrap();
    let mut recover = config_input("https://service-b.example/v1");
    recover.api_key = Some("secret-b-fresh".into());
    save_config_unlocked_with_store(&conn, &store, recover, |_| Ok(())).unwrap();
    let (cfg, key) = resolve_provider_config_unlocked_with_store(&conn, &store, None).unwrap();
    assert_eq!(cfg.base_url, "https://service-b.example/v1");
    assert_eq!(key, "secret-b-fresh");
}

struct FailVerifyAndRestoreStore {
    secret: Mutex<Option<String>>,
    fail_verify_and_restore: Mutex<bool>,
}

impl CredentialStore for FailVerifyAndRestoreStore {
    fn get(&self, id: CredentialId) -> Result<Option<String>, String> {
        Ok(match id {
            CredentialId::Current => self.secret.lock().clone(),
            CredentialId::Legacy => None,
        })
    }

    fn set(&self, id: CredentialId, secret: &str) -> Result<(), String> {
        if id == CredentialId::Current {
            let mut armed = self.fail_verify_and_restore.lock();
            if *armed && secret == "secret-a" {
                return Err("恢复旧密钥失败".into());
            }
            *self.secret.lock() = Some(secret.to_string());
            if secret == "secret-b" {
                *armed = true;
            }
        }
        Ok(())
    }

    fn delete(&self, id: CredentialId) -> Result<(), String> {
        if id == CredentialId::Legacy && *self.fail_verify_and_restore.lock() {
            return Err("清理旧凭据槽位失败".into());
        }
        if id == CredentialId::Current {
            *self.secret.lock() = None;
        }
        Ok(())
    }
}

#[test]
fn staging_and_restore_double_failure_keeps_pending_origin_on_sync_and_unlocked_paths() {
    for unlocked in [false, true] {
        let conn = Mutex::new(Connection::open_in_memory().unwrap());
        migration::run_migrations(&conn.lock()).unwrap();
        let store = FailVerifyAndRestoreStore {
            secret: Mutex::new(None),
            fail_verify_and_restore: Mutex::new(false),
        };

        let mut initial = config_input("https://service-a.example/v1");
        initial.api_key = Some("secret-a".into());
        save_config_unlocked_with_store(&conn, &store, initial, |_| Ok(())).unwrap();

        let mut switch = config_input("https://service-b.example/v1");
        switch.api_key = Some("secret-b".into());
        let err = if unlocked {
            save_config_unlocked_with_store(&conn, &store, switch, |_| Ok(())).unwrap_err()
        } else {
            save_config_with_store(&conn.lock(), &store, switch).unwrap_err()
        };
        assert_eq!(err.code, ErrorCode::Internal);

        // 新密钥已写入钥匙串且恢复旧值失败：DB 必须保留待定哨兵，绝不能恢复成 service-a。
        assert_eq!(
            store.get(CredentialId::Current).unwrap().as_deref(),
            Some("secret-b")
        );
        let leak_err =
            resolve_provider_config_unlocked_with_store(&conn, &store, None).unwrap_err();
        assert_eq!(leak_err.code, ErrorCode::InvalidArgument);
        assert_eq!(leak_err.message, ORIGIN_MISMATCH_MESSAGE);
    }
}
