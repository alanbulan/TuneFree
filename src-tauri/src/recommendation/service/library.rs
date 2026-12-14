use rusqlite::TransactionBehavior;

use super::*;

#[cfg(test)]
#[path = "__tests__/library_boundaries.rs"]
mod boundary_tests;

#[derive(Default)]
pub(super) struct LibrarySync {
    session: String,
    version: u64,
}

impl RecommendationService {
    pub fn sync_library(
        &self,
        snapshot: LibrarySnapshot,
        session: String,
        version: u64,
        base_version: Option<u64>,
    ) -> CommandResult<bool> {
        if session.is_empty() || snapshot.delta.is_some() != base_version.is_some() {
            return Err(CommandError::invalid_argument("曲库同步版本参数无效"));
        }
        self.ensure_not_clearing()?;
        let mut committed = self.library_sync.lock();
        self.ensure_not_clearing()?;
        let same_session = session == committed.session;
        let replay = same_session && version == committed.version;
        if (same_session && version < committed.version)
            || base_version.is_some_and(|base| {
                !same_session || base >= version || (!replay && base != committed.version)
            })
        {
            return Ok(false);
        }

        let conn = self.conn_handle()?;
        let library_changed = if replay {
            if !recommendation_writes_enabled(&conn.lock())? {
                return Ok(false);
            }
            false
        } else {
            let result = commit_library(&mut conn.lock(), &snapshot);
            let Some(changed) = result.inspect_err(|error| self.library_sync_failed(error))? else {
                return Ok(false);
            };
            *committed = LibrarySync { session, version };
            changed
        };

        *self.initial_sync_error.lock() = None;
        let first_sync = !self.initial_library_synced.swap(true, Ordering::SeqCst);
        if first_sync {
            if library_changed {
                self.invalidate_current_tasks();
            }
            let job = self
                .start_startup_recommendation_job()
                .inspect_err(|error| {
                    self.initial_library_synced.store(false, Ordering::SeqCst);
                    self.library_sync_failed(error);
                })?;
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

    fn library_sync_failed(&self, error: &CommandError) {
        if self.initial_library_synced.load(Ordering::SeqCst) {
            return;
        }
        let mut job = jobs::cleared_job();
        job.status = RecommendationJobStatus::Error;
        job.stage = RecommendationJobStage::Error;
        job.detail = "初始曲库同步失败，等待重试".into();
        job.error = Some(error.message.clone());
        let _publication = self.cloud_cancel.lock();
        if self.clearing.load(Ordering::SeqCst) {
            return;
        }
        *self.initial_sync_error.lock() = Some(error.message.clone());
        *self.current_job_id.lock() = Some(job.job_id.clone());
        self.recommendation_jobs
            .lock()
            .insert(job.job_id.clone(), job.clone());
        jobs::emit_state_job(self.app_handle(), &job);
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
                        song: None,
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

pub(super) fn commit_library(
    conn: &mut Connection,
    snapshot: &LibrarySnapshot,
) -> CommandResult<Option<bool>> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| CommandError::from_sqlite("开启曲库同步事务失败", error))?;
    if !recommendation_writes_enabled(&tx)? {
        return Ok(None);
    }
    let changed = if let Some(delta) = snapshot.delta.as_ref() {
        apply_library_delta(&tx, delta)?
    } else {
        migration::ensure_library_profile_v9(&tx)
            .map_err(|error| CommandError::from_sqlite("升级曲库画像失败", error))?;
        sync_library_snapshot(&tx, snapshot)?
    };
    tx.commit()
        .map_err(|error| CommandError::from_sqlite("提交曲库同步事务失败", error))?;
    Ok(Some(changed))
}

fn sync_library_snapshot(conn: &Connection, snapshot: &LibrarySnapshot) -> CommandResult<bool> {
    let (new_memberships, library_tracks) = build_library_memberships(snapshot);
    let old_memberships = load_library_memberships(conn)
        .map_err(|error| CommandError::from_sqlite("读取曲库成员失败", error))?;
    let added_memberships = new_memberships
        .difference(&old_memberships)
        .cloned()
        .collect::<Vec<_>>();
    let removed_memberships = old_memberships
        .difference(&new_memberships)
        .cloned()
        .collect::<Vec<_>>();
    let existing_tracks = catalog::get_tracks(conn, library_tracks.keys().map(String::as_str))
        .map_err(|error| CommandError::from_sqlite("读取曲库歌曲失败", error))?;
    let mut upsert_songs = Vec::new();
    for (track_key, song) in library_tracks {
        if existing_tracks
            .get(&track_key)
            .map(|current| !song_metadata_equal(current, &song))
            .unwrap_or(true)
        {
            upsert_songs.push(song);
        }
    }
    apply_library_changes(
        conn,
        &upsert_songs,
        &added_memberships,
        &removed_memberships,
    )
}

fn apply_library_delta(conn: &Connection, delta: &LibraryDelta) -> CommandResult<bool> {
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
    apply_library_changes(
        conn,
        &delta.upsert_songs,
        &added_memberships,
        &removed_memberships,
    )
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
    profile::apply_memberships(conn, &affected_keys, -1.0)
        .map_err(|error| CommandError::from_sqlite("读取变更前曲库歌曲失败", error))?;
    remove_memberships(conn, removed_memberships)?;

    for song in upsert_songs {
        catalog::upsert_library_track(conn, song)
            .map_err(|error| CommandError::from_sqlite("更新曲库歌曲失败", error))?;
    }
    add_memberships(conn, added_memberships)?;
    profile::apply_memberships(conn, &affected_keys, 1.0)
        .map_err(|error| CommandError::from_sqlite("更新曲库画像失败", error))?;
    Ok(true)
}

fn affected_track_keys(
    songs: &[RecSong],
    added: &[LibraryMembershipKey],
    removed: &[LibraryMembershipKey],
) -> Vec<String> {
    songs
        .iter()
        .map(catalog::track_key)
        .chain(added.iter().map(|item| item.track_key.clone()))
        .chain(removed.iter().map(|item| item.track_key.clone()))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect()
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
    let now = catalog::now_ms();
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO library_membership (container_type, container_id, track_key, updated_at)
             SELECT ?1, ?2, track_key, ?4 FROM tracks WHERE track_key = ?3
             ON CONFLICT DO NOTHING",
        )
        .map_err(|error| CommandError::from_sqlite("新增曲库成员失败", error))?;
    for item in memberships {
        let inserted = stmt
            .execute(params![
                &item.container_type,
                &item.container_id,
                &item.track_key,
                now
            ])
            .map_err(|error| CommandError::from_sqlite("新增曲库成员失败", error))?;
        if inserted == 0
            && !conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM tracks WHERE track_key = ?1)",
                    [&item.track_key],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| CommandError::from_sqlite("检查曲库歌曲失败", error))?
        {
            return Err(CommandError::invalid_argument(format!(
                "新增曲库成员缺少歌曲信息: {}",
                item.track_key
            )));
        }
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

pub(super) fn rebuild_cooccurrence_index(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM item_cooccurrence", [])?;
    events::rebuild_session_cooccurrence(conn)
}
