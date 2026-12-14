pub(crate) mod commands;
mod files;
pub(crate) mod matching;
mod meta;
mod path;
mod staging;
mod target_url;
pub(crate) mod transfer;

pub(crate) use meta::DownloadMetaStore;
pub(crate) use transfer::{DownloadClient, DownloadTaskRegistry};

#[cfg(test)]
#[path = "__tests__/fixture.rs"]
mod test_fixture;
