# TuneFree Desktop 重构与验收记录

目标是减少重复工作，避免误删文件、覆盖曲库、忽略用户暂停或在关闭推荐后继续记录。本文对应[基线诊断的 46 项发现](source-review-2026-12-12.md)和[计划的 28 个实施单元](refactor-plan-2026-12-12.md)。基线为 `tauri` 的 `f5252e823d4261a7e2763958adc65fa0efbdc5dc`。本轮验收使用 `codex/source-review-refactor-plan` 的本地工作区，当时尚未将版本号从 `1.1.53` 升至 [1.1.54](releases/v1.1.54.md)。

**结论。** A 至 E 的 26 项已落地。F02 有可复现的容量故障，仅在写入配额耗尽时启用压缩。F01 没有足够证据支持替换无损音频的容器处理，保留现行方案。以下是实测通过的范围，不表示每项都做完原计划中每个平台的性能对照。

## 结果摘要

| 项目 | 本次结果 | 如何解读 |
| --- | --- | --- |
| 源码 | 370 个文件、56,031 行变为 379 个文件、55,861 行。净减 170 行，约 0.30% | `source-census.py` 计算物理行，包含注释、空行和 Rust 内联测试。拆文件本身不算收益。独立测试文件 263 → 280，37,614 → 41,673 行。 |
| IPC | 50 条命令移除 3 条，增加 2 条，剩 49 条。检查 17 个结构、歌词窗口 3 项权限 | 增加下载摘要和取消平台歌单。主窗口权限、前端参数、原生注册和生成物同步更新。 |
| 前端 | Vitest 179 个测试文件、1,549 项通过；行 100%，分支 93.49% | 按项目覆盖率配置统计，不代表所有平台和输入都已覆盖。 |
| 原生 | `app_tests` 常规 479 项通过，macOS 隔离钥匙串另 4 项通过 | 使用测试服务名和合成值，不使用个人账号或实际密钥。格式检查和 Clippy 无错误。 |
| 用户交互 | 生产前端 Chromium 48/48，开发前端 9/9，无重试。macOS 原生开发窗口与无安装包的发布构建均通过检查 | 浏览器中的账号、上游、安装和部分 IPC 使用替身。实际操作原生窗口另行记录，不把浏览器模拟的 Windows 外观当成 Windows 实机。 |

## 各项实施与证据

### A · 文件、曲库、隐私与更新

| 编号 | 实际选择 | 已验证的行为 |
| --- | --- | --- |
| A00 · T44、T45 | [歌词测量](../scripts/profile-desktop-lyrics.mjs)使用绝对词时间和 500 ms 心跳；[IPC 检查](../scripts/check-ipc-contract.mjs)解析生产调用。历史缺陷清单保留原基准 | 生产 Chromium 的逐行和逐字各采 5 秒，都经过第 61、62、63 行。逐字观察到 8 个活动词、42 次进度变化。暂停、恢复和断流外推上限检查通过。 |
| A01 · T01 | [临时文件](../src-tauri/src/app/downloads/staging.rs)带专属前缀、文件标识和排他锁，过期清理不再按子串删除。发布时不覆盖同名文件 | 临时目录中覆盖成品、活动任务、未知时间、过期文件与软链接。连续 10 次启动不重复清扫同一目录。归属不明的旧文件留在原位。 |
| A02 · T02 | [文件身份](../src-tauri/src/app/downloads/files.rs)与目录版本、索引记录绑定。删除前复核，移到隔离目录后再核对；恢复时禁止覆盖后来者 | [原生测试](../src-tauri/src/app/downloads/__tests__/commands.rs)覆盖切换目录、同名换文件、复核后替换、软链接及重复删除。[界面测试](../e2e/downloads.e2e.ts)验证过期条目需重新确认。无法恢复原名时保留隔离文件并提示位置。 |
| A03 · T03、T35 | [导入解析](../src/core/contexts/libraryData.ts)与旧库恢复分开。外部坏行、重复或保留 ID、分区缺失会阻止导入。预览和撤销绑定提交版本 | [备份交互](../e2e/library-backup.e2e.ts)核对坏行、合并、覆盖、撤销、重载和 5,000 首顺序。另测读取错误、过期操作和备份失败。复核发现旧库 `qualityHashes` 类型错误时仍能导出不可恢复的文件，现已在导出前按导入契约校验并提示具体行。 |
| A04 · T05、T06 | [清空推荐](../src-tauri/src/recommendation/service/storage.rs)同时清理历史曲目并阻止过期任务发布，已保存的曲库独立重建推荐数据 | 以真实 SQLite 和隔离模型端点核对清空前后的任务与模型输入。旧播放历史不再作为候选送达测试端点。已发送的外部请求无法追溯撤回。 |
| A05 · T07、T29 | 在 Rust 写事务内读取已保存的推荐开关。关停后不新增事件、画像和反馈；清空与关闭分开 | [同意状态测试](../src-tauri/src/recommendation/service/__tests__/consent.rs)和[设置交互](../e2e/recommendation-runtime.e2e.ts)覆盖关闭、重开、清空和保留草稿。仅修改模型参数不重传曲库。 |
| A06 · T04、T46 | [链接导入](../src/core/services/playlistImport.ts)按平台顺序补缺，缺页时用户选择重试或只保存当前部分。[账号歌单](../src-tauri/src/app/platform_accounts/playlist_read.rs)可中止，保留可信全曲时长 | [导入交互](../e2e/playlist-import.e2e.ts)从乱序和缺页恢复为 1、2、3，重试只取缺失 ID。账号用例覆盖分页、不可用曲、62 秒完整短曲和试听拒绝。 |
| A07 · T08 | [更新器](../src-tauri/src/app/updater.rs)合并并发任务，检查结果保留 60 秒，下载到 100% 后仍等待安装返回 | [跨页重入](../e2e/update-flow.e2e.ts)、未知长度、失败重试和错误签名由隔离端点或安装替身验证。未安装真实更新。 |

### B、C · 删减与播放链路

| 编号 | 实际选择 | 已验证的行为 |
| --- | --- | --- |
| B01 · T33、T34、T35 | 删除重复快捷键分支、测试专用包装、聚合 `useLibrary` 和绕过预览的 `importData` | 迁移生产调用和测试。旧歌单地址、快捷键及收藏撤销仍可用。 |
| B02 · T36 | 成套移除 `get_default_download_dir`、`get_recommendation_job`、`dismiss_recommendation` | 命令、权限、调用和生成物同步检查。保留仍有消费者的最新任务读取。 |
| B03 · T37、T41 | [候选选择](../src/core/services/resolver.ts)由播放与下载复用。移除空能力 `resolveFull` 和无调用的 `getLocalServerToken`、`getSongUrl`、`resolveDirectUrl` | 下载保留原始地址，播放才转换媒体地址。账号、匿名、旧音源、跨源与试听拒绝分别验证。 |
| C01 · T09、T10、T11、T12、T41 | [播放尝试](../src/core/player/playbackAttempt.ts)拥有取消信号、失败候选和重试原因。不根据 `audio.src` 反推用户意图 | [控制条和全屏交互](../e2e/playback-intent.e2e.ts)均验证等待中暂停，迟到结果不会起播，再点才恢复。另测降档续播和跳过失败候选。 |
| C02 · T16、T25、T31 | 统一切歌、删除和卸载的媒体释放，运行期地址、歌词不再跟随整队列持久化 | [播放生命周期](../src/core/player/__tests__/playbackAttempt.test.ts)覆盖重复切换和 5,000 首队列，纯运行态变化不重写队列。未把对象释放等同于整机内存下降。 |
| C03 · T13、T14、T15 | 按实际录音绑定元数据，分离慢封面、歌词刷新和音频取消 | 换源与迟到结果不会污染其它录音，暂停不取消仍需要的歌词。 |
| C04 · T17 | 多轨歌词各自解包、解析后再合并 | [歌词格式用例](../src/core/utils/__tests__/lyricFormats.test.ts)核对多轨内容和时间。微基准范围重叠，不能宣称提速。 |
| C05 · T18 | [原生窗口](../src-tauri/src/app/desktop_lyric.rs)确认实际可见性；保存位置失败不阻塞隐藏。完整内容与轻量心跳分开发送 | macOS 临时配置故意让位置保存失败，连续开窗、锁定、关闭 20 轮共 60 次操作，均回到仅主窗口可见。原生隐藏本身遭拒的分支由替身验证。 |

### D、E · 网络、内存、磁盘与推荐

| 编号 | 实际选择 | 已验证的行为 |
| --- | --- | --- |
| D01 · T21、T22、T39、T40 | [代理](../src/core/services/proxy.ts)区分重试、取消、响应类型和大小。普通请求使用请求头，无法设置请求头的媒体路径保留查询令牌。移除启动白名单自检 | 503 可在合格请求上切换备用路径，403、429、主动取消和非幂等请求不盲目重发。回环媒体仍支持 Range 206。调试版只授权配置的本地来源。 |
| D02 · T19、T38 | [酷我封面](../src/core/services/kuwoCovers.ts)按需加载、复用相同请求、最多 4 路并发，离开视口后取消无消费者请求 | 30 条模拟结果从等待整页 30 次补图变成列表返回前 0 次补图。可见项仍会请求图片。[慢图播放与滚动](../e2e/search-visibility.e2e.ts)也核对全屏队列第二首封面。 |
| D03 · T20、T43 | [搜索分页](../src/desktop/features/search/searchPagination.ts)复用身份索引，每批只合并一次。歌手跳转走窗口内的一次性请求 | 三批依次得到 3,030、3,060、3,090 条，最终结果不再重复合并；重搜、旧请求迟到、导航切换和含撇号标题通过。 |
| D04 · T23 | [下载控制](../src/desktop/hooks/useSongDownload.tsx)在解析期中止请求，进入原生任务后按任务 ID 取消；账号歌单取消传给后端 | 覆盖任务登记前取消、解析中取消、传输中断、切页与临时文件回收。 |
| D05 · T24 | 内置 GD 使用单次解码结果，外部 LX 保留兼容的原始字节路径。曲库、音源、歌词共用[二进制转换](../src/core/utils/base64.ts) | [浏览器 Worker](../e2e/gd-worker.e2e.ts)覆盖 GB18030、时间同步和旧版脚本。减少重复解析不代表上游响应字节同步减少。 |
| D06 · T30 | [下载索引](../src-tauri/src/app/downloads/meta.rs)共享已解析元数据。设置页取 `{count,size,indexSize}`，下载页才取明细 | 1,000 条隔离样例的摘要不含歌曲数据；外部替换仍会复核。设置页读取曲库实际存储值的 UTF-8 字节，不再为了统计格式化全库 JSON。 |
| E01 · T26、T29、T32 | [曲库](../src/core/contexts/useLibraryStore.ts)保存成功后发布版本增量。[同步桥](../src/desktop/components/RecommendationSyncBridge.tsx)只在会话与基准版本匹配时发送增量，首次、失配、清空等情况才发快照 | 5,000 首歌单的收藏和撤销各 1 次增量，不传整份旧歌单。同步失败和预热失败分开处理。排序和改名不触发成员同步。 |
| E02 · T27 | [迁移 009](../src-tauri/src/recommendation/migrations/README.md)从真实成员重建派生画像，累计不再受前 500 条展示限制。关闭时推迟重建 | 501 位歌手样例在移除后无错误负贡献。测试数据库覆盖迁移与回滚，未操作用户数据库。 |
| E03 · T28 | [统一排除规则](../src-tauri/src/recommendation/exclusions.rs)在截断候选前生效 | 同一录音的跨来源标识被排除；前排 180 条被排除时，后续有效候选仍能进入结果。 |
| E04 · T33、T42 | 分开订阅数据、动作和代理设置。共享[收藏与撤销](../src/desktop/hooks/useFavoriteAction.ts)和相似推荐状态 | [桌面操作](../e2e/desktop-actions.e2e.ts)验证底栏、全屏、快捷键和旧歌单前进后退。修正直接打开子路径时的静态资源定位。 |

## 有条件的架构决策

**F01 · T31。** 保留 macOS WebKit 主播放的整曲 FLAC 内存重封装。没有证明分段播放或临时文件能降低大文件峰值、保持首音和跳转精度。没有引入新的落盘副本，也没有大文件峰值降幅可报告。

**C02 验收追加修复。** 频谱有数据不等于它对应正在播放的声音。用固定扫频测到，原来的静音副本在跳转后仍会分析旧片段。关闭音高校正、重载副本都没解决。WebCodecs 自报可用却在实际 FLAC 解码时失败。现在仅对已建立索引的 FLAC，复用同一个 Blob，每次取约一秒的帧制成独立短容器，按播放位置送入[零增益分析链路](../src/core/player/segmentedSpectrum.ts)。切歌、定位或暂停中止旧调度。此设计不另外请求曲目，不解码整曲 PCM，但增加了分段封装与调度的工作。未测其整机 CPU 收益。非 FLAC 仍用原分析副本，不能外推同样的对齐精度。

[原生探针](../scripts/audio-clock/capture.swift)只采集隔离 WKWebView 的输出进程。只过滤宿主 PID 时录到静音，核对实际输出进程后改用 Core Audio 定向采集。macOS 27.2.1、48 kHz 两次实测均通过五次定位落点和暂停保持检查。起播、五次定位、恢复共 7 阶段，每轮 34 个稳态样本活动歌词均正确。媒体时钟与实际输出最大绝对差两轮均约 10 ms，频谱输入与实际输出分别约 41、33 ms，两者门槛均为 100 ms。每阶段仅统计 450 至 1,250 ms 间、避开人工音量突变的最后至多 5 点。不能据此推断跳转瞬态、真实平台歌词时间戳或扬声器延迟。脚本依赖 macOS 15 以上和内部进程标识，见[复验条件](lyric-audio-clock-2026-12-06.md)。

**F02 · T26。** 原始快照在 50,000 首带封面和时长的样例上为 10,066,779 个 UTF-8 字节，Chromium、WebKit 各 5 次均触发配额限制。选择在 `QuotaExceededError` 后才使用[单键压缩回退](../src/core/contexts/libraryOverflow.ts)，不把真实曲库交给可清空的推荐数据库。普通曲库仍走原单键写入，单次编辑并非恒定成本。

| 生产前端，50,000 首同一输入 | 完成次数 | 覆盖导入到写入完成，ms | 收藏到写入完成，ms |
| --- | --- | --- | --- |
| Chromium | 5/5 | 160.6 [154.6, 174.4] | 1.9 [1.8, 2.5] |
| WebKit | 5/5 | 152 [136, 182] | 1 [1, 2] |

表中是最终确认点击到同步存储调用返回的中位数 [最小值，最大值]，不含文件选择、预览构造和重绘。压缩键首次为 626,177 字节，收藏后 626,393 字节；旧键仍占空间，这不是物理磁盘大小。未变化的歌曲数组复用压缩块，仍需写整个压缩键。两种引擎均经过重开、收藏、再重开和导出。另在 Chromium 临时持久配置中，分别在导入、收藏成功后强制中断渲染进程，再重启并导出。两次均逐字段比对 50,000 首、顺序、收藏和原键内容。不是原生宿主断电试验。

**恢复与回退。** 解压歌曲块的总上限为 32 MiB。旧键与压缩键需要同时放得下。另在隔离浏览器填满存储后实测，5,000 首覆盖导入明确失败，旧键逐字节不变，无残留压缩键。释放测试空间后同一预览可重新确认并写入。读取失败或损坏数据无法安全备份时禁止写入和同步。旧键被另一版本改写时，以只读方式打开可恢复的压缩库，禁止自动合并。切回旧版前先用新版导出 JSON，并保留两份存储的副本。旧版不认识压缩键，不能把直接降级当成无损回退。多窗口检查能发现已发生的变更，不是跨进程的原子事务。

## 测量边界与复跑

在同一 Mac 上交替执行基线和候选的 Node 公共函数基准，每侧 11 轮，错误 0。300 行逐字歌词基线 2.172 ms [1.700, 3.118]，候选 2.142 ms [1.903, 2.425]。区间重叠。没有据此推算整机速度、耗电、服务器 CPU 或带宽费用。Vite 主包为 661.77 kB，gzip 249.44 kB，仍有大于 500 kB 的构建警告，未提高告警上限。

1. 在仓库根运行 `npm run lint`、`npm run typecheck`、`npm run architecture:check`、`npm run history:check` 和 `npm run invariants:check`。本轮均通过。历史清单仍有 25 项未转换，Z3 校验的是模型，不是应用的形式化证明。
2. 运行 `npm run test:coverage -- --maxWorkers=4 --silent=true --reporter=dot`，再运行 `TUNEFREE_E2E_PORT=3292 npm run test:e2e`。后者会构建生产前端，不能和另一条写同一 `out/` 的构建并行。
3. 运行 `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`、`cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets --all-features -- -D warnings`、`cargo test --locked --manifest-path src-tauri/Cargo.toml --test app_tests -- --test-threads=3`。macOS 上另用 `-- --ignored --test-threads=1` 运行隔离的系统凭据测试。
4. 运行 `npm exec -- tauri build --no-bundle --ci` 后运行 `npm run smoke`。本轮发布产物完成主界面挂载、IPC 就绪回执和回环健康检查。开发版用独立配置和非持久化窗口接入 3291，实测折叠菜单、导航、开关及锁定歌词、设置高级页和存储概览。开发日志曾出现 Tauri 自定义协议降级到 `postMessage` 的警告，功能通过，不能据此确认两条传输路径的性能相同。
5. 运行 `npm run test:audio-clock:macos`、`BENCH_BASE=f5252e8 BENCH_SAMPLES=11 npm run benchmark:core`。使用 `python3 scripts/source-census.py /tmp/tunefree-before.json f5252e8` 和 `python3 scripts/source-census.py /tmp/tunefree-after.json WORKTREE` 对照源码。临时大库和原生窗口驱动记录保存在本次本地审查材料中，不随产品打包。

**真实窗口追加验证。** 在 macOS 的隔离 Tauri 发布窗口中选择删除合成样本，在确认框打开时原子替换同名文件。旧确认没有删除新文件，索引仍在。第一轮提示误导用户重新选择目录，已将条目失效与目录无效的错误码分开。复验只提示核对后重新确认。再次明确确认后，临时文件和索引条目一起消失。在同一隔离目录中关闭推荐并保存后重启，界面仍显示关闭，点击喜欢后界面可取消喜欢，SQLite 中开关值为 0，播放事件、曲库成员和曲目表均为 0 行。

**本地播放复验。** 首轮离线 FLAC 触发降音质。原生端已逐个授权文件，但发布窗口缺少读取与播放该协议的权限。[内容安全策略](../src-tauri/tauri.conf.json)补齐本地资源与 IPC 来源，静态目录授权仍为空。[回归测试](../src/core/services/__tests__/nativeServices.test.ts)检查两个条件。重新构建并重启后，同一文件时长显示 12 秒，进度从 0.7 秒推进到 1.7 秒，暂停可操作。随后再次核对推荐仍关闭、三张表均为空，同名替换和重复确认检查通过。这是窗口行为验证，音频对齐由独立的 WKWebView 探针验证。

**验证限度。** 五万首曲库的崩溃恢复是浏览器测试，未测原生宿主断电。无 Windows 主机实测，尤其是文件锁、同名替换、WebView2 和系统凭据。未使用真实会员、生产模型或更新服务器做写操作，未安装更新。未测全部端到端 P95、大文件进程峰值和真实线上负载。若出现文件身份不明、导入数据不一致、推荐关闭后仍写入、错误签名可安装或定位越界，停止发布并保留原文件与数据副本。

## 取舍依据

| 原则 | 影响的决定 |
| --- | --- |
| Separate Before Serializing Shared State、Make Operations Idempotent | 下载使用独立暂存与文件身份；更新重入共享任务，导入重试仅补缺失项。 |
| Model the Domain、Type System Discipline、Boundary Discipline | 区分原始候选、实际录音、播放意图和已提交版本。外部导入和原生写事务是校验边界。 |
| Migrate Callers Then Delete Legacy APIs | 迁移调用后，命令、包装、权限和测试同批移除。 |
| Build the Lever、Test Behavior, Not Implementation、Prove It Works | 用生产调用检查、文件替换屏障、真实浏览器和原生输出验证结果。 |
| Attack the Premise、Fix Root Causes、Explain the Number | 静音先核对实际输出进程；容量以真实写入失败为依据；区间重叠不宣称提速。 |
| Exhaust the Design Space | 静音副本调参和重载均会残留旧音频。依据原生波形对照，只有已索引的 FLAC 改为分段分析。 |
