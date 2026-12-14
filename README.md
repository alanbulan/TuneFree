<div align="center">

<img src="./src-tauri/icons/128x128@2x.png" width="76" height="76" alt="" />

# TuneFree Desktop

**把不同平台的歌单和本地音乐放进同一个曲库。**

适用于 Windows 和 macOS 的开源音乐播放器，支持跨平台搜索、离线播放、桌面歌词和个性化推荐。

[![最新版本](https://img.shields.io/github/v/release/alanbulan/TuneFree?style=flat-square&color=e63352&label=release)](https://github.com/alanbulan/TuneFree/releases/latest)
[![持续集成](https://img.shields.io/github/actions/workflow/status/alanbulan/TuneFree/ci.yml?branch=tauri&style=flat-square&label=CI)](https://github.com/alanbulan/TuneFree/actions/workflows/ci.yml)
[![MIT 许可](https://img.shields.io/github/license/alanbulan/TuneFree?style=flat-square&color=397d77)](./LICENSE)

**[下载最新版](https://github.com/alanbulan/TuneFree/releases/latest)** · [安装指南](./INSTALL_GUIDE.md) · [快速上手](#快速上手) · [参与开发](#参与开发) · [反馈问题](https://github.com/alanbulan/TuneFree/issues)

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

macOS 版本尚未经过 Apple 公证。若首次打开时系统拦截，请先确认下载来源，再按 [macOS 安装指南](./INSTALL_GUIDE.md#macos) 操作。Linux 暂无官方安装包。

## 快速上手

### 把常听的歌放在一起

- **跨平台找歌**　进入「搜索」，用「全部音源」一次查询多个平台，或选「指定音源」查找特定版本。可搜索的来源包括网易云音乐、QQ 音乐、酷我音乐、酷狗、咪咕和 JOOX。
- **导入歌单**　在「账号」连接网易云音乐、QQ 音乐或酷我音乐，预览个人歌单，选几首或整单导入。已有分享链接时，直接打开「歌单 → 导入在线歌单」。导入后得到本地副本，编辑不会改动平台上的原歌单。
- **匹配本地歌曲**　在「下载 → 回填歌曲信息」核对歌手、专辑、时长和版本。确认后会补充可获取的封面和歌词，并将本地播放历史归到对应的平台曲目。原音频和文件名保持不变，选错可在歌曲右侧撤销匹配。

<details>
<summary>为什么「回填歌曲信息」显示 0 首？</summary>

这个数字表示当前下载目录中待匹配的本地记录数。TuneFree 读取 `downloads.json` 中 `source` 为 `local` 的条目。直接把音频复制到目录里不会自动生成记录，已匹配的歌曲也不计入待匹配数量。

</details>

<details>
<summary>为什么有些歌能搜到却无法播放？</summary>

搜索结果提供歌曲信息。实际能否播放、可选音质和下载权限取决于平台授权、账号权益及可用音源。播放时优先使用已有的离线文件。需要扩展音源时，可在「音源」页导入、检测和管理可信的兼容脚本。

</details>

### 听歌与发现

- **桌面歌词**　点击播放栏的 **LRC** 打开独立歌词窗口，可置顶或锁定。打开全屏播放器，还能查看动态频谱，以及歌曲提供的逐字歌词和译文。
- **本地推荐**　「首页 → 为你推荐」会根据收藏和播放反馈推荐歌曲，无需配置模型。可在设置中关闭推荐或清空推荐数据。
- **AI 搜歌**　配置并启用兼容 OpenAI 接口的模型后，可以在「首页 → AI 搜歌」描述想听的音乐，比如「雨天通勤，想听节奏舒缓的爵士乐」。TuneFree 会到音乐平台查找模型建议的曲目。首页还可以生成个人听歌画像。

## 数据与隐私

收藏和歌单保存在本机，可在设置中导出 JSON 备份。音频文件需单独备份。平台登录会话和模型密钥由 Windows 凭据管理器或 macOS 钥匙串保存，不随曲库导出。

使用 AI 功能时，应用会根据功能将输入的描述、曲目信息或听歌偏好摘要发送给你配置的模型服务。是否附带近期播放事件摘要可在设置中单独控制。

## 参与开发

TuneFree 使用 Tauri 2、React、TypeScript 和 Rust 构建。按[开发环境指南](./INSTALL_GUIDE.md#开发环境)准备好 Node.js、Rust 和系统构建工具后，运行以下命令启动完整桌面应用。

```sh
git clone --branch tauri https://github.com/alanbulan/TuneFree.git
cd TuneFree
npm ci --ignore-scripts
npm run tauri dev
```

单独运行 `npm run dev` 只启动前端。调试账号、下载、推荐或桌面歌词时，请使用 Tauri 开发模式。

| 开发任务 | 参考文档 |
| --- | --- |
| 定位播放器、音源与原生模块 | [目录与代码约定](./docs/code-structure.md) |
| 运行测试、构建桌面应用 | [常用检查](./INSTALL_GUIDE.md#常用检查) · [本地构建](./INSTALL_GUIDE.md#本地构建) · [CI 工作流](./.github/workflows/validate.yml) |
| 了解安装包签名与自动更新 | [发布流程](./RELEASE.md) · [版本记录](https://github.com/alanbulan/TuneFree/releases) |

欢迎提交 [Pull Request](https://github.com/alanbulan/TuneFree/pulls)。反馈问题时，请在 [Issues](https://github.com/alanbulan/TuneFree/issues) 中附上应用版本、操作系统、复现步骤和预期结果。分享截图或日志前，请移除账号信息、Cookie 和密钥。

## 许可与致谢

TuneFree 自有代码采用 [MIT 许可](./LICENSE)。感谢 [Bloub](./vendor/bloub/README.md) 提供音乐伙伴的动画核心。平台账号相关的开源项目、改动说明和许可副本见[开源参考](./docs/platform-account-references.md)。

音乐与元数据来自第三方服务，仓库不托管音频。GD Music API 由 [GD音乐台](https://music.gdstudio.xyz/) 提供，适用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) 非商业使用条款。使用其他服务时请遵守相应的平台条款与版权要求。

感谢每一位[贡献者](https://github.com/alanbulan/TuneFree/graphs/contributors)。欢迎在 [LINUX DO](https://linux.do/) 社区交流。
