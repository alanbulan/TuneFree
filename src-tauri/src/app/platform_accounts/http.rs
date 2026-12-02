use reqwest::Client;
use serde_json::Value;

use super::model::{invalid_response, Platform};
use crate::app::error::{CommandError, CommandResult};

const MAX_RESPONSE_BYTES: usize = crate::api::MAX_API_RESPONSE_BYTES;
const QQ_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

pub(super) fn client() -> Client {
    Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .connect_timeout(std::time::Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("platform HTTP client configuration is valid")
}

pub(super) async fn read_response(response: reqwest::Response) -> CommandResult<Value> {
    if response.status().is_redirection() {
        return Err(CommandError::network(
            "平台请求被重定向，请重新登录或稍后重试",
        ));
    }
    let response = response
        .error_for_status()
        .map_err(|_| CommandError::network("平台请求失败，请稍后重试"))?;
    let body = crate::api::read_bounded_bytes(response, MAX_RESPONSE_BYTES)
        .await
        .map_err(|error| match error {
            crate::api::BoundedReadError::Network(_) => {
                CommandError::network("平台响应读取失败，请稍后重试")
            }
            crate::api::BoundedReadError::TooLarge => invalid_response(),
        })?;
    serde_json::from_slice(&body).map_err(|_| invalid_response())
}

pub(super) async fn netease_get(
    client: &Client,
    cookie: &str,
    path: &str,
    query: &[(&str, String)],
) -> CommandResult<Value> {
    let response = client
        .get(format!("https://music.163.com{path}"))
        .header("Cookie", cookie)
        .header("Referer", Platform::Netease.login_url())
        .header("User-Agent", "Mozilla/5.0")
        .query(query)
        .send()
        .await
        .map_err(|_| CommandError::network("网易云请求失败，请稍后重试"))?;
    let value = read_response(response).await?;
    check_netease(&value)?;
    Ok(value)
}

pub(super) fn check_netease(value: &Value) -> CommandResult<()> {
    match value["code"].as_i64() {
        Some(200) => Ok(()),
        Some(301 | 302 | 401 | 403) => Err(super::model::auth_required()),
        _ => Err(invalid_response()),
    }
}

pub(super) async fn qq_request(
    client: &Client,
    cookie: &str,
    module: &str,
    method: &str,
    param: Value,
) -> CommandResult<Value> {
    let response = client.post("https://u.y.qq.com/cgi-bin/musicu.fcg")
        .header("Cookie", cookie).header("Referer", "https://y.qq.com/").header("Origin", "https://y.qq.com")
        .header("User-Agent", "Mozilla/5.0").json(&serde_json::json!({
            "comm": super::cookies::qq_request_comm(cookie), "req": { "module": module, "method": method, "param": param },
        })).send().await.map_err(|_| CommandError::network("QQ 音乐请求失败，请稍后重试"))?;
    let value = read_response(response).await?;
    qq_data(value)
}

pub(super) fn qq_data(value: Value) -> CommandResult<Value> {
    let codes = [value["code"].as_i64(), value["req"]["code"].as_i64()];
    if codes
        .iter()
        .any(|code| matches!(code, Some(1000 | 2000 | 2001 | 10004 | 104009)))
    {
        return Err(super::model::auth_required());
    }
    if codes != [Some(0), Some(0)] || !value["req"]["data"].is_object() {
        return Err(invalid_response());
    }
    Ok(value["req"]["data"].clone())
}

pub(super) async fn qq_signed(
    client: &Client,
    cookie: &str,
    module: &str,
    method: &str,
    param: Value,
    comm: Option<Value>,
) -> CommandResult<Value> {
    let body =
        serde_json::json!({"comm":comm.unwrap_or_else(|| super::cookies::qq_request_comm(cookie)),
        "req":{"module":module,"method":method,"param":param}})
        .to_string();
    let response = client
        .post("https://u.y.qq.com/cgi-bin/musics.fcg")
        .query(&[("sign", super::qq_sign::sign(&body))])
        .header("Cookie", cookie)
        .header("Referer", "https://y.qq.com/")
        .header("Origin", "https://y.qq.com")
        .header("Content-Type", "application/json")
        .header("User-Agent", QQ_USER_AGENT)
        .body(body)
        .send()
        .await
        .map_err(|_| CommandError::network("QQ 音乐账号解析失败，请稍后重试"))?;
    let status = response.status().as_u16();
    let value = read_response(response).await?;
    // Numeric protocol diagnostics only: never include request bodies,
    // account identifiers, cookies, signed URLs or upstream messages.
    log::info!(
        "QQ 音乐原生请求 {method}：HTTP {status}，code={:?}，req_code={:?}，data_code={:?}",
        value["code"].as_i64(),
        value["req"]["code"].as_i64(),
        value["req"]["data"]["code"].as_i64()
    );
    qq_data(value)
}

#[cfg(test)]
#[path = "__tests__/http.rs"]
mod tests;
