use super::*;
use crate::test_support::TempDir;

fn abandoned(dir: &Path) -> PathBuf {
    let staged = StagedDownload::create(dir, "track.mp3").unwrap();
    let path = staged.path.clone();
    let other = dir.join("holder");
    fs::rename(&path, &other).unwrap();
    drop(staged);
    fs::rename(other, &path).unwrap();
    path
}

#[test]
fn cleanup_requires_known_old_time_and_ownership_and_an_inactive_task() {
    let now = SystemTime::now();
    assert!(!is_stale_partial(None, now));
    assert!(!is_stale_partial(Some(now + Duration::from_secs(1)), now));
    assert!(!is_stale_partial(Some(now - Duration::from_secs(1)), now));
    let directory = TempDir::new();
    let dir = &directory.0;
    let running = StagedDownload::create(dir, "running.mp3").unwrap();
    let stale = abandoned(dir);
    let replaced = abandoned(dir);
    fs::rename(&replaced, dir.join("old.part")).unwrap();
    let keep = [
        dir.join("downloads.json"),
        dir.join("track.mp3.partial-1700000000000"),
        dir.join("track.mp3.partial-1700000000000-0"),
        dir.join("live.partial-demo.flac"),
        dir.join(".tunefree-part-v1-12345678901234567890.0000000000000000.part"),
        replaced,
    ];
    for path in &keep {
        fs::write(path, b"protected").unwrap();
    }
    cleanup_stale_partials(dir, now);
    assert!(stale.exists());
    let future = now + STALE_PARTIAL_MAX_AGE + Duration::from_secs(60);
    cleanup_stale_partials(dir, future);
    assert!(!stale.exists());
    assert!(running.path.exists());
    for path in &keep {
        assert_eq!(fs::read(path).unwrap(), b"protected");
    }
    cleanup_stale_partials(&dir.join("does-not-exist"), future);
}

#[cfg(unix)]
#[test]
fn cleanup_skips_symlinks_even_when_their_target_is_the_original_partial() {
    let directory = TempDir::new();
    let dir = &directory.0;
    let partial = abandoned(dir);
    let protected = dir.join("song.mp3");
    fs::rename(&partial, &protected).unwrap();
    std::os::unix::fs::symlink(&protected, &partial).unwrap();
    cleanup_stale_partials(
        dir,
        SystemTime::now() + STALE_PARTIAL_MAX_AGE + Duration::from_secs(1),
    );
    assert!(partial.is_symlink());
    assert!(protected.exists());
}
