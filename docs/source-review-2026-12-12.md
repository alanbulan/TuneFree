# TuneFree Desktop 源码诊断与资源开销审查

目标是让精简后的 TuneFree 少做重复工作，同时保住用户文件、曲库、播放正确性和推荐隐私。这是实施前的诊断快照，以下问题和行号只描述 `f5252e8`。实施后部分文件和符号已经删除。请看[实施与验收记录](refactor-acceptance-2026-12-12.md)了解当前行为、验证结果和仍有限制的项目。

**先处理文件误删和推荐清空，再精简接口。** 下载清理根据文件名子串删除，手动删除又把旧列表的文件名交给当前目录。推荐清空后，历史歌曲仍可进入最近曲目查询。三者都比减少行数紧急。资源方面建议先测酷我封面补全的上游请求数，以及临时播放数据变化后整队列的实际写入频率。尚无整机性能排名。

基线为 `tauri` 的 `v1.1.53`，提交 `f5252e823d4261a7e2763958adc65fa0efbdc5dc`。审查分支 `codex/source-review-refactor-plan`。位置均指该提交。对应的目标结构、变更范围、依赖和验收见[分阶段实施计划](refactor-plan-2026-12-12.md)。

## 如何读这份报告

共 46 项发现，其中 P0 两项、P1 十二项、P2 二十二项、P3 十项。包含缺陷、设计风险、精简机会和测量缺口，不代表复现了 46 个故障。

| 标记 | 含义 |
| --- | --- |
| P0 | 有明确的文件误删路径。建议在下次发布前阻断。不是在断言用户已丢失文件。 |
| P1 | 可能破坏曲库、违反用户设置、播放错误内容或触发重复安装。先修正确性。 |
| P2 | 特定输入下的功能缺陷、重复网络与显著规模开销。按场景计量后交付。 |
| P3 | 可删路径、重复判断和维护负担。避免把这些写成性能瓶颈。 |
| 复现 | 用当前函数、隔离依赖或源码中的原始 SQL 得到反例。仅证明所列范围。 |
| 源码 | 已沿生产调用核对。没有在用户文件、真实账号、原生设备或外网重演。 |
| 待测 | 触发条件、系统行为或收益还要实机验证。 |

## 一、可能伤及数据和用户意图的路径

### T01 · P0 · 自动清理可匹配正常成品 · 源码

[transfer.rs:340](../src-tauri/src/app/downloads/transfer.rs#L340) 在准备新下载时清扫目录。[path.rs:428](../src-tauri/src/app/downloads/path.rs#L428) 只要求名称包含 `.partial-`，不在活动集合中，且修改时间已满 [1 小时](../src-tauri/src/app/downloads/path.rs#L21)，随后调用 `remove_file`。`Artist - Song.partial-demo.mp3` 也满足名称条件。现有[清理测试](../src-tauri/src/app/downloads/path_tests.rs#L421)没有覆盖这种成品名。

实际写入者只产生[音频临时后缀](../src-tauri/src/app/downloads/path.rs#L395)与[元数据临时文件](../src-tauri/src/app/downloads/meta.rs#L202)。近期应停止删除归属不明的文件；长期只清理应用拥有的临时区或有任务记录的精确文件。年龄、活动任务保护、普通文件及目录归属检查仍然需要。不能仅靠更复杂的正则认领用户文件。

### T02 · P0 · 用户确认的条目和实际删除对象可分离 · 源码

[DownloadsView.tsx:79](../src/desktop/features/library/DownloadsView.tsx#L79) 的故障重选分支只刷新目录显示和缓存；[删除确认](../src/desktop/features/library/DownloadsView.tsx#L108)展示旧歌曲名，随后只传[文件名](../src/core/services/offlineDownloads.ts#L99)。[commands.rs:108](../src-tauri/src/app/downloads/commands.rs#L108) 重新选择生效目录，先删除文件、后过滤清单。即使新目录清单没有该条目也可能删除。授权目录不可用时还有[默认目录回退](../src-tauri/src/app/downloads/path.rs#L193)。

触发样例是 A、B 两目录存在同名不同内容文件，扫描 A 后目录改为 B，旧行仍可操作。路径检查能保证文件在 B 内，不能证明用户确认了 B 的文件。另有同目录风险。`path.rs:371` 将路径解析到实际文件，第 378 行返回该目标。若列表项变成指向同目录另一首歌的符号链接，删除操作取得的是目标路径。

扫描应返回后端签发的目录版本、条目标识。删除时在同一操作内复核目录、清单和文件身份；拒绝跟随链接删除目标，并覆盖复核后发生同名替换的情况。无法确认身份时拒绝并刷新。不要把任意绝对路径交给前端作为授权。

### T03 · P1 · 备份预览静默丢行，覆盖时可能清空已有数据 · 复现 + 源码

[libraryData.ts:76](../src/core/contexts/libraryData.ts#L76) 过滤坏歌，[第 95 行](../src/core/contexts/libraryData.ts#L95) 过滤坏歌单及重复 ID。[第 228 行](../src/core/contexts/libraryData.ts#L228) 以空数组代表缺失分区。样例输入一条缺 `source` 的收藏和两个 ID 为 `favorites` 的歌单，预览返回 `ok: true`、零收藏、一个保留 ID。这个 ID 又与[合成的我喜欢](../src/core/contexts/useLibraryStore.ts#L46)冲突。

实际覆盖需要[用户确认，且有撤销入口](../src/desktop/features/library/settings/useSettingsViewModel.ts#L165)，并非读取文件即清空。[应用阶段](../src/core/contexts/useLibraryStore.ts#L158)再校验已过滤的结果也找不回坏行。应将历史损坏恢复与外部备份导入分开。后者给出缺失分区、行号和原因，默认阻止有损覆盖，明确区分现有空数组与未提供分区。

### T04 · P1 · 链接导入把非空当作完整 · 复现 + 源码

[网易补抓](../src/core/services/playlistImport.ts#L57)按批吞掉失败，[第 95 行](../src/core/services/playlistImport.ts#L95)把补回的歌追加到末尾。对原序 `1,2,3` 与首批 `1,3`，补抓成功得到 `1,3,2`，失败得到 `1,3`。QQ 的 [song_num](../src/core/services/playlistImport.ts#L117) 和酷我的 [rn](../src/core/services/playlistImport.ts#L174) 都只取首批 500 首。[入口](../src/core/services/playlistImport.ts#L409)遇非空即返回，[页面](../src/desktop/features/library/PlaylistsView.tsx#L53)直接保存并提示已导入。

这是**链接导入**，不能推断登录账号导入也只取 500 首。用来源返回的总数、分页终止条件和原 ID 序列核对完整性；区分缺失、不可用与主动去重。部分结果必须显式选择才能保存。保留匿名接口与账号会话的隔离。

### T05 · P1 · 清空推荐后，历史曲目仍在召回范围 · SQL 复现，云端影响待测

[清空事务](../src-tauri/src/recommendation/service/storage.rs#L303)删除事件、画像、成员、缓存和反馈，未清 `tracks`。[最近曲目](../src-tauri/src/recommendation/catalog.rs#L189)直接按最近时间读 `tracks`。在内存库写入仅播放过的 `qq:1`，执行原清空 SQL 后 `play_events=0`、`library_membership=0`，最近曲目仍有 `qq:1`。定期[孤立曲目清理](../src-tauri/src/recommendation/service/maintenance.rs#L289)有时间条件，不能替代立即清空。

[清空通知](../src/core/services/recommendation.ts#L190)触发[重新同步](../src/desktop/components/RecommendationSyncBridge.tsx#L64)，随后可能[启动任务](../src-tauri/src/recommendation/service/library.rs#L39)。[召回](../src-tauri/src/recommendation/recall.rs#L149)可选到残留曲目。云端功能启用且满足调度和排序条件时，[模型输入](../src-tauri/src/recommendation/prompt.rs#L72)可包含这些候选的摘要。**没有证据表明已向真实模型发送。** 建议清空推荐专用目录表，再由真实收藏和歌单重建，不动原曲库、下载、账号和密钥。

### T06 · P1 · 清空期间可取得新的任务代次 · 源码，竞争待复现

[storage.rs:151](../src-tauri/src/recommendation/service/storage.rs#L151) 先置 `clearing` 并递增代次，再释放发布锁、等待维护锁。[jobs.rs:64](../src-tauri/src/recommendation/service/jobs.rs#L64) 在同一发布锁下读代次却不拒绝清空中准备。若此时读到清空前候选，等到清空完成后才发布，[updates.rs:13](../src-tauri/src/recommendation/service/jobs/updates.rs#L13) 的清空标记与代次检查可能同时放行。不能靠多睡几毫秒验证。

建议在同一短临界区内决定是否允许准备和发布。清空期间不签发任务资格。用屏障分别控制准备、读库、清空、发布，检查快照、页面与待发模型请求。不得跨数据库或网络等待持有发布锁。

### T07 · P1 · 本地推荐开关未覆盖写入事务 · 源码

[recommendation.ts:51](../src/core/services/recommendation.ts#L51) 在缓存缺失时默认开启。[设置页](../src/desktop/features/library/settings/useSettingsViewModel.ts#L81)绕过[版本保护](../src/core/services/recommendation.ts#L159)再写缓存。与[曲库同步](../src-tauri/src/recommendation/service/library.rs#L15)不同，[事件写入](../src-tauri/src/recommendation/service/mod.rs#L284)和[反馈事务](../src-tauri/src/recommendation/service/feedback.rs#L101)未复核持久开关。旧 IPC 排队、缓存丢失或旧请求晚到时，关掉推荐后仍存在写入路径。

建议明确关闭语义为停止新增推荐事件、反馈和画像，保留已有数据，清空由独立操作完成。Rust 在写事务内裁决，前端缓存只用于减少无效请求。需要确认该用户可见语义，不把界面隐藏等同于停止记录。

### T08 · P1 · 更新可重复下载，进度完成早于安装 · 隔离复现 + 源码

[关于页](../src/desktop/features/library/AboutView.tsx#L60)挂载后，[静默检查](../src/desktop/features/library/hooks/useUpdateChecker.ts#L83)延迟 2 秒启动。手动路径单独看组件状态，静默路径不共享排他控制。模拟手动检查未返回时触发计时器，两份结果都有新版本，记录到 `check_for_update` 和 `download_and_install_update` 各两次。只复现了命令发出，没有运行安装器。离开再进页面也会重新计时。

即便无竞争，[检查](../src-tauri/src/app/updater.rs#L37)和[安装](../src-tauri/src/app/updater.rs#L70)各调用一次 `check()`；每个下载块都发进度，[100%](../src-tauri/src/app/updater.rs#L95) 表示签名验证完成，还不表示安装成功。把检查、选定版本和安装归给同一原生任务，复用在有效期内且平台版本一致的结果。下载百分比变化才发事件，安装成功、失败另报。签名校验不可删。本方案不改变自动更新触发范围。

## 二、播放、歌词与跨模块状态

| 编号 · 等级 · 证据 | 触发路径及影响 | 重构方向 |
| --- | --- | --- |
| T09 · P1 · 复现 | [切歌先清 src](../src/core/player/songPlaybackController.ts#L97)，[控制条](../src/desktop/components/DesktopTransport.tsx#L145)和[全屏按钮](../src/desktop/components/DesktopFullPlayer.tsx#L229)加载中仍可点。[togglePlay](../src/core/player/usePlaybackControls.ts#L83)把空源归为恢复。隔离调用得到一次新 `playSong`，未进入暂停。真实 `playSong` 会取消前次并重新开始。 | 由播放意图决定切换。正在解析或准备时第二次点击应暂停，不重发。暂停和取消后不得迟到起播。 |
| T10 · P1 · 源码 | [解析器](../src/core/player/useSongResolver.ts#L63)在解析完成时检查音源代次，[账号改变](../src/core/services/platformAccounts.ts#L5)会更新代次。[准备媒体之后](../src/core/player/songPlaybackController.ts#L203)只看请求号和信号。准备 FLAC 期间切换账号，若请求号未变，仍可绑定旧媒体。 | 解析结果带上账号和音源版本。在等待结束、绑定和起播前检查是否仍有效。失效释放资源，只为仍有效的用户意图重新解析。 |
| T11 · P1 · 源码 | [恢复记录 audio.src](../src/core/player/usePlaybackRecovery.ts#L59)，它可能已变成[本地 Blob](../src/core/services/playbackMedia.ts#L30)或代理地址。[账号解析](../src/core/services/accountResolution.ts#L24)把失败列表传给[QQ](../src-tauri/src/app/platform_accounts/playback/qq.rs#L174)、[网易](../src-tauri/src/app/platform_accounts/playback/netease.rs#L55)、[酷我](../src-tauri/src/app/platform_accounts/playback/kuwo.rs#L122)比对原址，无法识别 Blob。准备失败又早于[绑定缓存键](../src/core/player/songPlaybackController.ts#L144)。 | 区分候选原址、请求地址与播放器地址。准备前绑定本次候选和缓存键；排除原候选，禁止用 Blob 标识上游。临时地址只在内存，不写日志或曲库。 |
| T12 · P1 · 源码 | [本地优先](../src/core/player/useSongResolver.ts#L36)命中后没有解析缓存键。[降至 128K](../src/core/player/usePlaybackRecovery.ts#L126)再走离线解析。Rust [只优先排序音质](../src-tauri/src/app/downloads/commands.rs#L166)，仅剩一份损坏文件时仍可选中它。 | 同一播放尝试按离线文件身份排除失败项。允许另一份离线文件，再按现有网络策略恢复。不删除文件，不永久改用户音质。 |
| T13 · P1 · 源码 | [跨源歌词写回](../src/core/player/songMetadata.ts#L57)按原歌曲键改队列，[切歌](../src/core/player/songPlaybackController.ts#L90)清掉录音绑定。[回放原曲时](../src/core/player/songMetadata.ts#L106)缺少上一录音身份，可能沿用另一版本的逐字歌词。 | 队列保存歌曲身份，歌词归实际录音。测试 A 经替代源播放、切 B、回 A 恢复原源，不允许旧歌词闪现或阻断重新取词。 |
| T14 · P1 · 源码 | [暂停](../src/core/player/usePlaybackControls.ts#L26)中止播放信号，[歌词和封面](../src/core/player/useLyricRefresh.ts#L67)一起取消。原元素恢复只改请求号，歌曲对象可不变，[effect](../src/core/player/useLyricRefresh.ts#L100)不会仅因 ref 内容变化重启。 | 元数据请求与录音同寿命。暂停保留或恢复时只续缺项。当前还要等歌词、封面一起结束才更新，慢图不应拖慢歌词。 |
| T15 · P2 · 源码 | [刷新计数器](../src/core/player/useLyricRefresh.ts#L25)递增后，[forceRefresh](../src/core/player/useLyricRefresh.ts#L73)在本次挂载中持续为真，后续需要取词的歌曲也绕过[缓存](../src/core/services/sources/nativeLyrics.ts#L32)。反之晚到的时长不触发[需要时长的补查](../src/core/services/lyricsFallback.ts#L19)。 | 只消费一次强刷指令。时长从未知变已知时，仅补一次缺时长而跳过的匹配，不能每个进度更新都取词。 |
| T16 · P2 · 源码 | [队列删除](../src/core/player/useQueueControls.ts#L113)只清预载键，删除非当前项即返回；删空时手动清主元素，没走完整释放。预载在[下一次有效预载](../src/core/player/useSongResolver.ts#L98)才会中止旧请求。临时 Blob 与[频谱副本](../src/core/player/useAudioLifecycle.ts#L97)可能留到下次换源或卸载。 | 集中清理主元素、分析副本、Blob 与预载。区分删除最后一首与清空待播。非 Mac 需验证元素与 Web Audio 图重新绑定，不假定已发生静音。 |
| T17 · P2 · 源码 | [LX 多轨](../src/core/services/sources/lxProvider.ts#L71)合并后，[解析器](../src/core/utils/lyrics/documentParser.ts#L58)提取首个 XML `LyricContent` 作为整份歌词，可能丢掉同批原文或译文。 | 每条轨先解包，后做时间匹配。保留纯 XML、裸 QRC、行偏移和部分逐字覆盖。 |
| T18 · P2 · 源码 | [原生隐藏窗口](../src-tauri/src/app/desktop_lyric.rs#L83)在保存位置失败时提前返回，[ThemeContext](../src/core/contexts/ThemeContext.tsx#L171)只对打开失败回滚。界面可认为已关，而窗口仍显示。 | 位置保存与窗口隐藏分开处理。隐藏失败按最后一次命令恢复实际可见状态和心跳。 |

## 三、网络、内存、计算与 I/O

这里的服务主要是桌面进程中的 Rust、回环 HTTP 和 SQLite。外部是音乐平台、媒体 CDN、可选模型及更新服务。回环字节不是公网带宽，调用次数不是服务器 CPU。下面列出能删掉的工作，未以调用次数推算加速百分比。

| 编号 · 等级 · 证据 | 具体位置和成本 | 预期收益与计量单位 |
| --- | --- | --- |
| T19 · P2 · 复现 | [酷我搜索](../src/core/services/kuwo.ts#L114)把封面置空，再等待[全量补图](../src/core/services/kuwo.ts#L30)。普通 30 首样例记录 1 次搜索、30 次封面地址查询。还不含图片本身。[候选匹配](../src/core/services/resolver.ts#L277)与[链接导入](../src/core/services/playlistImport.ts#L187)也会等待。 | 搜索数据先交付，匹配时不查图，可见区按曲目去重、限并发。候选匹配的封面查询可降至 0。实测分开计回环、上游请求、图片字节、首批可点时间。 |
| T20 · P2 · 复现 | [聚合](../src/core/services/api.ts#L60)每个来源完成都交错拼接，最后又完整拼一次。[页面](../src/desktop/features/search/DesktopSearch.tsx#L100)每批执行[复制历史页和重建集合](../src/desktop/features/search/searchPagination.ts#L7)。三源各 30、历史 3,000 首，合并长度为 3,030、3,060、3,090、3,090。 | 复用本页开始前的键集合，保留部分结果可见和最终排序，只提交一次末批。节省分配与主线程工作，不减少音源请求。 |
| T21 · P2 · 复现 | [proxyFetchJson](../src/core/services/proxy.ts#L140)只警告 HTTP 错误，随后接受任意真值 JSON。模拟首个代理 503 返回错误对象，备用代理未尝试。[原始响应路径](../src/core/services/proxy.ts#L201)则会完整缓存错误体再构造响应。 | 统一明确成功、格式错误、限流、不可重试、取消的不同结果。只给允许降级的读请求尝试备用。非必要错误体取消或有界读取。不能无条件对 403、429 或非幂等请求重试。 |
| T22 · P2 · 源码 | [精确 API 表](../src-tauri/src/api/proxy.rs#L72)与媒体后缀 `kuwo.cn` 重叠。[响应分类](../src-tauri/src/api/proxy.rs#L350)只看后缀，`search.kuwo.cn` 等走媒体流的 256 MiB 上限而非 API 的 16 MiB，上层又读成完整文本。 | 用显式用途区分 API 与 CDN，逐个核对可兼作媒体的主机。减小异常响应的内存风险，不能把上限差当作日常节省。保留分块、Range、206 和超限中止。 |
| T23 · P2 · 源码 | [下载取消](../src/desktop/hooks/useSongDownload.tsx#L162)只发原生命令，[解析 URL](../src/desktop/hooks/useSongDownload.tsx#L189)没有信号，直到[原生任务注册](../src-tauri/src/app/downloads/transfer.rs#L373)才可取消传输。[账号批量导入](../src/desktop/features/library/accounts/usePlaylistImports.ts#L30)和[预览](../src/desktop/features/library/accounts/usePlaylistPreview.ts#L49)只使界面结果过期，[原生导入](../src-tauri/src/app/platform_accounts/commands.rs#L226)仍可能继续分页。 | 下载从解析阶段就绑定取消。账号读取按任务号取消，页间停止，并保留晚到结果检查。计取消后新请求、剩余字节、下次操作等待时间。 |
| T24 · P2 · 源码 | [Worker 代理](../src-tauri/src/api/source_proxy.rs#L189)把字节转 Base64。[LX](../src/core/services/sources/runtime/lxSource.ts#L99)解码、解析并提供原始缓冲，[内置 GD](../src/core/services/sources/builtin/gdMusicScript.ts#L91)又复制、尝试两种编码、再解析。 | 内置脚本复用有效的已解码结果，乱码才走原始字节。每 `n` 字节的标准 Base64 长度是 `4 × ceil(n/3)`，这是本地传输项，减少二次解析不等于消除 Base64。二进制协议改动另做对照。 |
| T25 · P2 · 源码 | [预载](../src/core/player/useSongResolver.ts#L124)和[正式播放](../src/core/player/songMetadata.ts#L113)都把 URL 写回队列。状态按引用触发[防抖落盘](../src/core/player/usePlayerRuntime.ts#L114)，[序列化](../src/core/contexts/playerPersistence.ts#L71)先遍历全部歌曲，再[丢弃 URL 和歌词](../src/core/services/songStorage.ts#L5)。 | 把易变字段移出队列。纯 URL、歌词变化不遍历或写入持久队列；保留真实封面更新。已有防抖，不能断言每次赋值都写盘。测 5,000 首队列写入次数和字节。 |
| T26 · P2 · 源码 | [单次收藏](../src/core/contexts/useLibraryStore.ts#L69)要同步[映射并序列化整个库](../src/core/contexts/libraryStorage.ts#L24)。[推荐桥](../src/desktop/components/RecommendationSyncBridge.tsx#L90)在发增量前又为所有成员[建键和签名](../src/desktop/components/RecommendationSyncBridge.tsx#L165)。 | 由曲库提交直接产生成员变化。首次、清空、失配时全量校准。优先去掉二次全表差分；只有确认本地写入仍占主耗时才迁移存储。记录每次操作访问成员数、序列化字节和写失败恢复。 |
| T27 · P2 · SQL 复现 | [更新成员](../src-tauri/src/recommendation/service/library.rs#L249)按旧值扣减、新值增加；[裁剪](../src-tauri/src/recommendation/profile.rs#L193)永久删除第 500 名之后的累计量。用[真实权重](../src-tauri/src/recommendation/service/mod.rs#L61)写 500 个 `1.5` 与一个 `0.6` 词条后裁剪，反向扣除全部再裁剪，仍剩一条 `-0.6`。另有[逐曲查询成员](../src-tauri/src/recommendation/service/library.rs#L352)。 | 存完整的成员贡献，读取时选前列，事务内从当前成员重建一次。对受影响键分块查询。可能增加磁盘占用，需同时量数据库大小、SQL 次数、锁等待。事件画像另有衰减，不按同一算法改。 |
| T28 · P2 · 源码 | [本地候选](../src-tauri/src/recommendation/service/candidates.rs#L46)只看[平台曲目键](../src-tauri/src/recommendation/rank.rs#L29)，算完惩罚分才[剔除](../src-tauri/src/recommendation/rank.rs#L99)。[其他路径](../src-tauri/src/recommendation/exclusions.rs#L50)还按跨平台身份排除。用户点不感兴趣后，同歌异源可重新出现。 | 先统一过期规则和录音等价口径，再于打分前过滤。测被排除项的打分次数。区分翻唱、现场版与同一录音，不能单凭歌名合并。 |
| T29 · P2 · 源码 | [保存或清空](../src/core/services/recommendation.ts#L165)发通知，[同步桥](../src/desktop/components/RecommendationSyncBridge.tsx#L41)重取配置并清空差分基线。[设置页](../src/desktop/features/library/settings/useSettingsViewModel.ts#L250)忽略清空返回统计，重取配置，[替换整个草稿](../src/desktop/features/library/settings/useSettingsViewModel.ts#L79)。 | 已保存状态只发布一次，维护只更新统计。修改模型参数但开关不变时不重发全库。清空后必须重新同步。计 `get_llm_config`、全量 IPC 次数和字节。 |
| T30 · P2 · 源码 | [扫描](../src-tauri/src/app/downloads/commands.rs#L43)在锁内按条验证并排序；[拼接路径](../src-tauri/src/app/downloads/path.rs#L305)和[文件复核](../src-tauri/src/app/downloads/path.rs#L370)重复规范化根。设置页[统计](../src/desktop/features/library/settings/useStorageOverview.ts#L34)也接收整批条目。 | 一次扫描复用已验证根，逐文件仍查归属。按版本发布列表和摘要；根可变时重新验证。量目录访问次数、锁等待和设置页 IPC 字节。不靠取消路径检查换性能。 |
| T31 · P2 · 源码，峰值待测 | [Mac WebKit](../src/core/services/playbackMedia.ts#L19)先读完整 Blob，真 FLAC 再由[内存输出](../src/core/services/flacContainer.ts#L10)转成可定位容器，另有[分析用元素](../src/core/player/useAudioLifecycle.ts#L139)。 | 先保证切歌立即释放和相同请求只准备一次。实测进程组峰值、首个可听样本、真实定位误差后再决定是否改为分段或临时文件。不能据 Blob 数量推断驻留内存倍数，不能据两个元素推断双倍公网流量。 |
| T32 · P2 · 源码 | [首次同步](../src-tauri/src/recommendation/service/library.rs#L26)失败只记录内部错误；提交成功后又在预热前标记首次同步完成。预热失败后相同快照重试可不再启动任务。[前端](../src/desktop/components/RecommendationSyncBridge.tsx#L129)重试次数有限。 | 分开记录曲库已提交与推荐已就绪，发布可见的失败状态，重试只补未完成步骤。计相同快照的事务、预热次数和等待时间。 |

## 四、死代码、过度校验与历史补丁

从 [main.tsx](../src/main.tsx#L1) 和 [desktopLyricMain.tsx](../src/desktopLyricMain.tsx#L1) 追踪静态导入、再导出、字面量动态导入及类型引用，`src/`、`app/` 排除测试和声明后的 247 个 TS/TSX 文件均可达。这个保守结果**不证明每个导出都在运行**。反向搜索后检查了同文件调用、Worker 脚本、测试、原生注册与权限。没有证据支持按目录大删或承诺固定减行比例。

### 可直接精简的生产路径

| 编号 · 等级 | 证据和具体动作 | 不能误删的部分 |
| --- | --- | --- |
| T33 · P3 | [DesktopApp.tsx:111](../src/desktop/DesktopApp.tsx#L111) 已包含 Ctrl 加大小写 R，后面的 Ctrl 加 Shift 加 R 两个条件不会独立命中。删除后两个条件。同文件 [viewPaths](../src/desktop/DesktopApp.tsx#L21) 和反向映射也可由一张表派生。 | 保持 `F5`、开发者工具快捷键、路径前缀优先级及前进后退。路由变化需单独回归。 |
| T34 · P3 | [DesktopSearch.tsx:29](../src/desktop/features/search/DesktopSearch.tsx#L29) 唯一生产调用恒传 `true`。[api.ts:34](../src/core/services/api.ts#L34) 和 [registry.ts:386](../src/core/services/sources/registry.ts#L386) 仍传递旧开关；[类型](../src/core/services/sources/types.ts#L72)只有两档。聚合直接使用可用平台，删除调用端开关及恒真过滤。 | 熔断、单平台、配额提示均有实际语义。`searchTier` 仍参与[注册表标识](../src/core/services/sources/registryBudget.ts#L40)，核对其余用途后再删字段。 |
| T35 · P3 | 测试以外没有 `getLocalServerToken`、`getSongUrl`、`resolveDirectUrl`、`importData` 消费者。分别见 [config.ts:61](../src/core/services/config.ts#L61)、[resolver.ts:343](../src/core/services/resolver.ts#L343)、[registry.ts:252](../src/core/services/sources/registry.ts#L252)、[useLibraryStore.ts:173](../src/core/contexts/useLibraryStore.ts#L173)。同一变更中将测试迁至请求头、真实解析结果和预览后提交，再删包装。 | [getSongPlaybackUrl](../src/desktop/hooks/useSongDownload.tsx#L189) 和 [parseSongFull](../src/core/player/useSongResolver.ts#L59) 各有真实调用。不能用删测试提高精简幅度。 |
| T36 · P3 | [get_default_download_dir](../src-tauri/src/app/downloads/commands.rs#L265) 无生产调用；[getRecommendationJob](../src/core/services/recommendation.ts#L98) 和 [dismissRecommendation](../src/core/services/recommendation.ts#L124) 只剩包装。实际走[最新任务](../src/core/services/recommendationRuntime.ts#L60)与[反馈](../src/desktop/features/home/DesktopHome.tsx#L214)，[浏览器测试](../e2e/recommendation-runtime.e2e.ts#L111)要求旧 dismiss 调用为零。 | 最后核对分发包、测试宿主与外部调用后，同步删命令、TS 契约、[注册](../src-tauri/src/app/bootstrap.rs#L420)、[清单](../src-tauri/build.rs#L12)及[权限](../src-tauri/capabilities/main.json#L26)。保留默认目录计算、重置命令与仍被测试使用的内部查询。 |
| T37 · P3 | [resolver.ts:159](../src/core/services/resolver.ts#L159) 每次尝试 [resolveFull](../src/core/services/sources/registry.ts#L283)，但[内置清单](../src/core/services/sources/builtin.ts#L12)和[脚本构造](../src/core/services/sources/lxProvider.ts#L305)没有提供此方法。生产代码只有能力声明、判断与调用，测试替身才实现。 | 先核实插件支持范围，再删这一能力和无效遍历。`parseSongFull` 是真实的整曲编排入口，名称相近但不是废弃能力。保留脚本沙箱与试听鉴别。 |

### 需要重新设计的校验、兜底与共享状态

| 编号 · 等级 | 证据及影响 | 建议 |
| --- | --- | --- |
| T38 · P2 · 复现 | [kuwo.ts:97](../src/core/services/kuwo.ts#L97) 全局把单引号替换成双引号。合法 JSON 歌名 `Don't Stop` 变成不可解析文本；[第 109 行](../src/core/services/kuwo.ts#L109)还给无 ID 记录造随机 ID，使[可播放身份判断](../src/core/services/resolverMatch.ts#L93)失真。 | 先解析标准 JSON，再处理已知旧格式。缺 ID 与真实平台 ID 分型，空行过滤，有元数据的候选仅参与匹配，不发假 ID 请求。 |
| T39 · P3 · 源码 | [config.ts:41](../src/core/services/config.ts#L41) 为一个端口与令牌维护多个变量、可变代理数组。[代理 fetch](../src/core/services/proxy.ts#L133)路径同时带查询令牌和请求头，[server.rs:254](../src-tauri/src/server.rs#L254)两路均解析。[代理配置](../src/core/services/proxy.ts#L40)用 URL 子串判断历史禁用域名，路径也会误命中。 | 用一个已解析的本地端点派生 URL。普通 fetch 只用头，媒体标签只用查询参数。头已通过时不再解析查询。旧禁用域名按主机边界处理。保留 Host、令牌、重定向与目标校验。 |
| T40 · P3 · 源码 | [代理策略](../src-tauri/src/api/proxy.rs#L72)、[汇总表](../src-tauri/src/api/proxy.rs#L107)与[前端诊断](../src/core/services/serverAllowlist.ts#L16)分别维护。[启动](../src/desktop/DesktopApp.tsx#L63)每次都发仅告警的本地请求；[前端匹配](../src/core/services/serverAllowlist.ts#L37)把精确项也按后缀对待。 | 一份带匹配方式和用途的原生策略，构建期核对实际请求样例，诊断按需启用。正常启动少一次回环请求，公网收益为零。 |
| T41 · P2 · 源码 | [下载解析](../src/core/services/resolver.ts#L322)与[整曲解析](../src/core/services/resolver.ts#L358)重复账号、旧音源与替代源选择。[准备前](../src/core/player/songPlaybackController.ts#L202)和[绑定时](../src/core/player/songPlaybackController.ts#L127)又规范化一次媒体 URL。 | 共享候选决策，下载拿原址与实际音质，播放才做一次媒体转换。保留旧 `embeat`、已登录和匿名路径的区别，以及跨 `await` 的取消检查。 |
| T42 · P3 · 源码 | [聚合订阅](../src/core/contexts/libraryContextValue.ts#L36)同时订阅数据、动作和代理。控制条、全屏与搜索都只需其中一部分。[控制条](../src/desktop/components/DesktopTransport.tsx#L71)与[全屏操作](../src/desktop/components/fullplayer/FullPlayerActions.tsx#L61)各写相似推荐、反馈，收藏与撤销也多次重复。 | 用已有切片，先剥离无关代理订阅。共享相似推荐与收藏命令，界面保留各自交互。不要新增万能 Provider。通过组件提交次数和一次点击只写一次反馈验证。 |
| T43 · P3 · 源码 | [DesktopShell.tsx:191](../src/desktop/components/DesktopShell.tsx#L191)同时写 React 搜索请求与 `localStorage`，[DesktopSearch.tsx:40](../src/desktop/features/search/DesktopSearch.tsx#L40)再读、再删。没有其他生产写入者。 | 明确是否支持刷新续搜。若只需同窗口导航，保留一次性内存请求与 nonce，取消同步存储。若支持恢复，定义消费时点，不能留下陈旧关键词。 |
| T46 · P2 · 源码 | [账号导入模型](../src-tauri/src/app/platform_accounts/model.rs#L118)、[前端映射](../src/core/services/platformAccounts.ts#L34)和[网易链接导入](../src/core/services/playlistImport.ts#L43)没有传递可用的歌曲时长。缺少目标时长时，[媒体校验](../src/core/services/sources/playbackVerification.ts#L80)会拒绝不超过 90 秒的音频，真实短曲也受影响。 | 在可信平台提供全曲时长时保留它，统一换算为秒，并复用已支持该字段的持久化。区分 62 秒完整短曲与 240 秒歌曲的 62 秒试听。不要放宽未知时长时的试听保护。 |

### 证据质量和不建议删的逻辑

- **T44 · P2 · 性能用例没有持续推进。** [profile-desktop-lyrics.mjs:47](../scripts/profile-desktop-lyrics.mjs#L47)在不同歌词行重复写 0、3、6 秒的词时间，只发一次 120 秒心跳，等待 1 秒才采样。[桌面时钟](../app/desktop-lyric/_core/useDesktopLyricBridge.ts#L160)最多外推 1 秒。先验证采样区间确实发生逐字和跨行，再用它比较资源开销。
- **T45 · P3 · 绿色检查有边界。** [历史检查](../scripts/check-bug-properties.mjs#L7)固定老提交，只检查清单及文件存在。[架构检查](../scripts/check-architecture.mjs#L36)有文件行数和分层规则，[IPC 检查](../scripts/check-ipc-contract.mjs#L1)证明契约一致，不证明每条命令有调用者。保留历史快照，另查新增缺陷与实际入口，不把拆文件算作净精简。
- [start_server](../src-tauri/src/server.rs#L404) 生产启动不用，但属于公开模块且[HTTP 测试](../src-tauri/src/__tests__/server_http.rs#L25)实际使用。不能按应用内零调用直接删。`registerBuiltinProviders`、`disposeMusicSources`、缓存复位函数属于测试装配或生命周期候选，先核对再收窄可见性。
- 路径归属、下载大小、脚本沙箱、Cookie 域、媒体试听、账号会话、原生权限、签名与系统凭据均在不同边界。前端已做过类似判断，不足以删掉 Rust 侧检查。旧迁移 SQL 不改写。不要删除真实媒体时钟、Mac 频谱副本、FLAC 索引或跨录音匹配来换行数。

## 五、检查记录和外推边界

| 检查 | 本轮结果 | 不能据此得出的结论 |
| --- | --- | --- |
| `python3 scripts/source-census.py` | 按 `git archive HEAD` 分类，生产源文件 370 个，56,031 物理行，独立测试文件 263 个。生产口径含 CSS、SQL、空行、注释及内联 Rust 测试。 | 不等于有效代码行数，也不等于人工逐行审读数量。 |
| `npm run architecture:check`、`npm run typecheck`、`npm run lint` | 均通过。IPC 检查 50 条命令、15 个结构，歌词窗口 3 条授权。 | 不代表无闲置接口、无竞争、无重复请求。 |
| `npm run history:check` | 老基准 `e40cb5b` 的 181 条记录完整，25 条仍标为未转换。 | 不表示当前 181 个缺陷都已覆盖。 |
| `npm test -- --run --no-cache --maxWorkers=3 --reporter=dot` | 173 个测试文件，1,398 个测试通过。运行中有错误分支日志及 React `act` 警告。 | `happy-dom` 不是真实 WebView 或原生音频。 |
| `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --test app_tests --quiet -- --test-threads=3` | 448 通过，0 失败，4 个写系统凭据的测试按默认设置跳过。 | 没有验证真实钥匙串、跨系统文件行为或真实更新。 |
| 隔离探针 `inspect.mjs`，仓库外 | 固定提交并检查源文件无差异。抽取原函数，注入模拟请求、Hook、计时器和 IPC。SQLite 用项目 001、006 建表及源码中的清空、查询、累计和裁剪 SQL。对应 T03、T04、T05、T08、T09、T19、T20、T21、T27、T38。 | 请求计数不是网络抓包。词条反例不是完整推荐流水线。更新和播放探针不是挂载真实 React 的端到端测试。 |

本轮覆盖前端入口与状态、服务、脚本桥、原生代理、账号、下载、推荐、桌面歌词及相关测试和构建检查。按生产调用追踪重点路径，未逐行核查所有测试、样式、第三方源码及每个平台分支。未实际清理下载、覆盖曲库、操作本人账号、安装更新或调用真实模型。未跑完整浏览器端到端、原生听感、发布构建和性能对照。没有实测加速、内存降幅或远端服务器节约比例。
