use parking_lot::Mutex;
use reqwest::Client;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use tokio::sync::oneshot;

use crate::app::error::{CommandError, CommandResult};

#[derive(Default)]
pub(super) struct PlaylistReads {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    early_stops: VecDeque<String>,
}

fn validate_id(id: &str) -> CommandResult<()> {
    if id.is_empty() || id.len() > 128 {
        return Err(CommandError::invalid_argument("歌单读取任务号无效"));
    }
    Ok(())
}

fn cancelled() -> CommandError {
    CommandError::cancelled("已停止读取歌单")
}

impl PlaylistReads {
    pub(super) fn cancel(&mut self, id: String) -> CommandResult<bool> {
        validate_id(&id)?;
        if let Some(sender) = self.active.get_mut(&id) {
            return Ok(sender.take().is_some_and(|sender| sender.send(()).is_ok()));
        }
        if !self.early_stops.contains(&id) {
            if self.early_stops.len() == 128 {
                self.early_stops.pop_front();
            }
            self.early_stops.push_back(id);
        }
        Ok(false)
    }
}

struct Registration<'a> {
    reads: &'a Mutex<PlaylistReads>,
    id: String,
    stopped: oneshot::Receiver<()>,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.reads.lock().active.remove(&self.id);
    }
}

pub(super) struct PlaylistRead<'a> {
    pub client: &'a Client,
    registration: Option<Registration<'a>>,
}

impl<'a> PlaylistRead<'a> {
    pub(super) fn start(
        client: &'a Client,
        reads: &'a Mutex<PlaylistReads>,
        task_id: Option<String>,
    ) -> CommandResult<Self> {
        let registration = if let Some(id) = task_id {
            validate_id(&id)?;
            let mut tasks = reads.lock();
            if tasks.early_stops.contains(&id) {
                return Err(cancelled());
            }
            if tasks.active.contains_key(&id) {
                return Err(CommandError::busy("歌单正在读取中"));
            }
            let (sender, stopped) = oneshot::channel();
            tasks.active.insert(id.clone(), Some(sender));
            Some(Registration { reads, id, stopped })
        } else {
            None
        };
        Ok(Self {
            client,
            registration,
        })
    }

    pub(super) async fn request<T>(
        &mut self,
        future: impl Future<Output = CommandResult<T>>,
    ) -> CommandResult<T> {
        let Some(registration) = &mut self.registration else {
            return future.await;
        };
        tokio::select! {
            biased;
            _ = &mut registration.stopped => Err(cancelled()),
            result = future => result,
        }
    }

    #[cfg(all(test, any(windows, target_os = "macos")))]
    pub(super) fn fixture(client: &'a Client) -> Self {
        Self {
            client,
            registration: None,
        }
    }
}

#[cfg(test)]
#[path = "__tests__/playlist_read.rs"]
mod tests;
