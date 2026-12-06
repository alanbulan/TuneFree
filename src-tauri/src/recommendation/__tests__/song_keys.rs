use super::*;

#[test]
fn all_separator_combinations_keep_their_catalog_metadata() {
    let conn = Connection::open_in_memory().unwrap();
    crate::recommendation::migration::run_migrations(&conn).unwrap();
    let parts = ["", "a", ":", "%", "%3A", "a:b", "a%3Ab", "::", "雪"];
    let mut keys = HashSet::new();
    for source in parts {
        for id in parts {
            let song: RecSong = serde_json::from_value(serde_json::json!({
                "source": source, "id": id, "name": format!("{source}|{id}"), "artist": "fixture", "album": ""
            })).unwrap();
            assert!(keys.insert(upsert_track(&conn, &song).unwrap()));
        }
    }
    for source in parts {
        for id in parts {
            let stored = get_track(&conn, &track_key_parts(source, id))
                .unwrap()
                .unwrap();
            assert_eq!(stored.source, source);
            assert_eq!(stored.id, id);
            assert_eq!(stored.name, format!("{source}|{id}"));
        }
    }
}

#[test]
fn native_keys_match_the_shared_frontend_contract() {
    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("../../../../test-fixtures/song-keys.json")).unwrap();
    for fixture in fixtures {
        let song: RecSong = serde_json::from_value(serde_json::json!({
            "source": fixture["source"], "id": fixture["id"],
            "name": "fixture", "artist": "artist", "album": "album"
        }))
        .unwrap();
        assert_eq!(track_key(&song), fixture["key"].as_str().unwrap());
    }
}
