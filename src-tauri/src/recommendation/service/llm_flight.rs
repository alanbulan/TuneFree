use std::future::Future;

use parking_lot::Mutex;
use tokio::sync::watch;

use super::jobs::cloud::with_cancellation;
use crate::app::error::{CommandError, CommandResult};

struct InFlight<K, T> {
    id: u64,
    key: K,
    cancel: watch::Sender<bool>,
    done: watch::Receiver<Option<CommandResult<T>>>,
}

struct SlotState<K, T> {
    next_id: u64,
    active: Option<InFlight<K, T>>,
}

/// 按命令种类实现的单飞控制器：
/// - 相同参数的并发请求共享正在执行的单次上游调用；
/// - 参数变化时立刻触发取消信号中止旧请求，避免浪费模型 token。
pub(super) struct SingleFlightSlot<K, T> {
    state: Mutex<SlotState<K, T>>,
}

impl<K, T> Default for SingleFlightSlot<K, T> {
    fn default() -> Self {
        Self {
            state: Mutex::new(SlotState {
                next_id: 1,
                active: None,
            }),
        }
    }
}

enum Ticket<T> {
    Join(watch::Receiver<Option<CommandResult<T>>>),
    Leader {
        id: u64,
        cancel_rx: watch::Receiver<bool>,
        done_tx: watch::Sender<Option<CommandResult<T>>>,
    },
}

struct LeaderGuard<'a, K, T> {
    slot: &'a SingleFlightSlot<K, T>,
    id: u64,
    done_tx: watch::Sender<Option<CommandResult<T>>>,
    finished: bool,
}

impl<'a, K, T> LeaderGuard<'a, K, T> {
    fn complete(mut self, result: CommandResult<T>) -> CommandResult<T>
    where
        T: Clone,
    {
        self.finished = true;
        let _ = self.done_tx.send(Some(result.clone()));
        self.slot.clear_if_owner(self.id);
        result
    }
}

impl<K, T> Drop for LeaderGuard<'_, K, T> {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self
                .done_tx
                .send(Some(Err(CommandError::cancelled("请求已取消"))));
            self.slot.clear_if_owner(self.id);
        }
    }
}

impl<K, T> SingleFlightSlot<K, T> {
    fn clear_if_owner(&self, id: u64) {
        let mut state = self.state.lock();
        if state.active.as_ref().is_some_and(|active| active.id == id) {
            state.active = None;
        }
    }

    pub(super) fn cancel_current(&self) {
        let state = self.state.lock();
        if let Some(active) = state.active.as_ref() {
            let _ = active.cancel.send(true);
        }
    }
}

impl<K, T> SingleFlightSlot<K, T>
where
    K: PartialEq,
    T: Clone,
{
    fn acquire(&self, key: K) -> Ticket<T> {
        let mut state = self.state.lock();
        if let Some(active) = state.active.as_ref() {
            if active.key == key {
                return Ticket::Join(active.done.clone());
            }
            let _ = active.cancel.send(true);
        }
        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1).max(1);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (done_tx, done_rx) = watch::channel(None);
        state.active = Some(InFlight {
            id,
            key,
            cancel: cancel_tx,
            done: done_rx,
        });
        Ticket::Leader {
            id,
            cancel_rx,
            done_tx,
        }
    }

    pub(super) async fn execute<F, Fut>(&self, key: K, operation: F) -> CommandResult<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = CommandResult<T>>,
    {
        match self.acquire(key) {
            Ticket::Join(mut done_rx) => {
                if done_rx.wait_for(|value| value.is_some()).await.is_err() {
                    return Err(CommandError::cancelled("请求已取消"));
                }
                done_rx
                    .borrow()
                    .clone()
                    .unwrap_or_else(|| Err(CommandError::cancelled("请求已取消")))
            }
            Ticket::Leader {
                id,
                mut cancel_rx,
                done_tx,
            } => {
                let guard = LeaderGuard {
                    slot: self,
                    id,
                    done_tx,
                    finished: false,
                };
                let result = with_cancellation(&mut cancel_rx, operation())
                    .await
                    .unwrap_or_else(|| Err(CommandError::cancelled("请求已被新的操作取消")));
                guard.complete(result)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    use super::*;
    use crate::app::error::ErrorCode;

    #[tokio::test]
    async fn identical_concurrent_requests_join_a_single_execution() {
        let slot = Arc::new(SingleFlightSlot::<String, String>::default());
        let executions = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let started = Arc::new(tokio::sync::Notify::new());

        let s1 = Arc::clone(&slot);
        let e1 = Arc::clone(&executions);
        let st1 = Arc::clone(&started);
        let first = tokio::spawn(async move {
            s1.execute("same".into(), || async move {
                e1.fetch_add(1, Ordering::SeqCst);
                st1.notify_one();
                let _ = release_rx.await;
                Ok("shared-result".to_string())
            })
            .await
        });

        started.notified().await;
        let s2 = Arc::clone(&slot);
        let e2 = Arc::clone(&executions);
        let second = tokio::spawn(async move {
            s2.execute("same".into(), || async move {
                e2.fetch_add(1, Ordering::SeqCst);
                Ok("must-not-run".to_string())
            })
            .await
        });

        tokio::task::yield_now().await;
        let _ = release_tx.send(());
        assert_eq!(first.await.unwrap().unwrap(), "shared-result");
        assert_eq!(second.await.unwrap().unwrap(), "shared-result");
        assert_eq!(executions.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn superseded_request_is_cancelled_immediately_and_new_request_completes() {
        let slot = Arc::new(SingleFlightSlot::<String, String>::default());
        let started = Arc::new(tokio::sync::Notify::new());

        let s1 = Arc::clone(&slot);
        let st1 = Arc::clone(&started);
        let first = tokio::spawn(async move {
            s1.execute("first".into(), || async move {
                st1.notify_one();
                std::future::pending::<CommandResult<String>>().await
            })
            .await
        });

        started.notified().await;
        let second = slot
            .execute("second".into(), || async { Ok("fresh".to_string()) })
            .await
            .unwrap();
        assert_eq!(second, "fresh");
        assert_eq!(first.await.unwrap().unwrap_err().code, ErrorCode::Cancelled);
    }
}
