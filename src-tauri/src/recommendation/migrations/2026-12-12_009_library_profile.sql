CREATE INDEX IF NOT EXISTS idx_library_profile_value_key
  ON library_profile(value DESC, key);
