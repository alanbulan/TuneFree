use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Manager, Runtime};

use crate::app::error::{CommandError, CommandResult, ErrorCode};

pub(crate) const AUDIO_FILE_EXTENSIONS: &[&str] = &["mp3", "flac", "wav", "m4a", "aac", "ogg"];
pub(crate) const DOWNLOAD_DIR_CONFIG_FILE: &str = "download-dir.txt";
pub(crate) const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const MAX_AUDIO_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
pub(crate) const MAX_DOWNLOAD_TASK_ID_LEN: usize = 128;
pub(super) const MAX_FILENAME_STEM_CHARS: usize = 160;
/// Marker file next to the executable that opts into portable mode.
pub(crate) const PORTABLE_MARKER_FILE: &str = "portable.txt";
/// Subdirectory of the OS download folder used by installed (non-portable) builds.
pub(crate) const DOWNLOAD_SUBDIR_NAME: &str = "TuneFree";

pub(crate) fn invalid_dir(message: impl Into<String>) -> CommandError {
    CommandError::new(ErrorCode::DownloadDirInvalid, message)
}

pub(crate) fn download_failed(message: impl Into<String>) -> CommandError {
    CommandError::new(ErrorCode::DownloadFailed, message)
}

/// Strips the Windows extended-length prefix for user-facing display.
pub(crate) fn display_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
}

/// Returns true when a portable marker file sits next to the executable.
pub(crate) fn is_portable_install(exe_dir: &Path) -> bool {
    exe_dir.join(PORTABLE_MARKER_FILE).is_file()
}

/// Picks the default download directory.
///
/// Portable installs (marker file next to the exe) keep files beside the
/// executable; installed builds use `<OS downloads>/TuneFree` so an NSIS
/// uninstall or update can never wipe the user's music.
pub(crate) fn choose_default_download_dir(
    exe_dir: Option<PathBuf>,
    os_download_dir: Option<PathBuf>,
) -> CommandResult<PathBuf> {
    if let Some(dir) = exe_dir {
        if is_portable_install(&dir) {
            return Ok(dir);
        }
    }
    os_download_dir
        .map(|dir| dir.join(DOWNLOAD_SUBDIR_NAME))
        .ok_or_else(|| invalid_dir("无法解析系统下载目录"))
}

/// Resolves the default download directory for this installation.
pub(crate) fn resolve_default_download_dir<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<PathBuf> {
    if let Some(dir) = crate::app::smoke_data_dir() {
        return Ok(dir.join("downloads"));
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    #[cfg(desktop)]
    let os_download_dir = app_handle.path().download_dir().ok();
    // 在 Android 上使用应用私有目录，不需要共享存储权限。
    #[cfg(mobile)]
    let os_download_dir = app_handle.path().app_local_data_dir().ok();
    choose_default_download_dir(exe_dir, os_download_dir)
}

pub(crate) fn validate_download_task_id(task_id: &str) -> CommandResult<String> {
    let task_id = task_id.trim();
    if task_id.is_empty() || task_id.len() > MAX_DOWNLOAD_TASK_ID_LEN {
        return Err(CommandError::invalid_argument("下载任务 ID 无效"));
    }
    if !task_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'-' | b'_'))
    {
        return Err(CommandError::invalid_argument("下载任务 ID 包含非法字符"));
    }
    Ok(task_id.to_string())
}

pub(crate) fn validate_download_size(size: u64, max_bytes: u64) -> CommandResult<()> {
    if size > max_bytes {
        return Err(download_failed(format!(
            "下载文件超过大小限制（最大 {} MiB）",
            max_bytes / 1024 / 1024
        )));
    }
    Ok(())
}

pub(crate) fn checked_downloaded_size(
    downloaded: u64,
    chunk_size: usize,
    max_bytes: u64,
) -> CommandResult<u64> {
    let next = downloaded
        .checked_add(chunk_size as u64)
        .ok_or_else(|| download_failed("下载文件大小溢出"))?;
    validate_download_size(next, max_bytes)?;
    Ok(next)
}

pub(crate) fn download_dir_config_path<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<PathBuf> {
    let app_dir = match crate::app::smoke_data_dir() {
        Some(dir) => dir.join("config"),
        None => app_handle
            .path()
            .app_config_dir()
            .map_err(|e| CommandError::io(format!("无法解析应用配置目录: {}", e)))?,
    };
    std::fs::create_dir_all(&app_dir)
        .map_err(|e| CommandError::io(format!("无法创建应用配置目录: {}", e)))?;
    Ok(app_dir.join(DOWNLOAD_DIR_CONFIG_FILE))
}

/// Writes the approved directory into the given config file.
#[cfg(desktop)]
pub(crate) fn write_download_dir_config(config_path: &Path, dir: &Path) -> CommandResult<()> {
    std::fs::write(config_path, dir.to_string_lossy().as_ref())
        .map_err(|e| CommandError::io(format!("保存下载目录配置失败: {}", e)))
}

/// Deletes the given config file.
///
/// A missing file is already the desired end state, so it is not an error.
pub(crate) fn remove_download_dir_config(config_path: &Path) -> CommandResult<()> {
    match std::fs::remove_file(config_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(CommandError::io(format!("重置下载目录配置失败: {}", error))),
    }
}

fn read_download_dir_config(config_path: &Path) -> CommandResult<Option<PathBuf>> {
    let raw = match std::fs::read_to_string(config_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(invalid_dir(format!("无法读取下载目录配置: {error}"))),
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_dir("下载目录配置为空，请重新选择或重置目录"));
    }
    Ok(Some(PathBuf::from(trimmed)))
}

#[cfg(desktop)]
pub(crate) fn save_approved_download_dir<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
    dir: &Path,
) -> CommandResult<()> {
    super::DownloadMetaStore::resolve(app_handle)
        .change_directory(|| write_download_dir_config(&download_dir_config_path(app_handle)?, dir))
}

/// Clears the recorded approval so the default directory takes over again.
pub(crate) fn clear_approved_download_dir<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<()> {
    super::DownloadMetaStore::resolve(app_handle)
        .change_directory(|| remove_download_dir_config(&download_dir_config_path(app_handle)?))
}

pub(crate) fn canonicalize_dir(path: PathBuf) -> CommandResult<PathBuf> {
    std::fs::create_dir_all(&path).map_err(|e| invalid_dir(format!("无法创建下载目录: {}", e)))?;
    let canonical = path
        .canonicalize()
        .map_err(|e| invalid_dir(format!("无法解析下载目录: {}", e)))?;
    if !canonical.is_dir() {
        return Err(invalid_dir("下载路径不是有效目录"));
    }
    Ok(canonical)
}

/// Resolves the effective download directory.
///
/// The backend is the single owner of this decision: the user-approved
/// directory when one is recorded, otherwise the default directory. The
/// renderer never passes a directory in.
pub(crate) fn resolve_safe_download_dir<R: Runtime>(
    app_handle: &tauri::AppHandle<R>,
) -> CommandResult<PathBuf> {
    if let Some(approved) = read_download_dir_config(&download_dir_config_path(app_handle)?)? {
        if !approved.is_absolute() || !approved.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
            return Err(invalid_dir("已选下载目录不可用，请重新选择或重置目录"));
        }
        return approved
            .canonicalize()
            .map_err(|error| invalid_dir(format!("无法解析下载目录: {error}")));
    }
    canonicalize_dir(resolve_default_download_dir(app_handle)?)
}

pub(crate) fn has_windows_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Windows 保留设备名按首个点号之前的主干匹配（例如 `CON.txt`、`nul.tar.gz`、`NUL.x.mp3`）。
pub(crate) fn is_windows_reserved_basename(stem: &str) -> bool {
    let first_segment = stem.split('.').next().unwrap_or(stem);
    let upper = first_segment.trim().to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || upper
            .strip_prefix("COM")
            .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"))
        || upper
            .strip_prefix("LPT")
            .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"))
}

pub(crate) fn sanitize_filename(
    input: &str,
    fallback_ext: Option<&str>,
    allowed_exts: &[&str],
) -> CommandResult<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(CommandError::invalid_argument("文件名不能为空"));
    }
    if trimmed.contains('/') || trimmed.contains('\\') || Path::new(trimmed).is_absolute() {
        return Err(CommandError::invalid_argument("文件名不能包含路径"));
    }
    if has_windows_drive_prefix(trimmed) {
        return Err(CommandError::invalid_argument(
            "文件名不能包含 Windows 盘符前缀",
        ));
    }

    let mut sanitized: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    sanitized = sanitized
        .trim()
        .trim_end_matches(&[' ', '.'][..])
        .to_string();

    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        return Err(CommandError::invalid_argument("文件名不能为空"));
    }

    let (mut stem, ext) = match sanitized.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            (stem.to_string(), ext.to_ascii_lowercase())
        }
        _ => {
            let fallback =
                fallback_ext.ok_or_else(|| CommandError::invalid_argument("文件名缺少扩展名"))?;
            (sanitized, fallback.to_ascii_lowercase())
        }
    };

    if !allowed_exts.iter().any(|allowed| *allowed == ext) {
        return Err(CommandError::invalid_argument(format!(
            "不支持的文件扩展名: {}",
            ext
        )));
    }

    stem = stem.chars().take(MAX_FILENAME_STEM_CHARS).collect();
    stem = stem.trim().trim_end_matches(&[' ', '.'][..]).to_string();
    if stem.is_empty() || stem == "." || stem == ".." {
        return Err(CommandError::invalid_argument("文件名不能为空"));
    }
    if is_windows_reserved_basename(&stem) {
        let shortened: String = stem.chars().take(MAX_FILENAME_STEM_CHARS - 1).collect();
        stem = format!("_{}", shortened.trim_end_matches(&[' ', '.'][..]));
    }

    Ok(format!("{}.{}", stem, ext))
}

pub(crate) fn split_filename(filename: &str) -> (String, String) {
    filename
        .rsplit_once('.')
        .map(|(stem, ext)| (stem.to_string(), ext.to_string()))
        .unwrap_or_else(|| (filename.to_string(), "".to_string()))
}

pub(crate) fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "path_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "__tests__/path_boundaries.rs"]
mod boundary_tests;
