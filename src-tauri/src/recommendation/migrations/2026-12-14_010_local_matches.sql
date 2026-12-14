ALTER TABLE play_events ADD COLUMN original_local_id TEXT;
CREATE INDEX idx_play_events_original_local ON play_events(original_local_id)
  WHERE original_local_id IS NOT NULL;
CREATE TABLE local_track_matches (
  local_track_key TEXT PRIMARY KEY,
  platform_track_key TEXT NOT NULL,
  local_source_id TEXT NOT NULL,
  platform_source TEXT NOT NULL,
  platform_source_id TEXT NOT NULL,
  platform_song_json TEXT NOT NULL,
  matched_at INTEGER NOT NULL
);
CREATE INDEX idx_local_track_matches_platform ON local_track_matches(platform_track_key);
