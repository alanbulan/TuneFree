use super::*;
use crate::app::error::ErrorCode;

#[tokio::test]
async fn cancellation_before_registration_and_between_pages_skips_io() {
    let client = Client::new();
    let reads = Mutex::default();
    let start = |id: &str| PlaylistRead::start(&client, &reads, Some(id.into()));
    assert_eq!(start("").err().unwrap().code, ErrorCode::InvalidArgument);
    assert!(!reads.lock().cancel("early".into()).unwrap());
    assert_eq!(start("early").err().unwrap().code, ErrorCode::Cancelled);
    let mut read = start("in-progress").unwrap();
    assert_eq!(start("in-progress").err().unwrap().code, ErrorCode::Busy);
    assert_eq!(read.request(async { Ok(1) }).await.unwrap(), 1);
    assert!(reads.lock().cancel("in-progress".into()).unwrap());
    assert!(!reads.lock().cancel("in-progress".into()).unwrap());
    let result: CommandResult<()> = read
        .request(async { panic!("cancelled page requested") })
        .await;
    assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    let mut retry = start("retry").unwrap();
    drop(read);
    assert!(!reads.lock().cancel("in-progress".into()).unwrap());
    assert_eq!(retry.request(async { Ok(2) }).await.unwrap(), 2);
    drop(retry);
    assert!(!reads.lock().cancel("retry".into()).unwrap());
}

#[tokio::test]
async fn cancelling_a_pending_request_drops_the_response_future() {
    let client = Client::new();
    let reads = Mutex::default();
    let mut read = PlaylistRead::start(&client, &reads, Some("pending".into())).unwrap();
    let (started, received) = oneshot::channel();
    let (finish, response) = oneshot::channel();
    let (result, ()) = tokio::join!(
        read.request(async {
            started.send(()).unwrap();
            response.await.unwrap();
            Ok(())
        }),
        async {
            received.await.unwrap();
            assert!(reads.lock().cancel("pending".into()).unwrap());
        }
    );
    assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
    assert!(finish.send(()).is_err());
}
