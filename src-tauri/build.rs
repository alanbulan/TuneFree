/// 应用注册的全部 IPC 命令，必须与 `src/app/bootstrap.rs` 的 `generate_handler!` 一一对应。
/// Tauri 据此生成 `allow-<kebab-case>` 权限并在运行期按窗口 capability 校验。
const APP_COMMANDS: &[&str] = &[
    // 下载与离线播放
    "download_song_to_local",
    "cancel_download",
    "scan_download_dir",
    "delete_download_file",
    "resolve_local_playback",
    "open_download_dir",
    "get_download_dir",
    "get_default_download_dir",
    "reset_download_dir",
    "select_download_dir",
    // 系统、更新与窗口控制
    "relay_player_control",
    "open_external_url",
    "check_for_update",
    "download_and_install_update",
    "get_local_server_info",
    "get_runtime_info",
    "mark_frontend_ready",
    "quit_app",
    "mark_desktop_lyric_ready",
    "show_desktop_lyric_window",
    "set_desktop_lyric_lock",
    "hide_desktop_lyric_window",
    // 推荐与 AI 配置
    "log_recommendation_event",
    "get_listening_portrait",
    "generate_listening_portrait",
    "sync_recommendation_library",
    "get_similar_songs",
    "get_recommendation_job",
    "get_latest_recommendation_job",
    "refresh_recommendations",
    "dismiss_recommendation",
    "save_recommendation_feedback",
    "rebuild_recommendation_index",
    "get_llm_config",
    "save_llm_config",
    "test_llm_provider",
    "list_llm_models",
    "search_songs_by_context",
    "clear_recommendation_data",
    // 音乐平台账号
    "list_platform_accounts",
    "retry_platform_account_access",
    "start_platform_login",
    "finish_platform_login",
    "cancel_platform_login",
    "refresh_platform_account",
    "logout_platform_account",
    "list_platform_playlists",
    "import_platform_playlist",
    "preview_platform_playlist",
    "resolve_platform_account_url",
];

fn main() {
    // tauri-build 2.8 会为应用和测试宿主统一链接 Windows 清单与版本资源，并启用应用命令 ACL。
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
