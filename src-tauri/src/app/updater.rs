use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{Emitter, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::OnceCell;

use super::error::{CommandError, CommandResult, ErrorCode};

#[cfg(test)]
#[path = "__tests__/updater_http.rs"]
mod integration_tests;

#[derive(Clone, serde::Serialize)]
pub(crate) struct UpdateProgress {
    progress: u8,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AvailableUpdate {
    version: String,
    notes: Option<String>,
}

#[derive(Default)]
struct UpdateTask {
    manifest: OnceCell<CommandResult<(Instant, Option<Update>)>>,
    installation: OnceCell<CommandResult<()>>,
}

pub(crate) struct UpdateState {
    current: Mutex<Arc<UpdateTask>>,
    valid_for: Duration,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            current: Mutex::default(),
            valid_for: Duration::from_secs(60),
        }
    }
}

impl UpdateState {
    fn task(&self) -> Arc<UpdateTask> {
        let mut current = self.current.lock();
        if Arc::strong_count(&current) == 1 && current.expired(self.valid_for) {
            *current = Arc::default();
        }
        Arc::clone(&current)
    }
}

impl UpdateTask {
    fn expired(&self, valid_for: Duration) -> bool {
        if let Some(result) = self.installation.get() {
            return result.is_err();
        }
        match self.manifest.get() {
            Some(Ok((checked_at, _))) => checked_at.elapsed() >= valid_for,
            Some(Err(_)) => true,
            None => false,
        }
    }

    async fn check<R: Runtime>(
        &self,
        app_handle: &tauri::AppHandle<R>,
    ) -> CommandResult<Option<&Update>> {
        self.manifest
            .get_or_init(|| async {
                let update = app_handle
                    .updater()
                    .map_err(|error| update_error("初始化更新器失败", error))?
                    .check()
                    .await
                    .map_err(|error| update_error("检查更新失败", error))?;
                Ok((Instant::now(), update))
            })
            .await
            .as_ref()
            .map(|(_, update)| update.as_ref())
            .map_err(Clone::clone)
    }
}

fn update_error(message: &str, error: impl std::fmt::Display) -> CommandError {
    log::warn!("{}: {}", message, error);
    CommandError::new(ErrorCode::UpdateFailed, message)
}

async fn check_for_update_inner<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<Option<AvailableUpdate>> {
    if super::smoke::is_enabled() {
        return Ok(None);
    }
    let task = app_handle.state::<UpdateState>().task();
    Ok(task.check(app_handle).await?.map(|update| AvailableUpdate {
        version: update.version.clone(),
        notes: update.body.clone(),
    }))
}

#[tauri::command]
pub(crate) async fn check_for_update(
    app_handle: tauri::AppHandle,
) -> CommandResult<Option<AvailableUpdate>> {
    check_for_update_inner(&app_handle).await
}

fn calculate_update_progress(downloaded: u64, total: Option<u64>) -> u8 {
    total
        .filter(|total| *total > 0)
        .map(|total| ((downloaded.saturating_mul(100) / total).min(99)) as u8)
        .unwrap_or(0)
}

async fn download_and_install_update_inner<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    version: &str,
) -> CommandResult<()> {
    if super::smoke::is_enabled() {
        return Err(CommandError::cancelled("冒烟测试不执行自动更新"));
    }
    let task = app_handle.state::<UpdateState>().task();
    let update = task
        .check(app_handle)
        .await?
        .ok_or_else(|| CommandError::not_found("当前没有可安装的更新"))?;
    if update.version != version {
        return Err(CommandError::new(
            ErrorCode::UpdateFailed,
            "更新版本已变化，请重新检查",
        ));
    }
    task.installation
        .get_or_init(|| install(app_handle, update))
        .await
        .clone()
}

async fn install<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    update: &Update,
) -> CommandResult<()> {
    let mut downloaded = 0_u64;
    let mut reported = 0;
    let _ = app_handle.emit("update-progress", UpdateProgress { progress: 0 });

    let bytes = update
        .download(
            move |chunk_length, content_length| {
                downloaded = downloaded.saturating_add(chunk_length as u64);
                let progress = calculate_update_progress(downloaded, content_length);
                if progress > reported {
                    reported = progress;
                    let _ = app_handle.emit("update-progress", UpdateProgress { progress });
                }
            },
            || {},
        )
        .await
        .map_err(|error| update_error("下载或安装更新失败", error))?;

    let _ = app_handle.emit("update-progress", UpdateProgress { progress: 100 });
    let installed = update
        .install(bytes)
        .map_err(|error| update_error("下载或安装更新失败", error));
    // Windows 安装器由官方插件启动，并负责退出、安装后重启。
    #[cfg(windows)]
    {
        installed
    }
    #[cfg(not(windows))]
    {
        installed?;
        app_handle.restart()
    }
}

#[tauri::command]
pub(crate) async fn download_and_install_update(
    app_handle: tauri::AppHandle,
    version: String,
) -> CommandResult<()> {
    download_and_install_update_inner(&app_handle, &version).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_progress_is_bounded_until_signature_verification_finishes() {
        assert_eq!(calculate_update_progress(0, Some(100)), 0);
        assert_eq!(calculate_update_progress(50, Some(100)), 50);
        assert_eq!(calculate_update_progress(100, Some(100)), 99);
        assert_eq!(calculate_update_progress(200, Some(100)), 99);
        assert_eq!(calculate_update_progress(50, None), 0);
        assert_eq!(calculate_update_progress(50, Some(0)), 0);
    }
}
