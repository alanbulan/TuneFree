use rusqlite::TransactionBehavior;

use super::*;

#[cfg(test)]
#[path = "__tests__/library_boundaries.rs"]
mod boundary_tests;

impl RecommendationService {
    pub fn sync_library(&self, snapshot: LibrarySnapshot) -> CommandResult<bool> {
        let conn = self.conn_handle()?;
        let sync_result = {
            let mut conn = conn.lock();
            if !llm_config::load_recommendation_enabled(&conn)
                .map_err(|error| CommandError::from_sqlite("读取推荐开关失败", error))?
            {
                return Ok(false);
            }
            if let Some(delta) = snapshot.delta.as_ref() {
                apply_library_delta(&mut conn, delta)
            } else {
                sync_library_snapshot(&mut conn, &snapshot)
            }
        };

        let library_changed = match sync_result {
            Ok(changed) => {
                *self.initial_sync_error.lock() = None;
                changed
            }
            Err(error) => {
                if !self.initial_library_synced.load(Ordering::SeqCst) {
                    *self.initial_sync_error.lock() = Some(error.message.clone());
                }
                return Err(error);
            }
        };

        let first_sync = !self.initial_library_synced.swap(true, Ordering::SeqCst);
        if first_sync {
            if library_changed {
                self.invalidate_current_tasks();
            }
            let job = self.start_startup_recommendation_job()?;
            if job.is_some_and(|job| {
                matches!(job.status, RecommendationJobStatus::Waiting)
                    && job.next_refresh_at.is_some()
            }) {
                self.schedule_dynamic_recommendation_refresh("初始曲库已同步");
            }
        } else if library_changed {
            self.invalidate_and_schedule_refresh("曲库同步");
        }
        Ok(true)
    }

    /// 手动重建共现索引：与定期维护、迁移重建串行化；磁盘库使用独立维护连接，
    /// 在写事务外完成内存聚合，不阻塞全局连接的常规读写。
    pub fn rebuild_index(&self) -> CommandResult<()> {
        let _maintenance_guard = self.maintenance_lock.lock();
        let handle = self.db_handle()?;
        if handle.path.as_os_str().is_empty() {
            let mut conn = handle.conn.lock();
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| CommandError::from_sqlite("开启共现索引事务失败", error))?;
            rebuild_cooccurrence_index(&tx)
                .map_err(|error| CommandError::from_sqlite("重建共现索引失败", error))?;
            tx.commit()
                .map_err(|error| CommandError::from_sqlite("提交共现索引事务失败", error))?;
            return Ok(());
        }

        let mut conn = db::open_maintenance_connection(&handle.path).map_err(|error| {
            log::warn!("打开共现重建连接失败: {}", error);
            CommandError::database("打开推荐数据库失败")
        })?;
        rebuild_cooccurrence_on_connection_with_hook(&mut conn, || {})
    }
}

pub(super) fn rebuild_cooccurrence_on_connection_with_hook<F>(
    conn: &mut Connection,
    before_commit_tx: F,
) -> CommandResult<()>
where
    F: FnOnce(),
{
    let (snapshot_max_id, snapshot_count, pairs) = {
        let read_tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|error| CommandError::from_sqlite("开启共现只读快照失败", error))?;
        let snapshot_max_id: i64 = read_tx
            .query_row("SELECT COALESCE(MAX(id), 0) FROM play_events", [], |row| {
                row.get(0)
            })
            .map_err(|error| CommandError::from_sqlite("读取播放事件水位失败", error))?;
        let snapshot_count: i64 = read_tx
            .query_row(
                "SELECT COUNT(*) FROM play_events WHERE id <= ?1 AND event_type = 'play_start' AND track_key IS NOT NULL AND session_id LIKE 'playback:%'",
                [snapshot_max_id],
                |row| row.get(0),
            )
            .map_err(|error| CommandError::from_sqlite("读取共现事件数量失败", error))?;
        let pairs = events::compute_session_cooccurrence(&read_tx, None, Some(snapshot_max_id))
            .map_err(|error| CommandError::from_sqlite("聚合共现索引失败", error))?;
        (snapshot_max_id, snapshot_count, pairs)
    };
    before_commit_tx();

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启共现索引事务失败", error))?;
    let current_count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM play_events WHERE id <= ?1 AND event_type = 'play_start' AND track_key IS NOT NULL AND session_id LIKE 'playback:%'",
            [snapshot_max_id],
            |row| row.get(0),
        )
        .map_err(|error| CommandError::from_sqlite("校验共现事件数量失败", error))?;
    if current_count != snapshot_count {
        rebuild_cooccurrence_index(&tx)
            .map_err(|error| CommandError::from_sqlite("重建共现索引失败", error))?;
    } else {
        events::replace_session_cooccurrence(&tx, &pairs, catalog::now_ms())
            .map_err(|error| CommandError::from_sqlite("重建共现索引失败", error))?;
        // 补齐聚合阶段与开启写事务之间新到达的尾部 `play_start` 事件，避免覆盖新建关联。
        let tail_events = {
            let mut stmt = tx
                .prepare_cached(
                    r#"
                    SELECT id, track_key, session_id
                    FROM play_events
                    WHERE id > ?1
                      AND event_type = 'play_start'
                      AND track_key IS NOT NULL
                      AND session_id LIKE 'playback:%'
                    ORDER BY created_at, id
                    "#,
                )
                .map_err(|error| CommandError::from_sqlite("准备尾部共现事件查询失败", error))?;
            let rows = stmt
                .query_map([snapshot_max_id], |row| {
                    Ok(events::InsertedRecommendationEvent {
                        id: row.get(0)?,
                        track_key: row.get(1)?,
                        session_id: row.get(2)?,
                    })
                })
                .map_err(|error| CommandError::from_sqlite("读取尾部共现事件失败", error))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| CommandError::from_sqlite("解析尾部共现事件失败", error))?
        };
        for inserted in &tail_events {
            events::update_session_cooccurrence_for_event(&tx, inserted)
                .map_err(|error| CommandError::from_sqlite("补齐尾部共现索引失败", error))?;
        }
    }
    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交共现索引事务失败", error))?;
    Ok(())
}

pub(super) fn sync_library_snapshot(
    conn: &mut Connection,
    snapshot: &LibrarySnapshot,
) -> CommandResult<bool> {
    let (new_memberships, library_tracks) = build_library_memberships(snapshot);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启曲库同步事务失败", error))?;
    let old_memberships = load_library_memberships(&tx)
        .map_err(|error| CommandError::from_sqlite("读取曲库成员失败", error))?;
    let added_memberships = new_memberships
        .difference(&old_memberships)
        .cloned()
        .collect::<Vec<_>>();
    let removed_memberships = old_memberships
        .difference(&new_memberships)
        .cloned()
        .collect::<Vec<_>>();
    let existing_tracks = catalog::get_tracks(&tx, library_tracks.keys().map(String::as_str))
        .map_err(|error| CommandError::from_sqlite("读取曲库歌曲失败", error))?;
    let mut upsert_songs = Vec::new();
    for (track_key, song) in &library_tracks {
        if existing_tracks
            .get(track_key)
            .map(|current| !song_metadata_equal(current, song))
            .unwrap_or(true)
        {
            upsert_songs.push(song.clone());
        }
    }
    let library_changed =
        apply_library_changes(&tx, &upsert_songs, &added_memberships, &removed_memberships)?;

    for song in &snapshot.queue {
        catalog::upsert_track(&tx, song)
            .map_err(|error| CommandError::from_sqlite("同步播放队列失败", error))?;
    }
    if let Some(song) = &snapshot.current_song {
        catalog::upsert_track(&tx, song)
            .map_err(|error| CommandError::from_sqlite("同步当前歌曲失败", error))?;
    }

    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交曲库同步事务失败", error))?;
    Ok(library_changed)
}

pub(super) fn apply_library_delta(
    conn: &mut Connection,
    delta: &LibraryDelta,
) -> CommandResult<bool> {
    let added_memberships = delta
        .added_memberships
        .iter()
        .map(library_membership_from_change)
        .collect::<CommandResult<Vec<_>>>()?;
    let removed_memberships = delta
        .removed_memberships
        .iter()
        .map(library_membership_from_change)
        .collect::<CommandResult<Vec<_>>>()?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启曲库增量同步事务失败", error))?;
    let changed = apply_library_changes(
        &tx,
        &delta.upsert_songs,
        &added_memberships,
        &removed_memberships,
    )?;
    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交曲库增量同步事务失败", error))?;
    Ok(changed)
}

fn apply_library_changes(
    conn: &Connection,
    upsert_songs: &[RecSong],
    added_memberships: &[LibraryMembershipKey],
    removed_memberships: &[LibraryMembershipKey],
) -> CommandResult<bool> {
    if upsert_songs.is_empty() && added_memberships.is_empty() && removed_memberships.is_empty() {
        return Ok(false);
    }

    let affected_keys = affected_track_keys(upsert_songs, added_memberships, removed_memberships);
    update_affected_profiles(conn, &affected_keys, -1.0, "读取变更前曲库歌曲失败")?;
    remove_memberships(conn, removed_memberships)?;

    for song in upsert_songs {
        catalog::upsert_track(conn, song)
            .map_err(|error| CommandError::from_sqlite("更新曲库歌曲失败", error))?;
    }
    add_memberships(conn, added_memberships)?;
    update_affected_profiles(conn, &affected_keys, 1.0, "读取变更后曲库歌曲失败")?;
    profile::prune_library_profile(conn)
        .map_err(|error| CommandError::from_sqlite("清理曲库画像失败", error))?;
    Ok(true)
}

fn affected_track_keys(
    songs: &[RecSong],
    added: &[LibraryMembershipKey],
    removed: &[LibraryMembershipKey],
) -> HashSet<String> {
    songs
        .iter()
        .map(catalog::track_key)
        .chain(added.iter().map(|item| item.track_key.clone()))
        .chain(removed.iter().map(|item| item.track_key.clone()))
        .collect()
}

fn update_affected_profiles(
    conn: &Connection,
    track_keys: &HashSet<String>,
    direction: f64,
    error_context: &str,
) -> CommandResult<()> {
    let tracks = catalog::get_tracks(conn, track_keys.iter().map(String::as_str))
        .map_err(|error| CommandError::from_sqlite(error_context, error))?;
    for (track_key, song) in &tracks {
        apply_membership_profile(conn, track_key, song, direction)?;
    }
    Ok(())
}

fn remove_memberships(
    conn: &Connection,
    memberships: &[LibraryMembershipKey],
) -> CommandResult<()> {
    if memberships.is_empty() {
        return Ok(());
    }
    let mut stmt = conn
        .prepare_cached(
            "DELETE FROM library_membership WHERE container_type = ?1 AND container_id = ?2 AND track_key = ?3",
        )
        .map_err(|error| CommandError::from_sqlite("删除曲库成员失败", error))?;
    for item in memberships {
        stmt.execute(params![
            &item.container_type,
            &item.container_id,
            &item.track_key
        ])
        .map_err(|error| CommandError::from_sqlite("删除曲库成员失败", error))?;
    }
    Ok(())
}

fn add_memberships(conn: &Connection, memberships: &[LibraryMembershipKey]) -> CommandResult<()> {
    if memberships.is_empty() {
        return Ok(());
    }
    let existing =
        catalog::get_tracks(conn, memberships.iter().map(|item| item.track_key.as_str()))
            .map_err(|error| CommandError::from_sqlite("检查曲库歌曲失败", error))?;
    let now = catalog::now_ms();
    let mut stmt = conn
        .prepare_cached(
            "INSERT OR IGNORE INTO library_membership (container_type, container_id, track_key, updated_at) VALUES (?1, ?2, ?3, ?4)",
        )
        .map_err(|error| CommandError::from_sqlite("新增曲库成员失败", error))?;
    for item in memberships {
        if !existing.contains_key(&item.track_key) {
            return Err(CommandError::invalid_argument(format!(
                "新增曲库成员缺少歌曲信息: {}",
                item.track_key
            )));
        }
        stmt.execute(params![
            &item.container_type,
            &item.container_id,
            &item.track_key,
            now
        ])
        .map_err(|error| CommandError::from_sqlite("新增曲库成员失败", error))?;
    }
    Ok(())
}

fn apply_membership_profile(
    conn: &Connection,
    track_key: &str,
    song: &RecSong,
    direction: f64,
) -> CommandResult<()> {
    let mut stmt = conn
        .prepare_cached("SELECT container_type FROM library_membership WHERE track_key = ?1")
        .map_err(|error| CommandError::from_sqlite("读取曲库成员画像失败", error))?;
    let memberships = stmt
        .query_map([track_key], |row| row.get::<_, String>(0))
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|error| CommandError::from_sqlite("读取曲库成员画像失败", error))?;
    for container_type in memberships {
        profile::add_library_profile_for_song(
            conn,
            song,
            direction * membership_profile_weight(&container_type),
            None,
        )
        .map_err(|error| CommandError::from_sqlite("更新曲库画像失败", error))?;
    }
    Ok(())
}

fn library_membership_from_change(
    change: &LibraryMembershipChange,
) -> CommandResult<LibraryMembershipKey> {
    if !matches!(change.container_type.as_str(), "favorite" | "playlist")
        || change.container_id.trim().is_empty()
        || change.track_key.trim().is_empty()
    {
        return Err(CommandError::invalid_argument("曲库增量成员参数无效"));
    }
    Ok(LibraryMembershipKey {
        container_type: change.container_type.clone(),
        container_id: change.container_id.clone(),
        track_key: change.track_key.clone(),
    })
}

fn song_metadata_equal(left: &RecSong, right: &RecSong) -> bool {
    left.source == right.source
        && left.name == right.name
        && left.artist == right.artist
        && left.album == right.album
        && left.pic == right.pic
        && left.url_id == right.url_id
        && left.lyric_id == right.lyric_id
        && left.types == right.types
}

fn build_library_memberships(
    snapshot: &LibrarySnapshot,
) -> (HashSet<LibraryMembershipKey>, HashMap<String, RecSong>) {
    let mut memberships = HashSet::new();
    let mut tracks = HashMap::new();

    for song in &snapshot.favorites {
        let track_key = catalog::track_key(song);
        tracks.insert(track_key.clone(), song.clone());
        memberships.insert(LibraryMembershipKey {
            container_type: "favorite".to_string(),
            container_id: "favorites".to_string(),
            track_key,
        });
    }

    for playlist in &snapshot.playlists {
        for song in &playlist.songs {
            let track_key = catalog::track_key(song);
            tracks.insert(track_key.clone(), song.clone());
            memberships.insert(LibraryMembershipKey {
                container_type: "playlist".to_string(),
                container_id: playlist.id.clone(),
                track_key,
            });
        }
    }

    (memberships, tracks)
}

fn load_library_memberships(conn: &Connection) -> rusqlite::Result<HashSet<LibraryMembershipKey>> {
    let mut stmt = conn
        .prepare_cached("SELECT container_type, container_id, track_key FROM library_membership")?;
    let rows = stmt.query_map([], |row| {
        Ok(LibraryMembershipKey {
            container_type: row.get(0)?,
            container_id: row.get(1)?,
            track_key: row.get(2)?,
        })
    })?;
    rows.collect()
}

fn membership_profile_weight(container_type: &str) -> f64 {
    match container_type {
        "favorite" => FAVORITE_PROFILE_WEIGHT,
        "playlist" => PLAYLIST_PROFILE_WEIGHT,
        _ => 0.0,
    }
}

pub(super) fn rebuild_cooccurrence_index(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM item_cooccurrence", [])?;
    events::rebuild_session_cooccurrence(conn)
}
