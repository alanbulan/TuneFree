<div align="center">

# <img src="./docs/assets/readme-hero.svg?v=vinyl" width="100%" alt="TuneFree Desktop" />

**把不同平台的歌单和本地音乐放进同一个曲库。**

适用于 Windows、macOS 和 Android 横屏车机的开源音乐播放器，支持跨平台搜索、离线播放、同步歌词和个性化推荐。

[![最新版本](https://img.shields.io/github/v/release/alanbulan/TuneFree?style=flat-square&color=e63352&label=release)](https://github.com/alanbulan/TuneFree/releases/latest)
[![GitHub Stars](https://img.shields.io/github/stars/alanbulan/TuneFree?style=flat-square&label=stars&color=e9a426)](https://github.com/alanbulan/TuneFree/stargazers)
[![累计下载量](https://img.shields.io/github/downloads/alanbulan/TuneFree/total?style=flat-square&label=downloads&color=149eca)](https://github.com/alanbulan/TuneFree/releases)
[![持续集成](https://img.shields.io/github/actions/workflow/status/alanbulan/TuneFree/ci.yml?branch=tauri&style=flat-square&label=CI)](https://github.com/alanbulan/TuneFree/actions/workflows/ci.yml)
[![发布工作流](https://img.shields.io/github/actions/workflow/status/alanbulan/TuneFree/release.yml?style=flat-square&label=publish)](https://github.com/alanbulan/TuneFree/actions/workflows/release.yml)
[![MIT 许可](https://img.shields.io/github/license/alanbulan/TuneFree?style=flat-square&color=397d77)](./LICENSE)
[![认可 LINUX DO](https://img.shields.io/badge/LINUX_DO-认可-f0b23d?style=flat-square&labelColor=1c1c1e)](https://linux.do/)

**[下载最新版](https://github.com/alanbulan/TuneFree/releases/latest)** · [安装指南](./INSTALL_GUIDE.md) · [快速上手](#快速上手) · [音源对照](#音源与播放) · [反馈问题](https://github.com/alanbulan/TuneFree/issues)

[技术栈](#技术栈) · [技术架构](#技术架构) · [参与开发](#参与开发) · [构建与发布](#构建与发布) · [Star History](#star-history)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/home-dark.png" />
  <img src="./docs/assets/home-light.png" width="100%" alt="TuneFree 首页，左侧是音乐库，中间展示听歌人格和各平台榜单，底部是播放控制栏" />
</picture>

<sub>桌面端首页 · 曲库、榜单封面与听歌人格均为演示数据</sub>

</div>

## 下载安装

打开 [GitHub Releases](https://github.com/alanbulan/TuneFree/releases/latest)，在 **Assets** 中选择对应的安装包。

| 系统 | 安装包 | 安装方式 |
| --- | --- | --- |
| Windows x64 | `…_x64-setup.exe` | 运行安装向导 |
| macOS 11 及以上 · Apple Silicon 和 Intel | `…_universal.dmg` | 将 TuneFree 拖入「应用程序」 |
| Android 车机 · ARM 32 位 | `TuneFree-Car-…-armeabi-v7a.apk` | 小鹏 X-Pad 优先选用，见[安装指南](./INSTALL_GUIDE.md#android-车机) |
| Android 车机 · ARM 64 位 | `TuneFree-Car-…-arm64-v8a.apk` | 用于支持 ARM64 应用的车机环境 |

手动安装只需下载上表中的一个文件。`.sig`、`.app.tar.gz` 和 `latest.json` 供桌面端自动更新使用。车机版需要 Android 7.0 及以上、系统 WebView 83 及以上。平台账号登录、悬浮桌面歌词和自选下载目录仅在桌面端提供。

macOS 版本尚未经过 Apple 公证。若首次打开时系统拦截，请先确认下载来源，再按 [macOS 安装指南](./INSTALL_GUIDE.md#macos) 操作。Linux 暂无官方安装包。

## 快速上手

### 把常听的歌放在一起

- **跨平台找歌**　进入「搜索」，用「全部音源」一次查询多个平台，或选「指定音源」查找特定版本。可搜索的来源包括网易云音乐、QQ 音乐、酷我音乐、酷狗、咪咕和 JOOX。
- **导入歌单**　在「账号」连接网易云音乐、QQ 音乐或酷我音乐，预览个人歌单，选几首或整单导入。已有分享链接或歌单 ID 时，直接打开「歌单 → 导入在线歌单」。导入后得到本地副本，编辑不会改动平台上的原歌单。
- **匹配本地歌曲**　在「下载 → 回填歌曲信息」核对歌手、专辑、时长和版本。找不到合适的版本时，可以修改关键词、切换音源或跳过。确认后会补充可获取的封面和歌词，并将本地播放历史归到对应的平台曲目。原音频和文件名保持不变，选错可在歌曲右侧撤销匹配。

<details>
<summary><strong>查看账号页与歌单预览，了解跨页选曲和批量导入</strong></summary>

每个平台可连接一个账号，三个账号可以同时使用。点击登录后，在对应平台的官方窗口完成授权。下图中的账号、歌单与曲目均为模拟数据。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/platform-accounts/implementation-dark.png" />
  <img src="./docs/assets/platform-accounts/implementation-light.png" width="100%" alt="三个平台的账号卡片与个人歌单批量导入工具栏" />
</picture>

- **批量导入**　可以跨页勾选多份歌单，导入期间可停止，失败的歌单可重试。
- **只听几首**　在歌单预览里跨页选曲，点「播放所选」按原顺序播放，或把选中的歌曲导入本地歌单。
- **从某首开始听完整歌单**　直接点歌名，播放器会将整份歌单加入队列，从点选的歌曲开始播放。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/platform-accounts/song-selection-dark.png" />
  <img src="./docs/assets/platform-accounts/song-selection-light.png" width="100%" alt="歌单预览中的歌曲多选、播放所选与导入操作" />
</picture>

</details>

<details>
<summary>为什么「回填歌曲信息」显示 0 首？</summary>

这个数字表示当前下载目录中待匹配的本地记录数。TuneFree 读取 `downloads.json` 中 `source` 为 `local` 的条目。直接把音频复制到目录里不会自动生成记录，已匹配的歌曲也不计入待匹配数量。

</details>

### 听歌与发现

- **桌面歌词**　点击播放栏的 **LRC** 打开独立歌词窗口，可置顶、锁定并记住位置和大小。打开全屏播放器，还能查看动态频谱，以及歌曲提供的逐字歌词和译文。
- **托盘控制**　在设置中选择关闭窗口时的行为。保留后台播放时，可以从系统托盘控制播放。
- **本地推荐**　「首页 → 为你推荐」会根据收藏和播放反馈推荐歌曲，无需配置模型。可在设置中关闭推荐或清空推荐数据。
- **AI 搜歌**　配置并启用兼容 OpenAI 接口的模型后，可以在「首页 → AI 搜歌」描述想听的音乐，比如「雨天通勤，想听节奏舒缓的爵士乐」。TuneFree 会到音乐平台查找模型建议的曲目。首页还可以生成个人听歌画像。
- **音乐伙伴**　Bloub 会随播放和推荐状态变化。可以点击互动、拖动调整位置，或右键打开动作面板。

## 音源与播放

**为什么有些歌能搜到却无法播放？** 搜索提供曲目信息。能否播放或下载、可选音质取决于平台授权、账号权益及可用音源。下表列出各平台直接播放的方式。

| 平台 | 搜索来源 | 账号与个人歌单 | 同平台播放 |
| --- | --- | --- | --- |
| 网易云音乐 | 平台搜索 | 支持 | 本人账号、自定义音源、内置 GD 或匿名解析 |
| QQ 音乐 | 平台搜索 | 支持 | 本人账号、自定义音源或匿名解析 |
| 酷我音乐 | 平台搜索 | 支持 | 本人账号、自定义音源或匿名解析 |
| 酷狗音乐 | 平台搜索 | 暂不支持 | 需支持酷狗的自定义音源 |
| 咪咕音乐 | 平台搜索 | 暂不支持 | 需支持咪咕的自定义音源 |
| JOOX | 内置 GD | 暂不支持 | 需可用的自定义音源，内置 GD 仅提供搜索、歌词和封面 |

播放时优先读取已有的离线文件，再尝试歌曲所属平台的登录账号。账号能播放时，播放器会直接使用该结果。其余情况下，播放器会按顺序尝试可用音源，失败后还可尝试在其他平台匹配同一首歌。

在「音源」页可通过 **本地文件、多文件拖放或 HTTPS 链接** 导入可信脚本，调整优先级、启停、检测、重载、检查更新或查看近期诊断。自定义脚本在兼容 LX 的 Worker 中运行，兼容范围取决于脚本使用的接口。

## 数据与隐私

收藏和歌单保存在本机，可在设置中导出 JSON 备份。恢复时可先预览，再选择合并或覆盖。音频文件需单独备份。平台登录会话和模型密钥由 Windows 凭据管理器或 macOS 钥匙串保存，不随曲库导出。

使用 AI 功能时，应用会根据功能将输入的描述、曲目信息或听歌偏好摘要发送给你配置的模型服务。是否附带近期播放事件摘要可在设置中单独控制。

## 技术栈

![Tauri 2](https://img.shields.io/badge/Tauri-2-24c8d8?style=flat-square&logo=tauri&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white)
![TypeScript 7](https://img.shields.io/badge/TypeScript-7-3178c6?style=flat-square&logo=typescript&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-Tokio-ce9178?style=flat-square&logo=rust&logoColor=white)
![Vite 8](https://img.shields.io/badge/Vite-8-646cff?style=flat-square&logo=vite&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-local-3872a4?style=flat-square&logo=sqlite&logoColor=white)

[React + TypeScript](./src/desktop) → [类型化 Tauri IPC](./src/core/ipc) → [Rust + Tokio](./src-tauri/src/app) → [SQLite](./src-tauri/src/recommendation/migrations)

TuneFree 通过 Tauri 复用系统 WebView。React 管理界面，TypeScript 负责播放队列和音源调度，Rust 处理系统集成、账号会话和本地推荐。

| 模块 | 主要技术 | 职责与源码入口 |
| --- | --- | --- |
| 桌面界面 | React、TypeScript、Framer Motion | [主窗口、音乐库与播放器界面](./src/desktop) |
| 播放与音源 | Web Audio、TypeScript | [播放状态](./src/core/player)、[平台注册表](./src/core/services/sources/registry.ts)、[播放地址解析](./src/core/services/resolver.ts) |
| 前后端通信 | Tauri IPC | [命令、事件、错误码与类型定义](./src/core/ipc) |
| 桌面宿主 | Rust、Tauri 插件 | [窗口、托盘、下载和更新](./src-tauri/src/app)、[平台账号](./src-tauri/src/app/platform_accounts) |
| 本地网络服务 | Axum、Tokio、Reqwest | [本机 HTTP 服务](./src-tauri/src/server.rs)、[匿名解析与代理](./src-tauri/src/api) |
| 推荐与存储 | SQLite、rusqlite、OpenAI 兼容接口 | [候选召回、排序与模型调用](./src-tauri/src/recommendation)、[数据库迁移](./src-tauri/src/recommendation/migrations) |
| 构建与测试 | Vite、Vitest、Playwright、Cargo | [前端命令](./package.json)、[浏览器回归](./e2e)、[GitHub Actions](./.github/workflows) |

依赖版本见 [package-lock.json](./package-lock.json) 和 [Cargo.lock](./src-tauri/Cargo.lock)，Rust 工具链由 [rust-toolchain.toml](./rust-toolchain.toml) 固定。

## 技术架构

```mermaid
flowchart TB
    UI[主窗口与桌面歌词] <--> Core[播放器与音源注册表]
    UI <--> IPC[类型化 Tauri IPC]
    Core --> IPC
    Core --> Scripts[自定义音源与内置 GD]
    Core --> HTTP[本机 HTTP 服务]
    Core -. 搜索 .-> Music[音乐平台]
    IPC <--> Account[账号与歌单服务]
    IPC <--> Rec[推荐与 AI 搜歌]
    Account <--> Vault[系统凭据存储]
    Account --> Music
    Scripts --> Music
    HTTP --> Music
    Rec --> Vault
    Rec <--> DB[(SQLite)]
    Rec -. 启用 AI 后 .-> Model[用户配置的模型服务]
    classDef frontend fill:#eef2ff,stroke:#818cf8,color:#1e293b
    classDef native fill:#ecfdf5,stroke:#34d399,color:#134e4a
    classDef external fill:#fff7ed,stroke:#fb923c,color:#7c2d12
    class UI,Core,IPC,Scripts frontend
    class Account,Vault,Rec,HTTP,DB native
    class Music,Model external
```

### 关键数据流

| 功能 | 处理过程 |
| --- | --- |
| 聚合搜索 | 注册表把查询分发给可用平台，合并成功的结果。某个平台连续失败时，会暂时停止向它发起请求。 |
| 本地歌曲匹配 | 前端为候选曲目评分，用户确认版本后，Rust 保存对应关系并关联推荐历史。撤销匹配时保留原音频。 |
| 个性化推荐 | 本地服务从 SQLite 读取曲库和播放反馈，筛选候选并排序。开启 AI 精选后，模型可参与发现与重排。 |
| AI 搜歌 | 模型根据场景给出歌名和歌手，播放器再到平台搜索。匹配到真实曲目后，才进入常规播放流程。 |

本地 HTTP 服务只监听 `127.0.0.1`，每次启动分配随机端口和访问令牌。前端通过 IPC 获取本次连接信息，避免把临时地址写进歌单。账号会话与模型密钥由 Rust 通过系统凭据存储管理。

<details>
<summary><strong>源码导航 · 从一个功能找到前后端实现</strong></summary>

| 想了解的功能 | 从这里开始 |
| --- | --- |
| 本地歌曲如何匹配、回填和撤销 | [候选选择界面](./src/desktop/features/library/DownloadSongMatcher.tsx) → [匹配评分](./src/desktop/features/library/downloadMatchScore.ts) → [下载记录](./src-tauri/src/app/downloads/matching.rs) → [推荐历史](./src-tauri/src/recommendation/service/local_match.rs) |
| 桌面歌词如何独立显示 | [歌词窗口入口](./desktop-lyric) → [原生窗口管理](./src-tauri/src/app/desktop_lyric.rs) |
| 账号如何连接和保存 | [平台协议实现](./src-tauri/src/app/platform_accounts) · [凭据管理](./src-tauri/src/credentials) · [账号功能与验证记录](./docs/platform-accounts-plan.md) |
| 音乐伙伴如何工作 | [Bloub 源码与上游版本](./vendor/bloub) |
| 客户端如何获取更新 | [原生更新命令](./src-tauri/src/app/updater.rs) · [更新清单生成与签名验证](./scripts/build-updater-manifest.mjs) |

更多实现细节见[目录与代码约定](./docs/code-structure.md)和[桌面性能测量记录](./docs/performance-review-2026-11-15.md)。

</details>

## 参与开发

桌面端的主开发分支是 `tauri`。按[开发环境指南](./INSTALL_GUIDE.md#开发环境)准备好 Node.js、Rust 和系统构建工具后，运行以下命令启动完整桌面应用。

```sh
git clone --branch tauri https://github.com/alanbulan/TuneFree.git
cd TuneFree
npm ci --ignore-scripts
npm run tauri dev
```

单独运行 `npm run dev` 只启动前端，地址为 `http://127.0.0.1:3101`。调试账号、下载、推荐或桌面歌词时，请使用 Tauri 开发模式。

<details>
<summary><strong>开发与验证命令 · 前端、浏览器回归、Rust 和桌面启动</strong></summary>

**前端检查**

```sh
npm run version:check
npm run lint
npm run typecheck
npm run architecture:check
npm run test:coverage
npm run audit
```

**浏览器回归**

Playwright 使用生产构建，覆盖长歌单滚动、返回导航、账号页、跨页选曲与导入。测试会占用 `3101` 端口，运行前请停止开发服务。

```sh
npx playwright install chromium
npm run test:e2e
```

**Rust 检查与桌面启动验证**

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets --all-features -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked --test app_tests -- --include-ignored
npx tauri build --no-bundle
npm run smoke
```

Tauri 构建会自动编译前端。`--no-bundle` 生成可执行文件，制作安装包请参阅[本地构建](./INSTALL_GUIDE.md#本地构建)。如需单独检查 GD Music 线上接口，可运行 `npm run api:verify:gd`。

</details>

## 工程质量

每次检查的实际结果见 [CI 运行记录](https://github.com/alanbulan/TuneFree/actions/workflows/ci.yml)。以下为仓库配置的通过条件。

| 检查项 | 要求与依据 |
| --- | --- |
| 前端覆盖率 | [Vitest](./vitest.config.ts) 对纳入统计的代码要求行覆盖率达到 **100%**、分支覆盖率达到 **91%** |
| 静态检查 | [共享验证工作流](./.github/workflows/validate.yml) 执行 Oxlint 零告警、TypeScript 类型检查、Rust 格式检查和 Clippy |
| 架构与接口 | [架构检查](./scripts/check-architecture.mjs) 约束模块依赖与文件规模，[IPC 检查](./scripts/check-ipc-contract.mjs) 双向比对 TypeScript 和 Rust 命令定义 |
| 依赖检查 | npm 审计阻止高危及以上问题，`cargo deny` 按[项目规则](./deny.toml)检查 Rust 依赖的安全公告与许可 |
| 桌面启动 | Windows 与 macOS 分别构建并[启动应用](./scripts/smoke-test.mjs)，等待界面加载并检查本地服务 |
| 车机启动 | [Android 工作流](./.github/workflows/android.yml) 在模拟器中分别安装两个架构的 APK，打开首页并检查搜索入口 |
| 发布完整性 | [发布脚本](./scripts/publish-release.mjs) 核对三平台安装包、桌面更新签名、清单版本和下载地址 |

## 构建与发布

```mermaid
flowchart LR
    Tag[版本标签] --> Validate[共享验证]
    Validate --> Draft[创建发布草稿]
    Draft --> Win[Windows x64]
    Draft --> Mac[macOS Universal]
    Draft --> Car[Android ARMv7 和 ARM64]
    Win --> Sign[签名与生成更新清单]
    Mac --> Sign
    Car --> APK[APK 签名与模拟器启动验证]
    APK --> Publish
    Sign --> Publish[核验并公开发布]
```

推送 `v*` 标签后，[Release 工作流](./.github/workflows/release.yml) 在验证通过后并行构建 Windows、macOS 和 Android 车机安装包。工作流会检查 Mac 通用包的两种架构，为桌面更新包签名并生成 `latest.json`。车机 APK 经独立签名、验签和启动验证后，随桌面安装包一同发布。

客户端安装更新前会再次验证签名。版本升级、单独补发 Windows 或 macOS 安装包的步骤见[发布指南](./RELEASE.md)，历次更新见[版本记录](https://github.com/alanbulan/TuneFree/releases)。

## 许可与致谢

TuneFree 自有代码采用 [MIT 许可](./LICENSE)。感谢 [Bloub](./vendor/bloub/README.md) 提供音乐伙伴的动画核心。平台账号相关的开源项目、改动说明和许可副本见[开源参考](./docs/platform-account-references.md)。

音乐与元数据来自第三方服务，仓库不托管音频。GD Music API 由 [GD音乐台](https://music.gdstudio.xyz/) 提供，适用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) 非商业使用条款。使用其他服务时请遵守相应的平台条款与版权要求。

## 社区与贡献

[![认可 LINUX DO](https://img.shields.io/badge/LINUX_DO-认可-f0b23d?style=for-the-badge&labelColor=1c1c1e)](https://linux.do/)
[![Issues](https://img.shields.io/badge/GitHub-Issues-334155?style=for-the-badge&logo=github)](https://github.com/alanbulan/TuneFree/issues)
[![Contributors](https://img.shields.io/badge/GitHub-Contributors-334155?style=for-the-badge&logo=github)](https://github.com/alanbulan/TuneFree/graphs/contributors)

TuneFree 认可并链接 [LINUX DO](https://linux.do/) 社区，欢迎交流桌面听歌体验和技术实现。感谢每一位[贡献者](https://github.com/alanbulan/TuneFree/graphs/contributors)。

- **反馈问题**　在 [Issues](https://github.com/alanbulan/TuneFree/issues) 中附上应用版本、操作系统、复现步骤和预期结果。分享截图或日志前，请移除账号信息、Cookie 和密钥。
- **贡献代码**　向 `tauri` 分支提交 [Pull Request](https://github.com/alanbulan/TuneFree/pulls)，说明改动原因和验证方式。界面改动可以附上深浅主题截图。

## Star History

[![GitHub Stars](https://img.shields.io/github/stars/alanbulan/TuneFree?style=flat-square&label=stars&color=e9a426)](https://github.com/alanbulan/TuneFree/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/alanbulan/TuneFree?style=flat-square&label=forks)](https://github.com/alanbulan/TuneFree/forks)
[![累计下载量](https://img.shields.io/github/downloads/alanbulan/TuneFree/total?style=flat-square&label=downloads&color=149eca)](https://github.com/alanbulan/TuneFree/releases)
[![最近提交](https://img.shields.io/github/last-commit/alanbulan/TuneFree/tauri?style=flat-square)](https://github.com/alanbulan/TuneFree/commits/tauri)

<a href="https://www.star-history.com/#alanbulan/TuneFree&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=alanbulan/TuneFree&type=Date&theme=dark" />
    <img alt="TuneFree 在 GitHub 上的 Star 数量随时间变化的曲线" src="https://api.star-history.com/svg?repos=alanbulan/TuneFree&type=Date" width="100%" />
  </picture>
</a>

[在 Star History 查看交互图表](https://www.star-history.com/#alanbulan/TuneFree&Date) · Stars、Forks 和下载量按整个仓库统计，包含历史移动端版本。
