# TuneFree 桌面和车机发布流程

正式版本只从 `tauri` 分支发布。公开发布页：<https://github.com/alanbulan/TuneFree/releases>。

## 版本升级

补丁版本：

```powershell
npm run version:bump
```

也可使用 `version:bump:minor` 或 `version:bump:major`。脚本会同步更新：

- `package.json`
- `package-lock.json`
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml`
- `src-tauri/Cargo.lock`

升级后执行：

```powershell
npm run version:check
```

## 发布前验证

推送 `tauri` 分支后，在 GitHub Actions 的 CI 运行中检查 `Validate` 和 `Android car app` 的结果。标签工作流 `Release signed desktop and car apps` 复用验证步骤，构建、签名、模拟器验收和发布均在 GitHub Actions 中完成。以下命令供定位具体检查项时参考。

```powershell
npm ci --ignore-scripts
npm run version:check
npm run lint
npm run typecheck
npm run architecture:check
npm run test:coverage
npx playwright install chromium
npm run test:e2e
npm run audit
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets --all-features -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked --test app_tests -- --include-ignored
cargo deny --config deny.toml --manifest-path src-tauri/Cargo.toml --locked check advisories licenses
npx tauri build --no-bundle
npm run smoke
git diff --exit-code
```

Clippy 的严格规则固化在 `src-tauri/Cargo.toml` 的 `[lints]` 段（`too_many_lines`、`dbg_macro`、
`todo`、`unsafe_code`），命令行不再重复列举；`npm run architecture:check` 同时校验内联第三方源码
`vendor/bloub/source.json` 的逐文件 SHA-256；`npx tauri build --no-bundle` 已经通过
`beforeBuildCommand` 执行过 `npm run build`，不需要另外单独构建前端。

## 提交与标签

版本号与标签必须一致。先提交并推送分支，等待该提交的 CI 通过，再将附注标签推送到同一提交。标签标题之后的正文会用于发布页和应用内更新说明。例如发布 `1.1.56` 时：

```powershell
git push origin tauri
gh run list --branch tauri --workflow ci.yml --limit 1
git tag -a v1.1.56 -m "TuneFree v1.1.56" -m "新增横屏车机版，调整搜索框与播放栏居中布局。"
git push origin v1.1.56
```

推送 `v*` 标签后，GitHub Actions 的 `Release signed desktop and car apps` 工作流按阶段隔离执行：

1. `validate` 可复用工作流（lint / typecheck / architecture（含 vendor SHA-256）/ vitest / e2e / audit / fmt / clippy / cargo test / cargo deny / tauri build / smoke）。
2. `prepare-release`（`ubuntu-latest`，无项目依赖安装）：校验标签与 `src-tauri/tauri.conf.json` 的版本号一致，使用 `RELEASE_TOKEN` 创建或复用草稿 Release（已公开则拒绝覆盖）。
3. `build-windows-x64`、`build-macos-universal` 与 `android` 并行工作。构建阶段使用 `npm ci --ignore-scripts` 与 `createUpdaterArtifacts: false`。
   - Windows 构建 NSIS 安装包并上传为工作流产物；
   - macOS 构建通用二进制，验证 `arm64` / `x86_64` 架构，执行真实启动、Clippy 与 Rust 测试，打包 `.dmg` 与符合 Tauri 更新器布局的 `.app.tar.gz` 并上传为工作流产物。
   - Android 用 Tauri v2 在同一批次构建两种 ARM 架构的 APK。独立任务通过 `apksigner` 签名和校验正式证书指纹，再在模拟器逐包安装、启动和确认首页可用。分支 CI 使用一次性测试证书。
4. `sign-and-manifest`（`ubuntu-latest`，不安装项目依赖，仅从 `package-lock.json` 切片安装锁定的 `@tauri-apps/cli`）：仅在签名步骤注入 `TAURI_SIGNING_PRIVATE_KEY` 执行 `tauri signer sign --app-version`，随后由 `scripts/build-updater-manifest.mjs` 用 `tauri.conf.json` 公钥校验 minisign 签名并生成/合并 `latest.json`。
5. `upload-and-publish`（`ubuntu-latest`，不接触签名私钥，无项目依赖安装）：单一串行点上传资产并执行 `scripts/publish-release.mjs --publish` 确认资产与清单完整后自动公开，附带：

- `TuneFree_{version}_x64-setup.exe`
- `TuneFree_{version}_x64-setup.exe.sig`
- `TuneFree_{version}_universal.dmg`
- `TuneFree_{version}_universal.app.tar.gz`
- `TuneFree_{version}_universal.app.tar.gz.sig`
- `TuneFree-Car-{version}-armeabi-v7a.apk`
- `TuneFree-Car-{version}-arm64-v8a.apk`
- `latest.json`

## 自动发布与质量闸门

推送 `v*` 标签后，工作流自动完成验证、构建、签名、资产检查和公开发布，无需人工审批或点击 Publish。
构建期间暂存草稿。自 v1.1.56 起，八个附件均须存在、非空、与上传前 SHA-256 一致，并且清单版本、Windows / Apple Silicon / Intel 条目与对应资产 URL 匹配时才公开。单独补发桌面包会核对已有 APK 的 ID、大小与摘要。
不同标签共用发布互斥组；公开前自动比较已有正式版本，仅更高版本设为 `latest`，避免更新通道回退。

自动构建工作流在最后一步执行 `node scripts/publish-release.mjs --publish`，检查资产后立即公开，并按版本顺序决定是否更新 `latest`。本地排查时可不传 `--publish`，仅检查草稿资产。

共享闸门由 `validate` job 承担：Rust 矩阵在 Windows 与 macOS 分别执行格式、Clippy、测试、原生构建、启动验收及工作区差异检查，另由独立 `rust-deny` job 执行 RustSec 漏洞与许可证检查。发布构建、离线签名与上传公开拆分为独立 job，彼此不共享敏感凭据；`upload-and-publish` 依赖前置签名校验全部成功。

## 为当前版本补发 Mac 包

`workflow_dispatch` 只补充已有 Release 的 Mac 资产，跳过 Windows 重新打包与公开步骤，不修改版本号或移动原标签。目标可以是正式版本，也可以是 Windows 已成功上传、Mac 阶段尚未完成的草稿：

```sh
gh workflow run release.yml --ref tauri -f tag=v1.1.31
```

构建源码来自指定的 `--ref`，其应用版本必须与 `tag` 一致。补包所需的平台适配提交可以晚于原标签，具体源码由 Actions 的 `head_sha` 追溯。目标 Release 必须已存在、不是预发布版本且已有 `latest.json`，已有 Mac 资产时默认拒绝覆盖。补发仍执行共享门禁和 Mac 验证，保留原 Windows 安装包；`scripts/build-updater-manifest.mjs` 会在保留已有 Windows 条目的前提下合并新的 Mac 平台条目。

恢复草稿发布时，先确认原发布 run 的共享门禁和 Windows 资产、补发 run 的共享门禁和 Mac 资产全部成功，再设置 `GITHUB_REPOSITORY`、`RELEASE_TAG` 并执行 `node scripts/publish-release.mjs --publish`。脚本会校验两平台资产和更新清单后公开，不能提前公开只有 Windows 资产的草稿。

修复同版本 Mac 包时，先备份现有 Mac 资产和更新清单，再显式添加 `-f replace_macos=true`。只有共享门禁、Mac 启动、真实系统凭据测试和签名校验全部通过后，才替换 Mac 资产并更新清单；Windows 安装包不重建。同版本修订不会触发客户端自动升级，已安装该版本的 Mac 用户需要重新下载 DMG 安装。

若任务上传中途失败，先检查已存在资产和失败日志，不要直接反复重跑；入口会阻止覆盖已有 Mac 资产。`node scripts/publish-release.mjs --allow-published` 可只读验收已公开版本（需设置 `GITHUB_REPOSITORY`、`RELEASE_TAG`）。脚本优先使用 `RELEASE_TAG`，普通标签发布回落到 `GITHUB_REF_NAME`；手动补包不能覆盖 GitHub 的内置变量。

`src-tauri/tauri.conf.json` 的 updater endpoints 按顺序配置两个地址：

1. 主地址：`https://github.com/alanbulan/TuneFree/releases/latest/download/latest.json`
2. 兼容回退地址：`https://github.com/alanbulan/TuneFree_Mobile/releases/latest/download/latest.json`（GitHub 将旧仓库名重定向至 `alanbulan/TuneFree`，保留用于平滑兼容旧客户端）

新版本 Release 公开并设为 `latest` 后，已安装客户端下一次检查更新会获取该版本。

打标签前核对分支 CI 结果。推送标签后，工作流通过全部检查即自动公开。

## 为当前版本补发 Windows 包

在 `tauri` 分支提交 Windows 修正后，通过现有工作流选择 Windows 平台。应用版本与目标标签保持一致，Actions 使用所选分支的源码构建，并在运行记录中保存提交 SHA。

```sh
gh workflow run release.yml --ref tauri -f tag=v1.1.50 -f platform=windows -f replace_windows=true
```

这条路径执行前端、Windows 原生启动和供应链检查，随后构建、签名并替换 Windows 安装包与 `.sig`。更新清单沿用原有 Mac 下载地址和签名，上传阶段核对 Mac 附件的 ID、大小与哈希。原发布标签继续用于定位版本，修订源码通过补发 Actions 的提交记录追溯。

已经安装相同版本的 Windows 用户需要重新下载安装包覆盖安装。Tauri 更新器仅将更高版本视为可用更新，旧版本用户检查更新时会下载修订后的 Windows 包。

发布后若发现问题，需要立刻删除该 Release 与对应标签（客户端会回落到上一个 `latest`），
再修复并发布新的补丁版本。

## 签名配置

车机版包名为 `com.alanbulan.tunefree.car`。Android 签名任务使用仓库现有的 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四项 Actions Secrets。公开证书指纹与校验逻辑见 [Android 工作流](./.github/workflows/android.yml)。

Updater 公钥保存在 `src-tauri/tauri.conf.json`。私钥和密码不得提交到仓库：

- 本机私钥：`%LOCALAPPDATA%\TuneFree\signing\updater.key`
- 本机 DPAPI 密码备份：`%LOCALAPPDATA%\TuneFree\signing\updater.key.password.dpapi`
- GitHub Secret：`TAURI_SIGNING_PRIVATE_KEY`
- GitHub Secret：`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`

读取当前 Windows 用户的 DPAPI 密码备份：

```powershell
$encrypted = Get-Content -Raw "$env:LOCALAPPDATA\TuneFree\signing\updater.key.password.dpapi"
$password = [System.Net.NetworkCredential]::new('', (ConvertTo-SecureString $encrypted)).Password
```

首个签名版本发布后不能替换 updater 公钥，否则已安装客户端无法验证后续更新。

macOS 的 `tauri.macos.conf.json` 设置 `signingIdentity: "-"`，使用 ad-hoc 本地签名。它与 Tauri 更新签名是两种不同机制：是否接入 Apple Developer ID 证书与公证凭据由仓库维护者按需决定，当前未配置，首次安装可能被 Gatekeeper 拦截，处理方式见 [INSTALL_GUIDE.md](./INSTALL_GUIDE.md)。

## 发布后核验

工作流成功后 Release 应已公开。构建或资产检查失败时流程停止，不公开不完整的更新包。

1. 新版本的 `validate`、`prepare-release`、`build-windows-x64`、`build-macos-universal`、`android`、`sign-and-manifest` 和 `upload-and-publish` 均成功。桌面补发只重建所选平台。
2. Release 标签和目标提交与本次发布一致。
3. 八个发布资产均存在且非空，包含两个车机 APK。
4. `latest.json.version` 与标签一致。
5. `latest.json` 的 `windows-x86_64` 指向 NSIS 包，`darwin-aarch64` / `darwin-x86_64` 指向通用 `.app.tar.gz`，签名字段非空。
6. 本地 `tauri` 分支与 `origin/tauri` 同步且工作区干净。
7. 确认新版本已公开并设为 `latest`；用一台旧版本客户端验证自动更新链路可用。

安装包只发布到 GitHub Releases，不提交到源码目录。

冒烟测试默认只验收当前 release 产物；代码比产物新时会拒绝执行。测试使用临时 WebView、数据库、配置和下载目录，并禁用云端模型与自动更新；主界面挂载且本地 HTTP 服务健康检查通过才会成功。
