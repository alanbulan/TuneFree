pub mod kuwo;
pub mod netease;
pub mod proxy;
pub mod qq;
pub mod source_proxy;

use async_trait::async_trait;

pub(crate) fn http_client_builder() -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    // Android 的 Rust 服务早于 WebView 初始化，使用随包的 Mozilla 根证书校验 HTTPS。
    #[cfg(target_os = "android")]
    let builder =
        builder.tls_certs_only(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().map(|cert| {
            reqwest::Certificate::from_der(cert.as_ref()).expect("invalid bundled root")
        }));
    builder
}

/// 平台元信息与音频地址接口的单次响应体上限（8 MiB）。
pub(crate) const MAX_API_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// 网易云与酷我数字歌曲 ID 长度上限（匹配无符号 64 位整数十进制长度）。
const MAX_NUMERIC_SONG_ID_LEN: usize = 20;
/// QQ 音乐 songmid / mediaMid 长度上限。
const MAX_QQ_SONG_MID_LEN: usize = 128;

/// Unified error type for all music provider APIs.
///
/// This enum covers network errors, parse errors, VIP/copyright restrictions,
/// unsupported platforms, invalid arguments, and IO errors. It implements
/// `serde::Serialize` so it can be returned directly from Tauri IPC commands.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    /// A network-level error from the HTTP client (connection, timeout, etc.).
    #[error("Network error: {0}")]
    Network(#[from] reqwest::Error),

    /// A data parsing or extraction error (malformed JSON, missing fields, etc.).
    #[error("Parse error: {0}")]
    Parse(String),

    /// Caller supplied an invalid song identifier or parameter.
    #[error("Invalid argument: {0}")]
    InvalidArgument(String),

    /// The requested song is VIP or copyright-protected and no URL is available.
    #[error("VIP/Copyright protected content")]
    VipContent,

    /// The requested platform is not supported by any provider.
    #[error("Unsupported platform: {0}")]
    UnsupportedPlatform(String),

    /// An I/O error (file system, etc.).
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}

/// Failure modes for bounded HTTP response body reads.
pub(crate) enum BoundedReadError {
    Network(reqwest::Error),
    TooLarge,
}

/// Streams a `reqwest::Response` into memory up to `max_bytes`, stripping URLs from transport errors.
pub(crate) async fn read_bounded_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, BoundedReadError> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(BoundedReadError::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| BoundedReadError::Network(error.without_url()))?
    {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(BoundedReadError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub(crate) async fn read_bounded_text(
    response: reqwest::Response,
    max_bytes: usize,
) -> Result<String, ApiError> {
    let bytes = read_bounded_bytes(response, max_bytes)
        .await
        .map_err(|error| match error {
            BoundedReadError::Network(error) => ApiError::Network(error),
            BoundedReadError::TooLarge => {
                ApiError::Parse("Upstream response exceeded size limit".to_string())
            }
        })?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) async fn read_bounded_json(
    response: reqwest::Response,
    max_bytes: usize,
) -> Result<serde_json::Value, ApiError> {
    let bytes = read_bounded_bytes(response, max_bytes)
        .await
        .map_err(|error| match error {
            BoundedReadError::Network(error) => ApiError::Network(error),
            BoundedReadError::TooLarge => {
                ApiError::Parse("Upstream response exceeded size limit".to_string())
            }
        })?;
    serde_json::from_slice(&bytes)
        .map_err(|error| ApiError::Parse(format!("Invalid JSON response: {error}")))
}

pub(crate) fn validate_numeric_song_id(id: &str) -> Result<(), ApiError> {
    if id.is_empty()
        || id.len() > MAX_NUMERIC_SONG_ID_LEN
        || !id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ApiError::InvalidArgument("歌曲 ID 必须为有效数字".into()));
    }
    Ok(())
}

pub(crate) fn validate_qq_song_mid(id: &str) -> Result<(), ApiError> {
    if id.is_empty()
        || id.len() > MAX_QQ_SONG_MID_LEN
        || !id.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err(ApiError::InvalidArgument(
            "QQ 歌曲标识仅允许字母和数字".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_song_id(
    platform: &str,
    id: &str,
    media_mid: Option<&str>,
) -> Result<(), ApiError> {
    match platform {
        "netease" | "kuwo" => validate_numeric_song_id(id),
        "qq" | "tencent" => {
            validate_qq_song_mid(id)?;
            if let Some(mid) = media_mid {
                validate_qq_song_mid(mid)?;
            }
            Ok(())
        }
        _ => Err(ApiError::UnsupportedPlatform(platform.to_string())),
    }
}

impl serde::Serialize for ApiError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(self.to_string().as_ref())
    }
}

/// The granted stream and the tier used to obtain it travel together.
#[derive(Debug)]
pub struct PlaybackUrl {
    pub url: String,
    pub quality: String,
}

/// Trait abstracting music URL resolution across different platforms.
///
/// Each platform (Netease, QQ, Kuwo) implements this trait, allowing the
/// server to dispatch requests via trait objects without knowing the
/// concrete provider type.
#[async_trait]
pub trait MusicProvider: Send + Sync {
    /// Returns the platform identifier string (e.g. "netease", "qq", "kuwo").
    fn platform(&self) -> &'static str;

    /// Resolves a playable audio URL for the given song ID and quality.
    ///
    /// # Arguments
    /// * `client` - Shared HTTP client for making requests.
    /// * `id` - The song ID on the target platform.
    /// * `quality` - Desired quality: "128k", "320k", "flac", etc.
    ///
    /// # Returns
    /// The direct audio stream URL on success, or an `ApiError` on failure.
    async fn get_url(
        &self,
        client: &reqwest::Client,
        id: &str,
        quality: &str,
    ) -> Result<String, ApiError>;

    /// Providers that negotiate another tier override this with the granted tier.
    async fn get_playback(
        &self,
        client: &reqwest::Client,
        id: &str,
        quality: &str,
    ) -> Result<PlaybackUrl, ApiError> {
        Ok(PlaybackUrl {
            url: self.get_url(client, id, quality).await?,
            quality: quality.to_owned(),
        })
    }
}

/// Returns a trait-object provider for the given platform string.
///
/// Accepts platform aliases (e.g. "tencent" maps to the QQ provider).
/// Returns `None` for unrecognized platforms.
pub fn get_provider(platform: &str) -> Option<Box<dyn MusicProvider>> {
    match platform {
        "netease" => Some(Box::new(netease::NeteaseProvider)),
        "qq" | "tencent" => Some(Box::new(qq::QqProvider)),
        "kuwo" => Some(Box::new(kuwo::KuwoProvider)),
        _ => None,
    }
}
#[cfg(test)]
#[path = "__tests__/platform_http.rs"]
mod platform_http_tests;
