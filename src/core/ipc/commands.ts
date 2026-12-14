/**
 * Typed command facade over `invoke`.
 * The keys of `CommandMap` must stay a literal, bidirectional mirror of the
 * `tauri::generate_handler![...]` list in `src-tauri/src/app/bootstrap.rs`
 * (`scripts/check-ipc-contract.mjs` diffs both sides).
 */

import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { toIpcError } from "./error";
import type { Song } from "../types";
import type {
  AvailableUpdate,
  ContextSongSuggestion,
  DownloadedFileResult,
  DownloadMetadataInput,
  DownloadSummary,
  LibrarySnapshot,
  ListeningPortrait,
  ListeningPortraitState,
  LlmConfigInput,
  LlmConfigView,
  LlmProviderTestResult,
  LocalServerInfo,
  OfflineDownloadMeta,
  RecommendationEvent,
  RecommendationFeedback,
  RecommendationItem,
  RecommendationJob,
  RecommendationMaintenanceStats,
  ResolvedPlayback,
  RuntimeInfo,
  PlatformAccount,
  PlatformLoginAttempt,
  PlatformLoginStatus,
  PlatformPlaylist,
  PlatformPlaylistImport,
  PlatformPlaylistPreview,
  PlatformAccountPlayback,
} from "./types";

export interface CommandMap {
  download_song_to_local: {
    args: { url: string; filename: string; taskId: string; metadata: DownloadMetadataInput };
    result: DownloadedFileResult;
  };
  cancel_download: { args: { taskId: string }; result: boolean };
  scan_download_dir: { args: void; result: OfflineDownloadMeta[] };
  get_download_summary: { args: void; result: DownloadSummary };
  delete_download_file: { args: { filename: string; entryId: string }; result: void };
  match_download_song: { args: { filename: string; entryId: string; song: Song | null }; result: void };
  resolve_local_playback: {
    args: { songId: string; source: string; quality?: string; excludedPaths?: string[] };
    result: ResolvedPlayback | null;
  };
  relay_player_control: {
    args: { action: string; value?: unknown };
    result: void;
  };
  open_external_url: { args: { url: string }; result: void };
  open_download_dir: { args: void; result: void };
  get_download_dir: { args: void; result: string };
  reset_download_dir: { args: void; result: string };
  select_download_dir: { args: void; result: string | null };
  check_for_update: { args: void; result: AvailableUpdate | null };
  download_and_install_update: { args: { version: string }; result: void };
  get_local_server_info: { args: void; result: LocalServerInfo };
  get_runtime_info: { args: void; result: RuntimeInfo };
  mark_frontend_ready: { args: void; result: void };
  log_recommendation_event: {
    args: { event: RecommendationEvent };
    result: void;
  };
  get_listening_portrait: { args: void; result: ListeningPortraitState };
  generate_listening_portrait: { args: void; result: ListeningPortrait };
  sync_recommendation_library: {
    args: { snapshot: LibrarySnapshot; session: string; version: number; baseVersion?: number };
    result: boolean;
  };
  get_similar_songs: {
    args: { song: Song; limit?: number };
    result: RecommendationItem[];
  };
  get_latest_recommendation_job: {
    args: void;
    result: RecommendationJob | null;
  };
  refresh_recommendations: { args: void; result: RecommendationJob | null };
  save_recommendation_feedback: {
    args: { feedback: RecommendationFeedback };
    result: void;
  };
  rebuild_recommendation_index: { args: void; result: void };
  get_llm_config: { args: void; result: LlmConfigView };
  save_llm_config: { args: { config: LlmConfigInput }; result: void };
  list_llm_models: { args: { config?: LlmConfigInput; retryAccess?: boolean }; result: string[] };
  test_llm_provider: {
    args: { config?: LlmConfigInput };
    result: LlmProviderTestResult;
  };
  search_songs_by_context: {
    args: { keyword: string; limit?: number };
    result: ContextSongSuggestion[];
  };
  clear_recommendation_data: {
    args: void;
    result: RecommendationMaintenanceStats;
  };
  quit_app: { args: void; result: void };
  mark_desktop_lyric_ready: { args: void; result: void };
  show_desktop_lyric_window: { args: { lock: boolean }; result: void };
  set_desktop_lyric_lock: { args: { lock: boolean }; result: void };
  hide_desktop_lyric_window: { args: void; result: void };
  list_platform_accounts: { args: void; result: PlatformAccount[] };
  retry_platform_account_access: { args: void; result: PlatformAccount[] };
  start_platform_login: { args: { platform: string }; result: PlatformLoginAttempt };
  finish_platform_login: { args: { platform: string; attemptId: string }; result: PlatformLoginStatus };
  cancel_platform_login: { args: { platform: string; attemptId: string }; result: void };
  refresh_platform_account: { args: { platform: string }; result: PlatformAccount };
  logout_platform_account: { args: { platform: string }; result: void };
  list_platform_playlists: { args: { platform: string }; result: PlatformPlaylist[] };
  import_platform_playlist: { args: { platform: string; playlistId: string; taskId?: string }; result: PlatformPlaylistImport };
  preview_platform_playlist: { args: { platform: string; playlistId: string; page: number; taskId?: string }; result: PlatformPlaylistPreview };
  cancel_platform_playlist: { args: { taskId: string }; result: boolean };
  resolve_platform_account_url: {
    args: { platform: string; songId: string; quality: string; mediaMid?: string; rejectedUrls?: string[] };
    result: PlatformAccountPlayback;
  };
}

export async function invokeCommand<K extends keyof CommandMap>(
  command: K,
  ...[args]: CommandMap[K]["args"] extends void ? [] : [CommandMap[K]["args"]]
): Promise<CommandMap[K]["result"]> {
  try {
    return await invoke<CommandMap[K]["result"]>(
      command,
      (args ?? undefined) as InvokeArgs | undefined,
    );
  } catch (error) {
    throw toIpcError(error);
  }
}
