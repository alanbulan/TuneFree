use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime};
use tauri::{Emitter, Runtime, State};
use tokio::io::AsyncWriteExt;

use crate::app::error::{CommandError, CommandResult};

use super::commands::run_downloads_blocking;
use super::meta::{save_download_metadata, DownloadMetadataInput};
use super::path::{
    checked_downloaded_size, download_failed, resolve_safe_download_dir, validate_download_size,
    validate_download_task_id, DOWNLOAD_IDLE_TIMEOUT, MAX_AUDIO_DOWNLOAD_BYTES,
};
use super::staging::{cleanup_stale_partials, StagedDownload};
use super::target_url::resolve_download_url;
use super::DownloadMetaStore;

const DOWNLOAD_PROGRESS_EVENT: &str = "download-progress";

/// Progress payload emitted during file downloads.
///
/// Contains the source URL and a 0–100 progress percentage.
/// Emitted via the `download-progress` event.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadProgress {
    task_id: String,
    url: String,
    progress: u8,
}

#[derive(Clone)]
pub(crate) struct DownloadClient(pub(crate) reqwest::Client);

#[derive(Debug, Default)]
pub(crate) struct DownloadCancellation {
    phase: AtomicU8,
    notify: tokio::sync::Notify,
}

impl DownloadCancellation {
    const ACTIVE: u8 = 0;
    const CANCELLED: u8 = 1;
    const COMMITTING: u8 = 2;

    fn cancel(&self) -> bool {
        if self
            .phase
            .compare_exchange(
                Self::ACTIVE,
                Self::CANCELLED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            self.notify.notify_one();
            return true;
        }
        self.is_cancelled()
    }

    fn begin_commit(&self) -> CommandResult<()> {
        self.phase
            .compare_exchange(
                Self::ACTIVE,
                Self::COMMITTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map(|_| ())
            .map_err(|_| CommandError::cancelled("下载已取消"))
    }

    fn is_cancelled(&self) -> bool {
        self.phase.load(Ordering::Acquire) == Self::CANCELLED
    }

    async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        self.notify.notified().await;
    }
}

fn ensure_download_not_cancelled(cancellation: &DownloadCancellation) -> CommandResult<()> {
    if cancellation.is_cancelled() {
        return Err(CommandError::cancelled("下载已取消"));
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct DownloadTaskRegistry {
    tasks: parking_lot::Mutex<HashMap<String, Arc<DownloadCancellation>>>,
    early_cancellations: parking_lot::Mutex<HashMap<String, Instant>>,
    swept: Arc<parking_lot::Mutex<HashSet<PathBuf>>>,
}

impl DownloadTaskRegistry {
    const EARLY_CANCEL_WINDOW: Duration = Duration::from_secs(60);

    fn register(&self, task_id: &str) -> CommandResult<Arc<DownloadCancellation>> {
        let mut tasks = self.tasks.lock();
        if self
            .early_cancellations
            .lock()
            .remove(task_id)
            .is_some_and(|sent| sent.elapsed() <= Self::EARLY_CANCEL_WINDOW)
        {
            return Err(CommandError::cancelled("下载已取消"));
        }
        if tasks.contains_key(task_id) {
            return Err(CommandError::busy("下载任务已存在"));
        }
        let cancellation = Arc::new(DownloadCancellation::default());
        tasks.insert(task_id.to_string(), cancellation.clone());
        Ok(cancellation)
    }

    fn cancel(&self, task_id: &str) -> bool {
        let tasks = self.tasks.lock();
        if let Some(cancellation) = tasks.get(task_id) {
            return cancellation.cancel();
        }
        let mut pending = self.early_cancellations.lock();
        pending.retain(|_, sent| sent.elapsed() <= Self::EARLY_CANCEL_WINDOW);
        if pending.len() < 256 {
            pending.insert(task_id.to_owned(), Instant::now());
        }
        false
    }

    fn finish(&self, task_id: &str) {
        self.tasks.lock().remove(task_id);
    }
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct DownloadedFile {
    filepath: String,
    filename: String,
}

fn emit_download_progress<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    task_id: &str,
    url: &str,
    progress: u8,
) {
    let _ = app_handle.emit(
        DOWNLOAD_PROGRESS_EVENT,
        DownloadProgress {
            task_id: task_id.to_string(),
            url: url.to_string(),
            progress,
        },
    );
}

async fn persist_download_response<F>(
    response: reqwest::Response,
    staged: StagedDownload,
    idle_timeout: Duration,
    max_bytes: u64,
    cancellation: &DownloadCancellation,
    mut on_progress: F,
) -> CommandResult<(PathBuf, String)>
where
    F: FnMut(u8),
{
    ensure_download_not_cancelled(cancellation)?;
    stream_response_to_partial(
        response,
        staged.writer()?,
        idle_timeout,
        max_bytes,
        cancellation,
        &mut on_progress,
    )
    .await?;
    cancellation.begin_commit()?;
    let published = run_downloads_blocking(move || staged.publish()).await?;
    on_progress(100);
    Ok(published)
}

async fn stream_response_to_partial<F>(
    mut response: reqwest::Response,
    mut file: tokio::fs::File,
    idle_timeout: Duration,
    max_bytes: u64,
    cancellation: &DownloadCancellation,
    on_progress: &mut F,
) -> CommandResult<()>
where
    F: FnMut(u8),
{
    let total_size = response.content_length().unwrap_or(0);
    if total_size > 0 {
        validate_download_size(total_size, max_bytes)?;
    }
    let mut downloaded = 0_u64;
    let mut last_progress = 0_u8;
    on_progress(0);
    loop {
        ensure_download_not_cancelled(cancellation)?;
        let chunk = tokio::select! {
            result = tokio::time::timeout(idle_timeout, response.chunk()) => {
                result.map_err(|_| download_failed("下载数据读取超时"))?
                    .map_err(|e| {
                        // reqwest errors can embed the source URL; strip URL before logging.
                        log::warn!("读取文件块失败: {}", e.without_url());
                        download_failed("读取文件块失败")
                    })?
            }
            _ = cancellation.cancelled() => return Err(CommandError::cancelled("下载已取消")),
        };
        let Some(chunk) = chunk else { break };
        downloaded = checked_downloaded_size(downloaded, chunk.len(), max_bytes)?;
        ensure_download_not_cancelled(cancellation)?;
        file.write_all(&chunk)
            .await
            .map_err(|e| download_failed(format!("保存文件数据失败: {}", e)))?;
        if total_size > 0 {
            let progress = downloaded
                .saturating_mul(100)
                .checked_div(total_size)
                .unwrap_or(0)
                .min(99) as u8;
            if progress != last_progress {
                last_progress = progress;
                on_progress(progress);
            }
        }
    }
    file.flush()
        .await
        .map_err(|e| download_failed(format!("刷新本地文件失败: {}", e)))?;
    file.sync_all()
        .await
        .map_err(|e| download_failed(format!("同步本地文件失败: {}", e)))
}

async fn download_with_progress<R: Runtime>(
    client: &reqwest::Client,
    url: &url::Url,
    staged: StagedDownload,
    task_id: &str,
    cancellation: &DownloadCancellation,
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<(PathBuf, String)> {
    ensure_download_not_cancelled(cancellation)?;
    let mut request = client.get(url.clone()).header(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    );
    if url.host_str().is_some_and(|host| {
        let host = host.to_ascii_lowercase();
        host == "hdslb.com" || host.ends_with(".hdslb.com")
    }) {
        request = request.header("Referer", "https://www.bilibili.com/");
    }
    let response = tokio::select! {
        result = tokio::time::timeout(DOWNLOAD_IDLE_TIMEOUT, request.send()) => result,
        _ = cancellation.cancelled() => return Err(CommandError::cancelled("下载已取消")),
    };
    let response = response
        .map_err(|_| download_failed("下载响应超时"))?
        .map_err(|e| {
            log::warn!("下载网络文件失败: {}", e.without_url());
            download_failed("下载网络文件失败")
        })?;
    ensure_download_not_cancelled(cancellation)?;

    if !response.status().is_success() {
        return Err(download_failed(format!(
            "网络请求失败，响应码: {}",
            response.status()
        )));
    }

    persist_download_response(
        response,
        staged,
        DOWNLOAD_IDLE_TIMEOUT,
        MAX_AUDIO_DOWNLOAD_BYTES,
        cancellation,
        |progress| emit_download_progress(app_handle, task_id, url.as_str(), progress),
    )
    .await
}

async fn prepare_download_paths<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    filename: String,
    registry: &DownloadTaskRegistry,
    now: SystemTime,
) -> CommandResult<StagedDownload> {
    let swept = registry.swept.clone();
    run_downloads_blocking(move || {
        let download_dir = resolve_safe_download_dir(&app_handle)?;
        if swept.lock().insert(download_dir.clone()) {
            cleanup_stale_partials(&download_dir, now);
        }
        StagedDownload::create(&download_dir, &filename)
    })
    .await
}

async fn download_song_to_local_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    client: &reqwest::Client,
    registry: &DownloadTaskRegistry,
    url: String,
    filename: String,
    task_id: String,
    metadata: DownloadMetadataInput,
) -> CommandResult<DownloadedFile> {
    metadata.validate()?;
    let task_id = validate_download_task_id(&task_id)?;
    let target_url = resolve_download_url(&url)?;

    let cancellation = registry.register(&task_id)?;
    let result = async {
        let staged =
            prepare_download_paths(app_handle.clone(), filename, registry, SystemTime::now())
                .await?;
        download_with_progress(
            client,
            &target_url,
            staged,
            &task_id,
            &cancellation,
            &app_handle,
        )
        .await
    }
    .await;
    registry.finish(&task_id);
    let (file_path, filename) = result?;
    let store = DownloadMetaStore::resolve(&app_handle);
    let dir = file_path
        .parent()
        .ok_or_else(super::files::changed)?
        .to_owned();
    let saved_name = filename.clone();
    run_downloads_blocking(move || save_download_metadata(&dir, &store, saved_name, metadata))
        .await
        .map_err(|error| {
            CommandError::io(format!(
                "音频已保存为 {}，但下载记录保存失败: {}",
                filename, error
            ))
        })?;

    Ok(DownloadedFile {
        filepath: file_path.to_string_lossy().to_string(),
        filename,
    })
}

/// Tauri command to download a song to the local filesystem.
///
/// Streams the download to disk with progress events. The target directory is
/// always the backend-resolved effective download directory.
#[tauri::command]
pub(crate) async fn download_song_to_local(
    app_handle: tauri::AppHandle,
    client: State<'_, DownloadClient>,
    registry: State<'_, DownloadTaskRegistry>,
    url: String,
    filename: String,
    task_id: String,
    metadata: DownloadMetadataInput,
) -> CommandResult<DownloadedFile> {
    download_song_to_local_inner(
        app_handle, &client.0, &registry, url, filename, task_id, metadata,
    )
    .await
}

#[tauri::command]
pub(crate) fn cancel_download(
    registry: State<'_, DownloadTaskRegistry>,
    task_id: String,
) -> CommandResult<bool> {
    let task_id = validate_download_task_id(&task_id)?;
    Ok(registry.cancel(&task_id))
}

#[cfg(test)]
#[path = "transfer_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "__tests__/transfer_commands.rs"]
mod command_tests;
