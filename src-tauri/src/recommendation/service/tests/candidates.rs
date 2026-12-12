use super::*;

#[test]
fn merge_keeps_discovery_candidates_inside_llm_window() {
    let local_items: Vec<_> = (0..20)
        .map(|index| recommendation_item("local", &index.to_string(), &format!("本地歌{index}")))
        .collect();
    let discovered: Vec<_> = (0..5)
        .map(|index| discovered_song(&format!("new-{index}"), &format!("新歌{index}")))
        .collect();

    let merged =
        merge_discovery_candidates(local_items, discovered, "req-test", 12, &Default::default());
    let first_window = merged.iter().take(12).collect::<Vec<_>>();
    let discovery_count = first_window
        .iter()
        .filter(|item| item.recommendation_source == "discovery")
        .count();

    assert_eq!(discovery_count, 5);
}

#[test]
fn seed_identity_is_excluded_across_sources() {
    let seed = song("qq", "1", "同一首歌", "新歌手");
    let exclusions = exclusions::RecommendationExclusions::for_song(&seed);
    let merged = merge_discovery_candidates(
        vec![recommendation_item("qq", "1", "更新过标题")],
        vec![
            discovered_song("other", " 同一首歌 "),
            discovered_song("2", "另一首歌"),
        ],
        "req-test",
        1,
        &exclusions,
    );
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].song.name, "另一首歌");
}

#[test]
fn dismissal_applies_to_published_saved_and_similar_recordings_until_expiry() {
    let app = mock_app();
    let service = initialized_service(&app);
    let conn = service.conn_handle().unwrap();
    let original = song("qq", "1", "同一首歌", "歌手");
    let alternate = song("netease", "2", " 同一首歌 ", "歌手");
    let cover = song("qq", "3", "同一首歌", "其他歌手");
    let live = song("qq", "4", "同一首歌 (Live)", "歌手");
    let seed = song("qq", "5", "另一首歌", "歌手");
    for track in [&alternate, &cover, &live] {
        catalog::upsert_track(&conn.lock(), track).unwrap();
    }
    let job = service
        .start_recommendation_job(RecommendationQuery {
            limit: Some(10),
            seed: None,
            context: None,
        })
        .unwrap();
    assert_eq!(job.items.len(), 3);
    save_cloud_recommendation_result(&conn.lock(), "home", "saved", "", &job.items).unwrap();
    service
        .save_feedback(RecommendationFeedback {
            request_id: job.job_id.clone(),
            song: original,
            action: "dismiss".into(),
            recommendation_source: "local".into(),
            context: Some("home".into()),
        })
        .unwrap();
    let keys = |items: Vec<RecommendationItem>| {
        let mut keys: Vec<_> = items
            .iter()
            .map(|item| catalog::track_key(&item.song))
            .collect();
        keys.sort();
        keys
    };
    let expected = ["qq:3", "qq:4"];
    assert_eq!(
        keys(service.get_recommendation_job(job.job_id).unwrap().items),
        expected
    );
    assert_eq!(
        keys(service.similar_songs(seed.clone(), None).unwrap()),
        expected
    );
    service.recommendation_jobs.lock().clear();
    assert_eq!(
        keys(
            service
                .get_latest_recommendation_job()
                .unwrap()
                .unwrap()
                .items
        ),
        expected
    );
    conn.lock()
        .execute("UPDATE dismissed_recommendations SET expires_at = 0", [])
        .unwrap();
    let restored = service.similar_songs(seed, None).unwrap();
    assert_eq!(restored.len(), 3);
    assert!(restored
        .iter()
        .any(|item| item.song.name.trim() == "同一首歌" && item.song.artist == "歌手"));
}

#[test]
fn excluded_recent_recordings_do_not_consume_the_whole_candidate_window() {
    let app = mock_app();
    let service = initialized_service(&app);
    let conn = service.conn_handle().unwrap();
    {
        let guard = conn.lock();
        catalog::upsert_track(&guard, &song("qq", "ok", "保留", "歌手")).unwrap();
        guard
            .execute("UPDATE tracks SET last_seen_at = 0", [])
            .unwrap();
        for index in 0..180 {
            let track = song("qq", &index.to_string(), &format!("排除{index}"), "歌手");
            let key = catalog::upsert_track(&guard, &track).unwrap();
            guard.execute(
                "INSERT INTO dismissed_recommendations(track_key,created_at,expires_at) VALUES(?1,0,?2)",
                params![key, catalog::now_ms() + 60_000],
            ).unwrap();
        }
    }
    let job = service
        .start_recommendation_job(RecommendationQuery {
            limit: Some(1),
            seed: None,
            context: None,
        })
        .unwrap();
    assert_eq!(job.items.len(), 1);
    assert_eq!(job.items[0].song.name, "保留");
}
