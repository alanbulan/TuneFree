mod bootstrap;
#[cfg(desktop)]
mod desktop;
#[cfg(desktop)]
mod desktop_lyric;
#[cfg(desktop)]
mod desktop_lyric_bounds;
#[cfg(desktop)]
mod desktop_lyric_render;
mod downloads;
pub mod error;
#[cfg(desktop)]
pub(crate) mod platform_accounts;
mod recommendation_commands;
pub(crate) use recommendation_commands::run_recommendation_blocking;
mod smoke;
pub(crate) use smoke::{data_dir as smoke_data_dir, is_enabled as is_smoke_test};
mod system_commands;
#[cfg(desktop)]
mod updater;

pub use bootstrap::run;
