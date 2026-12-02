use crate::api::{ApiError, MusicProvider, PlaybackUrl};
use aes::cipher::{Array, BlockCipherEncrypt, KeyInit};
use aes::Aes128;
use async_trait::async_trait;
use reqwest::Client;
use serde_json::Value;

/// AES-128-ECB key for EAPI request encryption.
///
/// This is a public protocol constant shipped in every Netease client, not an
/// application secret. It must be updated in lockstep if Netease changes the
/// EAPI protocol.
const EAPI_AES_KEY: &[u8; 16] = b"e82ckenh8dichen8";

/// Separator token placed between path, payload, and digest in the EAPI
/// plaintext. Public protocol constant; update if the upstream protocol changes.
const EAPI_SEPARATOR: &str = "36cd479b6b5";

/// EAPI request path, used both inside the signed digest and as the endpoint
/// suffix. Public protocol constant; update if the upstream protocol changes.
const EAPI_SONG_URL_PATH: &str = "/api/song/enhance/player/url";

/// Full EAPI endpoint for resolving playback URLs.
const EAPI_SONG_URL_ENDPOINT: &str =
    "https://interface3.music.163.com/eapi/song/enhance/player/url";

/// Anonymous desktop profile marker required by the public EAPI playback endpoint.
const EAPI_ANONYMOUS_COOKIE: &str = "os=pc;";

/// Performs AES-128-ECB encryption with PKCS#7 padding on the given data.
///
/// This is used to encrypt the request parameters for the Netease EAPI.
fn aes128_ecb_encrypt(data: &[u8], key: &[u8]) -> Vec<u8> {
    let cipher = Aes128::new_from_slice(key).expect("AES-128 key must be 16 bytes");
    let block_size = 16;
    let padding_len = block_size - (data.len() % block_size);
    let mut padded = data.to_vec();
    padded.extend(std::iter::repeat_n(padding_len as u8, padding_len));

    let mut encrypted = Vec::with_capacity(padded.len());
    for chunk in padded.chunks_exact(block_size) {
        let mut block = Array::from(<[u8; 16]>::try_from(chunk).expect("AES block is 16 bytes"));
        cipher.encrypt_block(&mut block);
        encrypted.extend_from_slice(&block);
    }
    encrypted
}

pub(crate) fn eapi_parameters(path: &str, payload: &str) -> String {
    let digest = format!(
        "{:x}",
        md5::compute(format!("nobody{path}use{payload}md5forencrypt"))
    );
    let target = format!("{path}-{EAPI_SEPARATOR}-{payload}-{EAPI_SEPARATOR}-{digest}");
    aes128_ecb_encrypt(target.as_bytes(), EAPI_AES_KEY)
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect()
}

/// Unit-struct provider for the Netease Cloud Music platform.
pub struct NeteaseProvider;

#[async_trait]
impl MusicProvider for NeteaseProvider {
    fn platform(&self) -> &'static str {
        "netease"
    }

    async fn get_url(&self, client: &Client, id: &str, quality: &str) -> Result<String, ApiError> {
        get_netease_url(client, id, quality).await
    }

    async fn get_playback(
        &self,
        client: &reqwest::Client,
        id: &str,
        quality: &str,
    ) -> Result<PlaybackUrl, ApiError> {
        get_netease_playback(client, id, quality).await
    }
}

/// Returns `true` when the EAPI track entry explicitly marks a trial/preview
/// clip or a non-200 per-track status instead of a full playback grant.
fn is_trial_or_ungranted_row(row: &Value) -> bool {
    row["freeTrialInfo"].is_object()
        || row["free_trial_info"].is_object()
        || row["isTrial"].as_bool() == Some(true)
        || row["is_trial"].as_bool() == Some(true)
        || row["isTrial"].as_i64().is_some_and(|flag| flag != 0)
        || row["is_trial"].as_i64().is_some_and(|flag| flag != 0)
        || row["code"].as_i64().is_some_and(|code| code != 200)
}

/// Extracts and validates the playback URL from an EAPI response body.
///
/// Netease returns an empty/missing URL or a `freeTrialInfo` clip for
/// VIP/region-locked songs. Trial responses are rejected alongside empty URLs
/// so playback and download fall back to another source instead of playing a
/// preview clip. Non-http(s) schemes are rejected so the value is safe to hand
/// to media elements, matching the QQ and Kuwo providers.
fn parse_netease_url(data: &Value) -> Result<String, ApiError> {
    let row = &data["data"][0];
    if is_trial_or_ungranted_row(row) {
        return Err(ApiError::VipContent);
    }

    let url_str = row["url"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(ApiError::VipContent)?;

    let url = reqwest::Url::parse(url_str)
        .map_err(|e| ApiError::Parse(format!("Netease returned an invalid audio URL: {e}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ApiError::Parse(
            "Netease returned an unsupported audio URL scheme".to_string(),
        ));
    }

    Ok(url.to_string())
}

/// Resolves a playable audio URL from Netease Cloud Music.
///
/// Uses the EAPI (encrypted API) endpoint with AES-128-ECB encryption
/// to obtain a direct stream URL for the given song.
///
/// # Arguments
/// * `client` - Shared HTTP client.
/// * `songmid` - The Netease song ID.
/// * `quality` - "128k", "320k", or "flac" (defaults to 128k).
///
/// # Returns
/// Direct audio URL on success, or `ApiError::VipContent` if the song
/// is VIP/copyright-protected.
pub async fn get_netease_url(
    client: &Client,
    songmid: &str,
    quality: &str,
) -> Result<String, ApiError> {
    Ok(get_netease_playback(client, songmid, quality).await?.url)
}

async fn get_netease_playback(
    client: &Client,
    songmid: &str,
    quality: &str,
) -> Result<PlaybackUrl, ApiError> {
    crate::api::validate_numeric_song_id(songmid)?;
    let (br, requested) = match quality {
        "320k" => (320000, "320k"),
        "flac" => (999000, "flac"),
        _ => (128000, "128k"),
    };

    let payload_str = serde_json::json!({
        "ids": format!("[{songmid}]"),
        "br": br,
    })
    .to_string();
    let params_hex = eapi_parameters(EAPI_SONG_URL_PATH, &payload_str);
    let body = format!("params={params_hex}");

    let resp = client
        .post(EAPI_SONG_URL_ENDPOINT)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Cookie", EAPI_ANONYMOUS_COOKIE)
        .body(body)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| ApiError::Network(error.without_url()))?;

    let data = crate::api::read_bounded_json(resp, crate::api::MAX_API_RESPONSE_BYTES).await?;
    let url = parse_netease_url(&data)?;
    let quality = reported_quality(&data["data"][0]).unwrap_or(requested);
    Ok(PlaybackUrl {
        url,
        quality: quality.into(),
    })
}

pub(crate) fn reported_quality(row: &Value) -> Option<&'static str> {
    match row["level"].as_str() {
        Some("hires" | "jyeffect" | "jymaster") => Some("flac24bit"),
        Some("lossless") => Some("flac"),
        Some("exhigh") => Some("320k"),
        Some("standard" | "higher") => Some("128k"),
        _ if row["type"]
            .as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("flac")) =>
        {
            Some("flac")
        }
        _ => match row["br"].as_u64() {
            Some(128_000) => Some("128k"),
            Some(320_000) => Some("320k"),
            _ => None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_valid_https_url() {
        let data = serde_json::json!({
            "data": [{ "url": "https://m701.music.126.net/song.mp3?vuutv=abc" }]
        });

        assert_eq!(
            parse_netease_url(&data).unwrap(),
            "https://m701.music.126.net/song.mp3?vuutv=abc"
        );
    }

    #[test]
    fn empty_or_missing_url_is_vip_content() {
        let empty = serde_json::json!({ "data": [{ "url": "" }] });
        assert!(matches!(
            parse_netease_url(&empty),
            Err(ApiError::VipContent)
        ));

        let missing = serde_json::json!({ "data": [{}] });
        assert!(matches!(
            parse_netease_url(&missing),
            Err(ApiError::VipContent)
        ));
    }

    #[test]
    fn rejects_unsupported_scheme() {
        let data = serde_json::json!({ "data": [{ "url": "file:///C:/Windows/system.ini" }] });

        assert!(matches!(parse_netease_url(&data), Err(ApiError::Parse(_))));
    }

    #[test]
    fn rejects_every_non_http_scheme() {
        for url in [
            "file:///C:/Windows/system.ini",
            "javascript:alert(1)",
            "data:audio/mpeg;base64,AAAA",
            "ftp://example.com/song.mp3",
            "tauri://localhost/song.mp3",
        ] {
            let data = serde_json::json!({ "data": [{ "url": url }] });
            assert!(
                matches!(parse_netease_url(&data), Err(ApiError::Parse(_))),
                "{url} 必须被拒绝"
            );
        }
    }

    #[test]
    fn rejects_unparsable_url() {
        let data = serde_json::json!({ "data": [{ "url": "not a url" }] });

        assert!(matches!(parse_netease_url(&data), Err(ApiError::Parse(_))));
        // 协议相对地址没有 scheme，无法交给媒体元素，必须拒绝而不是"补全"。
        let relative = serde_json::json!({ "data": [{ "url": "//m701.music.126.net/a.mp3" }] });
        assert!(matches!(
            parse_netease_url(&relative),
            Err(ApiError::Parse(_))
        ));
    }

    #[test]
    fn malformed_payload_shapes_are_treated_as_vip_content() {
        for body in [
            serde_json::json!({}),
            serde_json::json!({ "data": [] }),
            serde_json::json!({ "data": null }),
            serde_json::json!({ "data": "unexpected" }),
            serde_json::json!({ "data": [{ "url": "   " }] }),
            serde_json::json!({ "data": [{ "url": 12345 }] }),
        ] {
            assert!(
                matches!(parse_netease_url(&body), Err(ApiError::VipContent)),
                "{body} 应视为无可用地址"
            );
        }
    }

    #[test]
    fn trims_surrounding_whitespace_before_validating() {
        let data = serde_json::json!({
            "data": [{ "url": "  https://m701.music.126.net/song.mp3  " }]
        });

        assert_eq!(
            parse_netease_url(&data).unwrap(),
            "https://m701.music.126.net/song.mp3"
        );
    }

    #[test]
    fn rejects_trial_and_non_200_rows_while_allowing_normal_tracks() {
        for payload in [
            serde_json::json!({
                "code": 200,
                "data": [{
                    "id": 123,
                    "code": 200,
                    "url": "https://m701.music.126.net/trial.mp3",
                    "freeTrialInfo": { "start": 0, "end": 120 }
                }]
            }),
            serde_json::json!({
                "data": [{
                    "url": "https://m701.music.126.net/trial.mp3",
                    "free_trial_info": { "start": 0, "end": 60 }
                }]
            }),
            serde_json::json!({
                "data": [{
                    "url": "https://m701.music.126.net/trial.mp3",
                    "isTrial": true
                }]
            }),
            serde_json::json!({
                "data": [{
                    "url": "https://m701.music.126.net/trial.mp3",
                    "is_trial": 1
                }]
            }),
            serde_json::json!({
                "data": [{
                    "code": 404,
                    "url": "https://m701.music.126.net/ungranted.mp3"
                }]
            }),
        ] {
            assert!(
                matches!(parse_netease_url(&payload), Err(ApiError::VipContent)),
                "{payload} 试听或未授权条目必须被拒绝"
            );
        }

        // 正常完整歌曲会附带 freeTrialInfo: null 与 freeTrialPrivilege 对象，不得误杀。
        let normal = serde_json::json!({
            "code": 200,
            "data": [{
                "id": 123,
                "code": 200,
                "url": "https://m701.music.126.net/full.mp3",
                "freeTrialInfo": null,
                "freeTrialPrivilege": { "resConsumable": false, "userConsumable": false }
            }]
        });
        assert_eq!(
            parse_netease_url(&normal).unwrap(),
            "https://m701.music.126.net/full.mp3"
        );
    }

    #[test]
    fn eapi_encryption_is_block_aligned_and_deterministic() {
        // PKCS#7: 完整块也要补一整块，否则解密方无法区分填充。
        assert_eq!(
            aes128_ecb_encrypt(b"0123456789abcdef", EAPI_AES_KEY).len(),
            32
        );
        assert_eq!(aes128_ecb_encrypt(b"short", EAPI_AES_KEY).len(), 16);

        let repeated = aes128_ecb_encrypt(b"0123456789abcdef0123456789abcdef", EAPI_AES_KEY);
        assert_eq!(repeated.len(), 48);
        // ECB 的固有性质：相同明文块产生相同密文块。
        assert_eq!(repeated[..16], repeated[16..32]);
        assert_eq!(
            aes128_ecb_encrypt(b"stable", EAPI_AES_KEY),
            aes128_ecb_encrypt(b"stable", EAPI_AES_KEY)
        );
    }

    #[test]
    fn provider_reports_its_platform_id() {
        assert_eq!(NeteaseProvider.platform(), "netease");
    }

    /// 上游 4xx/5xx 走 `error_for_status()?`，必须变成 `ApiError::Network`
    /// 而不是被当作"无可用地址"的 VIP 结果。请求只打到本地测试监听器。
    #[tokio::test]
    async fn upstream_error_statuses_become_network_errors() {
        for status in ["404 Not Found", "500 Internal Server Error"] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let status_line = status.to_string();
            tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 1024];
                let _ = tokio::io::AsyncReadExt::read(&mut socket, &mut request).await;
                let response = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, response.as_bytes()).await;
            });

            let outcome: Result<(), ApiError> = async {
                Client::builder()
                    .no_proxy()
                    .build()?
                    .get(format!("http://{address}/eapi"))
                    .send()
                    .await?
                    .error_for_status()?;
                Ok(())
            }
            .await;

            assert!(
                matches!(outcome, Err(ApiError::Network(_))),
                "{status} 应映射为网络错误"
            );
        }
    }
}
