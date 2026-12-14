use std::collections::HashMap;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use tauri::{Manager, Runtime};

use crate::app::error::{CommandError, CommandResult};

use super::files::{audio_file, changed, FileStamp};
use super::path::now_millis;

/// A single record in the downloads.json sidecar file.
///
/// Serialized in camelCase to match the frontend contract. `create_time`
/// additionally accepts the legacy snake_case spelling written by older
/// versions so existing download libraries keep loading.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadMetaEntry {
    pub(crate) filename: String,
    #[serde(skip_deserializing, skip_serializing_if = "String::is_empty")]
    pub(super) entry_id: String,
    pub(crate) song: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) original_song: Option<serde_json::Value>,
    pub(crate) quality: String,
    #[serde(alias = "create_time")]
    pub(crate) create_time: f64,
    #[serde(default)]
    pub(crate) size: u64,
}

/// Serializes every read-modify-write cycle over downloads.json so concurrent
/// async commands can no longer interleave and drop each other's entries.
#[derive(Clone, Default)]
pub(crate) struct DownloadMetaStore {
    lock: Arc<parking_lot::Mutex<()>>,
    index: Arc<parking_lot::Mutex<Option<Arc<DownloadIndex>>>>,
    version: Arc<AtomicU64>,
}

impl DownloadMetaStore {
    /// Returns the shared store: the managed instance when bootstrap
    /// registered one, otherwise a process-wide fallback so the lock still
    /// covers every caller. Both paths yield one lock per process.
    pub(crate) fn resolve<R: Runtime>(app_handle: &tauri::AppHandle<R>) -> Self {
        if let Some(state) = app_handle.try_state::<DownloadMetaStore>() {
            return state.inner().clone();
        }
        static FALLBACK: OnceLock<DownloadMetaStore> = OnceLock::new();
        FALLBACK.get_or_init(DownloadMetaStore::default).clone()
    }

    pub(crate) fn with_lock<T>(&self, operation: impl FnOnce() -> T) -> T {
        let _guard = self.lock.lock();
        operation()
    }

    pub(super) fn version(&self) -> u64 {
        self.version.load(Ordering::Acquire)
    }

    pub(super) fn change_directory(
        &self,
        change: impl FnOnce() -> CommandResult<()>,
    ) -> CommandResult<()> {
        self.with_lock(|| {
            change()?;
            self.invalidate();
            self.version.fetch_add(1, Ordering::Release);
            Ok(())
        })
    }
}

pub(super) struct DownloadIndex {
    dir: PathBuf,
    pub(super) stamp: Option<FileStamp>,
    pub(super) entries: Vec<DownloadMetaEntry>,
    songs: HashMap<(String, String), Vec<usize>>,
}

fn sidecar_stamp(dir: &Path) -> CommandResult<Option<FileStamp>> {
    match FileStamp::read(&dir.join("downloads.json")) {
        Ok(stamp) => Ok(Some(stamp)),
        Err(error) if error.code == crate::app::error::ErrorCode::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

impl DownloadMetaStore {
    pub(crate) fn invalidate(&self) {
        *self.index.lock() = None;
    }

    pub(super) fn snapshot(&self, dir: &Path) -> CommandResult<Arc<DownloadIndex>> {
        self.with_lock(|| {
            let stamp = sidecar_stamp(dir)?;
            let mut cached = self.index.lock();
            if let Some(index) = cached
                .as_ref()
                .filter(|index| index.dir == dir && index.stamp == stamp)
            {
                return Ok(index.clone());
            }
            let entries = read_downloads_json(dir)?;
            let mut songs: HashMap<(String, String), Vec<usize>> = HashMap::new();
            for (position, entry) in entries.iter().enumerate() {
                for song in std::iter::once(&entry.song).chain(
                    entry
                        .original_song
                        .iter()
                        .filter(|song| song["source"] == "local"),
                ) {
                    if let Some(key) = song_key(song) {
                        songs.entry(key).or_default().push(position);
                    }
                }
            }
            let index = Arc::new(DownloadIndex {
                dir: dir.to_owned(),
                stamp,
                entries,
                songs,
            });
            *cached = Some(index.clone());
            Ok(index)
        })
    }

    pub(super) fn finish_scan(
        &self,
        index: &DownloadIndex,
        version: u64,
        missing: &[usize],
    ) -> CommandResult<()> {
        self.with_lock(|| {
            if version != self.version() || index.stamp != sidecar_stamp(&index.dir)? {
                return Err(changed());
            }
            if !missing.is_empty() {
                let mut entries = Vec::with_capacity(index.entries.len() - missing.len());
                let mut missing = missing.iter().copied().peekable();
                for (position, entry) in index.entries.iter().enumerate() {
                    if missing.next_if_eq(&position).is_none() {
                        entries.push(entry);
                    } else if !matches!(index.dir.join(&entry.filename).symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
                        return Err(changed());
                    }
                }
                write_sidecar(&index.dir, &entries)?;
                self.invalidate();
            }
            Ok(())
        })
    }

    pub(crate) fn matching_entries(
        &self,
        dir: &Path,
        song_id: &str,
        source: &str,
    ) -> CommandResult<Vec<DownloadMetaEntry>> {
        let index = self.snapshot(dir)?;
        Ok(index
            .songs
            .get(&(source.to_owned(), song_id.to_owned()))
            .into_iter()
            .flatten()
            .map(|&position| index.entries[position].clone())
            .collect())
    }
}

pub(super) fn song_key(song: &serde_json::Value) -> Option<(String, String)> {
    let source = song.get("source")?.as_str()?;
    let id = match song.get("id")? {
        serde_json::Value::String(id) => id.clone(),
        serde_json::Value::Number(id) => id.to_string(),
        _ => return None,
    };
    Some((source.to_owned(), id))
}

/// 缺失记录表示空曲库；读取或解析失败必须上报，不能覆盖为一个空列表。
pub(crate) fn read_downloads_json(dir: &Path) -> CommandResult<Vec<DownloadMetaEntry>> {
    if sidecar_stamp(dir)?.is_none() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(dir.join("downloads.json"))?;
    serde_json::from_str(&text)
        .map_err(|error| CommandError::io(format!("下载记录格式损坏，原文件已保留: {}", error)))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadMetadataInput {
    pub(crate) song: serde_json::Value,
    pub(crate) quality: String,
}

impl DownloadMetadataInput {
    pub(crate) fn validate(&self) -> CommandResult<()> {
        let valid_id = self
            .song
            .get("id")
            .is_some_and(|id| id.is_string() || id.is_number());
        let valid_source = self
            .song
            .get("source")
            .and_then(|value| value.as_str())
            .is_some_and(|s| !s.is_empty());
        if !valid_id
            || !valid_source
            || !matches!(
                self.quality.as_str(),
                "128k" | "320k" | "flac" | "flac24bit"
            )
        {
            return Err(CommandError::invalid_argument("下载歌曲身份或音质无效"));
        }
        Ok(())
    }
}

pub(super) fn save_download_metadata(
    dir: &Path,
    store: &DownloadMetaStore,
    filename: String,
    metadata: DownloadMetadataInput,
) -> CommandResult<()> {
    let (_, stamp) = audio_file(dir, &filename)?;
    store.with_lock(|| {
        let mut entries = read_downloads_json(dir)?;
        entries.retain(|entry| entry.filename != filename);
        entries.push(DownloadMetaEntry {
            filename,
            entry_id: String::new(),
            song: metadata.song,
            original_song: None,
            quality: metadata.quality,
            create_time: now_millis() as f64,
            size: stamp.size,
        });
        write_downloads_json(dir, &entries)?;
        store.invalidate();
        Ok(())
    })
}

/// Writes the downloads.json sidecar file via a temp file + rename.
pub(crate) fn write_downloads_json(dir: &Path, entries: &[DownloadMetaEntry]) -> CommandResult<()> {
    write_sidecar(dir, entries)
}

pub(super) fn write_sidecar(dir: &Path, entries: &[impl serde::Serialize]) -> CommandResult<()> {
    std::fs::create_dir_all(dir)
        .map_err(|e| CommandError::io(format!("创建下载目录失败: {}", e)))?;
    let path = dir.join("downloads.json");
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    {
        let mut output = BufWriter::new(&mut temp);
        serde_json::to_writer(&mut output, entries)
            .map_err(|error| CommandError::io(format!("写入 downloads.json 失败: {error}")))?;
        output.flush()?;
    }
    temp.persist(path)
        .map(|_| ())
        .map_err(|error| CommandError::io(format!("更新 downloads.json 失败: {}", error.error)))
}

#[cfg(test)]
#[path = "meta_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "__tests__/meta_boundaries.rs"]
mod boundary_tests;
