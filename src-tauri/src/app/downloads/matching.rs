use std::sync::Arc;

use serde_json::Value;
use tauri::Runtime;

use super::commands::run_downloads_blocking;
use super::files::{audio_file, changed, directory_id, entry_id, FileStamp};
use super::meta::{song_key, write_sidecar, DownloadMetaEntry};
use super::path::resolve_safe_download_dir;
use super::DownloadMetaStore;
use crate::app::error::{CommandError, CommandResult};
use crate::recommendation::{RecSong, RecommendationService};

fn checked_song(value: &Value, local: bool) -> CommandResult<RecSong> {
    let invalid = || CommandError::invalid_argument("歌曲身份或元数据不完整，请重新选择");
    let (source, id) = song_key(value).ok_or_else(invalid)?;
    let valid_source = if local {
        source == "local"
    } else {
        matches!(
            source.as_str(),
            "netease" | "qq" | "kuwo" | "kugou" | "migu" | "joox" | "bilibili"
        )
    };
    if !valid_source || id.trim().is_empty() || id.len() > 200 || id.starts_with("temp_") && !local
    {
        return Err(invalid());
    }
    let mut metadata = value.clone();
    let fields = metadata.as_object_mut().ok_or_else(invalid)?;
    for field in ["artist", "album", "name"] {
        if !fields.get(field).is_some_and(Value::is_string) {
            fields.insert(field.to_owned(), Value::String(String::new()));
        }
    }
    let song: RecSong = serde_json::from_value(metadata).map_err(|_| invalid())?;
    if !local && (song.name.trim().is_empty() || value.get("url").is_some()) {
        return Err(invalid());
    }
    Ok(song)
}

fn match_download_blocking<R: Runtime>(
    app: &tauri::AppHandle<R>,
    service: &RecommendationService,
    filename: &str,
    expected: &str,
    song: Option<Value>,
) -> CommandResult<()> {
    let store = DownloadMetaStore::resolve(app);
    store.with_lock(|| {
        let dir = resolve_safe_download_dir(app)?;
        let root = directory_id(&dir, store.version())?;
        let index = dir.join("downloads.json");
        let before = FileStamp::read(&index)?;
        let mut entries: Vec<Value> = serde_json::from_slice(&std::fs::read(&index)?)
            .map_err(|_| CommandError::io("下载记录格式损坏，原文件已保留"))?;
        let mut matches = entries
            .iter()
            .enumerate()
            .filter(|(_, row)| row["filename"] == filename);
        let (position, row) = matches.next().ok_or_else(changed)?;
        let entry: DownloadMetaEntry = serde_json::from_value(row.clone())?;
        let (_, stamp) = audio_file(&dir, filename)?;
        if matches.next().is_some() || entry_id(root, &entry, stamp) != expected {
            return Err(changed());
        }
        let undo = song.is_none();
        let (original, target) = match (entry.original_song, song) {
            (None, Some(target)) => (entry.song, target),
            (Some(original), None) => (original, entry.song),
            _ => return Err(changed()),
        };
        let local = checked_song(&original, true)?;
        let platform = checked_song(&target, false)?;
        let local_key = song_key(&original);
        if entries.iter().enumerate().any(|(other, item)| {
            other != position
                && (song_key(&item["song"]) == local_key
                    || song_key(&item["originalSong"]) == local_key)
        }) {
            return Err(CommandError::invalid_argument(
                "多个文件共用本地歌曲 ID，无法区分播放历史",
            ));
        }
        let previous = row.clone();
        let fields = entries[position].as_object_mut().ok_or_else(changed)?;
        if undo {
            fields.remove("originalSong");
            fields.insert("song".into(), original);
        } else {
            fields.insert("originalSong".into(), original);
            fields.insert("song".into(), target);
        }
        let mut written = None;
        let result = service.with_matched_history(&local, &platform, undo, || {
            if root != directory_id(&dir, store.version())?
                || audio_file(&dir, filename)?.1 != stamp
                || FileStamp::read(&index)? != before
            {
                return Err(changed());
            }
            write_sidecar(&dir, &entries)?;
            store.invalidate();
            written = Some(FileStamp::read(&index)?);
            Ok(())
        });
        if let (Err(_), Some(saved)) = (&result, written) {
            if FileStamp::read(&index)? != saved || root != directory_id(&dir, store.version())? {
                return Err(changed());
            }
            entries[position] = previous;
            write_sidecar(&dir, &entries)?;
        }
        result
    })
}

#[tauri::command]
pub(crate) async fn match_download_song(
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, Arc<RecommendationService>>,
    filename: String,
    entry_id: String,
    song: Option<serde_json::Value>,
) -> CommandResult<()> {
    let service = Arc::clone(state.inner());
    run_downloads_blocking(move || {
        match_download_blocking(&app_handle, &service, &filename, &entry_id, song)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::downloads::{
        commands::scan_download_dir_inner, meta::read_downloads_json, test_fixture::Downloads,
    };
    use crate::recommendation::{
        service::tests::{initialized_service, test_connection},
        RecommendationEvent,
    };

    fn local_song() -> (Value, RecSong) {
        let raw = serde_json::json!({
            "id":"local-42", "source":"local", "name":"星空",
            "artist":"歌手甲", "album":"专辑", "durationSeconds":199
        });
        (raw.clone(), checked_song(&raw, true).unwrap())
    }

    fn platform_song() -> (Value, RecSong) {
        let raw = serde_json::json!({
            "id":"123", "source":"qq", "name":"星空", "artist":"歌手甲",
            "album":"专辑", "pic":"https://img.test/cover.jpg", "lrc":"[00:00]星空",
            "durationSeconds":199
        });
        (raw.clone(), checked_song(&raw, false).unwrap())
    }

    async fn indexed_id(fixture: &Downloads) -> String {
        scan_download_dir_inner(fixture.app.handle().clone())
            .await
            .unwrap()
            .remove(0)
            .entry_id
    }

    fn entry(fixture: &Downloads, local: Value) -> DownloadMetaEntry {
        let mut entry = fixture.seed("song.flac", "flac", 2.0, b"audio");
        entry.song = local;
        entry
    }

    fn log_play(service: &RecommendationService, song: RecSong, session_id: &str) {
        service
            .log_event(RecommendationEvent {
                event_type: "play_start".into(),
                song: Some(song),
                session_id: Some(session_id.into()),
                position_seconds: Some(0.0),
                duration_seconds: Some(199.0),
                quality: Some("flac".into()),
                context: None,
            })
            .unwrap();
    }

    fn assert_matched_history(service: &RecommendationService, events: i64, original: i64) {
        let conn = test_connection(service);
        let actual: (i64, i64, i64) = conn
            .lock()
            .query_row(
                "SELECT COUNT(*), COUNT(DISTINCT track_key),
                    SUM(original_local_id = 'local-42') FROM play_events",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(actual, (events, 1, original));
        assert_eq!(
            conn.lock()
                .query_row(
                    "SELECT COUNT(*) FROM user_profile WHERE key = 'source:local'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn confirmation_merges_history_and_original_local_file_playback_and_undo_restores_both() {
        let fixture = Downloads::new();
        let app = fixture.app.handle().clone();
        let store = DownloadMetaStore::resolve(&app);
        let service = Arc::new(initialized_service(&fixture.app));
        let (local_value, local) = local_song();
        let (platform_value, platform) = platform_song();
        let download = entry(&fixture, local_value.clone());
        let filename = download.filename.clone();
        let mut row = serde_json::to_value(&download).unwrap();
        row["customTag"] = Value::from("test");
        write_sidecar(&fixture.dir.0, std::slice::from_ref(&row)).unwrap();
        log_play(&service, local.clone(), "playback:local-match");
        log_play(&service, platform, "playback:platform-match");

        match_download_blocking(
            &app,
            &service,
            &filename,
            &indexed_id(&fixture).await,
            Some(platform_value.clone()),
        )
        .unwrap();

        let matched = store.matching_entries(&fixture.dir.0, "123", "qq").unwrap();
        let local_lookup = store
            .matching_entries(&fixture.dir.0, "local-42", "local")
            .unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(local_lookup.len(), 1);
        assert_eq!(local_lookup[0].filename, filename);
        assert_eq!(matched[0].song["lrc"], "[00:00]星空");
        assert_eq!(matched[0].original_song.as_ref().unwrap()["id"], "local-42");
        assert_eq!(matched[0].quality, "flac");
        log_play(&service, local.clone(), "playback:queued-before-match");
        let conn = test_connection(&service);
        assert_matched_history(&service, 3, 2);
        match_download_blocking(&app, &service, &filename, &indexed_id(&fixture).await, None)
            .unwrap();
        let restored = store
            .matching_entries(&fixture.dir.0, "local-42", "local")
            .unwrap();
        assert_eq!(restored.len(), 1);
        assert!(restored[0].original_song.is_none());
        assert_eq!(restored[0].song["source"], "local");
        let restored_rows: Vec<Value> =
            serde_json::from_slice(&std::fs::read(fixture.dir.0.join("downloads.json")).unwrap())
                .unwrap();
        assert_eq!(restored_rows, vec![row]);
        assert_eq!(
            std::fs::read(fixture.dir.0.join(filename)).unwrap(),
            b"audio"
        );
        let guard = conn.lock();
        let events: (i64, i64) = guard
            .query_row(
                "SELECT COUNT(DISTINCT track_key),
                    SUM(source = 'local' AND source_id = 'local-42') FROM play_events",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(events, (2, 2));
    }

    #[tokio::test]
    async fn matching_without_prior_history_maps_later_local_queue_events() {
        let fixture = Downloads::new();
        let app = fixture.app.handle().clone();
        let service = Arc::new(initialized_service(&fixture.app));
        let (local_value, local) = local_song();
        let download = entry(&fixture, local_value);
        let filename = download.filename.clone();
        write_sidecar(&fixture.dir.0, &[download]).unwrap();
        match_download_blocking(
            &app,
            &service,
            &filename,
            &indexed_id(&fixture).await,
            Some(platform_song().0),
        )
        .unwrap();

        test_connection(&service)
            .lock()
            .execute("DELETE FROM tracks", [])
            .unwrap();
        log_play(&service, local, "playback:matched-afterward");

        let conn = test_connection(&service);
        let guard = conn.lock();
        let event: (String, String, Option<String>) = guard
            .query_row(
                "SELECT track_key, source, original_local_id FROM play_events",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            event,
            ("qq:123".into(), "qq".into(), Some("local-42".into()))
        );
        assert_eq!(
            guard
                .query_row(
                    "SELECT COUNT(*) FROM user_profile WHERE key = 'source:local'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn invalid_candidates_and_changed_entry_identity_leave_file_and_history_untouched() {
        let fixture = Downloads::new();
        let app = fixture.app.handle().clone();
        let service = Arc::new(initialized_service(&fixture.app));
        let (local_value, local) = local_song();
        let download = entry(&fixture, local_value);
        let filename = download.filename.clone();
        write_sidecar(&fixture.dir.0, std::slice::from_ref(&download)).unwrap();
        service
            .log_event(RecommendationEvent {
                event_type: "play_start".into(),
                song: Some(local),
                session_id: Some("playback:stale-match".into()),
                position_seconds: Some(0.0),
                duration_seconds: Some(199.0),
                quality: None,
                context: None,
            })
            .unwrap();

        let id = indexed_id(&fixture).await;
        let rejected = match_download_blocking(
            &app,
            &service,
            &filename,
            &id,
            Some(
                serde_json::json!({"id":"123", "source":"qq", "name":"歌曲", "url":"https://audio.test/song.mp3"}),
            ),
        );
        assert_eq!(
            rejected.unwrap_err().code,
            crate::app::error::ErrorCode::InvalidArgument
        );

        let changed = DownloadMetaEntry {
            create_time: 3.0,
            ..download.clone()
        };
        write_sidecar(&fixture.dir.0, &[changed]).unwrap();
        let stale =
            match_download_blocking(&app, &service, &filename, &id, Some(platform_song().0));
        assert_eq!(stale.unwrap_err().code, crate::app::error::ErrorCode::Io);
        let entries = read_downloads_json(&fixture.dir.0).unwrap();
        assert!(entries[0].original_song.is_none());
        assert_eq!(entries[0].song["source"], "local");
        let guard = test_connection(&service);
        assert_eq!(
            guard
                .lock()
                .query_row(
                    "SELECT COUNT(*) FROM play_events WHERE original_local_id IS NOT NULL",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
    }
}
