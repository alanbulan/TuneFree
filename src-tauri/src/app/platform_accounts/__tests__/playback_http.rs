use crate::api::{netease::get_netease_url, qq::get_qq_url_with_media_mid, ApiError};
use crate::test_support::https::HttpsServer;
use serde_json::{json, Value};

#[tokio::test]
async fn anonymous_qq_playback_uses_post_body_and_media_mid_in_filename() {
    let server = HttpsServer::start(json!([{
        "host":"u.y.qq.com","path":"/cgi-bin/musicu.fcg",
        "body":json!({"queryvkey":{"data":{"midurlinfo":[{"purl":"https://audio.example.com/song.mp3"}]}}}).to_string()
    }]));
    let result = get_qq_url_with_media_mid(&server.client, "SONGMID", "320k", Some("MEDIAMID"))
        .await
        .unwrap();
    assert_eq!(result, "https://audio.example.com/song.mp3");
    let calls = server.calls();
    assert_eq!(calls[0]["method"], "POST");
    assert_eq!(calls[0]["query"], json!({}));
    assert!(calls[0]["headers"].get("cookie").is_none());
    let body: Value = serde_json::from_str(calls[0]["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["queryvkey"]["param"]["uin"], "0");
    assert_eq!(body["queryvkey"]["param"]["songmid"], json!(["SONGMID"]));
    assert_eq!(
        body["queryvkey"]["param"]["filename"],
        json!(["M800MEDIAMIDMEDIAMID.mp3"])
    );
}

#[tokio::test]
async fn playback_errors_remove_request_url_before_logging() {
    let server = HttpsServer::start(json!([
        {"host":"u.y.qq.com","path":"/cgi-bin/musicu.fcg","status":503,"body":"{}"},
        {"host":"interface3.music.163.com","path":"/eapi/song/enhance/player/url","status":503,"body":"{}"},
        {"host":"mobi.kuwo.cn","path":"/mobi.s","status":503,"body":""}
    ]));
    let qq = get_qq_url_with_media_mid(&server.client, "SONGMID", "128k", None)
        .await
        .unwrap_err();
    let netease = get_netease_url(&server.client, "123", "128k")
        .await
        .unwrap_err();
    let kuwo = crate::api::kuwo::get_kuwo_url(&server.client, "123", "128k")
        .await
        .unwrap_err();
    for error in [qq, netease, kuwo] {
        if let ApiError::Network(error) = error {
            assert!(error.url().is_none());
        } else {
            panic!("expected a sanitized network error");
        }
    }
}
