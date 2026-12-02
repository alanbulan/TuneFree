# 项目全面评估（2026-12-01，v1.1.49）

范围：`tauri` 分支 `da622c2`，前端（React / CSS / 主题）、Rust 后端、安全边界、构建发布。界面结论来自本机 Vite 开发服务 + 模拟 IPC 的 Chromium 截图（浅色、深色、柠檬黄强调色、全屏播放器、设置页），没有连接真实账号或外部音源。

## 结论

项目整体质量高：门禁齐全，分层清楚，没有高危漏洞，也没有可利用的 XSS。问题集中在四处：

1. **信任链**：发布流水线让构建依赖能接触到更新签名私钥（SEC-2，目前无泄露证据、无需撤回 `v1.1.49`，应在下次发版前隔离）；第三方音源脚本能静默自更新（SEC-3），运行时还能绕过 Rust 侧的 SSRF 防护直接联网（SEC-1）。一个依赖或一个脚本出问题时影响能不能被限制住，取决于这三条，应最先处理。
2. **音源沙箱的稳定性**：脚本卡死后不会被终止（FE-1），取消的调用仍占着并发槽（FE-2），解析链没有总时间预算（FE-3），歌词失败不计入熔断（FE-4）。用户看到的就是“点了歌一直转圈”。
3. **推荐数据库的锁**：每日维护的长事务、DEFERRED 事务、持锁读钥匙串叠在一起（BE-1 至 BE-4）。冲突的实际触发概率偏低（取决于曲库变更与维护窗口重叠），但一旦触发，最坏情况是播放事件丢失或首次同步失败后云端推荐在本次运行中一直停在“等待”。
4. **主题系统**：强调色一个变量同时当文字色和底色，12 个预设里多数对比度不达标（UI-1）；除颜色外没有任何刻度令牌（UI-2）。

改进顺序见第六节。标“待确认”的条目没有在真机或打包后的应用里验证过。

## 本次实测的质量门禁

| 检查 | 结果 |
| --- | --- |
| `npm run lint`（Oxlint，零告警） | 通过 |
| `npm run typecheck` | 通过 |
| `npm run architecture:check` | 通过：338 个源文件、17 个样式文件；IPC 50 条命令、15 个结构 |
| `vitest --coverage` | 141 个文件、1208 项全部通过；行 100%、语句 97.89%、分支 91.64%、函数 98.91% |
| `npm audit --audit-level=high` | 0 个漏洞 |
| `cargo fmt --check` / `cargo clippy -D warnings` | 通过，0 告警 |
| `cargo test --test app_tests` | 329 通过、0 失败、4 个 `ignored`（CI 用 `--include-ignored` 跑） |

工程纪律在同类个人项目里少见：分层守卫、IPC 双向契约、行数预算、真实启动冒烟、发布资产核验都已经进 CI。下面的问题大多是“下一层”的改进，而不是基础缺失。

## 一、前端 UI 与主题

整体是偏 Apple Music 的浅色卡片风格，深色模式是 zinc 中性色。颜色令牌落地得好：除桌面歌词外，各样式文件的硬编码色值只有 0–14 处，`var()` 引用上百处。主要问题集中在“强调色怎么用”和“除颜色外没有刻度”。

### UI-1 强调色同时当文字色和按钮底色，多数预设色对比度不达标（高）

`--accent` 在样式里作文字色 46 处、作背景或填充 12 处。主按钮 [components.css:174](../app/styles/components.css#L174)、播放键 [shell.css:323](../app/styles/shell.css#L323) 等 8 条规则是“accent 底 + `#fff` 字”；全屏歌词当前行也直接用 accent（[lyrics.css:95](../app/styles/lyrics.css#L95)）。

用 WCAG 公式按 `theme.ts` 的实际算法计算（正文需 4.5:1，大字和图标需 3:1）：

| 预设 | 浅色：accent 文字 / 背景 | 浅色：白字 / accent 底 | 深色：白字 / accent 底 |
| --- | --- | --- | --- |
| 玫瑰红（默认）`#fa233b` | 3.62 | 3.91 | 3.35 |
| 星海蓝 `#007aff` | 3.72 | 4.02 | 3.22 |
| 活力橙 `#ff9500` | 2.04 | 2.20 | 1.96 |
| 极光绿 `#34c759` | 2.06 | 2.22 | 1.94 |
| 薄荷青 `#00c7be` | 1.96 | 2.12 | 1.44 |
| 柠檬黄 `#ffcc00` | 1.40 | 1.51 | 1.43 |
| 靛蓝 `#5856d6` | 5.23 | 5.65 | 3.78 |

12 个预设里只有靛蓝在浅色下两项都过 4.5。深色模式 `lightenForDark` 把 accent 提亮 8 个百分点，accent 当文字时变好，白字在 accent 底上反而更差：同一个变量满足不了两种用途。另外 HSL 提亮让薄荷青在深色下变成 `#00f0e4` 的荧光青。柠檬黄截图里，侧栏“首页”、发现页“网易云”标签、音质“320K”和播放键图标基本看不清。

建议：

- 拆成三个令牌：`--accent`（填充）、`--on-accent`（按 accent 亮度自动选黑字或白字）、`--accent-text`（在背景和卡片上至少 4.5:1 的文字版本）。
- 不用另写算法：[listeningPortraitTheme.ts:27](../src/desktop/features/home/listeningPortraitTheme.ts#L27) 的 `readableColor` 已经会逐步调明度直到 4.8:1，提到 `src/core/utils/` 后给 `resolveThemeTokens` 复用。
- 调色板选中低对比色时给提示，或自动加深文字版本。

### UI-2 只有颜色有令牌，字号、字重、圆角、层级没有刻度（中）

| 属性 | 不同取值数 | 备注 |
| --- | --- | --- |
| `font-size` | 21 种（10–34px） | 含 10.5 / 11.5 / 12.5 / 13.5 半像素；10px 22 处、11px 58 处 |
| `font-weight` | 11 种（400–950） | 见 UI-3 |
| `border-radius` | 23 种（3–32px） | |
| `z-index` | 19 种（-2 到 10000） | |
| `box-shadow` / `transition` | 各 76 处 | 时长、缓动各写各的 |

中文在 10–11px 下笔画发糊；播放进度时间是 10px / 700 且没有 `tabular-nums`（[shell.css:324](../app/styles/shell.css#L324)），数字走动时宽度会跳。设置页输入框实测是 16px，分区标签是 12px，层级倒置：`body` 没有设字号，`input` 用 `font: inherit` 继承了浏览器默认的 16px（[base.css:27](../app/styles/base.css#L27)）。

建议定义 `--fs-*`（如 11/12/13/14/16/20/24/32）、`--radius-*`、`--z-*`（base / sticky / dropdown / overlay / modal / toast）、`--elevation-1..4`、`--dur-*` 和 `--ease-standard`，再在 `scripts/check-architecture.mjs` 现有的样式预算里加一条：新增规则禁止裸值。

### UI-3 字重刻度在中文系统字体上会塌缩，中英混排粗细不一致（中）

苹方最重是 Semibold（600），微软雅黑只有 300 / 400 / 700。样式里的 650–950 在 macOS 中文上都渲染成 600；在 Windows 上 600 以上全是 Bold，500 / 550 回落成 Regular。设计时的 11 级层次，实际在两个平台上各剩 2–3 级，并且两边不一样。拉丁字母走 SF Pro / Segoe UI，这两款有 900 字重，所以同一行里 “TuneFree” 是 Black、中文是 Semibold。

建议只用 400 / 500 / 600 / 700，层级交给字号和颜色；Windows 字体栈在 `'Microsoft YaHei'` 前加 `'Microsoft YaHei UI'`（[tokens.css:38](../app/styles/tokens.css#L38)）。约 19 处负字距（`-.03em` 一类）作用在全角中文上会挤，建议只给拉丁和数字。

### UI-4 全屏播放器：歌词色和封面撞色、卡片套卡片、模糊开销偏大（中）

截图观察：深色模式的封面取色背景很出彩，但歌词区和队列区是两块接近不透明的深色卡片，背景只在缝隙露出；浅色模式封面色被白色蒙层冲淡到几乎看不见。当前行歌词固定用 accent（默认玫瑰红），和紫色、金色封面撞色。长句会出现单字孤行（“…一盏盏熄 / 灭”），标题会在词中间折行。

性能：`::before` 对放大到 132% 的封面做 `blur(50px)` 并持续做 18 秒循环动画（[player.css:58](../app/styles/player.css#L58)）；全窗口的 `.full-player-backdrop` 再叠一层 `backdrop-filter: blur(18px)`（[player.css:72](../app/styles/player.css#L72)），而面板四周只给它留了 12–14px 的边，等于为一圈细边做整窗模糊。

建议：

- 封面缩到 32×32 取 2–3 个主色，在全屏播放器作用域内覆盖 `--accent`；当前行歌词改用 `--text`、非当前行用透明度区分，accent 只留给逐字进度。封面要经本地代理加载并带 CORS 头，否则 canvas 会被跨域污染；也可以放到 Rust 侧计算。
- 去掉歌词区和队列区的卡片边框，让内容直接浮在封面背景上；浅色模式调低白色蒙层的不透明度。
- 歌词行和标题加 `text-wrap: balance`（人格卡片已经在用）。
- 背景改成预先缩小的封面（64px 左右）放大显示 + 小半径模糊，背板换成纯色半透明遮罩。收益用已有的 `scripts/profile-playback.mjs` 实测后再定。

### UI-5 窗口控件不符合两个平台的习惯（中）

两个平台都在右上角放三个 12×12px 的圆点（[shell.css:337](../app/styles/shell.css#L337)）。macOS 用户找左上角红绿灯；Windows 用户习惯 46×32 的标题栏按钮，自绘按钮也拿不到 Windows 11 悬停最大化时的贴靠布局菜单。12px 的点击区域也偏小。

macOS 主窗口现在靠 `transparent: true`（[bootstrap.rs:321](../src-tauri/src/app/bootstrap.rs#L321)）加 CSS `clip-path` 做圆角（[base.css](../app/styles/base.css)）。透明主窗口放弃了系统对不透明窗口的合成优化，对空闲功耗的影响需要实测。建议在 `tauri.macos.conf.json` 里改用原生标题栏 `titleBarStyle: "Overlay"` + `hiddenTitle: true`：保留原生红绿灯、圆角和阴影，主窗口不再需要透明（桌面歌词仍需要 `macOSPrivateApi`）。Windows 用标准尺寸按钮和 Segoe Fluent Icons 字形。顺带一提，`.window-controls` 在 shell.css 里定义了两次（第 328 行和第 379 行）。

### UI-6 强调色用得太多，层级被稀释（低）

歌单选曲弹窗里同时有：红色实心“播放全部”、红色文字链接“选择全部 120 首”和“清空选择”、选中行红色标题加粉底、红色复选框、每行红色“网易云”来源徽标、红色“导入这个歌单”。所有平台的来源徽标都是同一个 accent 色、10px / 900（[library.css:203](../app/styles/library.css#L203)），颜色本身不携带平台信息，换成蓝色主题后“网易云”也是蓝的。建议 accent 只给主操作和选中态；文字链接用中性色加下划线或悬停态；来源徽标用中性底色，或每个平台一套低饱和品牌色。

### UI-7 其他细节（低）

- **音乐伙伴默认位置压住导航**：默认 `left: 52px, bottom: 120px`（[useCompanionPosition.ts:14](../src/desktop/components/useCompanionPosition.ts#L14)），三张截图里都盖住了侧栏“关于”。默认放到工作区右下角（侧栏宽度 216px 之外），或在吸附时避开可点击元素。
- **没有播放快捷键**：主窗口只拦截了 F5 / Ctrl+R / 开发者工具（[DesktopApp.tsx:109](../src/desktop/DesktopApp.tsx#L109)），且 macOS 是 Cmd 而不是 Ctrl。建议加空格播放暂停、←/→ 快进退、Cmd/Ctrl+←/→ 切歌、Cmd/Ctrl+F 或 K 聚焦搜索、Cmd/Ctrl+L 喜欢，输入框聚焦时不触发。
- **雷达图用 recharts**：[ListeningRadar.tsx](../src/desktop/features/home/ListeningRadar.tsx) 34 行、170×152 的五轴雷达，带进来 341 KB（gzip 98 KB）的懒加载块，以及 Redux Toolkit、immer、d3 等依赖。它是懒加载的，但首页就是落地页，有人格时首屏就会拉取。手写 SVG（5 个顶点 + 4 圈五边形 + 标签）约 60 行，可同时删掉 `recharts` 和只为它保留的 `react-is`。
- **首帧主题脚本复制了一份颜色算法**：[index.html](../index.html) 内联脚本手抄了 `theme.ts` 的 HSL 换算，靠注释维持一致。改成 ThemeProvider 每次应用主题时把算好的变量（`--accent`、`--accent-rgb` 等）存一个 JSON 快照，内联脚本只负责读快照、写变量，就不再需要第二份算法；做 UI-1 时也只需改一处。
- **侧栏收展动画 `grid-template-columns`**（[shell.css:26](../app/styles/shell.css#L26)）：0.28 秒内每帧都重排整个工作区，包括虚拟列表。可以让网格列宽直接跳变，只对侧栏内部做 `transform` / `opacity` 过渡。
- **设置页结构**：“CORS 代理”这种技术项排在第一位；外观类即时生效，核心设置要点“保存配置”，两种保存方式混用；页面很长，建议按“通用 / 外观与歌词 / 播放 / 推荐与 AI / 高级”分组并加分区导航。侧栏展开时悬停导航项仍会出现与文字相同的 tooltip，只在折叠时显示即可。
- **桌面歌词可读性**：透明窗口里的歌词明确去掉了描边和阴影（[desktop-lyric.css:285](../app/desktop-lyric/desktop-lyric.css#L285)），未唱部分是 38% 不透明度的白字，在浅色壁纸或白色文档上看不清。可以提供一个默认关闭的“描边 / 阴影”选项（`paint-order: stroke fill` 加细描边）。桌面歌词的中性色是 slate 系（`#0f172a`、`#f8fafc`），主窗口是 zinc 系，两套略有色偏。
- **首页空状态**：榜单接口成功但返回空数组时，“发现音乐”下面是一整块空白，没有提示或重试。

### UI 改造顺序建议

1. UI-1（拆 accent 令牌）和 UI-2（刻度令牌）一起做，是后面所有视觉调整的地基。
2. UI-4 全屏播放器的封面取色，是视觉提升最明显的一项，也顺带解决歌词撞色。
3. UI-5 原生标题栏（以及 UI-3 字体体系、UI-7 雷达图重写）属于可选改造，涉及窗口外壳或跨平台视觉行为，需单独评估并在真机验证，不能简单视为“改动小、风险低”。

## 二、前端运行时

播放链路本身的并发控制写得很细，问题集中在音源沙箱：脚本卡死、调用取消、音源重建这几条路径没有收口，而且都落在分支覆盖最低的几个模块里。

### FE-1 音源脚本卡死后不会被终止（高）

[workerHost.ts:188](../src/core/services/sources/workerHost.ts#L188) 的调用超时（默认 20 秒，[第 67 行](../src/core/services/sources/workerHost.ts#L67)）只把 Promise 判为失败，Worker 本身继续运行。脚本里一个死循环会一直占满一个 CPU 核心，直到用户手动停用或重载这个音源，同一沙箱后续的调用也只能逐个等超时。运行时已经会回应心跳（[lxSource.ts:246](../src/core/services/sources/runtime/lxSource.ts#L246) 收到 `ping` 就回 `pong`），但主机从来没有发过 `ping`。

另外，`console` 消息不限长度和频率（[workerHost.ts:471](../src/core/services/sources/workerHost.ts#L471)）。日志有条数上限，但单条不截断，每条都会触发一次 `notify()` 重渲染（[第 248-252 行](../src/core/services/sources/workerHost.ts#L248)）。脚本高频打日志就能拖慢界面。

建议：

- 调用超时后补发一次 `ping`，约 2 秒内没有 `pong` 就 `terminate()`，把沙箱标记为失败，下次调用时再懒加载重建。连续多次超时也直接重建。
- 单条日志截断到约 2 KB，`notify()` 合并到每帧最多一次。

### FE-2 已取消的调用仍占着沙箱的并发槽（中）

每个沙箱最多同时发 6 个请求，最多排队 64 个（[protocol.ts:82](../src/core/services/sources/protocol.ts#L82)、[第 84 行](../src/core/services/sources/protocol.ts#L84)）。主线程取消一次调用（比如用户切歌）后，脚本已经通过 `lx.request` 发出的请求会一直跑到中继的 60 秒超时（[relay.ts:6](../src/core/services/sources/relay.ts#L6)）。`abortActiveRequests()`（[workerHost.ts:212](../src/core/services/sources/workerHost.ts#L212)）只在停用或重载音源时调用。连续快速切几首歌就能占满 6 个槽位，之后的请求只能排队，队列满了直接报错。

[lxProvider.ts:112](../src/core/services/sources/lxProvider.ts#L112) 的 `pendingUrls` 按 AbortSignal 区分进行中的请求，所以预加载和正式播放同一首歌会各解析一次，进一步消耗槽位。

建议：

- 一次调用被取消，且该沙箱已经没有待完成的调用时，调用 `abortActiveRequests()` 释放槽位。
- URL 解析按 cacheKey 共享同一个进行中的 Promise，每个调用方用自己的 signal 退出等待，所有调用方都取消后才取消底层请求。这样仍然满足第 111 行注释里“播放和预加载不互相取消”的设计。

### FE-3 解析链没有总时间预算（中）

[registry.ts:194](../src/core/services/sources/registry.ts#L194) 的 `resolveDirectUrl` 按用户排序逐个尝试音源，每个音源单独计时：调用超时 20 秒，内置源再加 6.5 秒媒体核验。启用 N 个自定义音源时，一首歌最坏要等 N × 20 秒以上才轮到内置解析，期间界面一直显示加载中。熔断器要等失败累积后才打开，所以开始的几首歌仍会完整等待。

建议：用联动的 AbortSignal 给整条解析链设总预算（约 30 秒）。播放路径上单个音源的超时降到 8–10 秒，预加载保持现状。

### FE-4 歌词和封面查询绕过熔断（中）

[lxProvider.ts:191](../src/core/services/sources/lxProvider.ts#L191) 把脚本调用失败转成 `null` 返回。[registry.ts:165](../src/core/services/sources/registry.ts#L165) 的 `runProvider` 只把抛出的异常记为失败，返回 `null` 照样记一次成功。所以一个歌词接口坏掉的音源永远不会被熔断，每首歌都要等它超时。相关的几处：

- [lxProvider.ts:166](../src/core/services/sources/lxProvider.ts#L166) 的 `ensureUrlRequested` 在取歌词前先解析一次播放地址（部分脚本要求这样），这一步不检查 url 能力的熔断状态。
- 取歌词时音质写死为 `"320k"`（[resolver.ts:89](../src/core/services/resolver.ts#L89)），而 cacheKey 包含音质。当前播放的音质不是 320k 时，会为了取歌词再解析一次播放地址。
- [useLyricRefresh.ts:59](../src/core/player/useLyricRefresh.ts#L59) 把时长放进了 refreshKey，effect 依赖里也有 `runtime.duration`。音频加载出时长后，effect 的清理函数会先取消刚发出的歌词请求，再重新发一次。

建议：`callWithFallbackGate` 在 `outcome.ok === false` 时抛错，让熔断器计数，只有空结果才返回 `null`。`ensureUrlRequested` 先查 url 熔断。取歌词沿用当前播放音质。时长只用来筛选结果，不再触发重新请求。

### FE-5 沙箱状态跃迁会重建全部 provider 并清空熔断（中）

[manager.ts:233](../src/core/services/sources/manager.ts#L233)（内置脚本在 [第 160 行](../src/core/services/sources/manager.ts#L160)）的订阅回调已经比较了 `status` 和 `sources`，普通日志等快照字段变化**不会**触发 `rebuildProviders()`。但每次真正的状态跃迁仍会调用 [registry.ts:68](../src/core/services/sources/registry.ts#L68) 的 `setCustomProviders`，而它每次都会执行 `invalidatePlayback()` 并清空全部熔断计数。启动时每个沙箱至少经历“加载中”和“就绪”两次状态变化，运行中某个脚本出错也会触发重建，从而作废进行中的解析并清零其他音源的熔断状态。

建议：比较重建前后的能力签名（provider id、平台、能力），没变就跳过 `setCustomProviders`。只在音源集合真正变化时清空对应熔断计数。

### FE-6 每个启用的音源都常驻一个 Worker（中）

[manager.ts:275](../src/core/services/sources/manager.ts#L275) 在启动时以 3 个并发（[第 34 行](../src/core/services/sources/manager.ts#L34)）拉起全部已启用音源，之后没有空闲回收。导入十几个脚本，就有十几个常驻的 JS 线程和堆。单个 Worker 的内存占用待确认，需要在打包后的应用里实测。

建议：第一次被调用时才启动 Worker，空闲 5–10 分钟后终止。脚本声明的能力单独缓存，用来构建 provider 列表，不需要 Worker 常驻。

### FE-7 队列每次变化都整份写入 localStorage，写失败时没有任何提示（中）

[usePlayerRuntime.ts:106](../src/core/player/usePlayerRuntime.ts#L106) 用 `useEffect(() => { persistQueue(queue); }, [queue])`，在每次队列变化时把整个队列序列化，同步写入 localStorage。播放一首歌时，加入队列（[songPlaybackController.ts:105](../src/core/player/songPlaybackController.ts#L105)）、写回解析结果（[useSongResolver.ts:82](../src/core/player/useSongResolver.ts#L82)）、补全元数据（[songMetadata.ts:125](../src/core/player/songMetadata.ts#L125)）都会生成新的队列数组，几百首的队列每次都要在主线程上整份序列化。

写入失败也没人知道。[playerPersistence.ts:50](../src/core/contexts/playerPersistence.ts#L50) 忽略了 `setStoredValue` 的返回值，而 [libraryData.ts:121](../src/core/contexts/libraryData.ts#L121) 失败时只打一条 warn 并返回 `false`。配额用满后队列就不再保存，用户下次启动才发现队列丢了。

另外，`playMode` 和 `queue` 在同一个 context 切片里。[DesktopTransport.tsx:48](../src/desktop/components/DesktopTransport.tsx#L48) 和 [DesktopFullPlayer.tsx:42](../src/desktop/components/DesktopFullPlayer.tsx#L42) 只读 `playMode`，却会随每次队列变化重渲染。

建议：持久化加 500ms 防抖，并在 `pagehide` 时补写一次。写失败时提示一次“本地存储已满”。`playMode` 拆到单独的切片。

### FE-8 覆盖率门禁只看行覆盖（中）

[vitest.config.ts:16](../vitest.config.ts#L16) 只设了 `lines: 100`。行覆盖是 100%，分支覆盖最低的却正是最复杂的几个模块：

| 模块 | 分支覆盖 | 未覆盖分支数 |
| --- | --- | --- |
| `sources/manager.ts` | 85.2% | 22 |
| `sources/workerHost.ts` | 87.0% | 19 |
| `resolver.ts` | 88.7% | 19 |
| `songPlaybackController.ts` | 88.9% | 13 |

FE-1 到 FE-5 都出在音源模块的超时、取消和错误路径上，这类分支正是行覆盖看不到的。[PlayerProvider.test.tsx](../src/core/contexts/__tests__/PlayerProvider.test.tsx) 只有 3 个用例。

建议：加 `branches` 阈值，先锁在当前的 91% 防止下降，再逐步提高这四个模块。补一个“真实 PlayerProvider + 模拟沙箱”的集成测试，覆盖超时、切歌取消和音源重建。

### FE-9 其他细节（低）

- **音源数据损坏时，每次启动多存一份备份**：[safeStorage.ts:23](../src/core/utils/safeStorage.ts#L23) 备份后没有删除原键。音源列表（[store.ts:115](../src/core/services/sources/store.ts#L115) 开启了 `backupCorrupt`）一直损坏时，每次启动都会多出一份备份，和队列共用配额，会加剧 FE-7 的静默写失败。[libraryData.ts:101](../src/core/contexts/libraryData.ts#L101) 的同名函数已经是“备份后删除原键”的写法，两处统一即可。
- **pako 打包了两份**：qrc-decoder 依赖 pako ^2，应用自己用 3.0.3。可以把 [qq.ts:3](../src/core/services/qq.ts#L3) 改成动态导入 qrc-decoder，或者用 overrides 统一版本（pako 2 和 3 的 API 是否兼容待确认）。首屏 JS 约 823 KB（gzip 后 271 KB），recharts 的问题见 UI-7。
- **`noUncheckedIndexedAccess` 未开启**：本次试开后报错 651 处，去掉测试、e2e 和脚本后约 120 处，[tsconfig.json:18](../tsconfig.json#L18) 的注释还写着 213 处。可以从 `src/core/utils/lyrics/` 这类纯函数目录开始逐步开启。
- **应用代码里约 40 处 `any`**：例如 [proxy.ts:127](../src/core/services/proxy.ts#L127) 返回 `Promise<any>`，[gdStudioClient.ts:216](../src/core/services/gdStudioClient.ts#L216) 不做校验就 `as T`。外部接口的响应应该先过一层运行时校验。
- **首页来源标签不会更新**：[HomePanels.tsx:59](../src/desktop/features/home/HomePanels.tsx#L59) 的 `useMemo` 依赖为空，上一行 `useSyncExternalStore` 订阅到的音源变化不会让列表重算，抵消了注释里写的订阅目的。把订阅返回的 generation 加进依赖即可。
- **加载中暂停不会取消解析**：[usePlaybackControls.ts:25](../src/core/player/usePlaybackControls.ts#L25) 暂停时只递增 `playRequestIdRef`，不取消 `playAbort`。后台的音源解析会继续跑完，并占着沙箱槽位（与 FE-2 叠加）。
- **导出备份后立即回收 blob URL**：[libraryData.ts:263](../src/core/contexts/libraryData.ts#L263) 在 `click()` 之后同步调用 `revokeObjectURL`，WebKit 可能还没开始读文件。打包后的 macOS 应用能否正常导出待确认。

### 前端做得好的地方

- 播放器状态拆成 7 个 memo 过的 context 切片，组件按需订阅。
- 播放请求用 requestId 和 AbortController 双重防竞态，并有专门的竞态测试。
- 播放失败后的自动恢复有次数上限，不会无限重试。
- 沙箱 dispose 会清掉计时器、待完成的调用和 Worker，事件监听的解绑写法全仓一致。

## 三、Rust 后端

没有高危问题。风险集中在推荐数据库：所有推荐命令共用一个带全局 Mutex 的连接，每日维护另开一个连接，两者会争抢 SQLite 写锁；另外有几处在持锁期间做钥匙串或数据库 I/O。数据库开了 WAL、`synchronous=NORMAL`，busy_timeout 是 5 秒（[db.rs:15](../src-tauri/src/recommendation/db.rs#L15)）。

### BE-1 每日维护在一个长写事务里逐行重建，会卡住全局连接的写入（中）

[storage.rs:346](../src-tauri/src/recommendation/service/storage.rs#L346) 的 `run_recommendation_maintenance_at` 在同一个事务里清理过期事件和快照、全量重建画像与共现索引、写入维护时间（第 354-360 行）。重建是逐行做的：

- 画像重建对每条事件的每个 token 各执行一次 `query_row` 和一次 UPSERT（[profile.rs:61](../src-tauri/src/recommendation/profile.rs#L61)）。
- 共现重建对每次播放最多执行 10 组插入，每组 2 条（[events.rs:261](../src-tauri/src/recommendation/events.rs#L261)）。
- 生产代码里没有用 `prepare_cached`，每条语句都要重新编译。

[storage.rs:214](../src-tauri/src/recommendation/service/storage.rs#L214) 的调度循环是先执行再休眠，所以距上次维护满 24 小时时，启动后会立刻开始维护。

影响：维护期间维护连接一直持有写锁。全局连接上的 `log_event` 第一条语句就是写入，它会持有全局 Mutex 等满 5 秒，然后报 `database is locked`。结果是播放事件丢失，其他推荐命令都排在 Mutex 后面。WAL 文件会涨到整个事务的大小，代码也没有设置 `journal_size_limit`。耗时随事件量增长，1 万条事件约需数秒（估算，未实测，待确认）。

建议：

- 循环内的语句改用 `prepare_cached`。
- 画像和共现先在内存里聚合，再用一次短写事务批量写入（或写入影子表后原子切换）；不要直接在原表上分批提交，否则并发读会看到未重建完的半成品数据。
- 首次维护推迟到启动几分钟之后，并设置 `journal_size_limit`。

### BE-2 先读后写的 DEFERRED 事务遇到写锁会立即失败，首次同步失败后云端推荐一直停在“等待”（中）

`conn.transaction()` 开启的是 DEFERRED 事务。事务先读、后升级为写时，如果另一个连接正持有写锁，或者在本事务读取之后提交过，SQLite 会立即返回 `SQLITE_BUSY` 或 `SQLITE_BUSY_SNAPSHOT`。这时不会调用 busy handler，busy_timeout 不起作用。全仓库没有使用 `TransactionBehavior::Immediate`。

曲库全量同步就是这种事务：[library.rs:60](../src-tauri/src/recommendation/service/library.rs#L60) 先读出全部成员关系，再逐首读取曲目（第 75 行），再按需写入。代码里也会写入播放队列里的曲目（[第 87 行](../src-tauri/src/recommendation/service/library.rs#L87)），不过当前前端同步固定传空队列和 `currentSong: null`，因此只有在成员关系或曲目元数据实际变化时才会从读升级为写。

影响最大的是首次同步失败：

- [library.rs:18](../src-tauri/src/recommendation/service/library.rs#L18) 的 `?` 会提前返回，`initial_library_synced` 保持 `false`。
- 之后 [freshness.rs:70](../src-tauri/src/recommendation/service/jobs/freshness.rs#L70) 一直返回 `waiting: true, next_at: None`。
- 前端只在收藏、歌单或 revision 变化时才重新同步（[RecommendationSyncBridge.tsx:92](../src/desktop/components/RecommendationSyncBridge.tsx#L92)），所以本次运行里云端推荐会一直停在“等待刷新”。

SQLite 层的 DEFERRED 写升级冲突机制已在隔离测试中复现，但正常运行时前端传空队列且维护每 24 小时才跑一次，实际撞上的概率偏低（未在正式用户库上复现故障）；只是由于缺少主动重试，一旦失败影响持续整个会话，仍值得修复。

建议：先读后写的事务改用 `transaction_with_behavior(TransactionBehavior::Immediate)`，让等待走 busy_timeout。首次同步失败后，在后端做有限次退避重试。

### BE-3 持有全局数据库锁时读取钥匙串，macOS 授权弹窗会冻结整个推荐模块（中）

[storage.rs:130](../src-tauri/src/recommendation/service/storage.rs#L130) 先 `conn_handle.lock()`，再在锁内调用 `llm_config::get_api_key(&conn)`。[portrait.rs:56](../src-tauri/src/recommendation/service/portrait.rs#L56) 和 [llm/mod.rs:81](../src-tauri/src/recommendation/llm/mod.rs#L81) 也是这样。macOS 上读取钥匙串里的密钥可能弹出授权框：进程内第一次读取时，或者应用签名变化后（ad-hoc 签名的应用每次更新都可能触发）。弹窗期间全局 Mutex 一直被占着，记录播放事件、曲库同步和本地推荐全部阻塞，直到用户点击。`has_api_key` 只读属性，不会弹窗。

[llm_config.rs:100](../src-tauri/src/recommendation/llm_config.rs#L100) 的 `save_config` 先写配置行（第 106 行），再写钥匙串（第 142-146 行），中间没有事务。用户在授权框里点了拒绝，库里就会留下“已启用但没有 Key”的半保存配置。

建议：锁内只读配置，释放锁后再读 Key。`save_config` 的数据库写入放进一个事务，钥匙串写成功后再提交。

### BE-4 同步锁 `cloud_cancel` 在 tokio worker 上获取，而别的持有者在锁内做 I/O（中）

`cloud_cancel` 是 parking_lot 的同步 Mutex（[service/mod.rs:101](../src-tauri/src/recommendation/service/mod.rs#L101)）。[scheduling.rs:59](../src-tauri/src/recommendation/service/jobs/scheduling.rs#L59)、[第 174 行](../src-tauri/src/recommendation/service/jobs/scheduling.rs#L174) 和 [cloud.rs:91](../src-tauri/src/recommendation/service/jobs/cloud.rs#L91)（同一把锁，字段名是 `publication`）在 async 任务里直接加锁。其他持有者会在锁内做 I/O：[scheduling.rs:25](../src-tauri/src/recommendation/service/jobs/scheduling.rs#L25) 和 [updates.rs:10](../src-tauri/src/recommendation/service/jobs/updates.rs#L10) 在锁内写库；[scheduling.rs:46](../src-tauri/src/recommendation/service/jobs/scheduling.rs#L46) 在锁内经 [jobs.rs:231](../src-tauri/src/recommendation/service/jobs.rs#L231) 获取全局数据库锁并查询钥匙串。

阻塞链是：BE-1 的写锁等待或 BE-3 的钥匙串弹窗占住全局数据库锁，`cloud_cancel` 的持有者在锁内等数据库锁，async 任务又在 tokio worker 上等 `cloud_cancel`。单个 worker 最多被卡 5 秒，遇到弹窗则一直卡到用户点击。本地 axum 音频代理跑在同一个 runtime 上（[bootstrap.rs:277](../src-tauri/src/app/bootstrap.rs#L277)），被卡住的 worker 一多，播放请求就会变慢。

建议：`cloud_cancel` 只保护内存状态。enabled 和云配置在加锁前算好，写库挪到解锁之后。async 路径上的三处加锁放进 `run_recommendation_blocking`。

### BE-5 其他细节（低）

- **曲库全量同步是 N+1 查询，全程持有全局锁**：[library.rs:75](../src-tauri/src/recommendation/service/library.rs#L75) 对每首歌执行一次 `catalog::get_track`，5000 首歌就是几千次没有语句缓存的查询。改成分块的 `WHERE track_key IN (...)`，至少也要改用 `prepare_cached`。
- **本地召回在全局锁内做多次全表扫描**：[recall.rs:290](../src-tauri/src/recommendation/recall.rs#L290) 对最多 30 个 token 各执行一次 `LIKE '%x%' … LIMIT 80`，配额用完也不退出循环；artist 也用 LIKE 匹配，用不上 `normalized_artist` 的索引。[rank.rs:18](../src-tauri/src/recommendation/rank.rs#L18) 又把 `top_profile_tokens` 重算了一遍。
- **手动重建和迁移重建不走维护连接**：[library.rs:40](../src-tauri/src/recommendation/service/library.rs#L40) 的 `rebuild_index` 在全局锁下做共现全量重建。升级后首次启动时，[service/mod.rs:160](../src-tauri/src/recommendation/service/mod.rs#L160) 会让维护和迁移重建在两条连接上同时做同样的全量重建，互相抢写锁。
- **错误码分不清锁冲突和参数错误**：[library.rs:16](../src-tauri/src/recommendation/service/library.rs#L16) 把曲库参数校验失败也包装成 `DATABASE`，SQLite busy 同样是 `DATABASE`。前端只对 `BUSY` 静默（[RecommendationSyncBridge.tsx:32](../src/desktop/components/RecommendationSyncBridge.tsx#L32)、[第 89 行](../src/desktop/components/RecommendationSyncBridge.tsx#L89)），而后端的 `BUSY` 只表示服务尚未就绪。[service/mod.rs:223](../src-tauri/src/recommendation/service/mod.rs#L223) 起还把原始 SQLite 错误文本拼进返回前端的 message，与 [error.rs:146](../src-tauri/src/app/error.rs#L146) “细节只写日志”的做法相反。建议把 `DatabaseBusy` 和 `DatabaseLocked` 映射为 `BUSY`，校验错误改用 `invalid_argument`。
- **唯一可能在运行时触发的 panic**：[server.rs:357](../src-tauri/src/server.rs#L357) 的 `.expect(...)` 在 spawn 出的任务里。一旦触发，应用照常运行但没有本地服务，播放全部失败且没有提示。这条路径很难触发，但可以改成返回 Result，复用 [bootstrap.rs:236](../src-tauri/src/app/bootstrap.rs#L236) 的启动失败弹窗。
- **api 层的反向依赖、重复实现和 id 校验**：[api/qq.rs:140](../src-tauri/src/api/qq.rs#L140) 反向依赖 `crate::app::platform_accounts`，而唯一的调用方传入的是 `None`。[api/netease.rs:118](../src-tauri/src/api/netease.rs#L118) 固定传 `"os=pc;"`，第 136 行重复实现了第 46 行的 `eapi_parameters`，并把未校验的 id 直接拼进 JSON 字符串。[api/kuwo.rs:311](../src-tauri/src/api/kuwo.rs#L311) 同样没有校验 id，而 [platform_accounts/playback/netease.rs:17](../src-tauri/src/app/platform_accounts/playback/netease.rs#L17) 做了校验。建议在 `handle_url` 入口统一校验 id。
- **响应体读取没有大小上限，LLM 命令不能取消**：[provider.rs:169](../src-tauri/src/recommendation/provider.rs#L169) 和 [kuwo.rs:332](../src-tauri/src/api/kuwo.rs#L332) 的 `text()` 只受超时限制，模型请求的超时最长 180 秒。[platform_accounts/http.rs:7](../src-tauri/src/app/platform_accounts/http.rs#L7) 已经有 8 MB 的有界读取，可以复用。[context_search.rs:52](../src-tauri/src/recommendation/llm/context_search.rs#L52) 的关键词只做了 trim，没有长度上限。LLM 命令在用户离开页面后仍会跑完，可以参照 portrait 的 `try_lock` 做单飞，再加取消令牌。
- **下载写盘**：[transfer.rs:232](../src-tauri/src/app/downloads/transfer.rs#L232) 只 `flush()` 就 rename，断电后可能留下截断的文件。rename 前应先 `sync_all()`。
- **代理响应头**：[proxy.rs:223](../src-tauri/src/api/proxy.rs#L223) 用 `insert` 会丢掉同名的多值响应头，应改为 `append`。
- **很多集成测试在 macOS 上不编译**：它们带着 `#[cfg(all(test, windows))]`（如 [service/mod.rs:11](../src-tauri/src/recommendation/service/mod.rs#L11)）。另外没有找到覆盖两条连接并发写的测试（待确认），而 BE-1、BE-2 正出在这里。

### 后端做得好的地方

- 本地服务每次启动生成新令牌，用常量时间比较，并校验 Host 白名单（[server.rs:182](../src-tauri/src/server.rs#L182)）。音频代理流式转发，保留 Range 和 If-Range。
- source proxy 在 DNS 解析层做 SSRF 校验（[source_proxy_target.rs](../src-tauri/src/api/source_proxy_target.rs)），每一跳重定向都复核，不走系统代理，响应上限 8 MB。HTTP 客户端在启动时一次性构建并复用。
- 推荐库延迟初始化，在 `spawn_blocking` 里打开。SQLite 命令统一经过 `run_recommendation_blocking`，有测试保证（[recommendation_commands.rs:184](../src-tauri/src/app/recommendation_commands.rs#L184)）。
- 云任务的取消机制完整：watch 通道、generation 校验、JoinSet，`run_llm_blocking` 在析构时取消，总超时由单次超时推导（[cloud.rs:25](../src-tauri/src/recommendation/service/jobs/cloud.rs#L25)），回退次数有上限。
- 数据增长有上限：事件按时间清理，画像只留前 500 个 token，快照和任务有数量或 TTL 上限。下载先写 `.partial` 再 rename，进度只在整数百分比变化时发送。

## 四、安全边界

没有发现高危问题，也没有可利用的 XSS。最需要处理的是两条信任链：发布流水线（关系到所有用户收到的更新），以及第三方音源脚本的执行和自更新。

### SEC-1 自定义脚本能在 Worker 里直接联网和加载远程代码，绕过 Rust 侧的 SSRF 防护（中）

音源脚本是用户从文件或网址导入的第三方代码，应当按不可信代码对待。[lxSource.ts:160](../src/core/services/sources/runtime/lxSource.ts#L160) 把脚本包成 Blob 后用 `importScripts` 加载。运行时只补了 `window`（[第 210 行](../src/core/services/sources/runtime/lxSource.ts#L210)）和一个 `document` 桩，没有移除 `fetch`、`XMLHttpRequest`、`WebSocket`、`importScripts`、`indexedDB`。Worker 由 blob URL 创建，继承主文档的 CSP（[tauri.conf.json:47](../src-tauri/tauri.conf.json#L47)）：`connect-src` 放行 `http://127.0.0.1:*` 和任意 `https:`，`script-src` 放行 `blob:`。只有走 `lx.request` 的请求会经过 Rust 侧的公网 IP 校验，也只有这些请求会出现在诊断日志里。

脚本因此可以：

- 扫描本机端口。本地服务的 `/health` 不需要令牌（[server.rs:246](../src-tauri/src/server.rs#L246)）。
- 向本机其他服务发 CSRF 请求，或读取对 `tauri://` 源放行 CORS 的本地服务。例如 Ollama 默认放行 `tauri://*`，在 macOS 上可以列出、拉取、删除模型（待确认）。
- 先 `fetch` 远程代码，再包成 Blob 交给 `importScripts` 执行。导入时看过的代码不代表实际运行的代码。
- WKWebView 是否让 blob Worker 继承 CSP 待确认。如果不继承，macOS 上还能访问 http 内网地址和 `169.254.169.254`。

已确认拿不到的：本地令牌（传给脚本的 musicInfo 只有 id 和名称）、IPC（Worker 里没有 `__TAURI_INTERNALS__`）、cookie 和 API 密钥。主机只处理白名单内的消息类型，并校验请求载荷。

建议：把运行时和用户代码拼进同一个 Blob 来启动 Worker，在用户代码执行前从 `self` 和 `WorkerGlobalScope.prototype` 上删除上述 API，让 `lx.request` 成为唯一出口。之后就不再需要 `importScripts(blob:)`，可以从 `script-src` 去掉 `blob:`（`worker-src` 保留）。注意：删除这些全局 API 属于纵深防御，不能单独视为完整的不可信代码安全沙箱，需与 CSP 和 Rust 代理边界配合。

### SEC-2 发布流水线让构建依赖能接触到更新签名私钥和可写令牌（中，潜在影响最大）

都在 [release.yml](../.github/workflows/release.yml) 里：

- [第 112 行](../.github/workflows/release.yml#L112)和[第 214 行](../.github/workflows/release.yml#L214)的 tauri-action 步骤同时持有 `TAURI_SIGNING_PRIVATE_KEY`、它的密码和可写的 `GITHUB_TOKEN`，并执行 `npx tauri build`。这一步会运行所有 npm 构建依赖、各 crate 的 `build.rs` 和过程宏。只要其中一个依赖被投毒，私钥就会被偷走，攻击者可以向所有已安装的客户端推送能通过签名校验的恶意更新。
- Windows job 先在[第 70 行](../.github/workflows/release.yml#L70)执行 `npm ci`，之后的步骤才使用高权限的 `RELEASE_TOKEN`（[第 86 行](../.github/workflows/release.yml#L86)）。[第 82 行](../.github/workflows/release.yml#L82)的注释说这个令牌“只交给 GitHub CLI，不暴露给构建脚本”，这个前提不成立：postinstall 脚本可以往 `$GITHUB_PATH` 写入一个目录，放一个假的 `gh`，在后面的步骤里截获令牌。
- checkout 都没有设置 `persist-credentials: false`。当前使用的 `actions/checkout` v7.0.1 已改为把凭据写入 `$RUNNER_TEMP` 下的独立临时文件而非 `.git/config`，但同一 job 内的后续构建脚本仍可使用该凭据。权限在顶层设为 `contents: write`（[第 18 行](../.github/workflows/release.yml#L18)），对所有 job 生效。
- [第 76-77 行](../.github/workflows/release.yml#L76)把 `${{ github.ref_name }}` 直接插进 pwsh 脚本。标签由有推送权限的人创建，风险低，但应改为通过 env 传入。

目前没有证据表明签名私钥已泄露，也没有证据要求撤回 `v1.1.49`；以下属于下次发版前的安全加固，改动后需验证双平台更新包和签名。

建议：

- 构建 job 不注入签名密钥：构建时用 `--config` 关闭 `createUpdaterArtifacts`，另开一个只下载产物、只装固定版本 `@tauri-apps/cli` 的 job，用 `tauri signer sign` 签名并生成 `latest.json`。
- 用到 `RELEASE_TOKEN` 的步骤移到 `npm ci` 之前，或拆成独立的 job。
- checkout 加上 `persist-credentials: false`，权限下放到 job 级别。
- 发布构建关闭 npm 和 Rust 缓存（[第 45 行](../.github/workflows/release.yml#L45)、[第 62 行](../.github/workflows/release.yml#L62)），并评估能否改用 `npm ci --ignore-scripts`。

### SEC-3 音源脚本在启动时静默自更新，更新地址由脚本自己上报，并且允许 http（中）

- [manager.ts:277](../src/core/services/sources/manager.ts#L277) 每次启动都会执行 `checkMusicSourceUpdates(true)`。
- [manager.ts:429](../src/core/services/sources/manager.ts#L429) 取的是脚本运行时通过 `updateAlert` 上报的 `updateUrl`。[sourceUpdates.ts:23](../src/core/services/sources/sourceUpdates.ts#L23) 让这个地址优先于导入时记录的地址，所以脚本可以自己指定从哪里下载下一个版本。
- 下载到新代码后，应用先初始化它，然后直接替换已存储的脚本，不提示，也不显示改了什么。名称、作者、版本的一致性检查（[sourceUpdates.ts:70](../src/core/services/sources/sourceUpdates.ts#L70)）读的是新脚本自己的头注释，可以伪造。
- 导入（[useMusicSourcesViewModel.ts:116](../src/desktop/features/library/sources/useMusicSourcesViewModel.ts#L116)）和更新（[sourceUpdates.ts:52](../src/core/services/sources/sourceUpdates.ts#L52)）都接受 http。公共 Wi-Fi 上的中间人可以注入代码，获得 SEC-1 的全部能力。

影响：用户审阅过才导入的 v1，可能被悄悄换成恶意的 v2。

建议：只接受 https。自动检查只提示“有新版本”，用户确认后才替换，并显示来源 URL 和内容哈希。只使用导入时记录的地址，不采信脚本运行时上报的 `updateUrl`。

### SEC-4 已保存的模型 API 密钥会发往尚未保存的新地址（中）

[storage.rs:97](../src-tauri/src/recommendation/service/storage.rs#L97) 的 `provider_config` 在请求带了新的 base_url、没带 api_key、也没要求清除时，会取出已保存的密钥。设置页的“获取模型列表”和“测试连接”就是这样调用的（[useLlmModelList.ts:15](../src/desktop/features/library/settings/useLlmModelList.ts#L15)）。

场景：用户为服务 A 保存了密钥，然后把地址改成第三方中转站 B，没重新输入密钥就点了“获取模型列表”，后端就把 A 的密钥发给了 B。保存时也一样：只改地址、不填密钥，旧密钥会保留，之后的推荐请求都发往新地址。任何窗口一旦出现 XSS，也能借这条路径把密钥发到攻击者的 https 地址，绕开“密钥不回传前端”的设计。

建议：保存密钥时绑定当时的 origin（scheme、host、port）。origin 变了又没有提供新密钥时直接报错，要求重新输入。

### SEC-5 桌面歌词窗口能调用全部 50 个应用命令（低）

[build.rs:3](../src-tauri/build.rs#L3) 只有 `tauri_build::build()`，没有声明应用命令。Tauri 2 文档写明，这种情况下注册的应用命令对所有窗口开放，capability 文件只约束插件命令。所以 [desktop-lyric.json](../src-tauri/capabilities/desktop-lyric.json) 管不住自定义命令，歌词窗口可以调用 `get_local_server_info`（返回本地令牌）、`delete_download_file`、`clear_recommendation_data`、`logout_platform_account` 等全部 50 个命令。

定为低，是因为歌词以 React 文本渲染，没找到注入点。平台登录窗口加载的是远程页面，会经过 ACL 检查，而且没有任何 capability，已确认拿不到 IPC。

建议：在 build.rs 里用 `tauri_build::Attributes::new().app_manifest(AppManifest::new().commands(&[...]))` 声明命令，再在 capability 里按窗口授权。也可以在敏感命令里检查 `window.label()`，参照 [system_commands.rs:68](../src-tauri/src/app/system_commands.rs#L68)。

### SEC-6 脚本返回的播放地址会被下载客户端直接请求（盲 SSRF，低）

下载命令只检查协议是否为 http(s)（[transfer.rs:360](../src-tauri/src/app/downloads/transfer.rs#L360)）。下载客户端（[bootstrap.rs:66](../src-tauri/src/app/bootstrap.rs#L66)）用的是 reqwest 默认的重定向策略，最多跟 10 跳，内网地址也照跟；它还会走系统代理，不做公网 IP 校验。脚本可以给 WebView 的媒体核验返回真实音频，给 User-Agent 不同的下载客户端返回 302，跳到 `http://192.168.1.1/…` 或 `169.254.169.254`，响应会被写进下载目录。前提是用户点了下载。

[resolver.ts:98](../src/core/services/resolver.ts#L98) 的 `normalizeMusicUrl(url) || url` 让回环地址也能流到下载：`stableMusicUrl` 遇到非代理的回环地址会返回空串（[musicUrl.ts:16](../src/core/services/musicUrl.ts#L16)），`|| url` 又退回原地址。

建议：下载客户端复用 source proxy 的 `PublicDnsResolver`（[source_proxy_target.rs:146](../src-tauri/src/api/source_proxy_target.rs#L146)）、公网重定向策略和 `no_proxy`，并去掉 `|| url` 这个回退。

### SEC-7 其他问题（低）

- **opener 权限过宽**：[main.json:30](../src-tauri/capabilities/main.json#L30) 的 `opener:default` 允许前端直接调用 `plugin:opener|open_url` 打开 http、mailto、tel 链接，绕过了 `open_external_url`（[system_commands.rs:226](../src-tauri/src/app/system_commands.rs#L226)）的 https 限制，而前端并没有用到这个插件命令。建议删掉，并把[第 9 行](../src-tauri/capabilities/main.json#L9)的 `core:default` 收窄到实际用到的子权限。
- **令牌放在 URL 查询串里**：`<audio>` 这类不能设请求头的场景用 `token` 查询参数（[config.ts:36](../src/core/services/config.ts#L36)）。经代理的下载地址会原样出现在 `download-progress` 事件里（[transfer.rs:33](../src-tauri/src/app/downloads/transfer.rs#L33)）。下载失败时 reqwest 的错误文本会带上完整 URL 写进日志（[transfer.rs:288](../src-tauri/src/app/downloads/transfer.rs#L288)；[proxy.rs:239](../src-tauri/src/api/proxy.rs#L239)、[source_proxy.rs:265](../src-tauri/src/api/source_proxy.rs#L265) 同理），其中是否真的带上令牌待确认。令牌每次启动都会更换，影响有限。建议下载前先把代理地址还原成上游地址，日志改用 `reqwest::Error::without_url()`。
- **Windows 保留文件名**：[path.rs:250](../src-tauri/src/app/downloads/path.rs#L250) 按最后一个点拆分文件名，[第 272 行](../src-tauri/src/app/downloads/path.rs#L272) 只检查最后一个点之前的整段，所以 `NUL.x.mp3` 能通过检查（Windows 实际怎么处理这类名字待确认）。建议改为检查第一个点之前的部分。
- **同名文件可能被覆盖**：[path.rs:313](../src-tauri/src/app/downloads/path.rs#L313) 和[第 328 行](../src-tauri/src/app/downloads/path.rs#L328) 先用 `exists()` 挑一个空闲的文件名，下载完成后再 rename，而 rename 会覆盖这期间写入的同名文件。建议挑文件名时用 `create_new` 原子占位。目录穿越和符号链接越界都没有发现问题。
- **vendor 代码没有哈希**：[vendor/bloub/source.json](../vendor/bloub/source.json) 只记录了 commit，没有文件哈希。代码本身没有网络请求、eval 或 DOM 操作。
- **旧的明文密钥可能残留**：[credential_store.rs:347](../src-tauri/src/recommendation/credential_store.rs#L347) 用 UPDATE 清空旧的明文密钥列。数据库是 WAL 模式（[db.rs:56](../src-tauri/src/recommendation/db.rs#L56)），旧值可能留在数据库文件或 WAL 的空闲页里（待确认）。建议迁移后开启 `secure_delete` 并执行一次 `VACUUM`。
- **cors-proxy 白名单偏宽**：[proxy.rs:86](../src-tauri/src/api/proxy.rs#L86) 起对第三方域名（gdstudio、sayqz）放行所有子域，没有 IP 校验，也没有响应大小上限。
- 更新地址依赖旧仓库名的问题见第五节。

### 安全方面的结论和做得好的地方

- **没有可利用的 XSS**：代码里没有 `dangerouslySetInnerHTML`、`innerHTML`、`srcdoc` 或 `eval`。歌词和元数据都按文本渲染，`href` 都是静态值，外链在前端和后端各校验一次 https，`window.open` 只用在非 Tauri 环境的回退路径里。[PlaylistViewParts.tsx:113](../src/desktop/features/library/PlaylistViewParts.tsx#L113) 的 CSS `url()` 没加引号，影响只限于这一个样式属性。
- **CSP 和 asset 协议**：`script-src` 没有 `unsafe-inline` 和 `unsafe-eval`，Tauri 构建时会给 index.html 的内联主题脚本自动加哈希。asset 协议的静态范围为空，下载完成后按单个文件调用 `allow_file`（[commands.rs:163](../src-tauri/src/app/downloads/commands.rs#L163)）。
- **本地服务鉴权**：256 位随机令牌，常量时间比较，严格校验 Host 来防 DNS rebinding，CORS 白名单里的开发源只在 debug 构建启用。
- **凭据**：存在系统凭据库里，从不返回前端（只返回 `has_api_key`，PlatformAccount 不含 cookie）。持久化和备份前会去掉令牌和运行时字段。LLM 请求只允许 https，或回环地址上的 http。
- **登录窗口和发布**：登录窗口是无痕模式，导航只放行指定的 https 主机，没有任何 capability。更新包有签名校验，GitHub Actions 全部按 commit SHA 固定版本。

## 五、构建与发布

- **更新地址还用旧仓库名**：`tauri.conf.json` 的 updater endpoint（[tauri.conf.json:62](../src-tauri/tauri.conf.json#L62)）、关于页链接（[AboutView.tsx:51](../src/desktop/features/library/AboutView.tsx#L51)）和 [useUpdateChecker.ts:6](../src/desktop/features/library/hooks/useUpdateChecker.ts#L6) 都指向 `alanbulan/TuneFree_Mobile`，现在靠 GitHub 改名后的 301 跳转到 `alanbulan/TuneFree`（本次 `curl -I` 已确认）。一旦旧名被重新占用或跳转失效，所有已安装客户端的自动更新会断。Tauri 支持多个 endpoint：把新地址放第一位、旧地址留作第二位；已安装的旧版本仍走旧地址，所以跳转要长期保留。
- **Release 配置没有调优**：`Cargo.toml` 没有 `[profile.release]`。本机 release 二进制 26.6 MB（arm64），只做 `strip -x` 就降到 20.0 MB（−25%），macOS 通用包是两份架构，体积翻倍。建议加 `strip = true`、`lto = "thin"`、`codegen-units = 1`，再实测体积和启动时间；`panic = "abort"` 会改变线程 panic 的行为，先不动。
- **CI 只审计 npm 依赖**：Dependabot 覆盖了 npm、cargo、github-actions，但 CI 里没有 `cargo audit` 或 `cargo deny`。Rust 侧有 reqwest、rustls、捆绑 SQLite 等网络和解析依赖，建议加 `cargo deny check advisories licenses`：项目本来就在登记 MIT / Apache-2.0 组件，许可检查可以顺便自动化。
- macOS 包是 ad-hoc 签名（README 已说明），下载后首次打开需要用户手动放行，钥匙串跨版本访问提示也受签名影响。Developer ID 签名加公证是 Apple 开发者账号的年费成本，用户量上来后值得考虑。

## 六、改进路线

**第一批：安全与高优先级稳定性**

1. SEC-2 发布流水线：拆出签名 job，把用到 `RELEASE_TOKEN` 的步骤移到 `npm ci` 之前，checkout 加 `persist-credentials: false`（需在下次发版前完成并验证双平台更新包与签名）。
2. SEC-3 音源更新：只接受 https，自动更新改为提示后由用户确认，忽略脚本上报的 `updateUrl`，执行候选脚本前先做信任校验。
3. SEC-4 模型密钥绑定 origin。
4. FE-1 心跳检测，终止卡死的 Worker。
5. SEC-1 删除 Worker 里的联网 API（纵深防御，非完整沙箱），去掉 `script-src` 的 `blob:`。个别脚本可能直接用了 `fetch`，改之前先用内置脚本和几款常用脚本回归一遍。

**第二批：稳定性和性能**

- 推荐数据库按 BE-2（Immediate 事务和首次同步主动重试）、BE-3（锁外读钥匙串与原子保存）、BE-4（`cloud_cancel` 只保护内存状态）、BE-1（内存聚合 + 单次短写事务 / 影子表、`prepare_cached`，不做原表分批提交）的顺序做。
- 音源运行时的 FE-2 到 FE-5 一起做，它们集中在 `workerHost.ts`、`lxProvider.ts`、`registry.ts`、`manager.ts` 四个文件里，配合 FE-8 的集成测试一起补。
- FE-7 队列持久化防抖，写失败时提示。

**第三批：UI 地基与可选改造**

按第一节末尾的顺序：UI-1 和 UI-2，然后 UI-4；UI-3（字体体系）、UI-5（原生标题栏）与 UI-7 的雷达图重写属于可选改造，保守可回退实现后需实机评估。

**持续项**

- FE-8 加分支覆盖阈值。让只在 Windows 上编译的集成测试在 macOS 上也能跑（BE-5 最后一条）。
- 第五节的 `[profile.release]`、`cargo deny`，以及把更新地址改成新仓库名。
- 其余低优先级条目，随相关模块的改动顺手处理。

**需要在真机或打包应用里确认的条目**

- WKWebView 的 blob Worker 是否继承 CSP，Ollama 是否放行 `tauri://`（SEC-1）。
- 单个 Worker 的内存占用（FE-6），维护事务在大数据量下的耗时（BE-1）。
- macOS 打包应用能否正常导出备份，pako 2 和 3 的 API 是否兼容（FE-9）。
- Windows 如何处理 `NUL.x.mp3`，WAL 里是否残留明文密钥，下载失败日志是否带出令牌（SEC-7）。

## 七、修复执行记录（2026-12-01）

以下条目已按核对后的报告与 Codex 复核建议全部实施于本地工作区（基于 `da622c2`，尚未提交）。

### 修复状态总览

| 分组 | 条目 | 状态 | 关键实现摘要 |
| --- | --- | --- | --- |
| **前端运行时** | FE-1 ~ FE-6 | 已完成 | `sandboxHealth.ts` 超时心跳探测 + 2s 无 pong 终止 + 连续 3 次超时重建、日志 2 KB 截断与每帧合并通知；取消且无待完成调用时立即 `abortActiveRequests()`、`lxProvider.ts` 按 `cacheKey` 共享在途 Promise；`registryBudget.ts` 播放路径 30s 总预算 + 9s 单源超时（`useSongResolver.ts` 预加载透传 `isPreload: true` 保持原策略）；歌词/封面显式失败抛错计入熔断、`ensureUrlRequested` 查 url 熔断、歌词沿用当前音质、时长不再触发重拉；按能力签名增量重建并精准重置变化 provider 熔断；`managerState.ts` / `managerUpdates.ts` 懒启动 + 8 分钟空闲回收 + 哈希绑定能力缓存。 |
| **前端运行时** | FE-7 ~ FE-9 | 已完成 | 队列持久化 500ms 防抖 + `pagehide`/卸载刷盘、写满单次 Toast 提示、`usePlayerPlayMode` 独立切片；`vitest.config.ts` 新增 `branches: 91` 门槛并补充真实 `PlayerProvider` + 模拟沙箱集成测试（`PlayerSandboxIntegration.test.tsx`）；`safeStorage.ts` 损坏备份后删除原键、`qq.ts` 动态导入 `qrc-decoder` 拆分嵌套 `pako@2`、`tsconfig.strict-index.json` 接入 `typecheck`、全仓生产代码 `any` 清零（0 处）、暂停中止 `playAbort`、备份导出延迟 1s 释放 `blob:` URL、`HomePanels.tsx` 补全 `sourceGeneration` 依赖。 |
| **Rust 后端** | BE-1 ~ BE-5 | 已完成 | `db.rs` 启用 `journal_size_limit = 64 MiB`，热语句 `prepare_cached`，画像与共现先内存聚合再单次短 `IMMEDIATE` 事务写入，首次维护延迟 5 分钟；全模块先读后写事务改 `TransactionBehavior::Immediate`、曲库同步分块 `IN (...)`（≤ 500）、`RecommendationSyncBridge.tsx` 补指数退避主动重试（最多 6 次）；释放 DB 锁后再读钥匙串，`save_config` 事务待钥匙串成功再提交并带补偿回滚；`cloud_cancel` 仅保护内存状态且全移入 `run_recommendation_blocking`；召回改走 `normalized_artist` 索引并复用单次画像计算、串行化维护/重建、结构化 `BUSY`/`INVALID_ARGUMENT` 映射并脱敏 SQLite 原文、LLM 8 MiB 有界读取、语境搜索长度/词数上限、LLM 单飞与新请求取消旧请求、`server.rs` 监听器错误回传启动弹窗、`api/qq.rs` 解耦反向依赖、`netease`/`kuwo` ID 校验与有界读取、`transfer.rs` `sync_all()`、`proxy.rs` 响应头 `append`；23 处 Windows-only 测试模块在 macOS 解锁（仅保留 3 个依赖 `OpenOptionsExt::share_mode` 的 Windows 专属用例）。 |
| **安全边界** | SEC-1 ~ SEC-7 | 已完成 | SEC-1：单 Blob 运行时移除 `importScripts`，`lockdownSource.ts` 纵深防御删除直连网络/存储 API，CSP 从 `script-src` 移除 `blob:`；SEC-2：拆分 `release.yml` 为无密钥/无缓存/`npm ci --ignore-scripts` 构建 job + 独立隔离签名与 `latest.json` 验签生成 job + 独立发布 job，`persist-credentials: false`、最小 job 权限、零内联 `${{ }}`；SEC-3：导入与更新强制 HTTPS，忽略运行期 `updateUrl`，启动检查仅提示并先静态信任校验，用户确认弹窗展示 URL 与 SHA-256 后才替换；SEC-4：新增迁移 `2026-12-01_007_api_key_origin.sql`，密钥绑定 `scheme://host[:port]`，切 origin 未填新密钥直接报错并在设置页高亮提示；SEC-5：`build.rs` 声明全部 50 条应用命令并生成 `permissions/autogenerated/*.toml`，`desktop-lyric` 收窄到 3 条命令，`check-ipc-contract.mjs` 静态强制校验；SEC-6：下载客户端复用 `PublicDnsResolver` + 公网重定向策略 + `no_proxy`，前端移除 `normalizeMusicUrl(url) || url` 回退；SEC-7：移除 `opener:default`、收窄 `core:*`、下载前解包本地代理 URL 并全链路改用 `err.without_url()`、`path.rs` 按首个点前检查 Windows 保留名并以 `create_new(true)` 原子占位、`proxy.rs` 白名单精确主机/点边界后缀 + `PublicDnsResolver` + 体积上限、`vendor/bloub/source.json` 14 文件 SHA-256 校验接入 CI、删除凭据后执行 `PRAGMA secure_delete = ON` + `VACUUM`。 |
| **UI 与主题** | UI-1 ~ UI-7 | 已完成 | UI-1：拆分 `--accent` / `--on-accent` / `--accent-text`，下沉 `colorContrast.ts`，全部 12 预设浅/深色均达 `--accent-text ≥ 4.50:1`、`--on-accent ≥ 4.79:1`；UI-2：补齐 `--fs-*`/`--radius-*`/`--z-*`/`--elevation-*`/`--dur-*`/`--ease-standard` 刻度并在 `check-architecture.mjs` 增加 4 项原始 CSS 棘轮预算；UI-3：字重收敛至 400–700、字体栈加入 `'Microsoft YaHei UI'`、移除中文负字距；UI-4：32×32 封面取色与预缩略模糊替代大半径模糊与全窗 `backdrop-filter`，歌词当前行用 `--text` 与 `text-wrap: balance`；UI-5：macOS 主窗口改用原生 `TitleBarStyle::Overlay` + `hiddenTitle`（保留 `macOSPrivateApi` 供桌面歌词）、Windows 46×32 标准标题栏按钮；UI-6：收敛强调色与低饱和分平台徽标；UI-7：音乐伙伴迁至右下角并配合 `.view-scroll` 底部留白避开末行操作按钮、全局播放快捷键 `DesktopShortcuts.tsx`、手写 SVG 雷达图并卸载 `recharts`/`react-is`（移除 38 包，雷达块从 341.47 kB 降至 2.45 kB）、`index.html` 首帧主题快照、侧栏折叠取消网格重排、设置页 5 分组锚点与折叠态 Tooltip、桌面歌词描边开关与 zinc 对齐、首页空态重试。 |
| **构建与发布** | 第五节 | 已完成 | `tauri.conf.json` updater 新主地址置首并保留旧仓库回退、清理源码/测试中的 `TuneFree_Mobile`；`Cargo.toml` 新增 `[profile.release]`（`strip = true`、`lto = "thin"`、`codegen-units = 1`），macOS arm64 release 二进制由 26.6 MB 降至 16.14 MiB（16,919,536 bytes，-40%）；新增 `deny.toml` 并在 `validate.yml` 增加 `rust-deny` job（`cargo-deny` 0 漏洞 0 告警）；Developer ID 签名按原定决策保留 ad-hoc 并在 `RELEASE.md` 注明。 |

### 修复后实测门禁结果（macOS arm64）

| 检查 | 结果 |
| --- | --- |
| `npm run version:check` | 通过（`1.1.49 -> 1.1.50` dry-run） |
| `npm run lint`（Oxlint `--deny-warnings`） | 通过：414 文件，0 警告 0 错误 |
| `npm run typecheck`（含 `tsconfig.strict-index.json`） | 通过：0 错误 |
| `npm run architecture:check`（架构 + IPC ACL + `bloub` 哈希） | 通过：355 源文件、17 样式、50 命令 ACL（`desktop-lyric` 3 条）、`bloub@0.1.1` 14 文件校验全过 |
| `npm run test:coverage`（阈值 `lines: 100, branches: 91`） | 通过：153 文件、1286 项全过；行 **100%**、分支 **92.06%**、语句 98.11%、函数 98.99% |
| `npm run audit`（`--audit-level=high`） | 通过：0 漏洞 |
| `npm run test:e2e`（Playwright Chromium） | 通过：28/28 全部通过（39.9s） |
| `cargo fmt --check` / `cargo clippy --locked --all-targets --all-features -- -D warnings` | 通过：0 警告 |
| `cargo test --locked --test app_tests -- --include-ignored`（跳过 5 项真实系统钥匙串测试） | 通过：**425 通过**、0 失败、0 忽略（较基线 329 项新增 96 项在 macOS 编译运行） |
| `cargo-deny check advisories licenses`（含 `--all-features`） | 通过：0 漏洞、0 告警，9 种最小必需许可证 |
| `npx tauri build --no-bundle` + `npm run smoke` | 通过：Release 二进制 16.14 MiB，真实窗口与本地服务 `/health` 冒烟通过，`desktop-schema.json` 与 `macOS-schema.json` 一致 |

### 仍需在真实环境 / 发版流程确认的事项

- **发布流水线（SEC-2）**：需通过真实 tag 推送和 `workflow_dispatch`（含 `replace_macos`）在 GitHub Actions 上验证双平台产物构建、独立签名 job 产出的 `.sig` / `latest.json`、旧版客户端自动更新验签及 `RELEASE_TOKEN` 草稿/公开流程。
- **Windows 平台行为**：Windows 46×32 标题栏按钮与 Segoe Fluent Icons 渲染、NSIS 安装包签名与更新、3 项 Windows 文件锁（`share_mode`）测试、以及 `NUL.x.mp3` 实机行为需在 Windows CI / 真机确认。
- **macOS 真机人工视觉与运行时确认**：原生 `TitleBarStyle::Overlay` 红绿灯居中与拖拽观感、柠檬黄/薄荷青/靛蓝等主题浅深色视觉、全屏播放器封面取色与 `profile-playback.mjs` 实测帧率、桌面歌词浅色壁纸描边观感、真实 WKWebView 下单 Blob Worker 行为与 CSP 继承、真实系统钥匙串授权交互（5 项跳过的 `native_*` 测试）。
- **Apple Developer ID 签名与公证**：属于维护者商业/证书决策，本次按约定未实施。
