use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::app::error::{CommandError, CommandResult};

use super::files::{changed, directory_id, file_id, FileStamp};
use super::path::{
    sanitize_filename, split_filename, AUDIO_FILE_EXTENSIONS, MAX_FILENAME_STEM_CHARS,
};

const PARTIAL_PREFIX: &str = ".tunefree-part-v1-";
const STALE_PARTIAL_MAX_AGE: Duration = Duration::from_secs(60 * 60);

pub(super) struct StagedDownload {
    file: File,
    path: PathBuf,
    id: u64,
    root: u64,
    filename: String,
}

impl StagedDownload {
    pub(super) fn create(dir: &Path, filename: &str) -> CommandResult<Self> {
        let filename = sanitize_filename(filename, Some("mp3"), AUDIO_FILE_EXTENSIONS)?;
        let root = directory_id(dir, 0)?;
        let temp = tempfile::Builder::new()
            .prefix(PARTIAL_PREFIX)
            .rand_bytes(20)
            .tempfile_in(dir)?;
        let id = file_id(temp.path(), &temp.as_file().metadata()?)?;
        let path = temp.path().with_extension(format!("{id:016x}.part"));
        let file = temp.persist_noclobber(&path).map_err(|error| error.error)?;
        file.try_lock()
            .map_err(|_| CommandError::io("无法锁定下载临时文件"))?;
        Ok(Self {
            file,
            path,
            id,
            root,
            filename,
        })
    }

    pub(super) fn writer(&self) -> CommandResult<tokio::fs::File> {
        Ok(tokio::fs::File::from_std(self.file.try_clone()?))
    }

    pub(super) fn publish(self) -> CommandResult<(PathBuf, String)> {
        let dir = self.path.parent().ok_or_else(changed)?;
        if self.root != directory_id(dir, 0)? || FileStamp::read(&self.path)?.id != self.id {
            return Err(changed());
        }
        let (stem, ext) = split_filename(&self.filename);
        let mut temp = tempfile::TempPath::try_from_path(&self.path)?;
        temp.disable_cleanup(true);
        for counter in 0..10_000 {
            let name = if counter == 0 {
                self.filename.clone()
            } else {
                let suffix = format!(" ({counter})");
                let shortened: String = stem
                    .chars()
                    .take(MAX_FILENAME_STEM_CHARS - suffix.len())
                    .collect();
                format!("{shortened}{suffix}.{ext}")
            };
            let target = dir.join(&name);
            match temp.persist_noclobber(&target) {
                Ok(()) => return Ok((target, name)),
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    temp = error.path;
                }
                Err(error) => return Err(error.error.into()),
            }
        }
        Err(CommandError::io("无法生成不重复的文件名"))
    }
}

impl Drop for StagedDownload {
    fn drop(&mut self) {
        if let Ok(stamp) = FileStamp::read(&self.path) {
            if stamp.id == self.id {
                let _ = stamp.remove(&self.path);
            }
        }
    }
}

fn is_stale_partial(modified: Option<SystemTime>, now: SystemTime) -> bool {
    modified
        .and_then(|time| now.duration_since(time).ok())
        .is_some_and(|age| age >= STALE_PARTIAL_MAX_AGE)
}

pub(super) fn cleanup_stale_partials(dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some((nonce, id)) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(PARTIAL_PREFIX))
            .and_then(|name| name.strip_suffix(".part"))
            .and_then(|name| name.split_once('.'))
        else {
            continue;
        };
        if nonce.len() != 20 || !nonce.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            continue;
        }
        let Ok(stamp) = FileStamp::read(&path) else {
            continue;
        };
        if id != format!("{:016x}", stamp.id) || !is_stale_partial(Some(stamp.modified), now) {
            continue;
        }
        let Ok(file) = File::open(&path) else {
            continue;
        };
        if file.try_lock().is_ok() {
            let _ = stamp.remove(&path);
        }
    }
}

#[cfg(test)]
#[path = "__tests__/staging.rs"]
mod tests;
