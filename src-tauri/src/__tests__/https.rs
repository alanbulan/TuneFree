use super::TempDir;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

pub(crate) const HOSTS: [&str; 8] = [
    "music.163.com",
    "interface3.music.163.com",
    "u.y.qq.com",
    "search.kuwo.cn",
    "artistpicserver.kuwo.cn",
    "mobi.kuwo.cn",
    "www.kuwo.cn",
    "nplserver.kuwo.cn",
];

pub(crate) struct HttpsServer {
    process: Child,
    directory: TempDir,
    address: std::net::SocketAddr,
    pub(crate) client: reqwest::Client,
}

impl HttpsServer {
    pub(crate) fn start(replies: Value) -> Self {
        let directory = TempDir::new();
        std::fs::write(
            directory.0.join("replies.json"),
            serde_json::to_vec(&replies).unwrap(),
        )
        .unwrap();
        let mut process = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/__tests__/https_fixture.mjs"
            ))
            .arg(&directory.0)
            .stdout(Stdio::piped())
            .spawn()
            .expect("本机 HTTPS 测试需要项目已有的 Node.js 环境");
        let mut port = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut port)
            .unwrap();
        let address = format!("127.0.0.1:{}", port.trim()).parse().unwrap();
        let client = Self::build_client(address, reqwest::redirect::Policy::none(), &[]);
        Self {
            process,
            directory,
            address,
            client,
        }
    }

    pub(crate) fn client_with_redirect(
        &self,
        policy: reqwest::redirect::Policy,
        extra_hosts: &[(&str, std::net::SocketAddr)],
    ) -> reqwest::Client {
        Self::build_client(self.address, policy, extra_hosts)
    }

    fn build_client(
        address: std::net::SocketAddr,
        policy: reqwest::redirect::Policy,
        extra_hosts: &[(&str, std::net::SocketAddr)],
    ) -> reqwest::Client {
        let mut client = reqwest::Client::builder()
            .no_proxy()
            .redirect(policy)
            // Use only the fixture certificate. macOS system trust applies
            // public-certificate lifetime rules to this long-lived test cert.
            .tls_certs_only([
                reqwest::Certificate::from_pem(include_bytes!("https-cert.pem")).unwrap(),
            ])
            .timeout(std::time::Duration::from_secs(3));
        for host in HOSTS {
            client = client.resolve(host, address);
        }
        for (host, target) in extra_hosts {
            client = client.resolve(host, *target);
        }
        client.build().unwrap()
    }

    pub(crate) fn calls(&self) -> Vec<Value> {
        let raw = match std::fs::read_to_string(self.directory.0.join("calls.jsonl")) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
            Err(error) => panic!("无法读取 HTTPS 测试请求记录：{error}"),
        };
        raw.lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

impl Drop for HttpsServer {
    fn drop(&mut self) {
        self.process.kill().unwrap();
        self.process.wait().unwrap();
    }
}
