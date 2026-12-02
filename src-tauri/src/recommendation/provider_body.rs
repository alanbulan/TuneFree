/// 单个模型 HTTP 响应正文的字节上限（8 MB），防止异常或恶意响应耗尽内存。
pub(super) const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

pub(super) enum BoundedBodyError {
    Timeout,
    TooLarge,
    Transport(String),
}

pub(super) async fn read_bounded_text(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<String, BoundedBodyError> {
    if response
        .content_length()
        .is_some_and(|len| len > max_bytes as u64)
    {
        return Err(BoundedBodyError::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        if error.is_timeout() {
            BoundedBodyError::Timeout
        } else {
            BoundedBodyError::Transport(error.without_url().to_string())
        }
    })? {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(BoundedBodyError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body)
        .map_err(|_| BoundedBodyError::Transport("响应正文不是有效的 UTF-8 文本".to_string()))
}
