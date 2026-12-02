use crate::app::error::{CommandError, CommandResult};

fn is_loopback_proxy_url(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.path() == "/api/cors-proxy"
        && url.host_str().is_some_and(|host| {
            matches!(
                host.to_ascii_lowercase().as_str(),
                "127.0.0.1" | "localhost" | "[::1]"
            )
        })
}

/// 还原经本地 `/api/cors-proxy` 包装的上游地址，去掉本地访问令牌并拒绝非公网目标。
pub(crate) fn resolve_download_url(raw_url: &str) -> CommandResult<url::Url> {
    let mut current = raw_url.trim().to_string();
    for _ in 0..4 {
        let parsed = url::Url::parse(&current)
            .map_err(|e| CommandError::invalid_argument(format!("无效下载地址: {}", e)))?;
        if !is_loopback_proxy_url(&parsed) {
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(CommandError::invalid_argument(
                    "下载地址必须是 http 或 https",
                ));
            }
            if !crate::api::source_proxy::is_public_target(&parsed) {
                return Err(CommandError::invalid_argument(
                    "下载地址不允许访问本地或内网地址",
                ));
            }
            return Ok(parsed);
        }
        let next = parsed
            .query_pairs()
            .find(|(key, _)| key == "url")
            .map(|(_, value)| value.into_owned())
            .filter(|value| !value.is_empty() && value.len() < current.len())
            .ok_or_else(|| CommandError::invalid_argument("本地代理下载地址缺少上游目标"))?;
        current = next;
    }
    Err(CommandError::invalid_argument("下载地址代理嵌套过深"))
}
