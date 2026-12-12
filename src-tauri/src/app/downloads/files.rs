use std::fs::{self, Metadata};
use std::hash::{BuildHasher, DefaultHasher, Hash, Hasher, RandomState};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

use crate::app::error::{CommandError, CommandResult};

use super::meta::DownloadMetaEntry;
use super::path::{sanitize_filename, AUDIO_FILE_EXTENSIONS};

pub(super) fn changed() -> CommandError {
    CommandError::io("下载目录、记录或文件已更改，请核对后重新确认")
}

pub(super) fn file_id(path: &Path, metadata: &Metadata) -> CommandResult<u64> {
    let mut hash = DefaultHasher::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        (metadata.dev(), metadata.ino()).hash(&mut hash);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let file = fs::OpenOptions::new()
            .access_mode(0x80)
            .custom_flags(0x02000000)
            .open(path)?;
        same_file::Handle::from_file(file)?.hash(&mut hash);
    }
    metadata.created().ok().hash(&mut hash);
    Ok(hash.finish())
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) struct FileStamp {
    pub(super) id: u64,
    pub(super) size: u64,
    pub(super) modified: SystemTime,
}

impl FileStamp {
    pub(super) fn read(path: &Path) -> CommandResult<Self> {
        let metadata = path.symlink_metadata()?;
        if !metadata.is_file() {
            return Err(CommandError::invalid_argument("下载文件不能是链接或目录"));
        }
        Ok(Self {
            id: file_id(path, &metadata)?,
            size: metadata.len(),
            modified: metadata.modified()?,
        })
    }

    pub(super) fn remove(self, path: &Path) -> CommandResult<()> {
        let parent = path.parent().ok_or_else(changed)?;
        let mut builder = tempfile::Builder::new();
        builder.prefix(".tunefree-delete-").rand_bytes(20);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let quarantine = builder.tempdir_in(parent)?.keep();
        let isolated = quarantine.join("file");
        let result = move_exclusive(path, &isolated).and_then(|()| {
            let removed = match Self::read(&isolated) {
                Ok(current) if current == self => fs::remove_file(&isolated).map_err(Into::into),
                _ => Err(changed()),
            };
            if removed.is_err() && move_exclusive(&isolated, path).is_err() {
                return Err(CommandError::io(format!(
                    "文件已变化，未删除且原名无法恢复。请检查 {}",
                    isolated.display()
                )));
            }
            removed
        });
        let _ = fs::remove_dir(quarantine);
        result
    }
}

fn move_exclusive(source: &Path, target: &Path) -> CommandResult<()> {
    let mut path = tempfile::TempPath::try_from_path(source)?;
    path.disable_cleanup(true);
    path.persist_noclobber(target)
        .map_err(|error| error.error.into())
}

pub(super) fn audio_file(dir: &Path, filename: &str) -> CommandResult<(PathBuf, FileStamp)> {
    if sanitize_filename(filename, None, AUDIO_FILE_EXTENSIONS)? != filename {
        return Err(CommandError::invalid_argument("下载记录文件名不规范"));
    }
    let path = dir.join(filename);
    let stamp = FileStamp::read(&path)?;
    Ok((path, stamp))
}

pub(super) fn directory_id(dir: &Path, version: u64) -> CommandResult<u64> {
    let metadata = dir.symlink_metadata()?;
    if !metadata.is_dir() {
        return Err(changed());
    }
    static HASHER: OnceLock<RandomState> = OnceLock::new();
    Ok(HASHER
        .get_or_init(RandomState::new)
        .hash_one((dir, version, file_id(dir, &metadata)?)))
}

pub(super) fn entry_id(root: u64, entry: &DownloadMetaEntry, stamp: FileStamp) -> String {
    let mut hash = DefaultHasher::new();
    (
        root,
        &entry.filename,
        entry.create_time.to_bits(),
        &entry.quality,
        entry.song.get("id"),
        entry.song.get("source"),
        stamp,
    )
        .hash(&mut hash);
    format!("{:016x}", hash.finish())
}
