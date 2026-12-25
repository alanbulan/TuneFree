#[cfg(desktop)]
use std::path::PathBuf;
use tauri::{Manager, Runtime};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

use crate::app::error::{CommandError, CommandResult, ErrorCode};

use super::files::{audio_file, changed, directory_id, entry_id};
use super::meta::{read_downloads_json, write_downloads_json, DownloadMetaEntry};
#[cfg(desktop)]
use super::path::{canonicalize_dir, save_approved_download_dir};
use super::path::{
    clear_approved_download_dir, display_path, resolve_default_download_dir,
    resolve_safe_download_dir,
};
use super::DownloadMetaStore;

/// Runs blocking download filesystem work off the async runtime threads.
pub(super) async fn run_downloads_blocking<T, F>(operation: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CommandResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| {
            log::warn!("下载后台任务异常: {}", error);
            CommandError::internal("下载后台任务异常")
        })?
}

/// Result returned by resolve_local_playback for offline playback.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolvedPlayback {
    filepath: String,
    song: serde_json::Value,
    quality: String,
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadSummary {
    count: usize,
    size: u64,
    index_size: u64,
}

fn scan_download_dir_blocking<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    store: &DownloadMetaStore,
    mut list: Option<&mut Vec<DownloadMetaEntry>>,
) -> CommandResult<DownloadSummary> {
    let version = store.version();
    let dir = resolve_safe_download_dir(app_handle)?;
    let root = directory_id(&dir, version)?;
    let index = store.snapshot(&dir)?;
    let mut summary = DownloadSummary {
        index_size: index.stamp.map_or(0, |stamp| stamp.size),
        ..Default::default()
    };
    let mut missing = Vec::new();
    for (position, entry) in index.entries.iter().enumerate() {
        match audio_file(&dir, &entry.filename) {
            Ok((_, stamp)) => {
                summary.count += 1;
                summary.size = summary.size.saturating_add(stamp.size);
                if let Some(entries) = &mut list {
                    entries.push(DownloadMetaEntry {
                        entry_id: entry_id(root, entry, stamp),
                        size: stamp.size,
                        ..entry.clone()
                    });
                }
            }
            Err(error) if error.code == ErrorCode::NotFound => {
                if list.is_some() {
                    missing.push(position);
                }
            }
            Err(error) if error.code == ErrorCode::InvalidArgument => continue,
            Err(error) => return Err(error),
        }
    }
    if root != directory_id(&dir, version)? {
        return Err(changed());
    }
    store.finish_scan(&index, version, &missing)?;
    Ok(summary)
}

pub(super) async fn scan_download_dir_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
) -> CommandResult<Vec<DownloadMetaEntry>> {
    let store = DownloadMetaStore::resolve(&app_handle);
    run_downloads_blocking(move || {
        let mut entries = Vec::new();
        scan_download_dir_blocking(&app_handle, &store, Some(&mut entries))?;
        entries.sort_by(|older, newer| newer.create_time.total_cmp(&older.create_time));
        Ok(entries)
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_download_summary(
    app_handle: tauri::AppHandle,
) -> CommandResult<DownloadSummary> {
    let store = DownloadMetaStore::resolve(&app_handle);
    run_downloads_blocking(move || scan_download_dir_blocking(&app_handle, &store, None)).await
}

#[tauri::command]
pub(crate) async fn scan_download_dir(
    app_handle: tauri::AppHandle,
) -> CommandResult<Vec<DownloadMetaEntry>> {
    scan_download_dir_inner(app_handle).await
}

fn delete_download_file_blocking<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    store: &DownloadMetaStore,
    filename: &str,
    expected: &str,
) -> CommandResult<()> {
    store.with_lock(|| {
        let dir = resolve_safe_download_dir(app_handle)?;
        let root = directory_id(&dir, store.version())?;
        let mut entries = read_downloads_json(&dir)?;
        let mut matches = entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| entry.filename == filename);
        let (position, entry) = matches.next().ok_or_else(changed)?;
        let (file_path, stamp) = audio_file(&dir, filename)?;
        if matches.next().is_some() || entry_id(root, entry, stamp) != expected {
            return Err(changed());
        }
        if root != directory_id(&dir, store.version())? {
            return Err(changed());
        }
        stamp.remove(&file_path)?;
        entries.remove(position);
        store.invalidate();
        write_downloads_json(&dir, &entries)
    })
}

#[cfg(test)]
#[path = "__tests__/commands.rs"]
mod tests;

async fn delete_download_file_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    filename: String,
    entry_id: String,
) -> CommandResult<()> {
    let store = DownloadMetaStore::resolve(&app_handle);
    run_downloads_blocking(move || {
        delete_download_file_blocking(&app_handle, &store, &filename, &entry_id)
    })
    .await
}

/// Deletes a downloaded file and removes its metadata entry.
#[tauri::command]
pub(crate) async fn delete_download_file(
    app_handle: tauri::AppHandle,
    filename: String,
    entry_id: String,
) -> CommandResult<()> {
    delete_download_file_inner(app_handle, filename, entry_id).await
}

fn resolve_local_playback_blocking<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    store: &DownloadMetaStore,
    song_id: &str,
    source: &str,
    quality: Option<String>,
    excluded_paths: &[String],
) -> CommandResult<Option<ResolvedPlayback>> {
    let dir = resolve_safe_download_dir(app_handle)?;
    let mut matches = store.matching_entries(&dir, song_id, source)?;

    if matches.is_empty() {
        return Ok(None);
    }

    if let Some(ref q) = quality {
        matches.sort_by_key(|e| if e.quality == *q { 0 } else { 1 });
    }

    for entry in matches {
        if let Ok((file_path, _)) = audio_file(&dir, &entry.filename) {
            let filepath = file_path.to_string_lossy().into_owned();
            if excluded_paths.contains(&filepath) {
                continue;
            }
            app_handle
                .asset_protocol_scope()
                .allow_file(&file_path)
                .map_err(|e| CommandError::internal(format!("授权本地音频播放失败: {}", e)))?;
            return Ok(Some(ResolvedPlayback {
                filepath,
                song: entry.song,
                quality: entry.quality,
            }));
        }
    }

    Ok(None)
}

async fn resolve_local_playback_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    song_id: String,
    source: String,
    quality: Option<String>,
    excluded_paths: Option<Vec<String>>,
) -> CommandResult<Option<ResolvedPlayback>> {
    let store = DownloadMetaStore::resolve(&app_handle);
    run_downloads_blocking(move || {
        resolve_local_playback_blocking(
            &app_handle,
            &store,
            &song_id,
            &source,
            quality,
            excluded_paths.as_deref().unwrap_or_default(),
        )
    })
    .await
}

/// Resolves a local file path for offline playback.
///
/// Searches downloads.json for a matching song (by ID and source), preferring
/// the requested quality but falling back to any available quality.
#[tauri::command]
pub(crate) async fn resolve_local_playback(
    app_handle: tauri::AppHandle,
    song_id: String,
    source: String,
    quality: Option<String>,
    excluded_paths: Option<Vec<String>>,
) -> CommandResult<Option<ResolvedPlayback>> {
    resolve_local_playback_inner(app_handle, song_id, source, quality, excluded_paths).await
}

/// Opens the effective download directory in the OS file explorer.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn open_download_dir(app_handle: tauri::AppHandle) -> CommandResult<()> {
    run_downloads_blocking(move || {
        let dir = display_path(&resolve_safe_download_dir(&app_handle)?);
        #[cfg(target_os = "windows")]
        let launcher = "explorer";
        #[cfg(target_os = "macos")]
        let launcher = "open";
        #[cfg(target_os = "linux")]
        let launcher = "xdg-open";
        std::process::Command::new(launcher)
            .arg(&dir)
            .spawn()
            .map_err(|e| CommandError::io(format!("打开下载目录失败: {}", e)))?;
        Ok(())
    })
    .await
}

async fn get_download_dir_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
) -> CommandResult<String> {
    run_downloads_blocking(move || {
        resolve_safe_download_dir(&app_handle).map(|dir| display_path(&dir))
    })
    .await
}

/// Returns the effective download directory (single source of truth).
///
/// The approved directory when one is recorded, otherwise the default
/// directory; the directory is created on demand.
#[tauri::command]
pub(crate) async fn get_download_dir(app_handle: tauri::AppHandle) -> CommandResult<String> {
    get_download_dir_inner(app_handle).await
}

async fn reset_download_dir_inner<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
) -> CommandResult<String> {
    run_downloads_blocking(move || {
        clear_approved_download_dir(&app_handle)?;
        resolve_default_download_dir(&app_handle).map(|dir| display_path(&dir))
    })
    .await
}

/// Drops the approved directory so downloads fall back to the default one.
///
/// Returns the directory now in effect.
#[tauri::command]
pub(crate) async fn reset_download_dir(app_handle: tauri::AppHandle) -> CommandResult<String> {
    reset_download_dir_inner(app_handle).await
}

/// Opens a folder picker and records the selection as the approved directory.
///
/// Wraps the dialog callback in a 5-minute timeout to prevent indefinite
/// blocking if the user never responds. Returns `None` when cancelled.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn select_download_dir(
    app_handle: tauri::AppHandle,
) -> CommandResult<Option<String>> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();

    app_handle.dialog().file().pick_folder(move |folder_path| {
        let path = folder_path.and_then(|p| match p {
            tauri_plugin_dialog::FilePath::Path(path_buf) => {
                Some(path_buf.to_string_lossy().into_owned())
            }
            tauri_plugin_dialog::FilePath::Url(url) => url
                .to_file_path()
                .ok()
                .map(|pb| pb.to_string_lossy().into_owned()),
        });
        let _ = tx.send(path);
    });

    // 5-minute timeout to prevent indefinite blocking.
    let selected = match tokio::time::timeout(std::time::Duration::from_secs(300), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => {
            return Err(CommandError::internal(format!("对话框通道错误: {}", e)));
        }
        Err(_) => {
            return Err(CommandError::new(
                ErrorCode::Timeout,
                "选择下载目录超时（5分钟）",
            ));
        }
    };

    let Some(path) = selected else {
        return Ok(None);
    };
    run_downloads_blocking(move || {
        let canonical = canonicalize_dir(PathBuf::from(path))?;
        save_approved_download_dir(&app_handle, &canonical)?;
        Ok(Some(display_path(&canonical)))
    })
    .await
}
