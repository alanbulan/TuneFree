use super::super::path::{sanitize_filename, AUDIO_FILE_EXTENSIONS};
use super::super::test_fixture::Downloads;
use super::*;
use crate::test_support::TempDir;

#[tokio::test]
async fn stale_delete_never_follows_the_active_directory_or_a_replaced_record() {
    let fixture = Downloads::new();
    let first = &fixture.dir.0;
    let second = TempDir::new();
    let entry = fixture.seed("same.mp3", "320k", 1.0, b"first");
    write_downloads_json(first, std::slice::from_ref(&entry)).unwrap();
    let handle = fixture.app.handle().clone();
    let confirmation = scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .remove(0);
    assert!(!confirmation.entry_id.is_empty());
    assert!(!std::fs::read_to_string(first.join("downloads.json"))
        .unwrap()
        .contains("entryId"));
    let delete = || {
        delete_download_file_inner(
            handle.clone(),
            "same.mp3".into(),
            confirmation.entry_id.clone(),
        )
    };

    write_downloads_json(first, &[]).unwrap();
    assert!(delete().await.is_err());
    let changed = DownloadMetaEntry {
        create_time: 2.0,
        ..entry.clone()
    };
    write_downloads_json(first, &[changed]).unwrap();
    assert_eq!(delete().await.unwrap_err().code, ErrorCode::Io);
    write_downloads_json(first, std::slice::from_ref(&entry)).unwrap();
    let missing = first.join("offline");
    save_approved_download_dir(&handle, &missing).unwrap();
    assert_eq!(
        delete().await.unwrap_err().code,
        ErrorCode::DownloadDirInvalid
    );
    assert!(!missing.exists());
    std::fs::write(second.0.join("same.mp3"), b"other").unwrap();
    write_downloads_json(&second.0, &[entry]).unwrap();
    save_approved_download_dir(&handle, &second.0).unwrap();
    assert!(delete().await.is_err());
    assert_eq!(std::fs::read(second.0.join("same.mp3")).unwrap(), b"other");
    save_approved_download_dir(&handle, first).unwrap();
    assert!(delete().await.is_err());
    assert_eq!(std::fs::read(first.join("same.mp3")).unwrap(), b"first");

    save_approved_download_dir(&handle, &second.0).unwrap();
    let fresh = scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .remove(0);
    delete_download_file_inner(handle.clone(), fresh.filename, fresh.entry_id)
        .await
        .unwrap();
    assert!(!second.0.join("same.mp3").exists());
    assert_eq!(std::fs::read(first.join("same.mp3")).unwrap(), b"first");
}

#[tokio::test]
async fn scan_rechecks_external_changes_without_sending_song_data_in_the_summary() {
    let fixture = Downloads::new();
    let handle = fixture.app.handle().clone();
    let dir = &fixture.dir.0;
    let store = DownloadMetaStore::resolve(&handle);
    let entries: Vec<_> = (0..1_000)
        .map(|number| fixture.seed(&format!("{number}.mp3"), "320k", number as f64, b"one"))
        .collect();
    write_downloads_json(dir, &entries).unwrap();
    let summary = scan_download_dir_blocking(&handle, &store, None).unwrap();
    assert_eq!(
        serde_json::to_value(summary).unwrap(),
        serde_json::json!({
            "count":1000,"size":3000,"indexSize":std::fs::metadata(dir.join("downloads.json")).unwrap().len()
        })
    );
    let scanned = scan_download_dir_inner(handle.clone()).await.unwrap();
    assert_eq!(scanned.len(), 1000);
    let newest = &scanned[0];
    std::fs::rename(dir.join(&newest.filename), dir.join("backup.mp3")).unwrap();
    std::fs::write(dir.join(&newest.filename), b"two").unwrap();
    let stale = delete_download_file_inner(
        handle.clone(),
        newest.filename.clone(),
        newest.entry_id.clone(),
    )
    .await
    .unwrap_err();
    assert_eq!(stale.code, ErrorCode::Io);
    assert_eq!(std::fs::read(dir.join(&newest.filename)).unwrap(), b"two");
    std::fs::remove_file(dir.join("1.mp3")).unwrap();
    std::fs::write(dir.join("2.mp3"), b"four").unwrap();
    let summary = scan_download_dir_blocking(&handle, &store, None).unwrap();
    assert_eq!((summary.count, summary.size), (999, 2998));
    let snapshot = store.snapshot(dir).unwrap();
    let new = fixture.seed("latest.mp3", "320k", 1001.0, b"later");
    write_downloads_json(dir, &[new]).unwrap();
    assert!(store.finish_scan(&snapshot, store.version(), &[1]).is_err());
    assert_eq!(
        scan_download_dir_inner(handle.clone()).await.unwrap()[0].filename,
        "latest.mp3"
    );
}

#[test]
fn replacement_between_recheck_and_removal_is_restored_without_clobbering_it() {
    let dir = TempDir::new();
    let path = dir.0.join("confirmed.mp3");
    let backup = dir.0.join("original.mp3");
    std::fs::write(&path, b"first").unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            barrier.wait();
            std::fs::rename(&path, &backup).unwrap();
            std::fs::write(&path, b"other").unwrap();
            barrier.wait();
        });
        let (_, stamp) = audio_file(&dir.0, "confirmed.mp3").unwrap();
        barrier.wait();
        barrier.wait();
        assert!(stamp.remove(&path).is_err());
    });
    assert_eq!(std::fs::read(&path).unwrap(), b"other");
    assert_eq!(std::fs::read(&backup).unwrap(), b"first");
    assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 2);
}

#[cfg(unix)]
#[tokio::test]
async fn in_directory_links_never_authorize_playback_or_deletion_of_their_targets() {
    let fixture = Downloads::new();
    let handle = fixture.app.handle().clone();
    let dir = &fixture.dir.0;
    let entry = fixture.seed("song.mp3", "320k", 1.0, b"original");
    write_downloads_json(dir, &[entry]).unwrap();
    let scanned = scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .remove(0);
    let link = dir.join("song.mp3");
    let protected = dir.join("other.mp3");
    std::fs::rename(&link, &protected).unwrap();
    std::os::unix::fs::symlink(&protected, &link).unwrap();
    assert!(
        delete_download_file_inner(handle.clone(), scanned.filename, scanned.entry_id)
            .await
            .is_err()
    );
    assert!(scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .is_empty());
    assert!(
        resolve_local_playback_inner(handle, "1".to_owned(), "qq".to_owned(), None, None)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(std::fs::read(&protected).unwrap(), b"original");
    assert!(link.is_symlink());
}

#[tokio::test]
async fn escaped_reserved_names_can_be_played_and_deleted_idempotently() {
    for original in ["CON.mp3", "NUL.flac", "COM1.wav", "LPT9.m4a"] {
        let fixture = Downloads::new();
        let name = sanitize_filename(original, None, AUDIO_FILE_EXTENSIONS).unwrap();
        let entry = fixture.seed(&name, "320k", 1.0, b"audio");
        write_downloads_json(&fixture.dir.0, &[entry]).unwrap();
        let handle = fixture.app.handle().clone();
        let selected =
            resolve_local_playback_inner(handle.clone(), "1".into(), "qq".into(), None, None)
                .await
                .unwrap()
                .unwrap();
        assert!(selected.filepath.ends_with(&name));
        let entry = scan_download_dir_inner(handle.clone())
            .await
            .unwrap()
            .remove(0);
        delete_download_file_inner(handle.clone(), name.clone(), entry.entry_id.clone())
            .await
            .unwrap();
        assert!(
            delete_download_file_inner(handle, name.clone(), entry.entry_id)
                .await
                .is_err()
        );
        assert!(!fixture.dir.0.join(&name).exists());
        assert!(read_downloads_json(&fixture.dir.0).unwrap().is_empty());
    }
}

#[tokio::test]
async fn scanning_offline_resolution_and_deletion_share_the_authorized_directory() {
    let fixture = Downloads::new();
    let first = fixture.seed("older.mp3", "320k", 1.0, b"audio");
    let newer = fixture.seed("newer.flac", "flac", 2.0, b"lossless-audio");
    let missing = DownloadMetaEntry {
        filename: "missing.mp3".into(),
        ..first.clone()
    };
    write_downloads_json(&fixture.dir.0, &[first, missing, newer]).unwrap();
    let handle = fixture.app.handle().clone();
    let entries = scan_download_dir_inner(handle.clone()).await.unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].filename, "newer.flac");
    assert_eq!(entries[0].size, 14);
    assert_eq!(read_downloads_json(&fixture.dir.0).unwrap().len(), 2);
    let resolve = |excluded| {
        resolve_local_playback_inner(
            handle.clone(),
            "1".into(),
            "qq".into(),
            Some("flac".into()),
            excluded,
        )
    };
    let selected = resolve(None).await.unwrap().unwrap();
    assert_eq!(selected.quality, "flac");
    assert!(selected.filepath.ends_with("newer.flac"));
    assert!(resolve_local_playback_inner(
        handle.clone(),
        "missing".into(),
        "qq".into(),
        None,
        None
    )
    .await
    .unwrap()
    .is_none());
    let next = resolve(Some(vec![selected.filepath]))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.quality, "320k");
    std::fs::remove_file(fixture.dir.0.join("newer.flac")).unwrap();
    let fallback = resolve(None).await.unwrap().unwrap();
    assert_eq!(fallback.quality, "320k");
    delete_download_file_inner(
        handle.clone(),
        "older.mp3".into(),
        entries[1].entry_id.clone(),
    )
    .await
    .unwrap();
    assert!(!fixture.dir.0.join("older.mp3").exists());
    assert!(
        resolve_local_playback_inner(handle.clone(), "1".into(), "qq".into(), None, None)
            .await
            .unwrap()
            .is_none()
    );
    assert!(delete_download_file_inner(
        handle.clone(),
        "newer.flac".into(),
        entries[0].entry_id.clone()
    )
    .await
    .is_err());
    assert!(scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .is_empty());
    assert!(read_downloads_json(&fixture.dir.0).unwrap().is_empty());
}

#[tokio::test]
async fn resetting_an_approved_directory_returns_the_computed_default() {
    let fixture = Downloads::new();
    let handle = fixture.app.handle().clone();
    assert_eq!(
        get_download_dir_inner(handle.clone()).await.unwrap(),
        display_path(&fixture.dir.0.canonicalize().unwrap())
    );
    let default = display_path(&resolve_default_download_dir(&handle).unwrap());
    assert_eq!(reset_download_dir_inner(handle).await.unwrap(), default);
}

// 依赖 Windows 独占 share_mode 文件锁语义；POSIX 允许同进程删除已打开文件。
#[cfg(windows)]
#[tokio::test]
async fn a_locked_file_is_not_misclassified_as_deleted_and_metadata_survives() {
    use std::os::windows::fs::OpenOptionsExt;
    let fixture = Downloads::new();
    let item = fixture.seed("locked.mp3", "320k", 1.0, b"audio");
    write_downloads_json(&fixture.dir.0, &[item]).unwrap();
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(fixture.dir.0.join("locked.mp3"))
        .unwrap();
    let handle = fixture.app.handle().clone();
    let entry = scan_download_dir_inner(handle.clone())
        .await
        .unwrap()
        .remove(0);
    assert_eq!(
        delete_download_file_inner(handle.clone(), "locked.mp3".into(), entry.entry_id.clone())
            .await
            .unwrap_err()
            .code,
        ErrorCode::Io
    );
    assert_eq!(read_downloads_json(&fixture.dir.0).unwrap().len(), 1);
    drop(lock);
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(fixture.dir.0.join("locked.mp3"))
        .unwrap();
    assert_eq!(
        delete_download_file_inner(handle.clone(), "locked.mp3".into(), entry.entry_id.clone())
            .await
            .unwrap_err()
            .code,
        ErrorCode::Io
    );
    assert_eq!(read_downloads_json(&fixture.dir.0).unwrap().len(), 1);
    drop(lock);
    delete_download_file_inner(handle, "locked.mp3".into(), entry.entry_id)
        .await
        .unwrap();
    assert!(read_downloads_json(&fixture.dir.0).unwrap().is_empty());
}

#[tokio::test]
async fn blocking_task_panics_are_reported_as_command_errors() {
    let error = run_downloads_blocking::<(), _>(|| panic!("test worker panic"))
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Internal);
}
