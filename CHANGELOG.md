# 变更记录

## v5.3.66 — 全量安全加固 + 内存、唤醒与设置并发治理（2026-12-27）

### 根因

- **SSRF / 内网穿透**：后台 `fetchPage()`（`ldp:fetch`）直接把任意 URL 交给 `fetch`，既不校验目标地址，也使用 `credentials: 'include'` + `redirect: 'follow'`；一个公网地址一旦 302 到内网，后台就会带着 Cookie 把内网响应体读回内容脚本。内容脚本的 `isSafeRemoteUrl()` 与后台的 `isPublicHttpUrl()` 只拦了点分十进制 IPv4，`http://0x7f000001/`、`http://2130706433/`、`[::1]`、`[::ffff:127.0.0.1]`、`[fd00::1]`、`*.local` / `*.internal` 等写法全部放行。
- **Content-Type 嗅探单向锁**：`backgroundSniffingRequested` 一旦置真就永不释放；标签页导航、SPA 跳转或 service worker 重启后，内容脚本认为后台仍在监听，后台却已经 `disableHeaderSniffing(tabId)`，后续页面的媒体嗅探永久失灵。
- **设置并发丢写**：内容脚本 `updateSetting()`、popup `directMergeSetting()`、选项页 `saveSettingsField()` 三处各自「读整个 SETTINGS_KEY → 改一个字段 → 写回整个对象」。页面里连续拨动几个开关时，异步读写交叉，后写的会覆盖先写的。
- **死设置 / 死开关**：`gridMenu` 选项在布局重构后已无任何消费方；`cloudSync` 依赖 `chrome.storage.sync`，但 manifest 没有申请 `sync` 权限，开关永远无效。
- **MAIN-world 钩子在 iframe 空转**：`site_hook.js` / `media_hook.js` / `douyin_hook.js` 以 `world: "MAIN"` 注入全部 frame，但握手 token 只发给顶层 frame，iframe 里的钩子包装了 `fetch`/`XMLHttpRequest` 却永远收不到配置。
- **双语与易用性缺口**：右键菜单与工具栏图标 title 硬编码中文，英文界面下仍是中文；popup 的「下载任务」按钮 title 没有走 i18n；popup 里手输/粘贴的站点规则未规范化（带协议、端口、`*.` 前缀时与内容脚本匹配不上）；popup 打开期间无条件 `setInterval` 每 1.5s 轮询下载徽标，后台标签页也在空转唤醒 service worker。
- **内存与唤醒开销**：每个顶层 frame 在 `document_start` 全量 `storage.local.get(null)`（含总结历史分片与 API Key）；`mediaBytesCache` 单条可达 80MB base64 且无条数上限；`completedDownloadResults` 保留 Blob 2 小时；`siteDescriptorCache` / `hlsVariantCache` 无上限；`pruneDownloadMarkers()` 每次 worker 唤醒都 `storage.session.get(null)`；popup 打开即无条件 `executeScript` 注入 1.1MB 的 `content.js`；鼠标移动热路径先做 `getComputedStyle` + 17 个选择器 `closest` 再算几何，绝大多数时候白算。

### 修复

- **链接抓取与地址校验（`extension/background.js`、`src/extension.content.js`）**
  - `fetchPage(url, timeoutMs, options)` 入口先 `isPublicHttpUrl(target)`；改为 `redirect: 'manual'` + 最多 5 跳逐跳解析 `Location` 并重新校验，`opaqueredirect` 时回退一次 `redirect: 'follow'` 并在读取 body 前复检最终 URL。默认 `credentials: 'omit'`；仅当发送方页面与目标同属同一媒体平台（`bilibili.com` / `bilivideo.com` / `hdslb.com` / `youtube.com` / `youtu.be` / `googlevideo.com`，用于依赖页面 Cookie 的字幕接口）才按跳使用 `include`，跳出媒体域立刻降级。
  - `isPublicHttpUrl()` 与 `isSafeRemoteUrl()` 对齐：拦截 `localhost` / `*.localhost` / `*.local` / `*.internal` / `*.home.arpa` / `metadata.google.internal`、IPv6 字面量（`::`、`::1`、`fc/fd` 唯一本地、`fe80::/10` 链路本地、`ff00::/8` 组播、`::ffff:` 映射私有地址）、IPv4 全部特殊段（`0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.0/24`、`192.168/16`、`198.18/19`、`>=224`）以及 `0x` 十六进制与十进制整数写法。
- **嗅探锁可释放（`extension/background.js`、`src/extension.content.js`）**
  - 后台 `disableHeaderSniffing(tabId)` 返回是否真的释放过监听；`tabs.onUpdated` 的 `loading` / `changeInfo.url` 分支在释放后向 frame 0 发送 `ldp:release-sniffing`。
  - 内容脚本新增 `backgroundSniffingRequestedAt` + `BACKGROUND_SNIFFING_REFRESH_MS = 30000` 的带过期单飞锁、`resetBackgroundSniffing()` 与 `backgroundSniffingArmed()`；收到释放通知后重置并重新 `armBackgroundSniffingForMedia()`。
- **设置写入串行化（`extension/background.js`、`src/extension.content.js`、`extension/popup.js`、`extension/options.js`）**
  - 后台新增 `patchSettings(patch)` 串行队列与 `ldp:patch-settings` 消息；内容脚本 `persistSettingsPatch()` 优先走后台，popup `directMergeSetting()` 与选项页 `saveSettingsField()` 同样先走后台，失败时各自保留原有读改写兜底。
  - `manifest.json` 增加 `sync` 权限，`cloudSync` 可用。
- **清理死设置与钩子守卫**
  - 删除 `DEFAULTS.gridMenu` 与设置面板中的「排列版式菜单」开关（共享设置项 105 → 104，`test/settings_layout.test.js` 同步并断言它不会回归）。
  - `site_hook.js`、`media_hook.js`、`douyin_hook.js` 在 `'use strict'` 后加 `if (window.self !== window.top) return;`，iframe 不再包装 fetch/XHR。
- **双语与易用性（`extension/background.js`、`extension/popup.*`、`extension/i18n.js`、`extension/options.js`）**
  - 后台新增轻量 `isEnglishSettings()`，右键菜单标题与 `chrome.action.setTitle` 按语言切换；菜单重建用 `chrome.storage.session` 中的 `ldp:contextMenuSig` 去重，签名不变不再 `removeAll()` 重建，`contextMenu` / `language` 变化时强制重建。
  - `popup.html` 的下载任务按钮补 `data-i18n-title`，`i18n.js` 新增 `popup.action.downloadsTitle`（中/英）。
  - popup 新增 `normalizeSiteRule()` / `siteRuleMatches()`，与内容脚本规则解析保持一致（去协议、去 userinfo/path、去端口、去 `*.`、去尾点、小写）。
  - popup 下载徽标轮询改为可见性感知的 `startBadgePolling()` / `stopBadgePolling()`（2s，`visibilitychange` / `pagehide` 停止）。
- **内存、唤醒与热路径（`src/extension.content.js`、`extension/background.js`、`extension/offscreen.js`、`extension/options.js`）**
  - 内容脚本初始化由 `storage.local.get(null)` 改为白名单键 + 二段读取总结历史分片。
  - `mediaBytesCache` 不缓存超过 8MB 的结果且最多 2 条；`completedDownloadResults` TTL 2h → 20min 且最多 4 条（逐出最旧）；`siteDescriptorCache` 与 `hlsVariantCache` 上限 24 条。
  - `pruneDownloadMarkers()` 增加 `ldp:markersPrunedAt` 12 小时节流门。
  - `ensureContentInjected(tabId)` 先发 `ldp:ping`，内容脚本已在时不再 `executeScript` 注入；`tabs.onRemoved` 清理 `contentInjectionTabs`。
  - `videoAtCorner` 先用 `videoAIRect()` / `videoAIInCorner()` 做几何判断，再调用昂贵的 `isVideoSummaryEligible()`（`getComputedStyle` + 17 选择器 `closest`）。
  - 选项页 `clearData()` 在清空 `storage.local` 后同时 `storage.session.clear()`。

### 验证

- 新增 `test/url_guard.test.js`（6 条）：从后台与内容脚本源码抽取真实函数求值，覆盖 29 个内网/回环/链路本地/特殊写法地址的拦截与 5 个正常地址放行、凭据按媒体平台放行的 7 种组合、逐跳重定向复检、`ldp:patch-settings` 三个调用方、`ldp:release-sniffing` 与 30s 过期锁。
- `test/settings_layout.test.js`：共享设置项数量 105 → 104，并断言 `gridMenu` 不再出现。
- `python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`npm run verify` 全量 **653/653** 通过。

- 版本号升至 `5.3.66`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.66.zip`。

## v5.3.65 — 修复抖音精选视频总结“两分多钟才出结果”与总结对不上号（2026-12-27）

### 根因

- **对不上号（绑到邻居/下一条视频）**
  - `currentDouyinAwemeId()` 原先让 DOM / React 属性（`awemeIdFromVideo(anchorVideo)`，会向上翻 6–9 层祖先与 React props）优先于地址栏的 `?modal_id=`；`/jingxuan` 的 feed 容器 props 里带着预加载的其它视频，导致 `state.boundAwemeId` 一开始就绑错人。
  - `douyin_hook.js` 的 `lpsAwemeId()` 同样先扫 DOM/React，之后才看 `modal_id`，匿名 id / 详情请求可能返回另一个视频。
  - `site_hook.js` 的 `readDouyin()` 只在 `pageId` 非空时才丢弃与 `awemeId` 不一致的页面数据，`pageId` 为空时会把页面里别的视频详情当成当前视频描述。
  - `requestDescriptorTranscript()` 在抖音页面仍接受 `site: 'sniffed'` 的页面级嗅探回退（其中含预加载邻居、广告、特效音），以及 id 或时长与已绑定视频不一致的描述符。
  - `douyin_hook.js` 的 `fallbackMseOwner()` 在多个音频 owner 时会挑“最近 30 秒活跃”的那个，MSE 回退因此可能解出邻居视频的音轨。
  - 详情请求成功后 `startMediaSummary` 会把 `state.mseChunksPromise = null` 丢掉最初拍下的快照，MSE 分支再次向“当前实时播放器”要 blob；feed 自动切到下一条后，重试拿到的就是下一条视频的音轨。
- **两分多钟才出结果（串行超时叠加）**
  - 详情链路串行等待：页内详情 9s → 后台解析 16s；后台 `resolveDouyinShare` 依次 `resolveDouyinApi`(9s) → `resolveDouyinItemInfo`(9s) → 抓分享短链页 → 抓 iesdouyin 分享页 → 已有抖音标签页最多 3 个×2 attempts → 新建隐藏标签页等待 22s 再 3 attempts，叠加可超过一分钟。
  - 详情失败后的兜底更慢：MSE 10s 重试 + 抖音直链视频 `requestRemoteTranscript` 90s + 描述符 `requestDescriptorTranscript(..., 2, { timeoutMs: 90000 })` 最坏 2×90s + 后台克隆。
  - 详情返回纯音频候选时 `requestRemoteTranscript` 没有单独传超时，沿用默认 180s。

### 修复

- **视频 id 绑定（`src/extension.content.js`、`extension/douyin_hook.js`、`extension/site_hook.js`）**
  - `currentDouyinAwemeId()` 先取 `?modal_id=` / `?aweme_id=`（`douyinModalClipId()`），再取 `awemeIdFromVideo(anchorVideo)` 等 DOM 推断。
  - `douyin_hook.js` 的 `lpsAwemeId()` 在显式 `preferred` 之后立即优先读取 `modal_id` / `aweme_id`，之后才走 DOM/React/`lastApiAwemeId`。
  - `site_hook.js` 的 `readDouyin()` 只要页面数据 `detail.aweme_id` 与请求的 `awemeId` 不一致就丢弃（含 `aweme_id` 为空的情况）；描述符缺少 `videoId` 时回填请求的 `awemeId`。
  - `requestDescriptorTranscript()` 增加抖音守卫：仅接受 `site === 'douyin'`，`videoId` 与绑定的 `awemeId` 一致，`duration` 与预期时长相差不超过 3 秒，否则直接返回 `null`；不再转写 `sniffed` 回退。
  - `fallbackMseOwner()` 改为仅当音频 SourceBuffer owner 唯一时才回退，多 owner 返回 `0`（返回空分片）而不是借邻居音轨。
  - 保留 `state.douyinAnchorBlob` 与 `state.mseChunksPromise`：详情成功后不再丢弃 MSE 快照；MSE 重试只允许使用与快照相同的 `blob:` 地址，实时播放器已切到下一条时不重试。
  - `mediaDuration` 改用 `finiteDuration(...)`，避免候选/播放器时长为 `NaN` 时跳过 `douyinDetailBoundId` 的时长校验。
- **耗时收敛（`src/extension.content.js`、`extension/background.js`）**
  - 页内详情 `requestDouyinDetail` 超时 9s → 6s；后台兜底 `requestDouyinBackgroundDetail` 16s → 8s，并携带 `fast: true`。
  - `requestDouyinResolve(url, options)` 支持快速模式（9s 上限）；`ldp:resolveDouyin` 透传 `fast`。
  - `resolveDouyinShare(input, options)`：`resolveDouyinApi` 与 `resolveDouyinItemInfo` 并行（快速模式各 4s，普通 9s）；已有 `/video/<id>` 时不再重复抓短链页；快速模式跳过分享页 HTML；`resolveDouyinViaTab` 快速模式只查 1 个已有标签页、1 次尝试，并且不新建隐藏标签页（避免 22s 等待）。
  - 详情返回的纯音频候选转写加 90s 上限；抖音直链视频立即转写 90s → 65s；抖音描述符兜底 `2 个源 × 90s` → `1 个源 × 45s`。

### 验证

- `test/douyin_jingxuan_summary.test.js`：`verifiedDescriptor()` 增加 `videoId`/`duration`、`descriptorRun` 的 location 增加 `hostname`；原“未验证 sniffed 回退试 1 个源 60s”改为“抖音永不转写 sniffed 回退”；新增“另一个 id / 时长不符 / 非 douyin 站点的描述符被拒绝”“`currentDouyinAwemeId` 优先 `modal_id`”“抖音兜底链路超时上限”测试；MSE 重试断言补充快照保留与邻居 blob 守卫。
- `test/douyin_jingxuan_audio_recovery.test.js`：新增“多音频 owner 时未映射 blob URL 返回空分片”“`?modal_id=` 优先于 DOM 属性”。
- `test/markdown_bilibili.test.js`：同步 `lpsAwemeId` 中 `modal_id` 优先的源码断言。
- `python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`npm run verify` 全量 **647/647** 通过。
- 说明：抖音精选流需要登录态与真实播放环境，本轮修复以链路审查与沙箱/单元测试验证，未在真实账号下跑线上端到端。
- 版本号升至 `5.3.65`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.65.zip`。

## v5.3.64 — 修复抖音精选页面视频总结“没有拿到可用音轨”与总结章节过碎（2026-12-27）

### 根因

- **抖音精选（`/jingxuan`）拿不到当前视频 id**：推荐流地址栏没有 `aweme_id` / `modal_id`，服务端返回的 HTML 也不含 feed 数据；内容脚本 `currentId` 为空，`requestDouyinDetail` 只能匿名请求（或被绑定校验拒绝），详情超时/失败后又没有后台兜底。
- **MSE 音频分片重建失败**：`douyin_hook.js` 只在 `URL.createObjectURL` 被补丁后创建的 MediaSource 上记录 blob URL→owner 映射；在钩子注入前或由包装类创建的播放器，blob URL 查不到 owner 会直接返回空分片。`appendBuffer` 按同类 FIFO 逐出，还会把每个 SourceBuffer 的首个 fMP4 初始化分片（ftyp/moov）挤掉，剩余分片无法解码。`extractAudioFromMseChunks` 又只尝试第一个音频分组，分组是旧/静音音轨时直接失败；MSE blob 也无法被 `createBackgroundVideo` 重新加载，最终报“没有拿到可用音轨”。
- **详情已给直链视频却仍绕回 MSE**：详情接口只返回视频 MP4（无独立音轨）时，抖音分支仍继续走站点描述符与 MSE 路径，拖到超时。
- **总结章节过碎**：`SUMMARY_OVERVIEW_PROMPT` 与 `extension/background.js` 默认模板一边写“一般 3–8 段”，一边要求“每个独立段落和每个要点（列表项）开头都标 `[mm:ss]`”并覆盖全时长，诱导模型给每个要点/短句都加一个 `##` 标题；`structureSummaryCards` 对每个 H1/H2 都无条件生成一张 `summary-segment` 卡片。

### 修复

- **`extension/douyin_hook.js`**
  - 新增 `LPS_DOUYIN_ID_REQUEST` / `LPS_DOUYIN_ID_RESULT` 通道：内容脚本可请钩子对标记的播放器 `[data-lps-current-video]` 解析 aweme id。
  - `lpsAwemeId()` 增加 `idFromLinks()`：沿播放器向上查找卡片内唯一的 `/video/<id>`（或 `/note/<id>`）链接；标记播放器解析失败时仍会继续扫描页面其它 `<video>`。
  - 新增 `isMediaSourceLike()`（识别 MediaSource 子类/包装类）与 `fallbackMseOwner()`（blob URL 无映射时回退到唯一或最近 30 秒内活跃的音频 SourceBuffer owner）。
  - `appendBuffer` 捕获 fMP4 init 分片并标记 `init: true`，逐出时先丢非 init 分片，保证首分片不被挤掉。
- **`src/extension.content.js`**
  - 新增 `requestDouyinAwemeId()`（1.6s 超时，校验 id + token，结束后清理标记）。
  - `startMediaSummary` 抖音分支进入时先做 MSE 快照，再取 `state.boundAwemeId || currentDouyinAwemeId || douyinModalClipId()`，为空时向钩子请求 id；页面详情失败且已有 id 时回退 `requestDouyinBackgroundDetail()`（`ldp:resolveDouyin`，16s 超时，过滤非安全/重复 URL、最多 12 条，后台秒级时长规范为毫秒并回传 `awemeId` 供绑定校验）。
  - 详情返回的音频/视频候选补上 `referer: 'https://www.douyin.com/'`；抖音详情给出直链视频但无独立音轨时，立即用 `requestRemoteTranscript`（90s、110MB）直连转写，不再绕回描述符 / MSE。
  - 重写 `extractAudioFromMseChunks()`：按 `id|mime` 分组，音频组优先并按字节数从大到小逐组解码；某组静音或解码失败会继续尝试下一组，每个 `AudioContext` 用完即关闭。
- **总结章节收敛**
  - `src/extension.content.js` 的 `SUMMARY_OVERVIEW_PROMPT` 与 `extension/background.js` 默认 `videoPrompt` / `timeRule` 同步收紧：章节要少而粗（短视频 2–3 段、普通视频 3–5 段、长视频最多 6 段），同一话题下的多个要点、步骤和例子必须合并到同一段，明确禁止把每个要点、列表项或每一两句单独设为 `##` 标题，禁止输出 `###` 子标题；移除“一般 3–8 段”。
  - `extension/ai-summary-format.js` 新增 `MAX_SUMMARY_CHAPTERS = 5`：章节卡超过 5 张时，每轮合并正文总字数最少的相邻两张章节卡，合并后标题与时间 chip 仍按阅读顺序保留在卡片内，重跑保持幂等，侧边目录/时间跳转不受影响。

### 验证

- 新增 `test/douyin_jingxuan_audio_recovery.test.js` 7 项：VM 沙箱执行真实 `douyin_hook.js`，覆盖卡片链接解析 id、标记属性优先、MSE init 分片保留、未映射 blob URL 的 owner 回退；并测试 `extractAudioFromMseChunks` 逐组尝试（失败组不阻塞）、后台详情秒→毫秒与 URL 过滤去重、`requestDouyinAwemeId` 的 token/id 校验与标记清理；其余两个既有断言随 `const detail` → `let detail` 同步更新（`test/douyin_jingxuan_summary.test.js`、`test/douyin_mse.test.js`）。
- `test/summary_overview_cards.test.js` 新增 1 项：9 个零碎章节经 `decorateSummaryTimestamps` 合并为“概览 + 5 张章节卡”，9 个标题与时间 chip 全部保留且重跑仍为 6 张卡；`test/summary_full_timeline_order.test.js` 增补“章节要少而粗 / 禁止逐条设 ## 标题 / 无 3–8 段”的提示词断言。
- `python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`npm run verify` 全量 **643/643** 通过。
- 说明：抖音精选流需要登录态与真实播放环境，本轮修复以代码链路审查与上述沙箱行为测试验证，未在真实账号下跑线上端到端。
- 版本号升至 `5.3.64`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.64.zip`。

## v5.3.63 — 修复 X/Twitter 钩子崩溃导致仍旧不能选画质、下载无声音（2026-12-27）

### 根因（`extension/site_hook.js`）

- **`readTwitter` / `readFacebook` 去重回调漏写参数**：v5.3.62 新写的 `candidates.filter(item => item && candidates.indexOf(item) === index)` 中 `index` 未声明为回调参数，运行时抛出 `ReferenceError: index is not defined`。X 页面的 MAIN-world 钩子 `extract()` 因此整体进入 catch 并回复 `{ok:false}`，`requestSiteDescriptor()` 的 `hasOptions` 为假，回退到通用嗅探 `buildFallbackDescriptor()`：下载面板只剩「HLS 视频流」（单个 URL，可能是音频清单或无声的视频 variant）与「检测到的视频文件」两张卡，所以既不能选清晰度，下载的视频也可能只有声音或没有声音。
- **X 候选 URL 噪声**：`readTwitter()` 会把 fMP4 初始化分片（`…/vid/avc1/0/0/<WxH>/x.mp4`、`…/aud/mp4a/0/0/<bitrate>/x.mp4`，后缀同样是 `.mp4`）、字幕清单（`/pl/s0/…m3u8`）以及同一状态页里推荐推文的 `amplify_video/<id>` 全部收进候选，既会生成点开无声的假「MP4 清晰度」卡片，也会让错误的 master 在清晰度展开里胜出，还会把真正的主清单挤出 8 个候选上限。

### 修复

- **去重回调补回 `index` 参数**（`readTwitter`、`readFacebook`）：`(item, index) => item && candidates.indexOf(item) === index`。
- **`readTwitter()` 按焦点推文作用域过滤**：从焦点推文 `article` 内 `<video>` 的 `poster` / `data-poster` / `data-src` / `currentSrc` / `src` 与 `og:image` 提取媒体 id（`amplify_video/<id>` 等），只保留 URL 含这些媒体 id 的候选，推荐/引用推文的视频不再混入；同时过滤 fMP4 init map、`.m4s` 分片和字幕播放列表。
- **HLS 候选排序**：主清单（`/pl/<hash>.m3u8`）最前、视频 variant（`/pl/avc1|hev1|hvc1|vp9|av01/`）次之、音频 rendition（`/pl/mp4a/…`、`aud/audio`、`.m4a/.aac`）最后，保证 `option.video.url` 指向可展开全部清晰度且带独立音轨的主清单。
- **`withTwitterSyndication()`（`src/extension.content.js`）合并页面 HLS**：当 syndication 结果已有 HLS 选项时，把页面钩子发现的主清单/音频清单并进同一选项（页面 master 置首、按 URL 去重），不再追加第二张同名「HLS 视频流（最高画质）」卡片；仅当 syndication 完全没有 HLS 时才保留 `x-page-N` 兜底。

### 验证

- **真实页面端到端（Edge + 本机代理 `127.0.0.1:7897`，公开 NASA 推文 `2119833829389041896`）**：修复前钩子回复 `{"ok":false,"error":"index is not defined"}`；修复后钩子回复 `ok:true`，`x-hls.video.url` 为 master 且 `urls` 为 master 第一、视频 variant 居中、音频最后、无 init map/字幕/其他推文；下载面板显示 **5 个画质**：`4K · 22246K`（默认）、`1080P · 6492K`、`720P · 1764K`、`360P · 644K`、`270P · 224K`。
- **真实主清单下载**（此前已对同一 NASA master 跑 `downloader.run`）：输出 `已合流` 的 MP4，含 `avc1.4d4015` 视频轨与 `mp4a.40.2` 音频轨（48 kHz 单声道），确认 X 的 fMP4 视频 variant + 独立音频 rendition 合流有声。
- **新增回归测试**：`test/twitter_hook.test.js` 4 项——在沙箱中执行真实 `readTwitter()`（不再抛 `index is not defined`、错误标签保留可用），断言 master 置首/音频置尾、过滤 init map/分片/字幕/其他推文、渐进式 MP4 保留、无候选时回落 `readGeneric`、静态断言去重回调必须声明 `index`；`test/twitter_syndication.test.js` 1 项——页面 HLS 合并进 syndication HLS 选项不产生重复卡片、syndication 无 HLS 时页面 HLS 仍以 `x-page-N` 兜底。
- 验证结果：`python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`npm run verify` 全量 **635/635** 通过。
- 版本号升至 `5.3.63`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.63.zip`。

## v5.3.62 — 修复 X/Twitter 等站点无法选择画质、视频只下到音频（2026-12-27）

### 下载弹窗 / HLS 清晰度展开（`src/extension.content.js`）

- **`expandHlsOptions()` 逐个探测全部候选 m3u8**：过去只探测 `option.video.url` 这一个地址，且只有它本身是主清单才展开；X/Twitter 页面捕获或返回的 m3u8 顺序不固定（常见纯音频 rendition 或单个清晰度排在前、主清单排在后），探测到 media 播放列表就直接放弃，弹窗只剩一个「HLS 视频流（最高画质）」卡片，表现为「不能选画质、只能下载最高画质」。现在并行探测该选项 `video.urls` 里的每个候选（最多 8 个），挑选可用清晰度最多的 master 展开；每张清晰度卡片的 `video.url/urls` 指向真正的主清单，`variantUrl` 指向对应清晰度，去重规则仍保留（直接 MP4 已有的分辨率不重复出卡）。
- **X 描述符把疑似音频 m3u8 排到最后**：`twitterDescriptorFromResult()` 与 `extension/site_hook.js` 的 `readTwitter()` 收集 HLS 候选时，把 `/aud/`、`audio`/`audio-only`、`mp4a`、`.m4a/.aac` 等路径的清单排到末尾，避免首个 URL 是纯音频清单。

### 下载引擎（`extension/engines/downloader.js`、`extension/engines/hlsplan.js`）

- **`hlsplan.plan()` 新增 `audioOnly` 判定**：媒体清单的所有分片 URL 均呈音频特征（`.aac/.m4a/.mp3/.ac3/.opus/...` 扩展名，或 `/aud/`、`/audio/`、`mp4a`、`opus` 等路径）时标记 `audioOnly: true`；主清单与普通视频清单恒为 `false`。
- **`hlsPlanRank()` 给纯音频清单最低优先级**：含音频 rendition 的 master（3）> master（2）> 视频 media（1）> 纯音频 media（0）> 无效（-1）；多候选选主时不会再把音频清单误当视频源；选中 rank 3 立即停止探测，减少请求。
- **缺少主清单时自动配对视频/音频清单**：多候选里只找到视频媒体清单与纯音频媒体清单时，下载视频清单后把纯音频清单作为音频轨下载并交给 `remux()` 合流为有声 MP4。过去两类 media 同分、按顺序取第一个，音频清单排在前时就会把音频段当视频保存，产物只有声音、没有画面。
- **纯音频清单不再冒充视频**：视频任务最终只解析到纯音频媒体清单时抛 `DownloadError('audio-only', '只找到音频播放列表，没有可下载的视频流')`，不再把音频字节命名为 `.mp4` 交付；纯音频任务（`label === '音频'` 或递归下载音频轨）通过 `allowAudioOnly` 放行。

### 测试

- 新增 6 项回归测试（`test/save_quality_flow.test.js` 2 项、`test/video_audio_delivery.test.js` 4 项）：多候选 m3u8 中主清单不在首位仍能展开清晰度、单个 1080P MP4 + HLS 主清单时补出 720P/480P 卡片、`hlsplan` 的 `audioOnly` 判定、纯音频清单不再被视频任务保存为视频、无主清单时视频+音频清单配对合流（产物含视频轨与 `mp4a.40.5` 音轨，note「已合流」）、X 描述符把音频 m3u8 排到末尾。
- 验证：`python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`node tools/run_tests.js` 全量 **630/630** 通过。本机无法访问 `x.com` / `cdn.syndication.twimg.com` / `video.twimg.com`（代理返回 502/000），X 的真实下载未能联网复验，回归以模拟 Amplify 形态（单 1080P MP4 + master/音频/清晰度 m3u8）的单元测试覆盖。
- 版本号升至 `5.3.62`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.62.zip`。

## v5.3.61 — 修复下载视频无声：HLS 独立音轨合流、音频轨不再静默丢弃（2026-12-27）

### 下载引擎（`extension/engines/downloader.js`）

- **HLS 主清单带独立音频 rendition 时合流为有声 MP4**：过去下载到 TS 视频段 + 独立音频流时，旧的 `remux()` 用 `mp4.merge()` 直接解析 TS 字节失败并返回 `null`，`run()` 随即以 `ext='ts'` 交付原始 TS 并静默丢弃音频。`remux()` 重写为统一出口：MP4 视频 + 独立音频轨 → `mp4.build(视频轨 + 音频轨)`；fragmented MP4 → 重建渐进式 MP4；渐进式 MP4 原样返回；MPEG-TS 先经 `Mp2t.demux()` 解出轨道，再与独立音频轨 `mp4.build()` 合流（`note` 为「已合流」）。
- **多候选 m3u8 选主清单**：新增 `hlsPlanRank()` / `readHlsPlan()`，`source.urls` 多于一个时逐个解析并按「含 AUDIO rendition 的 master > master > media」排序，选中信息最完整的播放列表；过去只取第一个 URL，常是单个清晰度或音频清单，导致视频无音轨。递归下载音频 rendition 时传 `pickPlaylist:false`，不重复排序。
- **`merge:false` 也下载音频源**：主分支由 `videoSource && audioSource && merge` 改为 `videoSource && audioSource`，不再忽略音频源；`merge:false` 时不合流，音频另存为 `base_audio.<ext>`。
- **无法合流的音频一律另存**：只要下载到音频轨而未被合流进视频（`merge:false`、容器不兼容、音频编码无法解析等），就保存 `base_audio.<ext>` 并在 `note` 写入「音频已另存为 …」。扩展名依次取任务声明、URL 扩展名、`sniffAudioExtension()` 魔数嗅探（ID3/FLAC/EBML/OggS/RIFF/ADTS/ftyp），MIME 由 `audioMimeOf()` 给出；不再出现「音频被丢掉但任务成功」。
- **音频流下载失败不再交付无声视频**：`downloadHls()` 捕获音频 rendition 失败原因写入 `audioFailed`；`run()` 收尾时若存在 `audioFailed` 且最终视频不含音频、也没有独立音频文件，抛出 `DownloadError('audio', '音频流下载失败，未保存无声视频：…')`。
- **`remux()` 返回语义收紧**：`audioIncluded` 精确表示「产物真的有声音」（视频流自带音轨或独立音频已合流）；只有 `audioIncluded === true` 时才清空待保存的音频字节，避免把「未合流」误判成「已包含」。
- 新增辅助 `sniffAudioExtension()`、`audioMimeOf()`；`remuxTs()` 保留导出但 `run()` 的 TS 路径统一走 `remux()`。

### 站点描述符

- **B 站（`extension/site_hook.js`）**：视频选项合流用的音频改为优先标准 AAC 轨（`bili-audio-*`），杜比（`bili-dolby-audio`，ec-3）与 Hi-Res FLAC（`bili-flac-audio`）只保留为独立音频选项；过去 `audioOptions[0]` 可能是被 `unshift` 到最前的杜比/FLAC，合进视频后部分桌面播放器不识别该音轨而表现为无声。同时修正 `dash.dolby` / `dash.flac` 只接受数组形数据（`Array.isArray`）的死分支：线上 playurl 返回 `{ type, audio }` / `{ display, audio }` 对象，高级音轨选项此前实际从未出现，现在两种形态都能正确列出。
- **X / Twitter（`extension/site_hook.js`、`src/extension.content.js`）**：`readTwitter` 与 `twitterDescriptorFromResult()` 把捕获到的全部 m3u8 放进 `video.urls`，由引擎按上述排名选主清单，不再只传第一个 m3u8。
- **通用页面（`extension/site_hook.js` 的 `readGeneric`）**：捕获到的多个 `.m3u8` 过去被展开成多个同名的「HLS 视频流」选项且每个只带单个 URL，用户选到无音轨的清晰度/音频清单就会得到无声视频；现在合并为一个选项并把全部 m3u8 放入 `urls`，交给引擎按排名选主清单。

### 测试

- 新增 `test/video_audio_delivery.test.js`（9 项）：HLS 主清单音频 rendition 合流后 MP4 含 `mp4a.40.5` 音轨、`merge:false` 双源另存 `_audio.m4a`、不可合流音频按魔数嗅探另存 `_audio.mp3`、多 m3u8 时选中非首位的主清单、音频 rendition 下载失败抛 `DownloadError('audio')`、B 站描述符合流标准 AAC 且正确列出杜比/FLAC、Twitter 描述符传递全部 m3u8、通用页面合并 HLS 候选、`hlsPlanRank` 排名与关键文案断言。
- 验证：`python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`node tools/run_tests.js` 全量 **624/624** 通过；真实 B 站 DASH 下载产物含 `mp4a.40.2` 音轨，HLS 探针（主清单 + 独立音频 rendition）产物含视频 + `mp4a.40.5` 音频轨（48000Hz/2ch）。`tools/e2e_download.js` 的直连 B 站下载阶段在本机会因 CDN 302 到 PCDN 域名而 403（扩展真实下载由后台 DNR 注入 Referer，e2e 的直接 `fetch` 无法携带 Referer，属测试环境限制）。
- 版本号升至 `5.3.61`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`），并打包 `dist/LinkDrag-v5.3.61.zip`。

## v5.3.60 — AI 音视频总结改为抖音网页版式：全片概览（≤200 字）+ 自动分段概括卡片（2026-12-23）

### 总结提示词

- **输出结构**：`SUMMARY_OVERVIEW_PROMPT`（字幕、ASR 流式与非流式兜底共用）与 `background.js` 默认 `videoPrompt` / `timeRule` 改为两段式：① 开头一段不超过 200 字的总体概括，说清视频大概讲了什么（不加标题、列表、时间戳）；② 按话题/章节变化自动划分成若干段（一般 3–8 段），每段一个 `## [mm:ss] 小标题`，标题下用 1–3 句简短概括这一段讲了什么，不再要求逐段保留全部细则清单。
- **时间标注约束不变**：句首时间戳、时间只能放在标题或段落最前面、必须照抄转写字幕行首 `[mm:ss]`、各段按时间顺序覆盖视频从开头到结尾的完整时长。

### 卡片式呈现

- `extension/ai-summary-format.js` 新增 `structureSummaryCards(out)`，在 `decorateSummaryTimestamps` 完成时间戳芯片处理后执行：第一个标题之前的正文包进 `.summary-overview` 概览卡（带「AI 总结 · 全片概览」标签），之后每个标题连同其下内容包进 `.summary-segment` 章节卡；只作用于 `.video-summary-answer` / `.media-summary-answer`，网页正文总结与纯段落答案保持原样；流式输出期间（`streaming` 类）不平铺改 DOM，完成后整篇重排一次；重复调用幂等。
- `extension/content.css` 新增概览卡（强调色渐变背景、徽标）与章节卡（左侧强调色竖条、标题与时间戳芯片同行、卡片内吸顶章节条贴齐圆角）样式，复用现有主题变量适配亮/暗色。
- 选项页 `mediaVideoPrompt` / `mediaAudioPrompt` 占位符同步改为「不超过 200 字总体概括 + 按内容自动分段并概括每段」。
- 时间戳芯片、点击跳转、吸顶目录与导出长图逻辑不变（长图仍基于原始 Markdown 输出）。
- 流式渲染器尾节点清理改为从当前父节点摘除，面板流式期间被重建后即使已分组进卡片也不会残留重复尾块。

### 测试

- 新增 `test/summary_overview_cards.test.js`（概览卡 + 章节卡分组、媒体容器复用与幂等、纯段落/文章答案不受影响、样式与提示词构建产物断言）；更新 `test/summary_full_timeline_order.test.js` 的提示词结构断言。
- 验证：`python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`node tools/run_tests.js` 全量 **615/615** 通过；版本号升至 `5.3.60`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）；打包 `dist/LinkDrag-v5.3.60.zip`。

## v5.3.59 — 全量审计修复（下载内存与重复任务、密钥同步、流式渲染、权限边界）与扩展页视觉统一（2026-12-23）

### 下载与内存

- **离屏 Blob 与内存峰值**：默认下载路径的 object URL 过去只在 2 小时 TTL 后清理且从不 `revokeObjectURL`，长时间使用会持续占用内存。现在 `releaseCompletedResult()` 统一 revoke 并删除记录，`<a download>` 路径在 60 秒后自动释放（`scheduleAnchorRelease`），`releaseDownloadResult` 复用同一出口；离屏结果表清空后自动停掉 5 分钟定时器。
- **大文件峰值**：`transcodeAudioToMp3` 改为逐 1152 采样块转 Int16，不再为整轨生成两份 `Int16Array`；离屏 SHA-256 只对 ≤64MB 的文件计算，避免 `arrayBuffer()` 让峰值翻倍；`downloader.js` 新增 `concatAndRelease` 并逐段释放分片引用，单分片不再复制，DASH/HLS 合流后及时丢弃原始流引用。
- **AudioContext 泄漏**：`transcribeRemote` 与 `transcodeAudioToMp3` 在 `finally` 中关闭 `AudioContext`，解码失败或超时也不再占用 Chromium 每文档约 6 个的上限。
- **重复下载**：后台 30 分钟超时重试同一 `jobId` 时，`offscreen.js` 会复用 `runningDownloadJobs` 中仍在运行的 Promise，不再启动第二次引擎下载；`finalizingDownloads` 改为 `finally` 释放，仍由 session 存活的 `ldp:dldone:<jobId>` 标记阻止重复保存。
- **前端队列看门狗**：`dispatchDownloadTask` 增加 10 秒启动超时与 10 分钟无进度超时，后台/服务工作线程无响应时释放队列槽位、把任务标为失败并保留「重试」，不再永久卡住下载队列。
- **Range 与 HLS 正确性**：分片下载中一旦服务端忽略 `Range` 返回 200 整文件，其余并发分片结果会被丢弃，不再拼出损坏文件；`hlsplan.js` 遇到 `EXT-X-MAP` 无可用 URI 时返回 `invalid-map`，并让每段保留当时生效的初始化段与 `EXT-X-DISCONTINUITY` 标记；下载器按段插入对应 init map（支持中途切换 map），不会重复下载 HLS 主清单里已带有的音频轨。

### 隐私、安全与权限边界

- **云同步密钥**：`cloudSyncSettings` 除既有 AI Key、Notion、Readwise、Webhook 外，再剔除 `ocrSiliconflowKey`、`ocrBaiduKey`、`ocrBaiduSecret`、`ocrCustomKey`；设置项文案同步改为「不含各类 API 密钥」。
- **Hook 回包不再被请求覆盖 token**：`douyin_hook.js`、`media_hook.js` 中普通请求的消息不再改写 `hookToken`（`HELLO` 广播公开，页面脚本可伪造），回包优先使用会话 token。
- **站点提取结果白名单重建**：`site_hook.js` 与 content 端对 `LPS_SITE_EXTRACT_RESULT` 的站点描述符、画质选项、字幕、封面、弹幕、分集与媒体 URL，按当前站点及已知 CDN 域名白名单重新清洗并限制数量/长度；`B 站/YouTube/抖音` 的 hook 回包 URL 也经过 `isSafeRemoteUrl` 校验，伪造字幕项会被过滤。
- **Markdown 转义**：单引号转义为 `&#39;`；`safeSrc` 不再允许 `data:image/svg+xml`（可携带脚本），仅保留 png/jpeg/gif/webp。

### 性能与生命周期

- **流式总结增量渲染**：`src/extension.content.js` 新增 `createStreamingMarkdownRenderer`，稳定 Markdown 块只渲染并追加一次，只重绘短尾块；时间戳装饰在流式阶段按 300ms 节流，完成时仍整篇重绘一次，长回答不再每 tick `innerHTML` 全量重建（O(n²) → 近似线性）。
- **存储写入节流与错误可见**：`writeStore` / `writeRaw` 走 `writeExtKey`，首写立即、250ms 内的连续写按 key 合并为一次 `chrome.storage.local.set`，`pagehide` / 页面隐藏时立刻冲刷；同时监听回调 `runtime.lastError` 与 Promise 拒绝，写入失败时提示「设置保存失败」而不是静默吞掉。
- **常驻监听器收敛**：OCR 的 document 级 `MutationObserver` 仅在 OCR 按钮可见时挂载、隐藏即 `disconnect`；内容脚本的 4 个 `scroll` 监听合并为 1 个捕获阶段监听（`addGlobalScroll`），2 个 `mousemove` 监听合并为 1 个（`addGlobalMouseMove`）；会话兜底定时器发现窗口组合未变化时跳过整对象写盘。
- **总结历史分片**：历史索引与每条回答分开存储（`_SUMMARY_HISTORY` 存 id 列表，回答存 `_SUMMARY_HISTORY_E_<id>`），旧数组格式首次读取自动迁移；删除记录同步清理分片；扩展存储未就绪时写入延后重试，避免空列表覆盖旧历史。
- **后台请求预筛**：`background.js` 的媒体请求识别由逐 URL 正则改为 `looksLikeMediaRequest`（扩展名 Set + 子串预筛），所有 `webRequest` 不再跑正则。
- **下载中心增量刷新**：任务行与合集组按 `jobId` / 合集键复用 DOM 节点，180ms 进度 tick 只就地更新文字与进度条宽度；合集展开/收起保留组内行状态。
- **弹窗下载徽标**：后台新增 `ldp:getDownloadStatus`（统计未取消的运行中任务），弹窗「下载任务」显示进行中数量。

### 界面与文案

- **共享样式表**：新增 `extension/tokens.css`（与页面内 UI 同源的色板、字体、圆角与阴影；暗色 `--muted` 提升到 `#b6c0d6`，不再低于 7:1 对比度）与 `extension/components.css`（`focus-visible`、`sr-only`、保持文字可读的 `button:disabled`）；`popup.css`、`options.css`、`sidepanel.css` 只保留各自页面样式，`options.css` / `sidepanel.css` 不再重复定义色板与禁用按钮；三个页面统一先加载这两个共享文件。
- **工具栏弹窗重做**：开关加上 `role="switch"`，主要操作改为带图标的操作卡片，其余操作收进列表；只保留一个「设置与诊断」入口（直接打开选项页，页面脚本未连接时也可用），移除重复的选项/页脚设置按钮与没有对应输入控件的「图片拖拽高清预览」假开关。
- **选项页**：字段偏离默认值时高亮并出现「恢复默认」按钮；搜索命中的字段标题用 `<mark>` 高亮且切换语言后仍保留；「清除全部扩展数据」增加二次确认；移除已废弃的 `pageTint` 说明行与默认值（旧存档由 `normalizeSettings()` 清理）；字段标签支持两行显示。
- **i18n**：`i18n.js` 新增 `MESSAGES` 键表与 `data-i18n` / `data-i18n-title` / `data-i18n-aria-label` 翻译，新界面不再依赖中文原文匹配，同时保留旧 `EXACT_EN` 兜底。
- 说明文案同步：图片能力统一描述为「右键图片查看高清原图」，选项页页脚改为「数据与设置仅保存在本机」，移除「MV3 · 高权限扩展版」等旧标签。
- 仓库整理：退役的 `extension/hls.js` 移入 `test/helpers/hls_legacy.js`，不再随扩展打包。

### 测试

- 新增 `test/download_center_incremental.test.js`（下载中心增量刷新与节点复用）、`test/media_request_filter.test.js`（新预筛与旧正则等价性）、`test/streaming_persist.test.js`（流式增量渲染与存储写入错误处理）、`test/summary_history_shards.test.js`（历史迁移、分片写入、40 条淘汰与删除）、`test/ui_listener_lifecycle.test.js`（OCR 观察器生命周期与滚动/鼠标监听合并）；扩充 `hook_security`、`downloader_engine`、`download_lifecycle`、`hls_plan`、`hls_download`、`markdown`、`ui_theme`、`settings_layout`、`summary_ui_533`、`image_ocr`、`dash_download` 等断言。
- 验证：`python tools/build_content.py --check`、`python tools/build_settings_schema.py --check` 通过；`node tools/run_tests.js` 全量 **610/610** 通过；版本号升至 `5.3.59`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）；打包 `dist/LinkDrag-v5.3.59.zip`。

## v5.3.58 — 12 分钟视频时间戳只到 4 分多钟、总结先给 200 字总体概括、直接提取音轨优先（2026-12-23）

### 问题与根因（时间戳只覆盖到约 04:5x）
1. **单 part ASR 把整段转写压进前 300 秒（核心根因）**：视频直链走 URL 后备时，后台 `mediaSummary` 把整段音频作为一个 data URL 上传 ASR（`chunks = [dataUrl]`），返回 1 个 part，却仍按固定分块回传 `chunkSeconds: 300`。`summaryCuesFromChunks` 于是把这 12 分钟的全部句子按字数比例塞进 `[0, 300]`。用 Node 复现：`summaryCuesFromChunks([text], 300, 720)` 得到 `lastStart = 295、lastEnd = 300`，`timestampedTranscript` 末尾只到 `[04:50]`，与「最多显示到 4 分多钟」完全吻合（正常 3 个 part 时 `lastStart = 715.2、lastEnd = 720`）。
2. **非流式回退被 22000 字符截断（次要根因）**：`fallbackVideoSummary` 使用 `action:'summary'`，`aiPrompt` 原来只在 `action === 'video'` 时给 40000 字符预算，回退路径只拿到 22000，带时间戳转写的后半段直接被丢弃，模型看不到后段自然写不出后段的时间戳。
3. **时长缺失时后段章节拿不到派生时间戳**：`state.transcriptDuration` 只取 `result.duration / candidate.duration`，两者都为 0 时，`decorateSummaryTimestamps` 无法为未显式标注的章节插值定位。

### 修复前后行为
- **修复前**：12 分钟视频的时间轴被压缩在 0–300 秒内，分段细则的 `[mm:ss]` 最远只到 4 分多钟，点击后段内容也会跳到视频前半段；非流式回退时转写尾巴被截断，后段直接缺失；没有时长时后段章节没有时间戳。
- **修复后**：`summaryCuesFromChunks` 在 part 数少于 `ceil(total / span)` 时，由最后一个有内容的 part 吸收剩余时长，时间轴按真实总时长铺开；后台单 part 时 `chunkSeconds` 回传真实 `duration`；`state.transcriptDuration` 用 cue 最大 `end` 兜底，`decorateSummaryTimestamps` 在 `duration` 缺失时同样用 cues 末尾兜底；`action:'summary' && request.timestamps` 与 `action:'video'` 同享 40000 字符预算。修复后同一复现用例最后 cue 覆盖到 720 秒、末尾时间戳 ≥ `[11:00]`，仍保持单调且不超过总时长。
- **不回归**：正常固定分块（如 3 part/300s/720s）分窗不变；短单 part 仍落在 60 秒内；总时长缺失且仅一个 part 仍返回 `[]`；`timestampedTranscript` 仍限制 26000 字符并整行截断；时间戳仍只出现在标题/段落/列表项开头，不进入句中。

### 输出顺序调整（先总体概括，再分段细则）
- 新增 `SUMMARY_OVERVIEW_PROMPT` 并统一接入 `MEDIA_VIDEO_PROMPT`、`MEDIA_AUDIO_PROMPT` 与 content 端 4 处 `summaryPrompt`（`fallbackVideoSummary`、`streamVideoSummary`、`streamMediaTextSummary` 的流式请求与回退）；后台 `aiPrompt` 的默认 `videoPrompt` 与 `timeRule` 同步改写；`options.html` 两个提示词输入框的占位符同步为「约 200 字总体概括 + 带时间戳的分段细则」。
- 新结构：先输出一段约 200 字（180–220 字）的完整段落，概括整个视频的核心主题、主要观点和结论（不加标题、不用列表、不写时间戳）；随后用 Markdown `##` 二级标题按时间顺序给出带时间戳的分段细则，完整保留每个时间段的细则、论据、案例和数据，不省略或合并后段；标题/段落/列表项开头标 `[mm:ss]`，必须照抄转写行首出现过的时间，不得自行换算或编造；时间戳需覆盖视频从开头到结尾的完整时长。
- 现有 TOC 与时间戳装饰逻辑无需改动即可继续工作（`##` 小节标题仍被 `collectSummaryHeadings` 收集，时间戳仍位于标题/段落开头）。

### 音轨提取：直接提取优先，不再长期卡在后台倍速捕获
- **直接离线提取前置**：非抖音页面、候选为 `video` 且带 `http(s)` 直链（非 `dash`/`stream`）时，在本地捕获与后台捕获之前先走 `requestRemoteTranscript({ url, referer, maxBytes: 110MB, duration }, onSlow, 270000)`：离屏文档下载媒体 → 16 kHz 解码音轨 → 300 秒固定分块并发 ASR，进度显示「正在直接提取视频音轨…已等待 N 秒」，成功后直接进入总结并跳过捕获。抖音原本就有 `requestDescriptorTranscript` 直链优先路径，不受影响。
- **超时放宽**：`transcribeRemoteAudio` 210 秒 → 300 秒，避免长视频下载 + 解码 + 三分块 ASR 被提前判超时；内容脚本仍按调用点各自限制。
- **后台捕获停滞看门狗**：`captureMediaElementAudio`（Web Audio）与 `captureStreamAudio`（MediaRecorder）在等待捕获完成时每 1 秒检查 `video.currentTime`，若连续 6 秒没有推进（自动播放被拦截、隐藏克隆停滞等），立即结束本次捕获，不再空转数分钟；捕获仅作为直接提取失败后的最后兜底。

### 主要改动
- `extension/ai-summary-format.js`：`summaryCuesFromChunks` 记录 `lastFilled`，最后一个有内容的 part 在名义结束早于总时长时吸收剩余时长；`decorateSummaryTimestamps` 的 `duration` 缺失时用 cues 最大 `end` 兜底。
- `extension/background.js`：`mediaSummary` 的 `returnTranscript` 在单 part 且 `request.duration > 0` 时回传 `chunkSeconds = Number(request.duration)`；`aiPrompt` 的 `videoTranscriptTask` 包含 `action === 'summary' && request.timestamps`（`textLimit` 40000）；默认 `videoPrompt`/`timeRule` 改为「约 200 字总体概括 → `##` 带时间戳分段细则」；`transcribeRemoteAudio` 超时 300 秒。
- `src/extension.content.js`：新增 `SUMMARY_OVERVIEW_PROMPT`；重写 `MEDIA_VIDEO_PROMPT`/`MEDIA_AUDIO_PROMPT`；4 处 `summaryPrompt` 追加总体概括要求；`startMediaSummary` 回填 `state.transcriptDuration` 时用 `Math.round(cueEnd)` 兜底；新增非抖音直链视频直接提取音轨分支（270 秒超时、110 MB 上限、`remoteTranscriptCues`）；两个捕获函数增加 6 秒无进度看门狗。
- `extension/options.html`：媒体提示词输入框占位符更新为新输出结构说明。
- 测试：`test/timestamps.test.js` 更新 `videoTranscriptTask`/`textLimit` 断言；`test/summary_timestamp_position.test.js` 新增 1 项（duration 缺失时用最后 cue 兜底）；新增 `test/summary_full_timeline_order.test.js` 6 项（12 分钟单 part 铺满时间轴、固定分块回归、后台单 part `chunkSeconds` 与 content 兜底、总体概括先于分段细则、直接音频提取先于捕获、捕获 6 秒停滞退出）。

验证：`python tools/build_content.py`（`--check` 通过）、`node --check`（ai-summary-format/background/content/测试文件）、`node tools/run_tests.js` 全量 **570/570** 通过（原 563 + 新增 7）。版本号升至 `5.3.58`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

## v5.3.57 — 抖音精选推荐页 AI 总结卡在「正在提取音轨」修复（2026-12-23）

### 问题与共同根因
抖音精选推荐页（`https://www.douyin.com/jingxuan`）无论直接对首个视频点「AI 总结」，还是先点开进入详情/播放页再点「AI 总结」，都会停在「正在（抖音）提取音轨」：

1. **绑定 ID 丢失（音轨地址解析）**：`/jingxuan` 地址栏没有 `/video/<id>`；旧代码在锚点 DOM 属性/React 取不到 id 时 `canonicalVideoPage` 为 false，`requestDouyinDetail` 被跳过；而 `douyinDetailBoundId` 在 `currentId` 为空时只接受 `/video/<id>` 路径，SPA 弹层（路径仍是 `/jingxuan`、仅带 `?modal_id=`/`?aweme_id=`）返回的详情也被判为不可信丢弃，播放器只能停在 blob 上。
2. **错误音轨候选污染（`douyinAudioTracksForVideo`）**：blob/MediaSource 播放器没有 `l` 请求日志参数，旧逻辑仍把最近 4 条 audio 请求当作绑定音轨塞入候选；`boundAudioCandidates` 在 `boundAwemeId` 为空时全部放行，于是一个个远程转写 180 秒，界面长期停在读取音轨。
3. **MSE 音轨被视频分片挤出（`extension/douyin_hook.js`）**：72MB 总量上限按时间淘汰最旧分片，连续的视频 SourceBuffer 追加很快把体积很小的音频分片挤掉；且快照为空时不会用当前播放器的 blob 再取一次，导致 MSE 重构拿不到音轨。
4. **描述符无 ID + 嗅探源长超时（`site_hook.js` / `requestDescriptorTranscript`）**：描述符请求未带 `videoId`（`/jingxuan` 下 `currentDouyinAwemeId()` 为空），`site_hook.readDouyin` 只能靠 SSR 首条或猜测；取不到可信描述符时 `buildFallbackDescriptor` 以 `site:'sniffed'` 把邻近/广告/过期 URL 全塞进 options，旧逻辑最多尝试 3 个源、每个最长 180 秒且无进度反馈，直到 5 分钟总 watchdog 才结束。

### 修复前后行为
- **修复前**：直接点首个视频 → 详情请求被跳过/拒绝，MSE 音频分片常缺失，随后被未归属的 audio 候选和 3×180 秒嗅探源拖住；点开详情后 → `?modal_id=` 详情响应被 `douyinDetailBoundId` 拒绝，仍落入同一慢路径，表现为长时间停在「正在提取音轨」。
- **修复后**：两条路径都会先带绑定 id（或由 MAIN world 钩子根据被标记的点击播放器/最近 API 请求解析）请求抖音详情，拿到 `bit_rate_audio` 后直接走独立音轨转写；详情不可用时才依次走 MSE（保留音频分片 + 实时重试）→ 严格归属的独立音频候选（最长 90 秒）→ 带 `videoId` 的站点描述符（`sniffed` 仅 1 个源/60 秒，每 15 秒更新「已等待 N 秒」并可随取消/重试立即停止），不会再无限停留。
- **不回归**：非抖音页面保持原有 `requestDescriptorTranscript(item, expectedDuration, 1)` 本地/描述符逻辑；抖音直接 URL 播放器仍按 `l` 参数配对音轨；MSE 请求仍按 `owner` 归属并只取当前播放器的 audio SourceBuffer；抖音合集/博主批量下载与单视频下载的候选与绑定逻辑未改。

### 主要改动
- `src/extension.content.js`：新增 `douyinModalClipId()` 并在 `targetAwemeId`、详情分支、`requestDescriptorTranscript` 中使用；详情块对抖音/iesdouyin 始终尝试 `requestDouyinDetail(currentId, anchorVideo)`；`douyinDetailBoundId` 接受 `?modal_id=`/`?aweme_id=`，无 URL id 的推荐流详情经时长校验后接受；`douyinAudioTracksForVideo` 对 blob 源返回 `[]`；`boundAudioCandidates` 与 MSE 后的音频兜底对抖音严格按同一 aweme id / `entry.paired` / 锚点元素过滤（最多 2 条，远程转写 90 秒上限）；MSE 分支快照为空时用当前播放器 blob 重试一次，并对取消/`runToken` 变化即时返回；`requestRemoteTranscript` 支持自定义 `timeoutMs`；`requestDescriptorTranscript` 支持 `options`（`timeoutMs`、`cancelled`、`onSlow`），传递 `videoId`，`sniffed` 仅 1 源/60 秒；抖音直链分支传 2 次/90 秒并每 15 秒刷新状态与进度。
- `extension/douyin_hook.js`：MSE 分片改为音/视频独立预算（音频 24MB、视频 48MB），音频分片不会被视频追加挤出；将最近解析到的 aweme id 写入 `window.__LPS_DOUYIN_LAST_AWEME_ID__`。
- `extension/site_hook.js`：`readDouyin` 在 URL/请求都无 id 时回退读取 `window.__LPS_DOUYIN_LAST_AWEME_ID__`，避免 `/jingxuan` 错用 SSR 首条或直接失败。
- 测试：更新 `test/douyin_mse.test.js`、`test/douyin_urls.test.js`、`test/media_audio_fastpath.test.js` 的旧断言；新增 `test/douyin_jingxuan_summary.test.js` 13 项，覆盖绑定 id 传递、anchor/modal id 回退、`sniffed` 限流、自定义超时文案、模态/规范页/推荐流详情绑定、`modal_id` 解析、blob 不借用音轨、严格音频候选、MSE 实时重试与分片预算、hook 共享 aweme id、真实 `runToken` 取消判断。

验证：`python tools/build_content.py`（`--check` 通过）、`node --check`（content/douyin_hook/site_hook）、`node tools/run_tests.js` 全量 **563/563** 通过（原 550 + 新增 13）。版本号升至 `5.3.57`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

## v5.3.56 — 时间戳归到所属句子的 10 秒文本前，不再集中到段首（2026-12-23）

### 修正
- **v5.3.55 的过度修正**：之前把段落里所有内联时间戳统一搬到整段最前面，多个时间戳全部堆在段首；正确行为是时间戳应跟在它所描述的「这 10 秒」文本前面，不能夹在该段文字中间。
- **按句归属并分段（`extension/ai-summary-format.js` 的 `decorateSummaryTimestamps` + 新增 `summarySentenceSpans`）**：
  - 以 `。！？!?；;…` 及换行切分句子；位于句中（如「作者认为[00:12]AI 会改变行业」）、句末引用（「作者介绍了三个趋势。[00:12]」）或句首的时间戳，都归到其所属句子的开头，并移出句子文字中间。
  - 同一段落包含多个时间戳时，按各自所属句子拆成多个同标签块（`p` 拆成多个同级 `p`、`li` 拆成多个同级 `li`），每个块以对应时间戳开头；无时间戳的前导句保持在前，后续无时间戳句子跟随前一个时间戳块；不会再把多个时间戳并排堆在一个段落开头。
  - 标题仍只处理为单块并将时间戳置于标题最前；嵌套 `li > p` 由内层 `p` 自行处理，不被拉到外层；`<strong>`、`<em>`、`<a>`、`<code>`、`<br>` 等内联结构在拆分时原样保留；不可信时间戳照旧丢弃并移除方括号；已装饰过的块重复调用不重复处理。
- 提示词约束保持：`extension/background.js`「句首标注时间戳」「时间只能放在标题或段落的最前面，不要写在句子或段落中间」，`src/extension.content.js` 同步；版本号升至 `5.3.56`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

验证：`test/summary_timestamp_position.test.js` 更新为 8 项（句中时间戳移到所属句首且保持单块、多时间戳段落按句拆分为各自以时间开头的块、句末引用时间前移、句中时间插入的句子在所属句边界拆分、标题时间置顶、内联 `<strong>` 结构保留与嵌套 `li > p` 归属、不可信时间戳丢弃、提示词与实现源码断言）；`python tools/build_content.py`（`--check` 通过）、`node --check`、`node tools/run_tests.js` 全量 **550/550** 通过。

## v5.3.55 — 时间戳固定在段落/标题开头，不再出现在句子中间（2026-12-23）

### 问题与根因
- 模型偶发不遵守「段首标注时间」的提示，把 `[mm:ss]` 写进句子中间；`extension/ai-summary-format.js` 的 `decorateSummaryTimestamps` 原先按原始文本位置就地替换为可点击时间戳，导致一段话中间出现时间戳打断阅读。同时后台默认视频提示词仍写着「句末标注时间戳」，与段首要求相冲突。

### 修正
1. **块级归位**：`decorateSummaryTimestamps` 现在按块（`h1–h6 / p / li`）收集块内所有内联时间，校验/吸附后统一插入块的最前面（保持阅读顺序、同一块内重复时间去重）；正文只保留连续纯文本，时间戳不再出现在句子中间。仅处理直属该块的文本（通过 `closest(blockSelector)` 判定归属），嵌套在 `li > p` 或子列表中的时间戳留在自己的块开头，不会被拉进外层。
2. **提示词统一**：`extension/background.js` 默认视频提示词由「句末标注时间戳」改为「句首标注时间戳」；`background.js` 的 `timeRule` 与 `src/extension.content.js` 的字幕总结提示词补上「时间只能放在标题或段落的最前面，不要写在句子或段落中间」。
3. 版本号升至 `5.3.55`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

验证：新增 `test/summary_timestamp_position.test.js` 6 项（段中时间戳归位到段首、同一段多个时间戳按顺序前移并去重、标题/列表项归位、嵌套 `li > p` 各自归属、幻觉时间戳丢弃不留正文、提示词与实现源码断言），在 Node 轻量 DOM 中实际执行 `decorateSummaryTimestamps`；`python tools/build_content.py`（`--check` 通过）、`node --check`、`node tools/run_tests.js` 全量 **548/548** 通过。

## v5.3.54 — 抖音合集/博主全部视频下载、下载任务按合集折叠、设置面板与选项页重构（2026-12-23）

### 抖音视频合集与博主全部视频下载
1. **页面 URL 判定（`extension/site_hook.js` 的 `douyinScopeTarget`）**：`showSubTab=compilation` 视为合集入口，`showSubTab=video` 且带 `sec_user_id`（用户主页路径 `/user/<sec_uid>`）直接判定为博主全部视频；`/collection/<id>`、`/mix/<id>`、`mix_id` 参数、当前作品 `detail.mix_info.mix_id` 均可识别合集。普通 `/video/<id>` 页面不再被页面上无关的 `mix_info` 状态误判成合集（仅在合集表面且节点 `aweme_id` 等于 `modal_id` 时深扫 `_ROUTER_DATA`/`__INITIAL_SSR_STATE__`/`__INITIAL_STATE__`）。
2. **合集/博主列表接口抓取**：新增 `DOUYIN_WEB_API`（合集 `/aweme/v1/web/mix/aweme/?mix_id&cursor&count=20`，最多 12 页；博主 `/aweme/v1/web/aweme/post/?sec_user_id&max_cursor&count=20&locate_query=false`，最多 25 页），`douyinApiGet` 优先带 `a_bogus`（`window.__LPS_GENERATE_A_BOGUS__`）请求、失败回退最小查询串、`credentials:'include'`、附加 `webid/uifid/msToken` cookie，跳过风控占位文本；作品项经 `douyinScopePart` → `douyinRememberAweme` 写入页面共享缓存 `window.__LPS_DOUYIN_AWEME_CACHE__`（跨页/弹层复用），`douyinScopeCached` 提供 120 秒、最多 8 条的缓存。
3. **详情按需补齐**：`douyinScopeTarget` 在 `showSubTab=compilation` 且无 `mix_info` 时（SPA 点击进入）以 `modal_id` 查缓存并回退 `fetchDouyinDetail` 取 `mix_info.mix_id`（`douyinResolveScope`/`douyinModalAwemeId`）；合集标题 `douyinMixName` 按 `mix_info.mix_name` → 列表首项 `mix_info` → `/mix/detail/?mix_id=` 三级回退；博主标题取 `author.nickname`，无昵称时回退「博主全部视频」。
4. **分 P 读取与描述符**：`readDouyin({ partIndex>0 })` → `douyinReadPart` 复用页面 `detail`、共享缓存与详情接口逐条解析并升级缺少 `bit_rate` 的作品；`douyinApplyScope` 把 `parts/partIndex/collectionTitle/collectionKind/collectionKey`（`douyin-mix:<id>` / `douyin-user:<id>`）写入描述符，当前视频未出现在列表中时自动 unshift 为首项；`douyinAttachScope` 仅在 `parts.length ≥ 2` 时附加，单视频/无列表场景保持原状；`fillDownloadDialog` 批量按钮文案按类型显示「下载全部 N 个作品」（合集）/「下载全部 N 个视频」（博主）。

### 下载中心合集任务折叠（`src/extension.content.js` + `extension/download-center.js`）
5. **合集元数据全链路**：新增 `collectionMetaFor(descriptor, partIndex)`（`parts.length > 1` 且有标题时生成 `{ key, title, index, total }`，标题裁剪 120 字符、key 裁剪 160 字符，无 key 时回退 `hostname:title`），`downloadMetaFor` 附加 `meta.collection`；`startDownloadJob` 记录 `collectionKey/collectionTitle/collectionIndex/collectionTotal` 并透传到队列任务；`launchDownloadTask` 兜底补齐，`retryDownloadRecord` 保留合集归属。
6. **渲染与交互**：`renderDownloadCenter` 按 `collectionKey` 分桶（无 key 的任务保持原样平铺），`renderCollectionGroup` 输出 `.ldp-dl-task.ldp-dl-collection`（`aria-expanded`、`▸/▾` 箭头、`N 项`、聚合状态/进度条），默认折叠为一行`data-expanded="0"`，点击头部展开/收起（`expandedCollections` 跨重绘保持），子项复用 `renderTaskRow`；`summarizeCollection` 聚合已完成/下载中/排队/暂停/失败/取消数量，活跃进度上限 99%，全部完成显示 100%。单任务下载显示与操作完全不变。

### 设置面板与选项页重构（不删除任何设置项与能力）
7. **页面内设置面板（`src/extension.content.js` 的 `FIELDS`/`SETTINGS_ACTIONS`/`renderSettings`）**：106 个字段由零散分组重排为 14 组（常规、扩展集成、外观与主题、窗口与布局、画中画、阅读模式、触发方式、图片 OCR、快捷 AI、总结窗口、导出与同步、下载、高级、默认尺寸），「扩展集成」集中扩展开关/站点黑名单/右键菜单/角标/说明，「导出与同步」集中云同步与导出目标，「高级」集中快捷键/强制深色/嵌入回退；「自动主题」的诊断行并入「外观与主题」组内而非单独成组；操作项重组为 5 组（设置数据、云端与外观、窗口与会话、诊断与记录、帮助）。`extension/settings-schema.js` 重新生成保持一致。
8. **选项页（`extension/options.html`/`options.js`/`options.css`）**：以共享 schema 的统一设置主卡 `#allSettingsCard`（带搜索过滤与计数）为核心；页头移除与主卡重复的启用/右键/角标/黑名单表单及「保存基本设置」，仅保留语言快选并写入共享设置；原独立区块收敛为 4 个默认折叠的维护卡（AI 接口 `#aiConfigCard`、扩展更新 `#updateCard`、诊断与工具 `#diagnosticsCard`、关于与常见问题 `#aboutCard`）。搜索支持命中分组标题，清空搜索后恢复 OCR 提供方字段可见性（修复非默认引擎字段泄露）。

### 测试与版本
9. 新增 `test/douyin_collection.test.js`（20 项）、`test/download_collection.test.js`（11 项）、`test/settings_layout.test.js`（7 项）；版本号升至 `5.3.54`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。
10. 验证：`python tools/build_content.py`（`--check` 通过）、`python tools/build_settings_schema.py`、`node --check` 关键文件、`node tools/run_tests.js` 全量 **542/542** 通过（含新增 `test/douyin_collection.test.js` 20 项、`test/download_collection.test.js` 11 项、`test/settings_layout.test.js` 7 项）；无头浏览器探测确认选项页 14 组/106 字段/4 折叠卡、页面内设置面板 16 个导航（14 组 + 动态 AI 接口/操作与维护）切换与主题诊断正常。

## v5.3.53 — 下载通知对比度、批量合集文件夹、单视频命名、后缀校验与单层任务窗口（2026-12-23）

### 下载功能修复（保持触发方式、下载内容与最终结果不变）
1. **下载完成通知看不清（根因：`.toast` 覆盖只换了背景没换字色）**：`extension/content.css` 的 `.toast` 覆盖规则把背景改成 `--surface`（浅色 `#ffffff`、暗色 `#1b2030`），但 `color` 仍继承基础规则的 `--toast-text`（浅色 `#f0f2f5`、暗色 `#171717`），形成浅色白底白字、暗色深底黑字；页面级 `.ldp-page-toast` 复用同一 `.toast` 类同样受影响。现给 `.toast` 覆盖补 `color:var(--text)!important` 并加对比描边，`.ldp-page-toast` 显式使用 `background:var(--surface)` + `color:var(--text)`，两主题均为高对比；`.standalone-toast` 原有的 `--toast`/`--toast-text` 配色保持不动。
2. **批量下载自动新建合集文件夹**：`fillDownloadDialog` 的「下载全部 N P」原先直接把用户所选文件夹句柄传给每个分 P，所有文件混在所选目录中。现读取合集标题（`descriptor.collectionTitle || descriptor.title || item.title`），在所选目录下通过 `createUniqueFolder(parentHandle, title)` 新建子文件夹：非法字符 `\/:*?"<>|` 与控制字符替换为 `_`、折叠空白、去掉结尾 `.`/空格、Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）前缀 `_`、超长截到 90 字符；重名（已有同名文件夹或同名文件）按 `名称 (1)`、`名称 (2)` 递增（最多 500 次）避免混入旧目录。随后每个分 P 的 `startDownloadJob` 都传入该合集文件夹句柄，历史/完成事件的 `folder.name` 即合集文件夹名；名称解析失败时回退原所选文件夹，选择框不可用时仍回退默认下载目录。
3. **文件夹内文件只保留单个视频名称**：`downloadBaseName` 原先对分 P 使用合集标题 `descriptor.title` 作为基名并追加 ` P{n} {partTitle}`，导致每个文件都带超长合集名前缀（正是文件名被截断的诱因）。现分 P 时（`parts.length > 1`）基名只取 `parts[current-1].title`，统一生成 `P{n} {单视频标题}`（P1 同样加前缀，例：`P2 【AI智能体-前言】01-AI真的开始介入打工人的工作了`）；自定义 `downloadNameTemplate` 作用于单视频标题后再加 `P{n} ` 前缀并统一裁剪到 110 字符；`downloadMetaFor` 在分 P 时也用单视频名（即 `job.base`/分 P 标题）作为任务与历史标题，不再显示合集名。单视频/无分 P 路径逻辑保持原样。B 站 `biliDescriptorFromPlay` 增加 `collectionTitle: title`；YouTube 新增 `youtubePlaylistTitle()`（从 `ytInitialData` 的 `playlistHeaderRenderer.title`/`playlistSidebarPrimaryInfoRenderer.title`、播放列表头部 DOM 或清理后的 `document.title` 取播放列表名），`youtubeVisionosDescriptor`/`readYouTubeFromPage` 在识别为播放列表时写入 `descriptor.collectionTitle`，`readYouTube` 透传给 VISIONOS 路径。
4. **已下载文件后缀错误（根因一：页面裁剪含扩展名的完整文件名；根因二：未按真实容器校验）**：
   - 根因一：引擎输出 `base(≤110) + '.' + ext`（最长 114），`resolveAvailableFileName` 第一行又对含扩展名的 `wanted` 执行 `clampDownloadName(..., 110)` 直接 `slice(0,110)`，把长文件名的 `.mp4` 截成无扩展名、`.m` 或结尾 `.`；重名时 `splitNameExtension` 把 `.m`/尾点当成扩展名，得到 `…. (1)`/`….m (1)`（复现样本 `D:\Downloads\新建文件夹` 的 18 个文件均为 MP4 头 `ftypisom`，其中 8 个后缀异常正好对应这两条规则）。现新增 `sanitizeFileComponent`、`isReservedWindowsName`、`clampFileStem`、`clampFileNameKeepExtension`（识别 `^\.[a-z0-9]{1,8}$` 扩展名并只裁剪主文件名，保留扩展名、去尾点/空格、保留名加 `_`）；`resolveAvailableFileName` 使用它，并为 ` (n)` 后缀重算主文件名上限，保证总长 ≤110 且扩展名始终保留。
   - 根因二：`extension/offscreen.js` 在 `runDownloadJob` 每个文件生成后（含 MP3 转码/回退之后、计算 SHA-256 之前）读取前 512 字节，经 `mediaExtensionFromBytes` 识别真实容器（ISO BMFF `ftyp` 品牌区分 mp4/m4a/mov/3gp、EBML 区分 webm/mkv、RIFF 区分 wav/avi/webp、OggS、fLaC、ID3/MPEG 帧、ADTS AAC、FLV、PNG/JPEG/GIF、MPEG-TS 188 字节同步），由 `correctDownloadFileName` 把与真实格式不符的扩展名改正（MP4 头但后缀 `.m`/无后缀/错误后缀 → `.mp4`，TS 内容误标 `.mp4` → `.ts` 等；无法识别时保持原名）。picker 保存与 `anchorDownload` 两条落地路径都使用修正后的文件名。
5. **下载任务窗口空外壳套内层窗口（根因：`openWindow(..., { bare: true })` 仍创建完整 `.window` 外壳）**：`download-center.js` 的 `openDownloadCenter()` 创建了含 `.header`（标题「下载任务」）、`.content`、`.toolbar`、`.resize` 的窗口，随后 `renderDownloadCenter` 又在内部 `.panel` 里生成第二个「下载任务」标题，形成空外层窗口嵌套内层面板。现 `renderDownloadCenter` 给窗口加独立类 `download-standalone`（不复用 `summary-window`，避免触发总结窗口的自动关闭与 `hasSummary` 等判定），`extension/content.css` 新增 `.window.download-standalone` 规则隐藏 `.header/.toolbar/.content/.resize/.findbar/.hint/.loader`，让 `.panel` 绝对铺满窗口（`inset:0`、`width/height:100%`、`display:flex` 纵向布局）并由 `.panel-body` 滚动，只保留内层下载任务面板；重复调用 `openDownloadCenter()` 仍复用已有窗口。

### 视频 AI 总结时间戳准确性
6. **时间戳修正**：`extension/ai-summary-format.js` 引入按行保留的时间轴字幕（`timestampedTranscript` 不再从中间截断字幕行）、`summaryTimeText` 向下取整、标题到字幕的匹配（`summaryCueStartForHeading`，泛化词重复时拒绝误匹配）、`summarySnapInlineTime` 按真实字幕校验/吸附模型时间（幻觉时间丢弃）、`summaryCuesFromChunks` 把远端 ASR 分块结果按 `chunkSeconds` 放到时间轴并限制在视频时长内、所有标题时间戳按文档顺序统一解析且不再用 `+60s` 级联推后；B 站/YouTube/字幕/ASR 各来源均保留 `cues`；后台请求提示词带【时间标注】且视频字幕截断上限由 22,000 提升到 40,000 字符，避免结尾字幕被丢弃；点击时间戳按校正后的秒数跳转播放器。

7. 版本号升至 `5.3.53`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

验证：`python tools/build_content.py`（`--check` 通过，`extension/content.js` 1,065,572 字符、`frame_bridge.js` 116,039 字符）、`node --check`（content / frame_bridge / download-center / offscreen / site_hook）、`node tools/run_tests.js` 全量 **504/504** 通过（新增 `test/download_fixes.test.js` 6 项：长文件名保扩展名与重名递增、合集文件夹清洗/截超长/重名/保留名、批量创建合集文件夹与 YouTube/B 站 `collectionTitle` 接线、magic bytes 嗅探与后缀修正、浅/深主题 toast 对比度、单层 `download-standalone` 窗口；`test/download_name.test.js` 追加 2 项分 P 命名测试共 19 项；时间戳 16 项回归全部通过）。另用 `D:\Downloads\新建文件夹` 的 B 站样例合集标题（`BV1sAm2zCErz`）模拟全部文件名链路：合集文件夹 78 字符（`/` 已替换为 `_`），P1–P4 分别得到 `P1 劝退！！…mp4`、`P2 【AI智能体-前言】01-AI真的开始介入打工人的工作了.mp4` 等 34–38 字符、全部以 `.mp4` 结尾且不含合集名前缀。

## v5.3.52 — 音频预设不再自动开下、下载中心重试重弹选择框、弹窗新增「下载任务」入口（2026-12-23）

### 下载功能收尾
1. **修复音频预设自动开始导致丢失用户手势**：`fillDownloadDialog` 之前在 `presetKind === 'audio'` 时自动调用 `runSelected()`；解析音频 URL 的异步流程已消耗点击的用户激活，`showDirectoryPicker()` 会被浏览器拒绝并静默回退到默认下载目录（不弹系统文件夹框）。现在只预选音频卡片并把主按钮标为「下载音频」，必须由用户点击主按钮（手势仍有效）才弹出系统文件夹选择框；`runSelected(false)` 的点击路径不变。
2. **下载中心“重试”重新弹选择框并保留元数据**：新增 `retryDownloadRecord(record)`（`src/extension.content.js`），在重试按钮点击事件里先同步调用 `pickNativeSaveFolder()` 保住用户激活；用户取消时提示「已取消下载」且不发请求、保留原任务行；确认后移除旧行，用原 `record.job` 重建任务并带上 `title / qualityId / qualityLabel / qualities / pageUrl` 元数据，保存到新选文件夹，新历史条目保留原标题与原画质；选择框不可用时回退默认下载目录。`extension/download-center.js` 中失败/取消任务的「重试」按钮改为 `deps.retryRecord(record)`（依赖未注入时保留旧的原地重跑逻辑作为回退）。
3. **任务行补齐元数据**：`startDownloadJob` 新建的队列记录写入 `title / qualityId / qualityLabel / qualities`，任务中心显示、失败后的「重试」与历史记录不再缺少标题或画质。
4. **工具栏弹窗新增「下载任务」按钮**：`extension/popup.html` 快捷操作区新增 `#openDownloadCenter`（title「查看下载任务与下载历史」），`extension/popup.js` 绑定 `openInPage('ldp:open-download-center')`，内容脚本路由 `ldp:open-download-center` 调用 `openDownloadCenter()` 直达下载任务中心与下载历史；`extension/i18n.js` 补英文词条「查看下载任务与下载历史」。
5. 版本号升至 `5.3.52`（`README.md`、`package.json`、`extension/manifest.json`、`test/i18n_static.test.js`）。

验证：`python tools/build_content.py`（`--check` 通过，`extension/content.js` 1,056,484 字符、`frame_bridge.js` 116,039 字符）、`node --check`（content/download-center/popup/i18n 及生成物）、`node tools/run_tests.js` 全部通过（`test/save_dialog.test.js` 新增 3 项共 19 项：音频预设不自动启动且主按钮启动、`retryDownloadRecord` 点击内先弹选择框/取消不发请求并保留行/保留元数据与回退默认目录、下载中心 `deps.retryRecord` 与弹窗入口接线及任务行元数据；全量 **492/492**）。无头 Edge 端到端实测（`%TEMP%/ldp-e2e/e2e-native-save.js`，页面新增纯音频与 480P 选项，新增音频预设、失败重试两个场景）**38/38**：原 25 项全部回归通过；音频预设弹窗预选「仅音频 · 仅音频」卡片、主按钮「下载音频」、1.6 秒内 picker 调用 3→3、无 `/media/audio.m4a` 请求、弹窗仍在（1 个）；点击后 picker 调用 +1 且 `active:true`，写入 `E2E 多画质测试视频 - 本地测试 音频.m4a`（368 字节，与源一致，`closed:true`），历史 `qualityId:'q-audio'`、自定义文件夹；失败场景下 480P 任务（`/media/retry.mp4` 返回 500，期间所有媒体暂时失败以免自动线路回退掩盖）在任务中心以 `data-state:"failed"` 显示「重试」，失败任务不进入历史（仍 4 条）；关闭弹窗后真实点击「重试」，picker 调用 +1 且 `active:true`，写入 `… (2).mp4`（748 字节，与 480P 源一致），历史新增第 5 条 `qualityId:'q-retry'`、`qualityLabel:'480P · 流畅'`、自定义文件夹。

备注：首选画质失败时 `autoFallback` 仍会自动切换同类型下一画质并复用同一文件夹句柄；若希望重新选择文件夹或重试原画质，等任务在下载中心显示失败后点「重试」。更新后请在 Edge 扩展管理页重新加载扩展并刷新已打开的页面。

## v5.3.51 — 直接调用系统文件夹选择框 + 下载历史（2026-12-23）

### 保存流程改为系统原生文件夹选择框
1. **删除自制保存弹窗**：移除 `extension/save.html`、`save.js`、`save.css` 以及后台旧的保存会话（`ldp:save:<id>`、`ldp:saveSession*`、`saveWindowSessions`、`handleSaveDecision`、`switchSaveQuality`、`windows.onRemoved` 监听），不再先下载完再弹自己的窗口。点击下载时不再有“保存到下载文件夹”之类的二选一窗口。
2. **点击下载即在用户手势内弹系统框**：内容脚本 `runSelected` 在任何 `await`/网络请求之前调用 `pickNativeSaveFolder()` → `window.showDirectoryPicker({ id: 'linkdrag-save-folder', mode: 'readwrite', startIn: 'downloads' })`（Windows 原生文件夹选择框），把 `FileSystemDirectoryHandle` 保留在 `selectedFolderHandle`/`pickerSaveHandles` 中；用户点“取消”（`AbortError`）就直接中止：不发任何视频请求、关闭下载对话框、toast「已取消下载」；浏览器不支持文件系统访问 API 时自动降级为原下载流程，不阻断下载。自动线路重试复用同一文件夹句柄，不再重复弹框；封面/字幕/多 P 同样写入所选文件夹。
3. **任务带 `saveMode` 走完交接链路**：`startDownloadJob` 在 `meta.saveMode = 'picker'` 时由后台 `ldp:downloadJob` 记录 `saveMode` 到 `ldp:dljob:<jobId>`；`finalizeDownload` 入口同步快照 `tabId/meta/saveMode/job` 避免竞态，`saveMode === 'picker'` 时调用 `beginNativePickerSave`（写 `ldp:native:<jobId>` 并在 `downloadEvent('ready')` 里列出文件名/大小/类型/sha256）随后删除 `ldp:dljob:` 并返回；无手势或不支持时仍走原有 `anchorDownload`（offscreen `<a download>`，不触发下载管理器改名）写入浏览器下载文件夹。
4. **分块把已下载内容写入所选文件夹**：内容脚本 `handleDownloadReadyEvent` 取回流程句柄后，`writeJobFilesToHandle` 逐个文件用 `resolveAvailableFileName` 探测重名（已存在则自动改为 `名称 (1).mp4`、`名称 (2).mp4`… 最多 500 次），`getFileHandle(name,{create:true})` → `createWritable()`，循环向后台发 `ldp:downloadChunk`（offscreen `readDownloadChunk` 按 4MB `blob.slice` 回传 base64）→ 写入 → `close()`；失败则 `abort()` 并 `removeEntry` 清理半成品。写入成功后回 `ldp:saveFinished`，后台合并最终文件名（含重名后缀）、追加下载历史、发 `done`（进度条显示文件名与“完成”），再 `releaseDownloadResult` 释放 offscreen 的 blob/objectURL；取消或失败回 `cancelled`/`error`，同样释放。“正在保存…”等进度文案由 `ensureDownloadEventListener` 维护。

### 下载历史
5. **持久化历史**：新增 `chrome.storage.local` 的 `ldp:downloadHistory`（上限 200 条），每条记录 `{ id, jobId, title, pageUrl, qualityId, qualityLabel, note, createdAt, finishedAt, files:[{name,size,kind,sha256}], folder:{kind:'custom'|'downloads',name}, job }`；`appendDownloadHistory` 按 `jobId` 去重；`sanitizeHistoryJob` 对 job 做 JSON 快照（超 60000 字符或畸形则不留 job，仅重开页面）。picker 保存写入选定文件夹名（不在下载目录时 `kind:'custom'`），回退下载记录 `{kind:'downloads',name:'下载文件夹'}`。
6. **下载中心新增“下载历史”区**：`extension/download-center.js` 重写，进入时加载历史；每条显示标题、画质标签、文件名、大小、位置、时间，提供「重新下载」「打开所在文件夹」「删除」按钮，顶部提供「清空历史」，空态有说明文案；i18n 补英文词条；下载面板与历史区块共用 `localizeTree`。
7. **历史中重新下载**：有 `job` 快照时在点击手势内再次弹系统文件夹选择框，然后原地重建任务重新下载（同名自动 `(1)`，并追加一条新历史）；取消选择框则中止不发请求；无 `job` 或任务失败时通过 `ldp:historyRedownload` 打开原视频页面，后台在 session 写 `ldp:redl:<tabId>` 票据（15 分钟 TTL），`tabs.onUpdated` 触发 `maybeDeliverPendingHistoryRedownload` 多次尝试向页面发 `ldp:historyAutoRedownload`，页面自动打开下载面板并按记录的 `qualityId`/`qualityLabel` 选中对应画质卡片（最多重试 10 次，直到重开页面后才需再点一次下载产生手势）。
8. **打开所在文件夹**：`revealHistoryFolder` 对 `folder.kind === 'downloads'` 调用增强后的 `ldp:downloadReveal`（接收 `folderKind`/`folderName`，`folderKind === 'downloads'` 或文件夹名为下载/Downloads/下载文件夹时判定为默认下载目录）：先用 `chrome.downloads.search({ limit:100, orderBy:['-startTime'] })` 按文件名找到记录再 `chrome.downloads.show(id)` 定位文件，找不到则 `chrome.downloads.showDefaultFolder()`。自定义文件夹（FSA 不暴露绝对路径）无法用资源管理器精确定位，弹出说明 toast「文件保存在「<文件夹名>」文件夹。浏览器不提供自定义文件夹的完整路径，请在资源管理器中打开该文件夹查看。」。
9. **后台接线与清理**：`ldp:historyList/Remove/Clear/Redownload`、`ldp:saveFinished`、`ldp:downloadChunk` 接入统一 `namespace === 'LPS_EXT'` 监听；`pruneDownloadMarkers` 同步清理 `ldp:native:`（过期释放 offscreen 结果）与 `ldp:redl:` 票据；`offscreen.js` 本轮无逻辑改动（`downloadChunk`/`releaseDownloadResult` 沿用）。

验证：`python tools/build_content.py`（`--check` 通过，`extension/content.js` 1,054,300 字符、`frame_bridge.js` 116,039 字符）、`node --check`、`node tools/run_tests.js` 全部通过（重写 `test/save_dialog.test.js` 16 项：picker 握手、历史写入/去重/上限/畸形 job、取消与失败不入历史、worker 重启由 session 恢复、竞态快照、历史重下载票据、分块与释放、`pickNativeSaveFolder`、重下载三路径、`revealHistoryFolder`、下载中心历史 UI 锚点等；同步更新 `test/save_quality_flow.test.js`，全量 **489/489**）。无头 Edge 端到端实测（`%TEMP%/ldp-e2e/e2e-native-save.js`，本地多画质页 + 注入假 `showDirectoryPicker` 记录用户激活与写入字节）**25/25**：点击下载时 `showDirectoryPicker({id:'linkdrag-save-folder',mode:'readwrite',startIn:'downloads'})` 在用户激活内被调用、写入字节与源 1648 字节一致且 `closed:true`、历史字段（标题/1080P/自定义文件夹/文件名/sha256/大小）正确；下载中心显示历史行与三个按钮；自定义文件夹“打开所在文件夹”弹出说明 toast；历史“重新下载”再次弹选择框并写入 `… (1).mp4`、追加历史；取消选择框（`AbortError`）后 picker 调用次数 +1、无新视频请求、无新文件、弹窗关闭并提示「已取消下载」；将 `showDirectoryPicker` 置空后回退下载到下载文件夹得到 `E2E 多画质测试视频 - 本地测试.mp4` 且历史记为 `folder.kind:'downloads'`；清空历史返回 `{ok:true, history:[]}`。

已知限制：自定义文件夹的绝对路径受浏览器安全模型限制无法获取，历史中的“打开所在文件夹”对其只能提示文件夹名；系统文件夹选择框必须在用户点击手势内弹出，若历史重下载需要重新打开原页面，用户需在新页面再点一次下载按钮；旧 `save.html/js/css` 已删除，更新后请在 Edge 扩展管理页重新加载扩展并刷新已打开的页面。

## v5.3.50 — 抖音搜索页面的视频可选不同分辨率下载（2026-12-22）

### 抖音搜索页多画质
1. **根因一**：搜索页地址（`/root/search/…`）不含 aweme id，`site_hook.js` 的 `readDouyin` 只能读页面 `_ROUTER_DATA`/SSR，搜索页 SSR 为空或 `videoInfoRes.item_list[0]` 是列表第一条而非点中的卡片，拿不到该视频的 `video.bit_rate`；同时内容脚本悬浮按钮虽已算出 `videoId = currentDouyinAwemeId(activeVideo)` 并传给 `openDownloadDialog`，但 `requestSiteDescriptor` 的 `LPS_SITE_EXTRACT` 消息没有携带 `videoId`，解析端只能退回通用嗅探/单档卡片。
2. **根因二**：`douyin_hook.js` 的 `a_bogus` 生成器在文件 `'use strict'` 下给未声明变量赋值（`SM3.write` 里的 `n`、`result_encrypt` 里的 `temp_int`），每次调用都抛 `ReferenceError`，`window.__LPS_GENERATE_A_BOGUS__` 形同虚设，详情请求始终无签名回退；且 `douyin_hook.js` 只记录 `lastApiAwemeId`，没有缓存搜索结果里的完整 `aweme_info`。
3. **内容脚本传递点中卡片的 aweme id**：`src/extension.content.js` 的 `requestSiteDescriptor` 在 `videoId` 为空且页面为 `douyin.com`/`iesdouyin.com` 时用 `currentDouyinAwemeId()` 兜底，缓存键与 6s 重试超时改用 `targetVideoId`，`LPS_SITE_EXTRACT` 消息新增 `videoId`。`awemeIdFromVideo` 新增从搜索卡片内唯一的 `a[href="/video|note/<id>"]` 提取 id（容器同时含多个 `<video>` 或多个链接时立即放弃，绝不借到邻卡 id），React props 遍历深度 4→6。`currentDouyinAwemeId(anchorVideo)` 新增 `?modal_id=`/`aweme_id=` 仅当 anchor 位于弹窗/详情播放器（`.video-detail-container,[data-e2e="video-detail"],[role="dialog"]`）时才信任，避免列表页 URL 带 modal_id 时误判。
4. **页面响应缓存 aweme_info**：`extension/douyin_hook.js` 新增 `window.__LPS_DOUYIN_AWEME_CACHE__`（FIFO 40 条，不含 `bit_rate` 的残缺记录不会覆盖已有完整记录）与 `storeAwemeDetail`/`captureAwemeData`/`captureAwemeJson`，在 fetch 与 XHR 的 JSON/文本响应（URL 限 aweme/search/feed/general/webcast/item，最大下钻 6 层/4000 节点）中按 `aweme_id` 缓存完整的 `aweme_info`；`LPS_DOUYIN_DETAIL` 成功返回的详情也会入缓存。同时修复上述严格模式未声明变量（`var n`、`let temp_int`），`a_bogus` 生成器恢复可用。
5. **按点中 aweme id 解析**：`extension/site_hook.js` 的 `readDouyin` 优先用 `request.videoId || request.awemeId || douyinAwemeId(url)`；页面 SSR 数据 id 不匹配或缺少 `bit_rate` 时，先读共享缓存（必须是完整记录），否则用 `fetchDouyinDetail` 请求详情接口（带 `a_bogus` 签名及 `webid/uifid/msToken` cookie，被 `Blocked by`/失败时回退无签名最小参数，返回的 `aweme_id` 必须与请求一致）；都失败且页面数据属于别的 id 时返回无选项，不再展示错卡片的画质。`douyinDescriptor` 逻辑不变，按 `bit_rate[]` 生成 `douyin-<tier>[-横屏|竖屏]` 多档卡片。

验证：`python tools/build_content.py --check`、`node --check`、`node tools/run_tests.js` 全部通过（新增 `test/douyin_search_quality.test.js` 10 项——含 `a_bogus` 严格模式生成回归——与 `test/douyin_urls.test.js` 3 项，共 492/492）。无头 Edge mock 抖音搜索页 E2E（`%TEMP%/ldp-e2e/e2e-douyin-search.js`，CDP Fetch 拦截 `https://www.douyin.com/*`）10/10：缓存路径点中卡片显示 3 档（1080P 高清 / 720P 准高清 / 540P 标清）、无通用嗅探卡片、标题为点中视频；无缓存路径实际请求 `/aweme/v1/web/aweme/detail/?…aweme_id=<点中id>&a_bogus=<签名>` 并显示 3 档。沙箱内真实抖音搜索页在无头/有头 Edge 均无视频结果，需用户在 Edge 重载扩展后实测。

## v5.3.49 — 下载前提示文件名，保存弹窗可选其它画质重新下载（2026-12-22）

### 下载提示与画质选择
1. **下载面板提示文件名**：打开下载对话框时，卡片区下方新增 `.ldp-dl-savename` 行，实时显示「将保存为：<视频标题>.<扩展名>」，切换画质卡片时同步更新；对话框标题行同时显示「N 个画质」。点下载后，页面顶部进度条在下载阶段显示「正在下载：<文件名> · 状态」（`ensureDownloadTopBar` 新增 `setFileName`，`handoffDownloadToTopBar` 从任务表带入文件名）。
2. **下载任务携带元数据**：内容脚本新增 `previewDownloadName` / `downloadMetaFor` / `rememberDownloadChoice`（最近 12 个任务）——`jobFromOption` 之外，把视频标题、当前画质 id/label、全部可选画质列表（id/label/kind/height/codec/ext）和页面地址通过 `ldp:downloadJob` 的 `meta` 传给后台；后台新增 `normalizeDownloadMeta` 统一裁剪并存入 `downloadJobs` 与 `ldp:dljob:<jobId>`，`finalizeDownload` 创建保存会话时写入 `title / qualityId / qualityLabel / qualities / pageUrl`，`ldp:saveSessionGet` 一并返回。
3. **修复 finalizeDownload 竞态**：offscreen 的 `downloadFilesReady` 自主消息与 RPC 响应会同时触发 `finalizeDownload`；先到的一路把任务加入 `finalizingDownloads` 后，另一路立即返回，而 `startDownloadJob` 的 `finally` 随即删除内存任务与 `ldp:dljob:` 标记，导致获胜那一路在异步读取时拿不到 `tabId` 和 `meta`（保存弹窗标题与画质列表为空、tabId 为 -1）。现改为在函数入口、任何 `await` 之前同步快照 `downloadJobs` 中的 `tabId` 与 `meta`，竞态下元数据不再丢失。新增回归测试。
4. **保存弹窗显示视频名与全部画质**：`save.html` 新增 `#videoTitle`（「视频：<标题>」）与 `#qualities` 区域；`save.js` 新增 `renderQualities`，渲染全部画质卡片（当前画质高亮 `.is-current`、`aria-pressed="true"`、标记「当前画质」且禁用，其它可点击），`summary` 带上当前画质名（如「视频已下载完成 · 1080P · 10368K（…）」），音轨项显示「仅音频 · …」。
5. **弹窗内切换画质**：点击其它画质 → `ldp:saveQuality` → 后台 `switchSaveQuality` 校验会话与目标画质、结算旧会话、通过 `chrome.tabs.sendMessage` 向原页面发送 `ldp:saveQualityDownload`（带 `jobId/qualityId/qualityLabel/qualities`）；内容脚本 `startSavedQualityDownload` 用缓存的描述符/选项按目标画质重建任务并重新下载，新任务完成后弹出新的保存窗口（高亮所选画质），旧弹窗收到成功响应后自行关闭；原页面已关闭/刷新时后台恢复会话并返回 `page-unavailable`，弹窗提示重新点击下载。
6. **HLS 主播放列表枚举画质**：`pickVariant` 新增 `variantUrl` 精确匹配（`downloader.downloadHls` 透传 `source.variantUrl`）；offscreen 新增 `probeHlsVariants` 与 `hlsVariants` 消息（带 Referer，`video.twimg.com` 默认 `https://x.com/`）；后台新增 `ldp:hlsVariants` 转发；内容脚本新增 `probeHlsVariantsForOptions`（5 分钟缓存）与 `expandHlsOptions`，把 m3u8 master 中的每个清晰度展开为独立画质卡片（高度/码率/编码标注，已由直接 MP4 覆盖的高度不重复列出，探测失败保留原选项）。X/Twitter 页面现在除直接 MP4 外，还会列出 HLS 流内未被直接 MP4 覆盖的中间清晰度，点击即可下载对应码率版本。

验证：`python tools/build_content.py --check`、`node --check`（background/offscreen/content/save/engines）、`node tools/run_tests.js` 全部通过（新增 `test/hls_variants.test.js` 5 项、`test/save_quality_flow.test.js` 6 项以及 `test/save_dialog.test.js` 6 项，共 479/479）；无头 Edge 端到端实测（本地多画质页面 + HLS master）：下载面板显示「将保存为：…mp4」与 3 个画质（含 m3u8 展开的 480P），顶部进度条显示「正在下载：…mp4」，保存弹窗显示「视频：…」、当前 1080P 高亮禁用、其余两个可点；点击 720P 后旧弹窗关闭、页面重新请求 720P 文件、新弹窗高亮 720P，保存后下载目录得到对应 720P 文件（字节数与源一致），弹窗全部关闭（17/17 通过）。

## v5.3.48 — 下载完成后弹窗选择保存位置、可改文件名（2026-12-22）

### 下载保存
1. **根因**：此前引擎生成文件 blob 后，`finalizeDownload` 立即通过 `<a download>`（或回退 `chrome.downloads.download`）直接写进浏览器默认下载目录，中间没有选择位置和确认文件名的步骤。这类保存仍要经过浏览器的下载流程，装有 IDM 等下载扩展时可能被其接管/改名（文件名变成随机串或乱码），而且下载完成后无法先确认再落盘。
2. **新增保存弹窗**：`finalizeDownload` 在真正保存前创建保存会话（`ldp:save:<id>`，写入 `chrome.storage.session`），用 `chrome.windows.create({ type: 'popup' })` 打开 `save.html`（560×540）弹窗；列出每个待保存文件及其大小，文件名输入框预填引擎生成的标题并可直接修改（Windows 非法字符、保留设备名、首尾点与空格自动清理）。
3. **主路径完全绕开下载管线**：点击“选择位置并保存”调用 `showSaveFilePicker({ suggestedName })` 打开系统另存窗口（还能再次改名并选择任意文件夹），再用 `FileSystemFileHandle.createWritable()` + `fetch(blobUrl).body.getReader()` 逐块 `write()` 再 `close()`（Chromium 的 `FileSystemWritableFileStream` 不是标准 WritableStream，`pipeTo` 会抛 “parameter 1 is not of type 'WritableStream'”，无头 Edge 实测发现后改为手动读取循环），把已下载的 blob 直接流式写入目标文件。全程不触发 `chrome.downloads`，IDM 等扩展无法拦截、改名或写坏文件名，最终文件名就是用户确认的名字（中文等 Unicode 原样写入）。多个文件（如视频+音轨）改用 `showDirectoryPicker` 选择文件夹，逐个写入并自动避让重名（`名称 (1).mp4`）。
4. **保留“保存到下载文件夹”与回退**：次要按钮使用弹窗中改好的名字走原有 `saveDownloadUrl`（offscreen `<a download>` + `downloads.onDeterminingFilename` 兜底）；浏览器不支持弹窗/文件系统选择器或 `windows.create` 失败时，自动回退旧保存逻辑，下载不会失败。
5. **MV3 生命周期**：保存结果由 `handleSaveDecision` 事件驱动处理（picker 写入成功→回收 blob URL 并发 `done`；downloads→用改名后的文件保存并发 `done`；取消或直接关闭弹窗→回收 blob URL 并发 `cancelled`，原因写 `cancelled` 以免触发下载对话框的自动线路重试）。保存会话在存储中，service worker 在弹窗停留期间重启也能由新 worker 接续完成；重复消息与重复 finalize 均被去重；`pruneDownloadMarkers` 额外清理超过 24 小时的遗留会话及其 blob URL。
6. **页面进度提示**：等待用户确认保存位置时，页面顶部进度条显示“等待选择保存位置…”而不是停在“正在保存…”；保存完成后的 toast 与下载中心记录使用最终保存的文件名。

验证：`node --check`、`python tools/build_content.py`、`node tools/run_tests.js` 全部通过（新增 `test/save_dialog.test.js` 13 项，共 462/462）。

## v5.3.47 — 修复视频总结有时总结到其它视频（2026-12-21）

### 视频总结归属（AI 总结）
1. **通用页面不再忽略点击的播放器**：`selectMediaCandidate` 原来只对抖音绑定 `anchorVideo`，其它站点直接取整页候选里“第一个非 blob 音频 → 第一个非 blob 视频”，而 `scanMediaCandidates` 又把 webRequest/页面钩子/性能条目/JSON-LD/时间线 HTML 抓到的地址伪装成 `element: baseElement`（看起来已绑定），导致页面上有多个视频（信息流、推荐位、广告、预加载播放器）时选到别的视频。现在所有候选按归属排序：点击的 `<video>` 自身直链 → 站点钩子按当前视频 ID 校验的流（`siteVerified`，YouTube/B 站/快手）→ 与播放器同媒体 ID 的候选（X 海报缩略图 ID）→ 该播放器自身的 blob 流；只有整页仅一个播放器时才允许回退到页面级嗅探候选，否则宁可报错也不总结别的视频。
2. **抓包候选明确标记为未绑定**：`twitterDirectMediaUrls`（整页 HTML/脚本正则）、`pageDeclaredMediaUrls`、webRequest 抓包、`genericCapturedUrls`、性能资源条目的候选统一 `unbound: true` + `element: null`，不再冒充绑定到 DOM；SPA 切换路径（`syncCapturedMediaPage`）时清空内容脚本侧累积的抓包列表并通知页面钩子重置，避免旧视频地址残留。
3. **X/Twitter 媒体 ID 绑定**：从点击播放器的 `poster`/`src` 提取 `ext_tw_video_thumb/<id>` 等媒体 ID，只选用同一媒体 ID 的 `video.twimg.com` 候选，时间线其它推文/引用推文的地址不会再被选中。
4. **YouTube SPA 过期响应校验**：`youtubePlayerResponse`（内容脚本与 `site_hook.js`）改为优先实时播放器 `#movie_player.getPlayerResponse()`，并用 URL 中的 `v`/shorts/live/embed 视频 ID 校验 `videoDetails.videoId`，拒绝 SPA 切换后仍指向旧视频的 `window.ytInitialPlayerResponse`；`media_hook.js` 的 `LPS_YT_AUDIO`/`LPS_YT_SUBTITLE`/`LPS_YT_TRANSCRIPT`/`forceYtTimedText` 同步校验，`ytInitialData` 的 `currentVideoEndpoint.videoId` 与当前页不符时直接放弃，不再用上一个视频的字幕/音轨/转写。
5. **摘要缓存键与回显修正**：`videoIdentityFor` 增加 YouTube 视频 ID、X 媒体 ID 与 blob URL 身份，避免同页不同视频（尤其 `duration:0`）命中同一缓存；`applyCachedSummary` 对 `video` 类型改写 `videoOut/videoStatus/videoMeta/videoPercent`，不再把字幕流总结画到音视频面板元素上。

验证：`python tools/build_content.py`、`node --check`、`node tools/run_tests.js` 全部通过（新增 `test/video_summary_binding.test.js` 10 项，共 449/449）。

## v5.3.46 — 修复下载文件名被其它下载扩展清空（2026-12-21）

### 下载命名
1. **根因**：Chromium 规定，只要浏览器里任意扩展注册了 `downloads.onDeterminingFilename` 监听器，`chrome.downloads.download({ filename })` 传入的文件名就会被忽略；像 IDM Integration Module 这类扩展会调用空的 `suggest()`（`conflictAction` 为 `kNone`），若它的安装时间比 LinkDrag 更晚，就会把 LinkDrag 建议的文件名覆盖为空，浏览器随即退回由 blob URL 派生的 `<uuid>.mp4`。这与 LinkDrag 的标题清理逻辑和版本无关。
2. **改为 `<a download>` 触发保存**：`background.js` 的 `saveDownloadUrl` 优先请 offscreen 文档用 `<a href="blob:…" download="视频标题.mp4">` 点击保存；offscreen 文档是 blob URL 的创建者，`download` 属性直接成为浏览器的建议文件名，不会被其它扩展的空 `suggest()` 清空。offscreen 不可用或失败时仍回退到 `chrome.downloads.download`。
3. **兜底与生命周期**：保留 `onDeterminingFilename` 监听，对 LinkDrag 自己登记的 blob URL 再次给出 `{ filename, conflictAction: 'uniquify' }`；新增 `downloads.onCreated` 监听，把 download id 与 blob URL 绑定，确保 anchor 方式触发的下载在完成/中断后也能及时 `revokeObjectURL`，避免内存泄漏。

验证：`node --check`、`node tools/run_tests.js` 全部通过（439/439）；无头 Edge 端到端实测：仅加载 LinkDrag 与同时加载 IDM Integration Module 两种情况下，保存的文件名均为 `IPZZ-006 测试标题.mp4`（修复前带 IDM 时为 `<uuid>.mp4`）。

## v5.3.45 — 下载文件名清理补漏（2026-12-21）

### 下载命名
1. **视频总结面板的 HLS 遗留路径**：`downloadVideoFromSummary` 在站点 hook 没拿到选项、退回能力探测时，HLS 分支直接用原始页面标题当 `base`（`document.title`，未清理且不跳过裸站点名），导致从总结面板下载的文件名仍带 `… - Jable.TV`。现改为与对话框一致的 `cleanBaseDownloadName(item)`。
2. **通用站点标题清理增强**：标题任意位置的站点域名都会被去掉（`… - Jable.TV 在线观看`、`… | 站点名`、`Jable TV` 等）；由纯站点短语拼成的尾段（`免费在线观看高清完整版`、`HD中字`、`在线观看` 等）整体识别为装饰；保留 `Movie - v2.0`、`Movie - 4K.HEVC` 这类真实标题片段；会先剥离首尾多余的分隔符。
3. **截断标题升级**：`pickMediaTitle` 会扫描全部标题来源；当 `og:title`/站点描述符只给出截断的编号（如 `IPZZ-006`），而页面 `<title>` 是 `IPZZ-006 完整标题` 时，自动升级到更完整的标题；无关的描述符标题仍保持最高优先级。
4. **B 站命名与引擎兜底**：`bilibiliDownloadName` 也走 `mediaTitleForName`；引擎 `sanitizeName` 额外拒绝 Windows 保留设备名（`CON`、`NUL`、`COM1` 等，前缀加 `_`）并清理控制字符与末尾点/空格。

验证：`python tools/build_content.py --check`、`node --check`、`node tools/run_tests.js` 全部通过（436/436）。

## v5.3.44 — 下载引擎统一、通用站点/推特下载修复与运行时优化（2026-12-21）

### 下载
1. **统一到 offscreen 下载引擎**：新增 `extension/engines/`（`hlsplan.js`、`dash.js`、`mp4.js`、`mp2t.js`、`lame.min.js`、`downloader.js`），下载任务在 offscreen 文档里以扩展源发起（携带 cookies 与页面 Referer），绕开页面 CORS；支持 HLS（主/媒体列表解析、AES-128 解密、TS→MP4 重封装）、DASH（音视频分别下载并合流，音频任务只取音频轨）以及无扩展名 CDN 地址的范围请求探测。
2. **通用站点与 X/Twitter**：`jable.tv` 这类无扩展名直链/播放列表由嗅探与引擎探测识别，不再因为 URL 没有 `.mp4`/`.m3u8` 后缀而静默失败；X/Twitter 走 syndication 元数据回退并列出全部可用码率；站点描述符 → 画质选择 → 下载对话框 → 任务队列（进度、暂停/继续/取消、任务中心）形成统一链路。
3. **旧下载路径全部改为委托新引擎**：`proxyDownload`、`downloadDashStream`、`downloadHlsStream`、`prepareAndSave`、`requestMediaDownload` 不再各自持有页面级 fetch、HLS 分片拼接或 DASH 清单 RPC，统一调用 `runEngineSourceJob`；删除后台 `ldp:proxyDownload`、`ldp:dashManifest`、`ldp:hlsPlaylist`、`ldp:hlsSegment` 处理器、`resolveDashManifest`/`resolveHlsSegments` 与 offscreen 旧代理，仅保留 `ldp:downloadMedia`（浏览器直接下载）作为最后兜底。

### 运行时与工程化
4. **内容脚本拆分**：`tools/build_content.py` 额外生成 `extension/frame_bridge.js`（子框架提前返回，仅保留共享前缀），`content.js` 只在顶层运行，子框架开销显著降低。
5. **后台嗅探按需化**：`onHeadersReceived` 改为按标签页注册/注销（`enableHeaderSniffing`/`disableHeaderSniffing`），导航或关闭标签页即释放；抓包持久化只写发生变化的标签页。
6. **常驻定时器按需运行**：会话持久化（20s）与总结背景同步（700ms）改为随窗口出现启动、最后一个窗口关闭后自停。
7. **可靠性与安全加固**：offscreen 的 object URL 改为等 `chrome.downloads.onChanged` 报告完成/中断后再释放；MAIN world hook 消息增加每文档随机 token（`LPS_HOOK_HELLO` 握手 + 回复/推送回显）；`siteDomain` 支持 `com.cn`、`co.jp`、`com.au`、`com.br`、`co.uk` 等两段式公共后缀。
8. **工程化**：新增 `package.json`（`build`/`check`/`test`/`verify`）、跨平台测试运行器 `tools/run_tests.js`、`.github/workflows/ci.yml`；`release.yml` 在发布前执行构建一致性检查与单元测试，并校验 tag 与 `manifest.json` 版本一致、从 `CHANGELOG.md` 提取发布说明。
9. **下载自动按视频标题命名**：保存时自动以视频标题作为文件名；清除页面标题里的站点装饰（`… - Jable.TV`、`Jable.TV - …`、`… | 在线观看`、`… - YouTube` 等，保留 `- v2.0`、`4K.HEVC` 这类真实标题片段）；描述符或页面标题只给出站点／品牌名（如 `Jable.TV`）时逐级回退到视频信息标题、绑定标题、`og:title`、`document.title`、`h1`，全部不可用才退回 `video`；统一对话框命名与 `cleanBaseDownloadName` 旧兜底路径共用同一套清理逻辑。

验证：`python tools/build_content.py --check`、`node --check`、`node tools/run_tests.js` 全部通过（434/434）。

## v5.3.9 — 长视频总结不再写到一半就停（2026-11-14）

1. **根因**：流式总结请求写死了 `max_tokens: 1400`（非流式对话、媒体总结分别是 1400 / 2200）。接近 30 分钟的视频，模型写到一半就撞上长度上限，返回 `finish_reason: "length"`，流自然结束 —— 面板上看起来就是「总结到一半停了」。
2. **提高预算**：三条路径统一为 `maxTokens`（默认 **4096**，可在请求里通过 `maxTokens` 覆盖，夹在 512–8192）。
3. **自动续写**：流里解析 `finish_reason`，若为 `length` 就带着已输出的尾部内容再发一轮「接着中断处继续写、不要重复」，最多续 2 轮；续写期间面板提示「输出达到长度上限，正在自动续写…」。
4. **去重重启**：部分模型续写时会从头重述，收到的新片段若与已输出尾部有 ≥12 字重叠，只追加重叠之后的部分。

验证：单元测试 **358/358**（51 个文件），新增 `test/stream_continuation.test.js`（4）。


## v5.3.8 — 贴边按钮跟随方向 / 追问写进长图 / 悬停按钮即时收起（2026-11-14）

1. **贴边按钮跟随窗口所在边**：窗口停靠右侧时贴边页签在右边缘、箭头朝右（`展开 ›`），停靠左侧时全部镜像（`‹ 展开`、圆角与投影方向、收起按钮的 `‹ / ›` 一起翻转）；停靠方式变化或自由拖动结束后会重新摆放，不再固定在右边。
2. **追问写进导出的长图**：`summaryLongImagePayload` 会把 `followupHistory` 追加为「## 追问记录」章节，按 `**问：** / **答：**` 交替输出（最多 24 轮），网页/视频/音视频总结导出的长图都带上追问内容。
3. **视频上的悬浮按钮即时收起**：指针离开右上角热区后的收起延时从 1000ms 降到 **120ms**（只吸收按钮与播放器之间 2px 空隙的那一帧），按钮自身的 mouseleave 从 800ms 降到 140ms。移开就消失，不再等一秒。

验证：单元测试 **354/354**（50 个文件），新增 `test/summary_edge_followup.test.js`（3）。


## v5.3.7 — 时间戳小点不再错位（2026-11-14）

1. **根因**：章节没有自带时间戳时，会用「标题与字幕的二元组重合度」去字幕里找起点。一段话里常有和标题相同的泛用短语（比如开场就提到「核心观点」），于是**多个 cue 同分**，旧代码取「分数更高才替换」= 永远取**最先出现**的那个，章节就被拽回第 3 分钟，小点显示 `03:xx`。
2. **匹配加严**：三元组权重 2、二元组权重 1，要求总分达到阈值（最多 6 分）；**出现并列最高分时判定为歧义，直接放弃匹配**，交给按章节位置估算。
3. **顺序兜底**：估算/匹配得到的起点必须**单调递增**——若比上一节还早 20 秒以上，改成「位置估算」与「上一节 + 60 秒」的较大值，并标注为估算；同时把结果夹在视频时长内。于是 30 分钟的视频里小点稳定是 31、32…，不会突然跳回 03。
4. 新增回归测试：并列短语返回 `null`（不跳回）、唯一匹配仍精确命中、短标题回落估算、两个渲染阶段都走 `deriveStart`。

验证：单元测试 **351/351**（49 个文件）。


## v5.3.6 — 追问按钮/回车终于能提交了（2026-11-14）

1. **根因**：追问输入框外层为了隔离 IME / 语音输入 / 全局快捷键，对 `keydown`、`click`、`pointerdown` 等 22 种事件注册了**捕获阶段**的 `stopPropagation()`。捕获阶段在目标之前触发，于是事件根本到不了按钮自己身上 —— 「追问」按钮的点击和输入框的回车都成了空转，只有默认的文本编辑不受影响，看起来就是「能打字但点了没反应」。
2. **修复**：捕获阶段改成「**来自本组件控件（输入框 / 追问按钮）的事件一律放行**」，其余事件继续拦截；再在外层用**冒泡阶段**补一次 `stopPropagation()`，既不影响按钮与回车，也不会把全局快捷键/手势处理器扯进来。
3. 新增单元测试 `test/followup_click.test.js`（2）与真实扩展 e2e `tools/e2e_followup_click.js`（5）：打开带追问框的总结窗口 → 输入文字 → 真派发 click → 断言输入框被清空、列表里出现「提问 + 回答」两条。

验证：单元测试 **349/349**（49 个测试文件）；追问点击 e2e 5/5。


## v5.3.5 — 视频按钮回到「默认隐藏，鼠标移到右上角才出现」（2026-11-14）

1. **改正上一版的方向**：v5.3.4 把按钮做成了常驻，这一版按原本的设计改回来——默认不显示 `下载视频` / `AI 总结`，只有指针进入画面右上角的热区才出现；指针离开热区后 1 秒收起，停在按钮上时会续命，不会闪。
2. **热区跟着播放器走**：热区由 `videoAICornerRect` 按播放器壳（`videoShellRect`）的右上角计算，宽为播放器宽度的 40%（220–380px）、高为 22%（84–140px）；YouTube 暂停时 `<video>` 被挪到播放器上方，旧逻辑在那里永远碰不到按钮，现在按播放器盒照样能触发。
3. **删掉常驻逻辑**：移除 `videoAIPin`、`primaryVideoForOverlay`、`scanVisibleVideo`、`videoAISummaryPanelOpen`、`videoAIInOwnUi` 与 `mouseover` / `mouseout` 监听，`mousemove` 是唯一触发源（120ms 节流）；点击按钮后按钮隐藏，指针再回到右上角会重新出现。
4. 新增 `test/video_overlay_pin.test.js`（10）覆盖热区几何与源码契约；`probe/video_hover_e2e.js` 在本地页、YouTube、B站 各 5 项断言全部通过。

实测（真实扩展，headless Edge 1400×1000）：本地 960×540 页面、YouTube `watch?v=aqz-KE-bpKQ`、B站 `video/BV1GJ411x7h7` 三处都验证了「默认隐藏 → 画面中央仍隐藏 → 右上角出现 → 停在按钮上保持 → 移开 1 秒后隐藏」。

验证：单元测试 **347/347**（48 个测试文件）。

## v5.3.4 — 视频上的「下载视频 / AI 总结」按钮默认常驻（2026-11-14，方向已被 v5.3.5 调整）

1. **主播放器上的按钮默认可见**：旧版只有把鼠标移到视频右上角那一小块才会显示，移开约 1 秒又消失 —— 显示完全依赖 `mousemove` 的几何判定，而每一条隐藏路径又都是指针离开。现在页面加载、`loadedmetadata`、`play`、标签页重新可见时都会扫描页面，挑出**屏幕上面积最大、至少 320×180、且占视口 12% 以上**的那个 `<video>`（正在播放的权重 ×1.6，所以时间线上的一排缩略图不会中招），把按钮常驻在它的右上角；`videoAIPin` 记住这个播放器，鼠标进出都不再收起按钮。
2. **给自家面板让位**：总结面板打开时按钮主动隐藏（不压在面板上），关掉面板后按钮立刻回来；点击按钮后按钮隐藏、pin 保留，看完总结回到视频还能继续点。
3. 悬停逻辑保留作兼容（抖音等会替换播放器的站点），但有 pin 时全部让位；设置里两个功能都关掉时 pin 直接清空。
4. **视频元素被挪出播放器盒的站点也能定位**：YouTube 暂停时 `<video>` 停在 `#movie_player` 上方整整一个播放器的高度（实测 `top: -458`，只有底部 68px 还在屏幕里），画面上看到的是封面而不是元素本身。旧逻辑按「是否与视口相交」判断可见，可见面积只有 68px 高，过不了 30% 阈值 → 按钮根本不出现。现在 `videoShellRect` 先算**可见比例**，不足 30% 就向上找 4 层内尺寸相近（0.8–1.6 倍）且真正在屏幕里的祖先盒，用它来判断资格、摆放按钮。
5. 新增 `test/video_overlay_pin.test.js`（10）：主播放器选择（大屏/小窗的 12% 阈值、播放优先、自家 UI 与不合格视频排除）、「pin 绕过指针门控、5 处悬停收起全部让位」的源码契约，以及 `videoShellRect` 的三种盒子（停在上方的元素、完全可见的元素、没有合适祖先时退回原盒）。

实测（真实扩展，headless Edge 1400×1000）：本地 960×540 播放页打开 2.6 秒内按钮即出现在视频右上角，指针移到页面底部 1.7 秒后按钮仍在；YouTube `watch?v=aqz-KE-bpKQ` 同样的三项检查全部通过（下载 left 865 / AI left 773，top 均为播放器 top+9）。

验证：单元测试 **347/347**（48 个测试文件）。

## v5.3.3 — 长图既保存也复制、长图里不再有可点击的时间戳、总结过程中就出目录（2026-11-14）

1. **导出长图现在会真的存成文件**：旧逻辑在「写剪贴板成功」之后直接 `return`，所以只会弹一句「已复制到剪贴板」，下载目录里什么都没有。现在**保存与复制并行**（`Promise.all([copyTask, saveTask])`），提示按实际结果区分：长图已保存，并已复制到剪贴板 / 长图已保存（无法写入剪贴板）/ 已复制到剪贴板，但保存失败 / 长图导出失败。
2. **长图里不再出现时间戳**：总结正文里的 `[00:12]` 是面板中的**跳转按钮**，画进 PNG 之后就只是一串无法点击的噪音。渲染长图前统一剥离 `[mm:ss]`、`【h:mm:ss】`、时间区间（`[00:10-00:50]`、`[00:10→00:50]`）、`（03:00）`、行首裸时间；顶部的导出时刻（旧版打印的是 UTC，比本地时间慢 8 小时）也一并去掉，只留「共 N 字」；剥离后紧跟中文标点的空格会收掉，不会留下「流程。 先交代背景」这种空档。正文里的普通数字（`1.5 倍速播放`、`共 12 条结论`）不受影响，代码块保持原样。
3. **总结还在流式输出时就显示目录**：媒体/音频总结的流式渲染从来没调用过 `refreshStreamingSummaryToc`，而所有流式路径里的自动滚动（`scroller.scrollTop = …`）又被当成「用户正在滚动」，把目录刷新挡在 300 ms 退避里 —— 于是整场总结期间目录都不出现，直到结束后最后一次渲染才补上。现在程序滚动与用户滚动分开记账（`_tocAutoScrollAt`，150 ms 静默），视频 / 媒体两条流式路径每渲染一屏就同步目录与吸顶图标；目录条目改为按位置**实时解析**，流式重绘后标题节点被替换也不会让图标消失、点击也不会跳到已脱离文档的旧标题上。
4. 新增 `test/summary_ui_533.test.js`（8）；`test/image_export.test.js`、`test/timestamps.test.js`、`test/summary_toc_download.test.js` 跟进新行为。

验证：单元测试 **337/337**（47 个测试文件）。

## v5.3.2 — 抖音音视频总结不再卡 3 分钟、也不再拿背景音乐当音轨（2026-11-13）

1. **不再先整段下载高清视频**：音视频总结里的「本地解码/采集」对抖音永远不划算 —— 它会把当前画质（1440P、十几分钟的视频两三百 MB）整段下载再解码，旧逻辑在这里先耗掉 200 秒超时，才轮到 MSE 音轨和直链。现在抖音直接跳过这一步。
2. **背景音乐不再冒充视频音轨**：抖音/TikTok 的描述符里都会带一条「背景音乐」，而转写源把音频项排在视频项前面，于是拿 BGM 去转写 —— 出来是歌词或空文本，这正是「正在从抖音直链提取音轨」之后一直失败的原因。现在音乐项标记 `role: 'music'` 并被转写源排除，改为按**高度从低到高**优先选最小的混流 MP4（540P）：下载小、解码快、人声完整。
3. 抖音长视频（> 20 分钟）不再被「视频较长」提前拦下：先走 MSE/直链，失败才考虑录制。
4. 新增 `test/douyin_summary_sources.test.js`（6）。

实测（真实抖音页面 + 真实扩展 + 本地 mock AI 服务）：12 分 39 秒的视频，从点击到出总结 **约 13–18 秒**；其中「540P 直链下载 → 离线解码 → 3 段 ASR」全链路 6 秒。同一页面在旧逻辑下会先空等 200 秒，然后因为只拿到背景音乐而失败。

验证：单元测试 **329/329**（46 个测试文件）。

## v5.3.1 — 保留 CDN 原始 MP4，修复「下载下来别的播放器打不开」（2026-11-12）

1. **不再重封装本来完整的 MP4**：X（以及 Instagram / TikTok / 抖音等）给的是 progressive MP4（`ftyp` + `moov` + `mdat`，音视频同文件）。旧逻辑只要看到「轨道数 > 1」就调用 `mp4.build()` 重建 `moov`，结果丢掉 `edts/elst` 编辑列表、`udta/meta` 元数据并重排 `stco` 分块表 —— Chrome 能容忍这种文件，但 Windows Media Player、照片、微信、剪辑软件会直接拒绝播放。现在只有**分片（fragmented / moof）**输入才重封装，CDN 直链文件逐字节原样保存。
2. 实测同一条推文的 720P 文件：修改前 12,075,876 字节、`moov` 61,134 → 42,392；修改后与 CDN 文件**完全一致**（12,094,626 字节）。Edge 里真实解码 2.45 秒 / 58 帧、画面非黑；4K、HLS 选项同样可播。
3. 新增 `test/remux_progressive.test.js`（4）：progressive 多轨 MP4 必须逐字节保留、分片输入仍要转成 progressive、两路合流仍正常。

验证：单元测试 **323/323**（45 个测试文件）。

## v5.3.0 — 推特 / 油管下载真正可用，保存文件名改用视频标题（2026-11-12）

1. **YouTube 下载**：网页播放器已经全面改成 SABR 流 —— `ytInitialPlayerResponse.streamingData` 只剩 `serverAbrStreamingUrl`，`formats` / `adaptiveFormats` 里**一个 `url` 都没有**（旧代码读到的是空列表或签名加密项），所以点「下载视频」必然失败。现在改为在页面内直接请求 `youtubei/v1/player` 的 **VISIONOS 客户端**（`X-YouTube-Client-Name: 101`、客户端版本 `1.02`、`credentials: include`）：返回**无需解密、可直接下载**的直链，实测覆盖 144P–8K/60fps、AVC/AV1；音轨取最高码率 MP4（AAC）与视频轨在浏览器内合流。VISIONOS 不可用时自动退回页面响应 / HLS / 已捕获地址的旧路径，并保留 HLS 清单作为最后兜底。
2. **X / Twitter 下载**：`cdn.syndication.twimg.com/tweet-result` 的 `token` 必须由推文 ID 推导（`((id / 1e15) * π).toString(36)` 去掉 `0` 与小数点），旧代码传的是 ID 后 6 位，接口直接 4xx；而且该域名只允许 `platform.twitter.com` 跨域，页面里即使修好 token 也读不到响应。现在由后台 Service Worker（带 host 权限、不受 CORS 限制）请求，取出**全部 MP4 清晰度**（含 4K）、HLS 清单、推文正文与封面；页面 hook 找到的地址只作为备用。
3. **文件名为视频标题**：下载名一律优先用 `descriptor.title`，并清掉站点装饰（`- YouTube`、`NASA on X: "…"`、`…_哔哩哔哩_bilibili`、`… | Twitter`）和 `t.co` 短链；视频角标、总结窗口的快捷下载走同一套清理，不再出现整页标题当文件名的情况。
4. **测试**：新增 `test/youtube_visionos.test.js`（10）、`test/twitter_syndication.test.js`（9）、`test/download_name.test.js`（7）；fixture 均取自真实响应（YouTube VISIONOS 播放器响应、X tweet-result），`test/source_slice.js` 提供从大脚本里切函数的公共工具。

外网实测：VISIONOS 直链 `302 → 206` 取到 fMP4 字节；X MP4 变体 `206` 取到 `ftypisom`；tweet-result 用推导 token 返回 200 与 6 条 variants。

验证：单元测试 **319/319**（44 个测试文件）。

## v5.2.0 — 总结长图里的 Markdown 表格改成真正的表格（2026-11-11）

1. **表格解析**：连续的 `|` 行合并成一个表格块，保留**表头 / 数据行 / 每列对齐方式**（`:---`、`:---:`、`---:`），表头分隔行不再当作数据；
2. **表格渲染**：按内容计算列宽并自动适配 1080px 画布，绘制表头底色、行分隔线、列分隔线、外边框、单元格内边距，支持单元格内换行并按行高自适应，列对齐（左/中/右）生效；
3. 表格宽度不再溢出画布，长文本单元格会换行而不是被裁掉。

参考渲染效果见 `test/long-image.png`（`tools/e2e_long_image.js` 生成）。

验证：单元测试 **293/293**；长图排版 e2e 8/8；整页截图 7/7；停止 7/7；视频 15/15；图片 7/7。


## v5.1.0 — 总结长图的 Markdown 排版修复（2026-11-11）

1. **列表缩进**：项目符号/序号放进独立的左侧栏位，换行后的文字与首行文字对齐，不再和圆点挤在同一列；支持 1/2 级嵌套缩进；
2. **编号列表对齐**：`1.` 与 `10.` 右对齐在同一栏位，长短序号不再参差；
3. **标题色条**：蓝色竖条高度按标题实际行数计算，多行标题不会只覆盖第一行；
4. **引用块**：蓝色竖条同样按整段高度绘制；
5. **表格**：表头分隔行（`| --- | --- |`）不再被当成数据行渲染；卡片高度随换行行数增长，文字不会顶到边框；
6. **代码块**：原来每行都画在同一基线上导致文字重叠，现在逐行下移；
7. **行内标记**：只剥离成对出现的 `**`/`__`/`~~`/`*斜体*`，`snake_case`、`2*3` 这类内容不再被吃掉；
8. **顺带修一个真实缺陷**：从总结库导出长图时（没有总结窗口的纯数据记录）`toast` 会抛错，现在报告路径带回退。

新增 `tools/e2e_long_image.js`：用固定 Markdown 渲染长图并从剪贴板取回校验（8 项检查）。

验证：单元测试 **292/292**；长图排版 e2e 8/8；整页截图 7/7；停止 7/7；视频 15/15；图片 7/7。


## v5.0.0 — 导出的图片默认进剪贴板（2026-11-11）

1. **网页整页长截图 / AI 总结长图 / 总结库导出长图**，生成后**默认复制到系统剪贴板**，不再下载文件；
2. 复制成功会提示「已复制到剪贴板」（长截图还会带上屏数与尺寸），可直接 `Ctrl+V` 粘到微信、Word、飞书等；
3. 复制走三条路：页面 `navigator.clipboard.write` → 扩展 offscreen 文档写入 → 最后才退回下载文件，任何一条成功就提示成功；
4. 只有在**完全无法写剪贴板**时才会退回下载，并明确提示「无法写入剪贴板，已改为下载」。

验证：单元测试 **291/291**；整页截图 e2e 7/7（断言"不再下载"+"剪贴板里确有图片"+"尺寸正确"）；长截图停止 e2e 7/7（停止后剪贴板里是较短的长图）。


## v4.9.0 — 进度条常驻 + 视频按钮悬停显隐（2026-11-11）

1. **进度条不再每帧消失**：只在第一帧隐藏一次进度卡，之后的帧保持可见；拼接时跳过卡片所在的那条顶部区域（已由上一帧覆盖），所以卡片既**全程可见**又**不会出现在长图里**；
2. **视频上的「AI 总结 / 下载视频」按钮改为纯悬停显隐**：很多播放器把控件画在 `<video>` 上层，`mouseover` 到不了视频元素，按钮因此不出现；现在按**几何位置**判断指针是否在视频区域内，进入即浮现，移开 0.5 秒内收起；
3. 移除未采用的独立进度窗口方案，避免多开一个弹窗。

验证：单元测试 **289/289**；整页截图 e2e 6/6；长截图停止 e2e 7/7；MSN 真实文章页 1280×3634、无进度条残影。


## v4.8.0 — 长截图改为后台驱动（参考 long-screenshot 架构，2026-11-11）

1. **一次消息完成整页截图**：内容脚本只发一个请求，后台自己用 `chrome.scripting` 滚动页面、用 `captureVisibleTab` 逐屏抓取；不再每帧来回发消息（这正是「整页截图消息没有返回」的根源）；
2. **读回真实滚动位置**：每帧从页面取 `window.scrollY` 作为拼接坐标，被吸顶/自定义滚动条限制时也不会错位或重复；
3. **80% 步长 + 20% 重叠**：和 long-screenshot 一样用重叠拼接，帧间轻微布局变化不会留下空白条；
4. **进度由后台汇报**：每一帧通过 `ldp:captureProgress` 更新页面顶部进度条，「停止」通过 `ldp:captureStop` 立即中断；
5. 保留内容脚本逐帧截图作为兜底路径（后台不可用时自动切换）；
6. 固定/悬浮元素在开始前统一隐藏，扩展自身 UI 由后台在每次快门瞬间隐藏，避免被拍进长图。

验证：单元测试 **288/288**；整页截图 e2e 6/6；长截图停止 e2e 7/7。


## v4.7.0 — 长截图进度条 + 后台无响应定位（2026-11-11）

1. **贴边进度条**：截图时页面中上方出现常驻卡片 —— 标题「正在截取第 N/M 屏…」、进度填充条、「停止」按钮；每帧之间主动停留约 0.4 秒（captureVisibleTab 本就限流 2 次/秒），进度条因此是稳定可见的，不再一闪而过；
2. **区分「扩展已更新」**：内容脚本启动时检查 `chrome.runtime.id`，扩展重载后残留的旧脚本会直接提示「扩展刚刚更新过…请刷新本页后再截图」，不再报含糊的“消息没有返回”；
3. **截图消息看门狗**：单次截图请求 6 秒无响应即判失败并带上原因（后台休眠/被限流/旧脚本）；
4. **连续失败快速中止**：连续两帧失败就停止整轮截图，不再空转几十秒；
5. 实测 MSN 真实文章页：进度条可见并递增，输出 1280×3634 的当前文章长图。

验证：单元测试 **288/288**；整页截图 e2e 6/6；长截图停止 e2e 7/7。


## v4.6.0 — 长截图只截当前文章（2026-11-11）

1. **按文章边界截图**：优先使用页面上的 `<article>` / `articleBody` / `.article-body` 等容器，取**文档顺序第一个**合格的文章，截到它的末尾为止；MSN 这类「正文下面直接排下一篇」的页面不会再把你没看的文章拍进来；
2. **标题快照**：文件名在点击瞬间取 `document.title`，不再因为页面后续改写标题而把图存成另一篇文章的名字；
3. **保存改走 downloads API**：先让后台用 `chrome.downloads.download` 存 PNG，失败才退回页面内 `<a download>`；避免部分站点沙箱化下载导致"提示成功但没有文件"；
4. 截图失败时响应里带具体原因，界面提示同时显示。

实测（MSN 真实文章页）：1280×3634，只包含当前文章，文件名正确，下载状态 complete。

验证：单元测试 **286/286**；整页截图 e2e 6/6；长截图停止 e2e 7/7。


## v4.5.0 — 长截图可随时停止 + 冻结页面高度（2026-11-11）

1. **停止按钮**：截图过程中进度卡右侧新增「停止」，点击后立即停止滚动并立刻导出已截到的部分；
2. **Esc 也能停**：与按钮走同一套取消逻辑；
3. **停止也一定有图**：如果第一帧都没截完就停止，会退回「截当前视口」再导出，不会白跑一趟；
4. **冻结页面高度**：点击截图时记下页面高度，只截到这条线为止；连续阅读/自动拼接下一篇的页面，后续自动加载的文章不会进长图；
5. 画布高度改为按**实际截到的帧**计算，提前停止不会留下大片空白；
6. 停止后仍完整恢复滚动位置与被隐藏的固定元素。

验证：单元测试 **286/286**；长截图停止 e2e **7/7**（停止导出、停止后更短、页面还原、自动拼接页只截原高度）；整页截图 e2e 6/6。


## v4.4.1 — 整页截图权限失败修复（2026-11-11）

1. **工具栏入口先关闭弹窗再截图**：`captureVisibleTab` 只在标签页所在窗口有焦点时可用，弹窗占着焦点会被浏览器拒绝；现在点击后立即关闭弹窗再开始截图；
2. 后台截图增加重试（最多 3 次，指数退避），瞬时的「窗口未聚焦 / 合成器未就绪」不再让整次截图失败；
3. 内容脚本再包一层重试（最多 4 次），并把**真实失败原因**带到界面提示里，不再统一显示“浏览器拒绝了网页截图权限”；
4. 页面处于后台（`visibilityState === 'hidden'`）时直接给出可操作提示，不发起无效截图；
5. 新增 `activeTab` 权限（与 `<all_urls>` 并存），兼容把 `captureVisibleTab` 绑定到该权限的浏览器版本；
6. 截图流程在真实窗口（非 headless）下也通过端到端验证。

验证：单元测试 **284/284**；整页截图 e2e **6/6**（headless + 真实窗口各跑一遍）。


## v4.4.0 — 整页长截图 + 总结导出长图（2026-11-11）

### 整页长截图（新）
1. 一键从页面顶部滚动到底部，逐屏调用 `chrome.tabs.captureVisibleTab`，再在 Canvas 里按滚动偏移拼成一张完整长图；
2. 第一次截图之后自动隐藏 `position:fixed` / `sticky` 节点，页头、悬浮按钮不会在长图里重复；
3. 截图瞬间把扩展自己的影子根设为 `visibility:hidden!important` 并把进度卡从 DOM 摘除，胶囊/提示条不会被拍进去；
4. 截图期间隐藏滚动条，长图里没有重复的滚动条轨道；
5. 结束时恢复滚动位置与所有被隐藏的节点；
6. 入口：工具栏「整页长截图」、命令面板「整页长截图」、快捷键 `Alt+Shift+T`、消息 `ldp:capture-fullpage`；
7. 超大页面自动限制到 40 屏 / 16384px，按比例缩放，避免 Canvas 上限崩溃。

### 总结导出长图
8. 网页总结、视频总结、音视频总结的操作栏新增「导出长图」，Canvas 现场排版 1080 宽手机长图（2x 高清）；
9. 支持标题、来源、日期、Markdown 标题、段落、列表、引用、代码块、表格、分隔线；
10. 总结历史详情同样可以「导出长图」。

验证：单元测试 **284/284**；整页截图 e2e **6/6**（900×2150 真实长图、页头只出现一次、滚动位置恢复）；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7。


## v4.3.0 — 总结导出手机长图（2026-11-11）

1. 网页总结、视频总结、音视频总结的操作栏新增「导出长图」；
2. 使用 Canvas 现场排版为 1080 宽的手机长图（2x 高清，超长自动降为 1x），不依赖截图或外部库；
3. 支持标题、来源、日期、Markdown 标题、段落、列表、引用、代码块、表格和分隔线；
4. 总结历史详情也新增「导出长图」；
5. 长图直接走浏览器下载，文件名使用总结标题 + `-长图.png`。

验证：单元测试 **278/278**；图片导出静态专项通过。


## v4.2.2 — 清洗模型输出里的 Infinity None 时间戳（2026-11-11）

1. 总结正文渲染前增加清洗：`Infinity None`、`Infinity:NaN`、`[Infinity]`、`NaN 秒` 等模型占位时间统一替换为 `00:00`；
2. 流式生成、完成态、追问、历史详情、Markdown 导出共用同一套清洗；
3. 不影响正常的 `Infinity` 数学概念句子，只有时间戳形态会被替换。

验证：单元测试 **277/277**；时间戳与 Markdown 专项通过。


## v4.2.1 — 修复时间戳显示 Infinity/NaN（2026-11-11）

1. `summaryTimeText` 对 `Infinity` / `NaN` / 负数统一输出 `00:00`，不再出现 `Infinity`；
2. 字幕 cue 的 `start` 必须是有限值，否则不参与章节时间匹配，避免生成 Infinity 时间戳；
3. 总结时长计算只接受有限正数；`Infinity` 不再传给章节估算。

验证：单元测试 **276/276**；时间戳专项测试通过。


## v4.2.0 — 抖音短片的 Infinity 时长与音轨优先（2026-11-11）

1. `Infinity`/`NaN` 媒体时长统一归一化为 0，不再把 2 分钟视频误判成“Infinity 分钟长视频”，也不会再抛“视频较长（Infinity 分钟）”；
2. 视频总结统一先向站点 hook 要**独立音频流**（抖音/YouTube 等），音频流比整段视频小得多，避免 offscreen `decodeAudioData` 对含视频的 MP4 报 “Unable to decode audio data”；
3. 只有在独立音轨不可用时才回到视频链路/本地采集；
4. 远程失败原因会保留并展示，不再在真正调用 API 前误报未配置；
5. 长视频仍保留 3 分钟本地采集上限与 5 分钟总结看门狗。

验证：单元测试 **276/276**；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7。


## v4.1.0 — 长视频优先转写音轨，不再误报未配置 API（2026-11-10）

1. `requestDescriptorTranscript` 现在会同时读取站点 hook 的 **独立音频流**，并优先于视频文件尝试；30 分钟视频不会再拿整段视频去撞 110MB 上限；
2. 抖音等 blob/MSE 长视频先走站点直链音频转写，再决定是否失败，不会在真正调用远程 API 前就抛出“请配置 API”；
3. 失败提示带上远程转写的真实原因（HTTP 状态、超时、文件过大等），方便判断是 Key/接口问题还是站点问题；
4. 长视频的本地实时采集不会再启动，避免十几分钟无响应。

验证：单元测试 **275/275**；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7。


## v4.0.0 — X/Twitter 与 YouTube 下载、流式目录（2026-11-10）

参考 `cshuangyy/videdown` 的站点支持思路（公开 X syndication 元数据、YouTube Android player 响应），补齐浏览器内可行的实现：

1. **X/Twitter**：页面没有 og:video/blob 播放器时，调用公开 `cdn.syndication.twimg.com/tweet-result` 读取原始视频 variants，并复用内容脚本嗅探到的资源 URL；
2. **YouTube**：Web 播放器只给签名/加密地址时，回退到 Android InnerTube player，取得直链视频/音频，并补充 HLS/DASH 清单选项；
3. 站点 hook 返回空 options 时，自动使用页面内嗅探到的媒体构建兜底下载项，不再直接显示“无法下载”；
4. **流式总结目录**：总结生成过程中每出现新的标题就重建一次 TOC，并保持滚动位置；当前标题置顶在生成中也可用，不再等到 AI 完成；
5. 滚动时跳过 TOC 重建，避免之前的闪烁问题。

验证：单元测试 **274/274**；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7；UX 12/12。


## v3.9.0 — 抖音视频总结不再卡在本地音频（2026-11-10）

1. 抖音 MSE/blob 候选不再先 `fetch(blob:)` 取整段视频，直接进入 MSE 音轨分片路径，避免 blob 没有文件时永久等待；
2. 本地实时采集上限 3 分钟，超过 20 分钟的视频直接给出可操作提示；
3. 视频分支状态立即推进为「正在准备视频音轨」，不再停在「已找到视频，正在准备本地音频」；
4. 远程转写失败会显示原因再转本地；
5. 整个音视频总结管线增加 5 分钟看门狗，任何一步卡住都会结束并给出超时提示。

验证：单元测试 **269/269**；网页总结 8/8；视频/下载 15/15。


## v3.8.0 — 视频本地音频准备不再卡住（2026-11-10）

1. 视频总结在进入本地实时采集前，先尝试后台音轨解码 + ASR（适用于带音轨的 MP4）；
2. 本地实时采集上限从最长 35 分钟降到 **3 分钟**，并每 15 秒显示「已等待 N 秒」；
3. 超过 20 分钟的视频，如果远程转写不可用，会直接给出可操作提示，不再启动长达十几分钟的本地采集；
4. 远程转写失败时明确显示原因，再转本地兜底；
5. 视频分支一开始就把状态从“已找到视频，正在准备本地音频”推进到“正在准备视频音轨”。

验证：单元测试 **268/268**；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7。


## v3.7.0 — 远程分段转写不再无限卡住（2026-11-10）

1. 远程分段转写增加每 15 秒的状态刷新：「已等待 N 秒」，不再是一直不变的“正在远程分段转写”；
2. 内容侧 180 秒、后台 210 秒硬超时，超时后立即返回失败并走本地音频/字幕兜底，不会等 15 分钟；
3. 后台调用 offscreen 转写也加了独立超时，避免 offscreen 失联时消息永远不返回；
4. 离线音频解码增加 90 秒超时，避免 `decodeAudioData` 在损坏/超大文件上挂死；
5. 超时后保留原有重试和错误提示。

验证：单元测试 **267/267**；网页总结 8/8；视频/下载 15/15；图片拖拽 7/7。


## v3.6.0 — 修复音视频总结时间戳消失（2026-11-10）

1. 根因：`__LPS_SF_DEPS__` 被写在内容脚本 IIFE 之外，创建时引用不到 `toast` / `findActiveVideoElement` 等变量，异常导致 `ai-summary-format.js` 拿不到依赖、时间戳模块没有初始化；
2. 把依赖赋值移回 IIFE 内部，并恢复正确的两层闭合，`summaryTimeText` / `timestampedTranscript` / `decorateSummaryTimestamps` 全部重新加载；
3. `ldp:ping` 增加 `summaryFormat` 状态，e2e 会直接检查格式化模块是否就绪；
4. 网页总结、视频总结、音视频总结的时间戳/章节时间标签恢复。

验证：单元测试 **267/267**；网页总结 e2e 8/8（含格式化模块就绪）；视频/下载 15/15；图片拖拽 7/7。


## v3.5.0 — 总结窗口单例：新总结替换旧总结（2026-11-10）

1. 文本总结、视频总结、音视频总结、抖音链接总结统一单例；
2. 打开新的总结窗口时，旧的总结窗口会立即关闭，不再堆叠；
3. 只替换总结窗口，下载任务中心、总结历史、设置、阅读模式等窗口不受影响；
4. 旧总结仍已写入「总结历史」，需要时可以重新打开。

验证：单元测试 **267/267**；网页总结 e2e 7/7（含第二次总结替换）；视频/下载 15/15；图片拖拽 7/7；UX 12/12。


## v3.4.0 — 拖拽窗口点击页面自动关闭（2026-11-10）

1. 只有**拖拽打开的预览窗口**会注册「点击页面其他位置关闭」逻辑；
2. 工具栏预览、总结、阅读模式、下载/设置等窗口不受影响；
3. 点击窗口内部（含面板/iframe）不会误关；点击页面空白处关闭；
4. 拖拽窗口被固定（图钉）或进入画中画后不自动关闭；
5. 打开后的 350ms 内忽略尾随点击，避免拖拽手势自身把新窗口关掉。

验证：单元测试 **266/266**；图片拖拽 e2e 7/7（含点击页面关闭）；网页总结 5/5；视频/下载 15/15。


## v3.3.0 — 修复拖拽/总结消失，恢复自动注入（2026-11-10）

1. **修复**：`content.js` 不再依赖 `bootstrap.js` 的懒注入，恢复在 `document_start` 自动加载；
2. `markdown.js`、`ai-prompts.js`、`content.js`、`ai-summary-format.js` 按固定顺序随页面加载，拖拽预览、网页总结、视频总结、划词总结恢复可用；
3. 恢复 `all_frames: true`、`match_about_blank`、`match_origin_as_fallback`，预览 iframe 内的拖拽/总结也恢复；
4. 其他业务 bundle（下载任务中心、总结历史、命令面板/诊断）仍保持按需注入；
5. 增加自动注入顺序的回归测试。

验证：单元测试 **265/265**；图片拖拽 6/6；网页总结 5/5；视频/下载 15/15；UX 12/12；总结目录 12/12。


## v3.2.0 — 命令面板 / 诊断拆成按需 bundle（2026-11-10）

1. 命令面板与站点解析诊断移到独立 `tools-panel.js`；
2. 首次按 `Alt+Shift+K` 或打开诊断时才注入，主脚本保留同名懒加载 stub；
3. 通过 `window.__LPS_TP_DEPS__` 传入窗口、设置、诊断状态和全部命令动作；
4. 面板的键盘导航、搜索、运行命令行为保持不变。

验证：单元测试 **265/265**；UX e2e 12/12；视频/下载 15/15；网页总结 5/5。


## v3.1.0 — 总结历史拆成按需业务 bundle（2026-11-10）

1. 总结历史/详情/导出/Webhook/Notion/Readwise/Obsidian 从主脚本移到独立 `summary-library.js`；
2. 首次打开「总结历史」时才注入，主脚本只保留 `openSummaryLibrary` / `exportSummaryRecord` 懒加载 stub；
3. 通过 `window.__LPS_SL_DEPS__` 复用窗口、存储、Markdown 和导出能力；
4. 历史记录仍由主脚本在总结完成时写入，打开历史只加载展示层。

验证：单元测试 **264/264**；UX e2e 12/12；视频/下载 15/15；网页总结 5/5。


## v3.0.0 — 下载任务中心拆成按需业务 bundle（2026-11-10）

1. `renderDownloadCenter` / `openDownloadCenter` 从主 content 脚本移到独立的 `download-center.js`；
2. 首次打开任务中心时才由后台 `chrome.scripting` 注入，主脚本只保留懒加载 stub；
3. 任务中心通过 `window.__LPS_DC_DEPS__` 拿到元素、窗口、任务队列和下载动作，避免复制状态；
4. 任务中心仍与暂停/继续、排队、重试、打开文件/文件夹、SHA-256 共用同一份数据；
5. 主 content 脚本进一步缩小，下载相关 UI 不再首屏加载。

验证：单元测试 **263/263**；UX e2e 12/12；视频/下载 15/15；网页总结 5/5。


## v2.9.0 — 可访问性收尾（2026-11-10）

1. 所有页面内窗口补充 `role="dialog"`、`aria-modal`、`aria-label`；
2. 顶部下载胶囊使用 `role="status"` + `aria-live="polite"`，进度变化可被读屏播报；
3. 下载任务列表使用 `role="list"` / `listitem`，取消按钮补充 `aria-label`；
4. 新增键盘焦点样式 `:focus-visible` 和 `prefers-reduced-motion` 降级；
5. 视频/下载 e2e 增加严格 CSP 响应头，验证拆分后的外部 CSS 在受限页面仍生效。

验证：单元测试 **262/262**；视频/下载 15/15（含 CSP）；网页总结 5/5；UX 12/12。


## v2.8.0 — 内容层模块拆分：CSS / Markdown / 懒加载（2026-11-10）

1. 主样式表从 `content.js` 抽出为 `content.css`（约 101 KB），通过 shadow root 的 `<link>` 加载；`content.js` 从约 977 KB 降到约 857 KB；
2. Markdown 渲染器抽出为独立 `markdown.js`，注入 `content.js` 前先加载；`content.js` 只保留一个转发包装；
3. 后台所有注入点统一按 `markdown.js → content.js` 顺序执行；
4. 配合 `bootstrap.js` 按需注入：首屏只有几 KB，真正使用页面时才加载 UI/渲染模块；
5. 更新相关测试，让样式/渲染测试读取拆分后的文件。

验证：单元测试 **261/261**；网页总结 5/5；视频/下载 15/15；UX 12/12；图片拖拽 6/6；总结目录 12/12。


## v2.7.0 — 队列可见与排队取消（2026-11-10）

1. 超出并发限制的任务在任务中心显示为「排队中」，带位置与进度 0%；
2. 排队任务可单独取消，不会占用并发槽位；
3. 任务启动后原排队记录自动转为「下载中」，不会出现两条重复记录；
4. 与暂停/继续、批量下载、任务中心共用同一份队列状态。

验证：单元测试 **260/260**；UX e2e 12/12；视频/下载 15/15。


## v2.6.0 — 下载并发队列（2026-11-10）

1. 下载任务改为内容侧队列，默认最多同时 2 个，可在设置 → 下载 →「同时下载任务数」调整（1–4）；
2. 超出并发的任务显示「排队中…」，空出槽位后自动开始；
3. 队列与任务中心、暂停/继续、批量下载共用同一套计数，任务完成/取消/失败都会释放槽位；
4. 批量下载仍然逐条执行，不会一次占满并发。

验证：单元测试 **259/259**；UX e2e 12/12；视频/下载 15/15；图片拖拽 6/6；网页总结 5/5；总结目录 12/12。


## v2.5.0 — 按需加载：bootstrap + 懒注入 content.js（2026-11-10）

1. 新增约 2 KB 的 `bootstrap.js`，所有页面先只加载它；
2. 首次悬停链接/图片/视频、按下鼠标、拖拽、按键，或收到工具栏/右键菜单命令时才由后台 `chrome.scripting.executeScript` 注入完整 `content.js`；
3. 注入完成后回放刚才的悬停事件，视频旁 AI/下载按钮不会因为“注入晚了一步”而不出现；
4. 页面命令先由 bootstrap 应答「已排队」，注入完成后通过 `ldp:replay-message` 重放，网页总结/下载/设置等入口照常工作；
5. `ldp:ping` / `ldp:get-status` 由 bootstrap 直接应答，工具栏弹窗不会误报“页面脚本未连接”；
6. 配合 v2.4 的“只注入顶层页面”，普通页面首屏不再解析约 1MB 的 content 脚本。

验证：单元测试 **258/258**；UX e2e 12/12；视频/下载 15/15；网页总结 5/5；图片拖拽 6/6；总结目录 12/12。


## v2.4.0 — 暂停/恢复、MP3 转码、SHA-256、顶层脚本瘦身（2026-11-10）

1. **下载暂停/恢复**
   - 引擎每个请求前增加暂停闸门；任务中心新增「暂停」「继续」；
   - 暂停只停止后续分片请求，已下载分片保留；继续从断点接着下，不重新开始。
2. **MP3 转码**
   - 设置 → 下载 → 音轨格式可选「转换 MP3」；
   - 内置 lamejs 编码器在 offscreen 解码音轨并编码 192kbps MP3；
   - 浏览器无法解码/编码时自动保留原始音轨，不会把 m4a 误标成 mp3。
3. **SHA-256 校验**
   - 文件写出前在 offscreen 计算 SHA-256；
   - 任务中心完成后显示校验值前缀，便于核对文件。
4. **内容脚本瘦身**
   - `content.js` 从「所有 iframe」改为只在顶层页面注入，避免每个广告/嵌入框架都加载约 1MB 脚本；
   - 站点 hook（B 站/YouTube 等）仍按原样在所需 frame 中运行。

验证：单元测试 **257/257**；UX e2e 12/12；视频/下载 15/15；网页总结 5/5；总结目录 12/12。


## v2.2.0 — 多 P 批量、随视频封面/字幕、Notion/Readwise/Obsidian、英文 UI（2026-11-10）

1. **多 P / 合集**
   - 下载弹窗新增分 P 选择器，切换即解析对应分 P；
   - 「下载全部 N P」逐 P 解析并顺序下载，任务中心逐条显示进度；
   - Bilibili 多 P、番剧剧集等带 `parts` 的站点直接受益；
   - YouTube 播放列表/带 `list=` 的页面会解析出全部视频，按需拉取每个视频的播放器数据后批量下载。
2. **随视频保存附加内容**
   - 新增「下载视频时同时保存封面和首条字幕」；
   - 字幕自动使用与视频相同的文件名，封面另存为「标题 封面」。
3. **导出集成**
   - 总结详情新增「在 Obsidian 打开」（`obsidian://new`）、「发送到 Webhook」；
   - 新增 Notion 集成（Token + 数据库 ID，自动查标题属性并建页面）、Readwise Reader 保存；
   - Webhook 可接飞书/Slack/自建自动化。
4. **英文界面**
   - 新增功能的按钮、设置项、面板文案补齐英文翻译；已有中英切换继续生效。
5. **安全**
   - 云端同步会剔除 Notion/Readwise Token 与 Webhook 地址，不随设置上传。

验证：单元测试 **252/252**；新工作流 e2e 12/12；视频/下载 15/15。


## v2.1.0 — 总结模板、长文分节、引用、历史与顺滑下载（2026-11-10）

1. **总结模板与语言**
   - 通用 / 会议纪要 / 学习笔记 / 时间线 / 问答卡片五种模板；
   - 输出语言：跟随原文 / 简体中文 / English / 日本語；
   - 文本、音视频总结共用同一套输出要求。
2. **长文分节总结（map-reduce）**
   - 超过 1.6 万字的正文先按段落切块逐节提炼，再合并成最终总结；
   - 显示“长文分节总结 N/M”进度；失败自动回退普通总结。
3. **文章引用**
   - 网页总结的每个章节/段落自动匹配原文块，追加「原文」胶囊；
   - 点击平滑滚到原文段落并高亮。
4. **追问带当前章节**
   - 追问时自动附上当前目录章节的正文，回答更聚焦，不再只靠全文摘要。
5. **总结历史库**
   - 网页/视频/音视频总结完成后自动入库（最多 40 条）；
   - 设置、命令面板可打开历史，支持搜索、查看、删除、导出单条 Markdown、导出全部 JSON；
   - 导出 Markdown 带 title/source/date front-matter。
6. **本地模型**
   - 新增 LM Studio 预设（`http://127.0.0.1:1234/v1/chat/completions`），配合已有 Ollama 预设可完全本地总结。
7. **下载质量记忆与自动降级**
   - 按站点记住上次选择的画质/音轨；
   - 首选线路失败时自动尝试同类型下一条线路（可在设置关闭 `autoFallback`）。
8. **设置云同步**
   - 设置 → 设置数据：上传到云端 / 从云端恢复；不包含 AI 密钥；
   - 可开启 `cloudSync` 自动上传。

验证：单元测试 **245/245**；新工作流 e2e 12/12；视频/下载 15/15；网页总结 5/5；总结目录 12/12。


## v2.0.0 — 正文抽取、双向定位、任务中心、诊断与命令面板（2026-11-10）

一次性落地五项工作流改进：

1. **通用正文抽取**
   - 网页总结不再直接读 `body.innerText`，改为复用阅读模式的密度抽取（段落/标点/链接密度/语义容器），在克隆 DOM 上净化后只把正文发给模型；
   - 抓取型链接预览同样走这套抽取；
   - 新增「总结选中内容」：选一段文字后走快捷键、命令面板或总结面板按钮，只总结选中部分。
2. **总结 ↔ 原文双向定位**
   - 总结目录点击 → 总结滚动 + 原文章平滑滚到对应标题（已有）；
   - 点击原文标题 → 总结自动滚到匹配章节并高亮；
   - 只在总结来源就是当前页时联动。
3. **下载任务中心**
   - 顶部下载胶囊（点文字/百分比）打开任务中心；
   - 展示状态、进度、文件名，支持取消、失败重试、打开文件、所在文件夹、打开下载文件夹、清除已结束；
   - 新增文件名模板 `{title} {quality} {site} {date} {kind} {ext}`（设置 → 下载）。
4. **站点解析诊断**
   - 设置或命令面板打开「站点解析诊断」：Hook 状态、解析耗时、媒体候选数、轨道列表、错误、原始 JSON；
   - 支持重新检测与复制诊断信息，站点改版后可直接定位问题。
5. **快捷键 + 命令面板**
   - `Alt+Shift+K` 命令面板（总结、选中总结、音视频总结、下载、任务中心、诊断、设置、帮助）；
   - 新快捷键：`Alt+Shift+A` 总结当前页、`Alt+Shift+X` 总结选中、`Alt+Shift+D` 下载、`Alt+Shift+G` 诊断、`Alt+Shift+J` 任务中心；
   - 命令面板支持搜索、方向键和回车。

新增 `test/ux_features.test.js` 6 项静态断言、`tools/e2e_ux_features.js` 10 项端到端检查；下载胶囊打开任务中心也纳入视频 e2e。

验证：单元测试 **241/241**；UX e2e 10/10；视频/下载 e2e 15/15；网页总结 5/5；总结目录 12/12。


## v1.5.0 — 网页总结的 Markdown 全面适配（2026-11-10）

把总结用的 Markdown 渲染器按 CommonMark/GFM 的主要规则补齐，网页总结、音视频总结共用同一套：

1. **实体**：`&amp;`、`&copy;`、`&#169;`、`&#x1F600;` 只解码一次，不再出现 `&amp;amp;` 双重转义。
2. **自动链接**：`<https://…>`、`<foo@example.com>`、裸邮箱、`www.example.com`、裸 URL；URL 支持括号（如 `Foo_(bar)`），并会正确停在中文标点（`，。；：`）前。
3. **链接/图片**：引用式图片 `![alt][id]` 修复（以前会留下 `!` 变成文字链接）；引用式链接标签保留加粗/斜体；内联链接目标支持一层平衡括号和 `(title)` 标题。
4. **强调**：支持 `***粗斜***`、`**粗 *斜***`、`*斜 **粗***`、`*a **b** c*` 等嵌套组合，不再出现交叉标签。
5. **表格**：单元格里的行内代码可包含 `|`（如 `` `x|y` ``），不会再被拆列。
6. **引用块**：支持 CommonMark 的惰性续行（`> 第一行` 后直接跟普通行仍属于引用）。
7. **脚注**：引用变成可点击的上标链接，脚注末尾有 ↩ 返回链接；脚注区有独立样式。
8. **安全内联 HTML**：放行无属性的 `br/kbd/mark/sub/sup/b/i/em/u/s/del/code` 等标签；`<script>` 等仍转义，属性一律丢弃。
9. **任务列表**：复选框与文字保持同一行，不再嵌套多余 `<p>`。
10. **样式**：补齐脚注、`kbd`、`mark`、`sub/sup`、图片在网页总结里的显示。

新增/扩展 21 项 Markdown 单元测试（实体、自动链接、引用图片、嵌套强调、括号链接、表格竖线、惰性引用、安全 HTML、脚注、任务列表等）。

验证：单元测试 **235/235**；网页总结 e2e 5/5；总结目录 12/12；视频按钮 14/14。


## v1.4.3 — “网页总结”不再误走音视频流程（2026-11-09）

1. **问题**：知乎等页面正文里嵌了视频卡片/播放器，点“总结当前网页”会被当成音视频总结，弹窗标题显示“音视频内容总结”，文本页面自然总结失败。
2. **修复**：把两个入口彻底分开：
   - “网页总结”永远打开**网页 AI 总结**（读取页面正文）；
   - “音视频总结”才探测页面里的 video/音频并走字幕或 ASR 流程。
3. 网页总结窗口继续使用同一套目录/章节、文章联动和流式渲染。
4. 新增 `tools/e2e_page_summary.js`：构造“正文 + 视频卡片”的页面，验证网页总结打开的是文本面板而不是音视频面板（5/5）。

验证：单元测试 **225/225**；网页总结 e2e 5/5；总结目录 12/12；视频按钮 14/14。


## v1.4.2 — 网页总结补齐目录（2026-11-09）

1. 网页/文章总结现在和音视频总结一样，有**内联目录图标、章节列表、吸顶当前章节、目录联动**。
2. 目录缺失的根因：网页总结默认提示词只要求“要点”，模型返回的是加粗短标签而不是 Markdown 标题，目录收集不到章节。修复：
   - 默认提示词改为要求用 `##` 二级标题分成 3–6 个部分；
   - 即使用户自定义了提示词，也会追加同样的结构要求；
   - 如果模型仍用 `**核心观点**：…` 这种加粗标签，渲染后自动转成真正的 `h2` 章节。
3. 文章总结的目录点击时，总结面板和原始文章会同时滚到对应位置（仅当前页总结）。
4. 同时修掉网页总结流式加载时的抖动：滚动时不再每帧重建答案/目录，滚动位置保持不变。

验证：单元测试 **223/223**；视频/文章共用同一套目录与滚动逻辑。


## v1.4.1 — 加载中不闪烁、每节必有时间戳、文章目录联动（2026-11-09）

1. **加载中闪烁**：流式生成时不再每 60–120ms 重建整段 HTML/TOC；滚动期间暂停局部重绘，停止滚动后再补上，滚动位置保持不变（贴底时自动跟随）。
2. **每个总结部分都有时间戳**：标题优先用字幕匹配；匹配不到时按章节顺序和视频时长估算（tooltip 标注“按章节位置估算”），保证每节都有可点击胶囊；正文中的 `[mm:ss]` 仍是就地胶囊。
3. **文章总结目录联动**：对当前页面的文章总结，点击目录项时总结滚动到对应章节，原始文章也会平滑滚动到匹配的标题；只有总结来源就是当前页时才联动，避免影响链接预览。
4. **图标/文字对齐**：视频旁 AI/下载按钮、下载胶囊、总结标题栏的图标与文字统一到同一条中心线，水平垂直都居中；视频按钮悬停消失延迟增加到 1.2 秒，便于移到按钮上。
5. 新增单元断言：滚动保持、文章联动、估算时间、对齐 CSS。

验证：单元测试 **222/222**；总结目录 e2e 12/12；视频按钮 14/14。


## v1.4.0 — 总结分段带时间戳，点击跳转视频（2026-11-09）

1. 视频总结的每个章节标题旁、以及总结中引用的 `[mm:ss]` 位置，都会显示一个**时间胶囊**（如 `▶ 03:24`）。
2. 点击时间胶囊会直接让页面里的视频跳转到对应位置并继续播放，同时提示「已跳转到 03:24」。
3. 时间来源：
   - 字幕/转写本身带时间轴时，发给文本模型的内容改为逐行 `[mm:ss] 字幕`，并要求模型在二级标题和段落开头标注时间；
   - 模型没有标注时，用标题与字幕片段做关键词匹配自动补全，保证每个章节都有时间；
   - 正文中原本出现的 `[03:12]` 也会就地变成可点击胶囊。
4. TOC 目录标签会剔除时间胶囊，避免“03:24 标题”混进目录。
5. 纯前端完成，不额外请求接口；无字幕时间轴时不会伪造时间。

验证：单元测试 **218/218**（新增时间格式化、标题匹配、请求/渲染/跳转接线 5 项）。


## v1.3.3 — 下载进度改为顶部胶囊（2026-11-09）

1. 不再使用“贴着页面最上沿、贯穿整宽”的进度条，改为**顶部居中的胶囊**：
   - 圆角 999px、高度 34px、悬浮在距页面顶边 10px 处；
   - 左侧旋转指示器 + 文案「正在下载…」/「正在保存…」，右侧百分比；
   - 胶囊内部有一条按百分比填充的浅色进度底；
   - 下载期间右侧可点「×」取消；完成后变成「✓ 已保存」，约 2.6 秒后淡出。
2. 弹窗仍然在下载开始时立即关闭；页面不加深色遮罩、不加磨砂，视频观看不受影响。
3. 失败/取消时胶囊变红并显示原因。
4. e2e 断言：弹窗关闭、胶囊出现且为固定定位（top≈10、圆角胶囊、非全宽）、文案含“正在”、填充推进、无 backdrop-filter、文件真实落盘（14/14）。

验证：单元测试 **213/213**；视频按钮 14/14；下载弹层 8/8；下载冒烟 5/5。


## v1.3.2 — 下载改为页面顶部进度条，弹窗自动关闭、无磨砂（2026-11-09）

1. 点击下载后，「下载媒体」弹窗会**立即关闭**，换成贴在页面最上沿的细进度条（5px），不再有全屏遮罩、变暗或磨砂，看视频不受影响。
2. 进度条：
   - 固定在视口顶部，页面滚动也不移动；
   - 实时显示百分比与当前阶段，右上角小胶囊可**取消下载**；
   - 完成后显示「已保存」并自动隐藏；失败/取消显示红色并给出原因；
   - 进度条只占 5px，胶囊仅在下载期间出现，不挡视频。
3. 从 AI 总结面板、视频旁按钮、工具栏等入口下载，全部走同一进度条。
4. e2e 校验：点击下载后弹窗消失、顶部进度条出现且实际推进、无 backdrop-filter、文件仍真实落盘（12/12）。

验证：单元测试 **213/213**；视频按钮 12/12；下载弹层 8/8；下载冒烟 5/5。


## v1.3.1 — 页面视频下载按钮定位到当前视频（2026-11-09）

1. **问题**：同一个视频，在 AI 总结面板里点「下载视频」能下载；直接点网页视频旁的「下载视频」却下不了。
2. **原因**：抖音等信息流页面地址栏常常仍是**上一条**视频的 URL，页面按钮只把 `location.href` 交给站点解析；总结面板则持有具体的 `<video>` 元素并先解析了它的 aweme id。两者解析到的不是同一条视频，页面按钮拿到的是错误/空的直链。
3. **修复**：
   - 站点解析请求新增 `videoId` 参数（缓存键也带上它，避免串片）；
   - 视频旁按钮点击时取**当前 `<video>` 元素**的 aweme id 一并传入；总结面板的下载入口也做同样处理；
   - 抖音 hook 优先使用请求里的 id，并校验页面数据是否属于该 id，属于其它视频时重新请求详情接口。
4. 新增 e2e：页面按钮 → 弹层 → 点击下载 → 用 `chrome.downloads` 确认文件真的落盘（7/7）。

验证：单元测试 **211/211**；视频按钮 7/7。


## v1.3.0 — 视频旁新增「下载视频」按钮（2026-11-09）

1. 视频附近的浮出条现在有两个按钮：**AI 总结** 与 **下载视频**，并排显示在同一位置。
2. 「下载视频」直接打开页面内下载弹层（与工具栏“下载页面视频”同一套链路），不需要先打开 AI 总结。
3. 位置按实际按钮宽度测量后紧贴排列，不会重叠或留大缝；随视频移动、随 AI 按钮一起显示/隐藏。
4. 新增独立设置项 **视频旁下载按钮**（默认开启）；关闭后只保留 AI 按钮。
5. 主题：两个按钮共用同一套日间/夜间描边与配色。
6. 新增 `tools/e2e_video_buttons.js`（7 项）与 `test/video_button.test.js`（5 项）。

验证：单元测试 **210/210**；视频按钮 7/7（两按钮相邻、点击打开弹层并列出选项、可关闭）。


## v1.2.9 — 设置跟随白夜主题、章节条贴合文本框（2026-11-09）

1. **页面内完整设置不跟随白/夜**：`.window.settings-standalone` 把 `--bg/--surface/--text/...` 硬编码成了浅色值，等于在设置子树里覆盖了宿主题。现在删掉整套硬编码色板，改用宿主令牌（`var(--bg)`、`var(--surface)`、`var(--text)`、`var(--border)`、`var(--accent)`），设置面板、导航、卡片、底栏、关闭按钮都随日间/夜间切换；新增 e2e 断言（切到 dark 后背景变暗、文字变亮）。
2. **总结章节标题条不贴文本框、还溢出**：
   - 横向：负外边距原来写死 `-18px`，而文字卡片的内边距有 14px（文字总结）和 18px（音视频总结）两种，导致 14px 的卡片被撑出 4px。现在每个答案卡通过 `--md-card-px` 提供自己的内边距，章节条只在**直接子元素**上按该值做负边距，严格贴合文本框内边缘、不再超出；
   - 纵向：答案卡的 `padding-top` 归零，由首个内容块提供原来的顶部留白；当章节条就是第一个元素时 `margin-top:0`，与文本框顶边齐平（滚动吸顶时也仍与滚动口严丝合缝）。
3. e2e：目录 12/12（新增“章节条在文本框内”断言；折叠成侧边小条时因整体缩放到 0.22 会跳过像素级贴顶断言）、设置 6/6（新增暗色主题断言）。


## v1.2.8 — 统一 UI 风格、置顶标题贴边、Markdown 全量适配（2026-11-09）

1. **UI 风格统一（以工具栏弹窗为基准）**：
   - 页面内 UI、设置面板、选项页、侧边栏的色板/圆角/字体/阴影全部对齐弹窗（浅色 `#f4f6fb/#172033/#4c6fe8`，深色 `#10131b/#edf1fa/#8ea7ff`）；
   - **禁用按钮不再灰底灰字**：过去用 `opacity:.48` 把背景和文字一起淡掉；现在禁用态保留真实文字颜色（62% 文字色）和浅一档底色，下载弹层、总结操作栏、追问按钮都看得清；
   - 设置面板重做：品牌图标 + 标题、分组卡片、导航胶囊、固定底部「关闭设置」栏；主按钮统一渐变强调色；
   - 选项页、侧边栏同步色板与禁用态。
2. **总结置顶标题没有贴到顶、空隙透字**：滚动容器顶部的 17px 内边距会留在 sticky 元素上方。改为顶部不留 padding、由首个内容块提供外边距；置顶标题与滚动口严格齐平（e2e 断言 gap=0）。
3. **追问输入框的示例句删除**：`例如：第二部分说的“容错系统”具体怎么做？` 换成中性的「输入你的追问…」。
4. **Markdown 全量适配**：
   - 标题（ATX / setext）、分割线、段落与硬换行；
   - 列表：无序/有序/起始序号、嵌套、任务列表（复选框）；
   - 表格：对齐、转义竖线、横向滚动；
   - 代码：围栏（含语言标记、反引号/波浪线）、缩进代码块；
   - 引用（多行、嵌套）、链接（内联/引用/自动链接/裸 URL）、图片、粗体/斜体/删除线/行内代码/反斜杠转义；
   - 脚注；原生 HTML 一律转义，`javascript:` 链接与图片地址拒绝；
   - 配套排版 CSS：标题层级、嵌套缩进、代码块滚动、引用底色、表格斑马纹、脚注样式。
5. 新增 `test/markdown.test.js`（11 项）与 `test/ui_theme.test.js`（5 项）。

验证：单元测试 **205/205**；下载弹层 8/8（含禁用按钮对比度）；目录 11/11（含贴顶断言）；设置 5/5；图片预览 6/6；下载落盘冒烟 5/5。


## v1.2.7 — 横屏/竖屏分别保留并标注（2026-11-09）

1. **同一分辨率横屏、竖屏同时存在时不再二选一**：它们本来就是两条不同的画面裁切，应当都保留。
2. **抖音**：合并键从“短边档位”改为“短边档位 + 方向”，同方向同档仍只留码率最高的一条；标签写成「1080P 高清 · 横屏」「1080P 高清 · 竖屏」。
3. **所有平台统一**：下载弹层根据每个选项的宽高自动判断方向，追加「· 横屏 / · 竖屏」；合并键包含方向，所以：
   - 同平台同画质同方向 → 合并成一张；
   - 同画质但一横一竖 → 两张，各自标清楚。
   已知宽高的站点（B 站、YouTube、抖音等）自动生效；没有宽高数据的选项不标注、也不误合并。
4. 回归用例：1080×1920（竖屏）与 1920×1080 / 1920×1088（横屏）混排时，得到「1080P 横屏 + 1080P 竖屏」两张，1920×1088 仍并入横屏；720P/540P 各一张。

验证：单元测试 **189/189**；`e2e_dialog_ui.js` 7/7。


## v1.2.6 — 抖音 1080P 重复卡修复（2026-11-09）

1. **同一个 1080P 出现两张卡**：抖音对竖屏视频上报的是**长边**（1080×1920），同一档又可能以 1920×1080、1920×1088 的形式重复出现；v1.2.5 按“高度”合并时把它们当成了不同画质，而标签都叫「1080P 高清」，于是两张卡并列。
2. **修复**：
   - 站点侧改为按**短边**分档：1920×1080、1080×1920、1920×1088 都归入 1080 档，只保留码率最高的一条；
   - 标签按档生成（1080P 高清 / 720P 准高清 / 540P 标清…），同一档只可能有一个名字；
   - 下载弹层的合并键改为「类型 + 展示标签」，**不再把高度算进键**，即使别的站点上报了不一致的高度，只要显示名称相同也只留一张卡（保留分辨率/码率更高的一份）。
3. 新增回归：竖屏 1080×1920、横屏 1920×1080、1920×1088 三种上报混在一起时，1080P 只出现 1 张。

验证：单元测试 **189/189**；`e2e_dialog_ui.js` 7/7。


## v1.2.5 — 抖音选项按分辨率合并、直链音轨转写、目录图标居中（2026-11-09）

1. **抖音下载弹层 21 个画质卡**：抖音接口把同一分辨率拆成很多内部档位（`normal_1080_0`、`adapt_low_540_0`…），又把同一分辨率重复放在 `play_addr` / `download_addr` 里。现在：
   - 按**分辨率**合并，每个高度只留**码率最高**的一条；
   - 标签统一为「1080P 高清 / 720P 准高清 / 540P 标清 / 360P 流畅」，不再显示内部档位名；
   - 带水印的 `download_addr` 仅在没有干净来源时兜底；
   - 一般视频从 ~21 项降到 3–4 项 + 1 条音频。
2. **抖音视频总结“找不到音轨”，最后靠后台 4× 录制还卡住**：新增直链音轨链路，不再依赖实时录制：
   - 总结时先向站点 hook 要**直接 MP4 地址**，优先挑**最低分辨率**（音轨相同、文件小很多）；
   - 交给 offscreen 带 `Referer/Origin` 下载并用 WebAudio 解码、分段送 ASR；
   - 下载前先用 `Range: bytes=0-0` 探测文件大小，超过 110MB 自动换更低清晰度，避免把几百 MB 的 1080P 全下下来；
   - 只有直链、页面数据、独立音轨全部失败时，才回退到原来的 4× / 播放器捕获。
3. **提速**：下载分片并发默认 4 → **6**；ASR 分段并发 2 → **3**；总结音轨固定优先最小分辨率。
4. **目录图标位置偏下**：改为在吸顶条内绝对定位 `top:50% + translateY(-50%)`，上下边距严格一致；左侧仍贴边（8px），标题从 33px 开始。

验证：单元测试 **188/188**（含新增抖音选项 4 项、直链音轨链路 4 项）；`e2e_summary_toc.js` 10/10（含垂直居中/贴边断言）；`e2e_dialog_ui.js` 7/7；`e2e_settings_close.js` 5/5；`e2e_image_preview.js` 6/6；`e2e_download.js --skip-engine` 5/5。


## v1.2.4 — 同画质只留一张卡、目录图标贴边（2026-11-09）

1. **下载弹层里同一个画质出现好几张卡**：站点会把同一档画质拆成多个条目——B 站每个编码（AVC/HEVC/AV1）各一条，YouTube 的 adaptive 与 captured 各一条，抖音同档位不同码率各一条。上一版只按“媒体地址”去重，地址不同就仍然各占一张卡。现在**按可见画质合并**：
   - 合并键 = `类型 + 画质标签 + 高度`（标签已含清晰度与帧率）；
   - 同一键只保留**最优的一份**（高度 → 宽度 → 带宽排序），其余丢弃；
   - 同时继续按媒体地址去重、并保证 `id` 唯一，避免一张卡共享 id 时“一次亮两张”；
   - 排序位置沿用第一次出现的位置，画质顺序不变。
2. **目录图标离左边太远**：吸顶标题的左侧 `padding` 还是旧“绝对定位图标”预留的 38px，图标被推到了正文缩进处。现在：
   - `padding-left` 改为 8px；
   - 吸顶条左边距改为 -21px（拉齐到面板边缘），图标紧挨左侧强调竖条，后面才是章节标题。

验证：单元测试 180/180；`e2e_dialog_ui.js` 7/7；`e2e_summary_toc.js` 8/8。


## v1.2.3 — 目录图标去重、设置贴边、下载选项去重、图片拖拽高清预览（2026-11-09）

1. **同一位置出现两个目录按钮**：目录图标是吸顶标题的第一个子元素，重绘时却只在目录容器里查找旧图标，找不到就再建一个——旧图标留在被替换的标题里继续占位（看不见、点不到）。现在：
   - 每次重绑都在整个面板里找已存在的图标复用，多余的全部删除；
   - 目录跳转后立即（及随后两帧）重新同步，图标始终只属于“当前”章节；
   - 没有标题或章节不足时把图标从 DOM 移除，不再留下占位空白。
2. **页面内完整设置占满整个页面**：改为**右侧贴边停靠**的面板（最大 720px、上下留 3vh、左侧圆角+投影），页面其余区域仍可正常查看；X、底部「关闭设置」、`Esc` 三种方式都能关闭。
3. **下载弹层“一次选中两个”**：除了上版把画质/音轨合并成单列表，这次还修了根因——某些站点会给出**重复条目或重复 id**（同画质同标签不同码率），两张卡片共享一个 id，点一下两张都亮。现在按媒体地址去重，重复 id 自动加后缀，永远只有一个选中项。
4. **图片拖拽高清预览不可用**：找到两个真实原因并修复：
   - 拖拽打开窗口后，**松开鼠标产生的那次 click 落在模态遮罩上，把刚开的窗口立刻关掉**（所以表现为“拖了没反应”）。现在窗口打开后 450ms 内忽略遮罩点击；
   - 很多站点 `draggable="false"`、图片被 `<a>` 包裹或拖拽时先选中文字，原生 `dragstart` 根本不触发/被跳过。新增**鼠标手势回退**（主框架与 iframe 都有）：在图片上按下并移动 6px 即打开，同时抑制原生拖拽与选区。
   - 高清来源仍按 `data-full` / `data-original` / `<a href>` / 最大 `srcset` / 原图变体 / 当前 `src` 的顺序取第一个。
5. 新增 `tools/e2e_image_preview.js`（真实鼠标拖拽 1100×1500 视口，6 项检查）与 `test/image_preview.test.js`（5 项静态断言）。

验证：单元测试 180/180；`e2e_image_preview.js` 6/6；`e2e_summary_toc.js` 8/8；`e2e_settings_close.js` 5/5；`e2e_dialog_ui.js` 7/7；`e2e_download.js --skip-engine` 5/5。


## v1.2.2 — 设置窗口可关闭、下载列表合并单选、目录图标回到标题前（2026-11-09）

1. **页面内完整设置关不掉**：设置窗口的 X 依赖窗口级 `data-action` 委托，且打开时靠 `requestAnimationFrame` 恢复可见性；在部分标签页里这条路径失效——X 点了没反应，窗口一直挡在页面上，只能刷新。现在：
   - 打开时同步设置 `visibility:visible` / `pointer-events:auto`，不再等 rAF；
   - X 改为独立捕获监听，直接执行“保存数字 → 关闭窗口 → 同步移除 DOM”；
   - 面板底部新增常驻「关闭设置」按钮，并支持 `Esc` 关闭；
   - 设置页布局改为「标题 + 可滚动正文 + 固定底部栏」，关闭按钮始终可见。
2. **下载弹层“一次选中两个”/同类项重复**：之前“画质”和“音轨”是两个独立网格、两套选中状态，点音轨后画质仍保持选中，看起来就是两项同时选中；音频列表又和已合流的视频选项重复。现在合并为**一个列表、一个选中状态**：
   - 视频卡直接标注「含音轨」，音频项标注「仅音频 · 204K」，同在一张网格里；
   - 任意一项被点选时，其他所有项统一取消选中；选中项有 ✓ 角标 + 强调色；
   - 悬停只改边框、不再填充底色，不会和选中混淆；页脚只保留「下载视频/音频」和「取消下载」。
3. **AI 总结目录**：按你的要求回退为**当前章节标题前的小目录图标**（图标作为吸顶标题的第一个子元素，天然位于标题文字之前），点开章节目录、点击跳转、当前章节吸顶高亮都保留；标题栏那个「目录」按钮已删除，左上角浮层目录也仍然没有。
4. 顺带清理：B 站画质的副标题不再重复显示两遍「480P」；`仅音频` 项不再显示成「仅音频 · 音频 204K」。

验证（真实无头 Edge，全部通过）：
- `tools/e2e_settings_close.js` 4/4：设置窗口打开、X 可点击、点击后窗口从 DOM 移除；
- `tools/e2e_dialog_ui.js` 7/7：只有一项选中、真实鼠标点击可切换、滚轮不外泄、X 可关闭；
- `tools/e2e_summary_toc.js` 7/7：目录图标是吸顶标题的第一个子元素、可展开、可跳转；
- `tools/e2e_download.js --skip-engine` 5/5：下载弹层落盘 25.7MB MP4；
- 单元测试 174/174 通过。


## v1.2.1 — 下载面板交互修复、目录入口回归与原始图标（2026-11-09）

用户实测反馈的四个问题，全部修复并有浏览器端到端验收：

1. **下载框鼠标/滚轮穿透**：页面外壳是 `pointer-events:none`（预览窗不挡页面），下载弹层没有重新开启指针事件，导致点击、关闭按钮、滚轮全部落到下面的页面（抖音里滚轮会切下一个视频）。现在：
   - `.ldp-dl-backdrop/.ldp-dl-card` 显式 `pointer-events:auto`，并加 `overscroll-behavior:contain`；
   - 弹层内拦截 `pointerdown/pointerup/mousedown/mouseup/click/dblclick/contextmenu` 的冒泡；
   - `wheel/touchmove` 在弹层内被消费：正文区域可正常滚动，到达上下边界时阻止页面继续滚动，弹层外直接 `preventDefault`。
2. **画质选不中 / 叉不掉**：同一个根因；修复后实机验证：真实鼠标点击第二档画质能切换选中，关闭按钮能关掉弹层。
3. **"默认选中了两个"**：悬停样式和选中样式太像。现在选中项加 ✓ 角标 + 强调色标题 + 内描边，悬停只改边框颜色、不再填充背景，任何时刻只有一项看起来是选中的。
4. **AI 总结的目录没了**：上一轮按要求删掉了左上角浮层目录按钮，但把整个目录入口一起删了。现在目录功能恢复，入口改成**标题栏里的「目录」按钮**（不再覆盖正文）：点开是章节列表，点条目跳转并吸顶高亮「当前」章节；窗口停靠/缩放/换肤重新应用时也会重建目录。
5. **图标改用插件原始图**：之前页面内用了一个"重绘"的 SVG 品牌标。现在下载面板、总结标题栏、贴边收起标签都直接使用 `icons/128.png` 的 PNG（内联 data URI，与仓库文件字节一致），并加了断言防止再被换成手绘图。

新增端到端回归：
- `tools/e2e_dialog_ui.js`：真实鼠标事件命中弹层、单选、滚轮不外泄、关闭按钮、面板无浮层目录控件（7 项）；
- `tools/e2e_summary_toc.js`：注入章节后验证标题栏「目录」按钮、列表展开、点击章节吸顶、插件 PNG 图标（6 项）。


## v1.2.0 — 视频下载完整实现 + 下载面板 + 品牌图标统一（2026-11-09）

### 下载（新增引擎层）

- 新增 `extension/engines/`：`dash.js`（MPD 计划）、`hlsplan.js`（m3u8 计划：主列表变体、`EXT-X-MAP`、`EXT-X-BYTERANGE`、AES-128 密钥/IV）、`mp4.js`（ISO-BMFF 解析/重封装：fMP4 与渐进式、音视频合流）、`mp2t.js`（MPEG-TS 解复用为 AVC/AAC 轨道）、`downloader.js`（任务编排、分片并行、进度、取消、合流、命名）。
- 下载在 offscreen 文档里运行（有 Blob/WebCrypto），通过 `chrome.downloads` 保存；service worker 负责任务登记、进度转发与长任务保活（心跳）。
- **保存路径抗 worker 重启**：任务完成时 offscreen 除了返回 RPC 结果，还会主动发一条 `downloadFilesReady` 消息；即使 MV3 worker 在长下载期间被回收，新 worker 仍能保存文件。任务 id 在 `chrome.storage.session` 里登记 done 标记，两条路径不会重复保存同一个文件（已实测只落盘一份）。
- **音视频分离的站点合流成一个 MP4**：B 站/YouTube 的 DASH 视频轨 + 音频轨在浏览器内重封装为普通渐进式 MP4，无需 ffmpeg。
- **HLS**：主播放列表最高码率（可按画质上限选）、fMP4 初始化段、字节范围、AES-128（WebCrypto 解密）、MPEG-TS → MP4 转封装；直播流明确拒绝而不是生成半截文件。
- **DASH**：`SegmentTemplate`（`$Number$`/`$Time$`/`$RepresentationID$`）、`SegmentTimeline`（含 `r` 重复）、`SegmentList`、`SegmentBase` 单文件、多 Period。
- **并行分片下载**：用于 YouTube `n` 参数限速场景（多连接绕过单连接限速），带 Range 探测与不支持时的自动回退。

### 站点解析（新增 `site_hook.js`，MAIN world）

- **哔哩哔哩**：投稿（多 P）、番剧（ep/ss）、课程（cheese）、音乐（au/am）；`fnval=4048` 拿全量画质（8K/4K/HDR/杜比视界/1080P60）与全部编码（AVC/HEVC/AV1），音轨含杜比全景声、Hi-Res FLAC、192K；字幕（转 SRT）、弹幕 XML、封面、逐 P 下载。
- **YouTube**：`ytInitialPlayerResponse` 的 progressive + adaptive 格式，画质从 144P 到 4K/8K，AAC/Opus 音轨，VTT 字幕；签名加密（`signatureCipher` 带 `s`）的格式会跳过并说明。另外会读取**播放器自己已经解析好的 `videoplayback` 请求地址**（带已签名的 `sig`/`n` 参数，去掉分段 range 后可直接整段下载），因此只要视频播放过，就有机会拿到高于 progressive 360P 的画质，并且不受 `n` 限速影响。
- **抖音**：页面数据 + 详情接口（带页面 Cookie），无水印 MP4、`bit_rate` 多档、独立 M4A、背景音乐、封面、图文笔记图片。
- **快手**：`visionVideoDetail` GraphQL 与页面 manifest 双通道。
- **小红书**：`__INITIAL_STATE__` 的 H.264/H.265/AV1/HLS 与图片笔记。
- **西瓜视频**：`_SSR_HYDRATED_DATA` 的 `video_list`。
- **TikTok**：`__UNIVERSAL_DATA_FOR_REHYDRATION__` 的 `bitrateInfo`。
- **Instagram / X / Facebook**：页面 JSON、`og:video`、播放器网络地址。
- **通用兜底**：页面元数据 + `<video>` 地址 + `performance` 资源 + 后台网络嗅探，统一给出直接文件 / HLS / DASH 选项。

### 界面

- 新增下载面板（在页面 shadow root 内）：画质/音轨列表、附加内容（字幕 SRT、弹幕 XML、封面、全部 P）、真实进度条与取消按钮、解析失败时给出原因与「重新解析」。
- 工具栏弹窗新增「下载页面视频」入口（`ldp:download-dialog`）。
- 音视频总结窗口的「下载视频 / 下载音频」改为打开下载面板并默认预选对应类型；旧的后备下载链保留，只在站点解析失败时生效。

### 修复

- **移除 AI 总结面板左上角的目录按钮**：按用户要求删掉目录按钮、下拉列表与章节横条里的内嵌目录图标（以及相关监听与 CSS）；保留「当前章节」吸顶与高亮。
- **下载期刊**：`fetchParallel` 与 `probe` 的 Range 头被重复加了 `bytes=` 前缀，导致 Range 探测失效、并行下载退化为单流；已修复。
- **进度事件**：offscreen 发出的 `downloadProgress` 消息没有 `namespace`，原先被带命名空间校验的监听器丢弃；改为独立监听器处理，并顺带修好旧代理下载的进度转发。
- **下载面板建壳**：未打开过预览窗口时 `shell` 为空，下载面板静默打不开；现在按需 `ensureShell()`。

### 品牌图标

- popup / options / sidepanel 页面补 `<link rel="icon">`（此前这些扩展页面标签页显示的是默认地球图标）。
- 侧边栏标题栏与空状态改用插件图标（原先是一个圆点 / ✦ 符号）。
- **AI 总结面板标题栏**：把 `h3::before` 的字符 `✦` 换成插件品牌图标（内联 SVG + 品牌渐变底）；"继续追问"标题前的 `✦` 一并去掉。
- **总结贴边收起标签**：`✦ AI 展开` 里的字符星号换成插件品牌图标。
- 右键菜单与工具栏 action 统一使用 `icons/*`（新增菜单 `icons` 与 `chrome.action.setIcon`），安装/启动/worker 唤醒都会重新应用。
- 下载面板标题栏内联插件品牌图标（shadow root 内不能直接引用 `chrome-extension://` 资源）。

### 测试

- 新增 `test/dash_engine.test.js`（8）、`test/hls_plan.test.js`（6）、`test/mp4_engine.test.js`（10）、`test/mp2t_engine.test.js`（6）、`test/downloader_engine.test.js`（10）、`test/branding.test.js`（6），并更新 `summary_toc_download.test.js` 以断言目录按钮已被移除。
- 新增 `tools/e2e_download.js`：真实无头浏览器端到端验收——加载扩展、校验引擎、真实 B 站视频 DASH→合流 MP4→`<video>` 播放、HLS(TS)→MP4、HLS(fMP4)→MP4、站点解析、下载面板渲染、点击下载并通过 `chrome.downloads` 落盘。
- `tools/make_download_fixtures.py` 生成测试用媒体样本（B 站 DASH fMP4、真实 MPEG-TS），避免测试依赖大文件和实时网络。

## v1.1.23 — 目录图标与章节横条的配色统一（2026-11-09）

- 目录图标不再是「横条里的一个灰色小方块」：
  - 起因是 `color:inherit` 继承到面板的深色正文色（图标不在标题元素内），而 `--accent` 在总结面板里又解析成中性灰。现在改用专用的 `--toc-accent`，并把它提到 `.window.summary-window` 上，让横条与图标共用同一个颜色。
  - 常态无边框、无底色，仅靠 70% 透明度弱化；悬停/展开时才铺一层同色淡底。
  - 加 `appearance:none` 去掉浏览器默认按钮外观。
- 横条本身减淡：渐变由 16%/6% 降到 11%/5%，投影收敛为一层浅晕，避免整条偏重。
- 「当前」徽标去掉硬边框，改为同色淡底，与图标同一视觉语言。
- 目录下拉的高亮项同样改用 `--toc-accent`，不再出现灰色高亮。
- 新增配色回归断言（图标必须使用 `--toc-accent`、禁止 `color:inherit`、常态透明底）。

## v1.1.22 — 目录按钮移到当前章节横条内（2026-11-09）

- 目录图标现在位于**当前章节标题前面**（同一横条内，竖条右侧、标题文字之前），随横条一起出现和消失；点击后在横条正下方展开目录，点条目直接跳转。
- 实现方式为**纯叠加定位**：图标是覆盖在横条左侧 38px 内边距里的独立元素，**从不写入 Markdown DOM**，因此不会与流式重绘互相干扰（这一点本轮已用真实配置环境验证：流式总结完整生成、目录 5 条逐条跳转正常）。
- 修正了此前的验收误判：测试浏览器未配置 API Key 时，总结与追问都会失败，表现与「流式卡死」完全一致。新的 `tools/accept_toc_inline.js` 会先配置 mock 提供方再验证。

## v1.1.21 — 下载方案补全：嗅探 / HLS / DASH（2026-11-09）

按 res-downloader、MediaSync 的下载思路把覆盖补齐：

- **网络嗅探扩展到全部类型**：`.mp4/.m4s/.flv/.webm/.ts/.aac/.mp3/.m4a/.m3u8/.mpd`，并用 `onHeadersReceived` 的 content-type 识别没有扩展名的 CDN 地址；结果区分 video / audio / hls / dash，持久化到 `chrome.storage.session`，service worker 休眠不丢失。
- **HLS（m3u8）**：解析主播放列表取最高码率、逐分片下载并合并为 `.ts`，带分片级进度；页面跨域失败自动改用后台取分片；加密流明确提示。
- **DASH（mpd）新增**：解析 AdaptationSet，分别取出最高分辨率的画面与独立音轨，各存一个文件（浏览器无法合流，与 ffmpeg 类工具的产物一致）。修复了一个偏移量 bug——子块内的偏移被错误地应用到整份文档上，导致总选中最低分辨率。
- **扩展通道下载**：内容脚本的 `fetch` 受页面 CORS 限制，改为由 offscreen 文档以扩展身份取流（带 cookie、分块回报进度），再交给下载 API 保存。
- **失败降级链**：后台通道 → 浏览器直接下载（浏览器 cookie + DNR Referer）→ 页面内 fetch，失败原因直接显示在进度文字里，不再只说“下载失败”。
- 下载入口直接使用能力探测已确认的地址（此前依赖 `mediaState`，视频总结面板没有该对象，会静默卡住）。

新增 `test/dash_download.test.js`（7 项）与 DASH 后台解析验证。

## v1.1.20 — 视频下载真正可用（2026-11-09）

三个真实缺陷让「下载视频」一直不工作，均已定位并修复：

1. **按钮可见却点不动**：`setDownloadCapability` 用 `item.ui.videoDownloadBtn || item.ui.mediaDownload` 取按钮，面板切换模式后取到的是上一个面板残留、已脱离文档的节点，于是「启用」状态写到了死节点上，可见按钮只被改了 `hidden`，`disabled` 永远是 true。现在按当前 `panelMode` 选取仍在文档中的按钮。
2. **卡在「正在解析视频下载地址…」**：`downloadMediaVideo()` 依赖 `item.mediaState`，而视频总结面板没有这个对象，函数直接静默返回。现在直接用能力探测已确认的候选地址下载（同源走页面内进度，跨源走扩展通道）。
3. **跨域 CDN 一律 `Failed to fetch`**：内容脚本的 `fetch` 受页面 CORS 限制。新增扩展侧下载通道：offscreen 文档以扩展身份取流（带 cookie、不受 CORS 限制、分块回报进度），再由 `chrome.downloads` 保存。

另外修复一个隐藏问题：新增的桥接调用漏了 `namespace: 'LPS_EXT'`，后台会直接丢弃消息，导致网络嗅探与 HLS 下载一直是空操作。

- 追问框与操作栏的左右内边距改为 21px，和总结正文对齐（原先 14px，视觉上参差）。
- 后台：嗅探结果持久化到 `chrome.storage.session`（service worker 休眠不再丢）、`onHeadersReceived` 按 content-type 识别无扩展名地址、offscreen 就绪竞态修复、SSRF 防护拦截十六进制/十进制 IP。
- 新增 `tools/accept_real_download.js`：在真实公开 MP4 页面上验证「按钮可点 → 进度 → 文件落盘」。

## v1.1.19 — 输入方式、吸顶标题与视频下载（2026-11-09）

- **追问框不再限制输入方式**：输入框改为普通文本框行为，隔离了所有全局快捷键 / 手势 /「点外面」处理器；不再在回答期间 `disabled`；IME 与语音输入的目标元素在面板重绘后不再被销毁（复用同一节点）；草稿与焦点跨重绘保留。实测支持键盘、`Input.insertText`（听写工具）、`execCommand`、Ctrl+V 粘贴、IME 组合输入、直接赋值六种路径。
- 修正 `isEditingEvent` 在 closed shadow root 下的重定向失效（与上一版目录 bug 同源），面板内输入框现在会被正确识别为「正在编辑」。
- **吸顶章节标题更醒目**：左侧强调色竖条、主色文字、加粗放大、渐变底与投影，并显示「当前」徽标；改用专用 `--toc-accent`（`--accent` 在总结面板里解析为灰色，原设计看不出来）。
- **视频下载能力增强**（参考 res-downloader / MediaSync 的嗅探思路）：
  - 后台网络嗅探升级：新增 `onHeadersReceived` 按 content-type 识别无扩展名的 CDN 地址，覆盖 `.m3u8/.ts/.webm/.aac` 等，并区分 video / audio / hls。
  - 嗅探结果持久化到 `chrome.storage.session`，service worker 休眠后不再丢失。
  - 新增 HLS(m3u8) 下载：解析主播放列表取最高码率、逐分片下载并合并为 `.ts`，带分片级进度；页面跨域失败时自动改用后台取分片。
  - `blob:` 播放器且 DOM 无直链时，自动回退到网络嗅探结果，从而提供下载按钮。
  - 新增 `extension/hls.js` 纯解析器（可单测），后台通过 `importScripts` 复用。
  - 加固 SSRF 防护：拦截十六进制/十进制 IP 写法（`0x7f000001`、`2130706433`）。
- 新增验收脚本：`tools/accept_input.js`（六种输入方式）、`tools/accept_hls.js`、`tools/cdp.js`；新增 `test/hls_download.test.js`（10 项）。

## v1.1.18 — 目录点击无反应与语音输入（2026-11-09）

- **修复「点击目录没有任何反应」的真正根因**：总结界面在 closed shadow root 内，挂在 `document` 上的「点外面收起目录」监听器拿到的是被重定向的 `composedPath`（只剩 host），于是点目录项自己被误判成「点外面」，列表在 `pointerdown` 瞬间被隐藏 —— 元素消失后 `mouseup`/`click` 都收不到，跳转永远不会发生。现在在 shadow root 内部用真实路径判断，并让 document 层忽略宿主内部事件。
- 修复面板重建时目录与追问框累积叠加：重建前先清理旧的 `.summary-toc` / `.followup-box` 与滚动监听。
- 修复语音输入法无法输入：追问输入框不再在回答期间被 `disabled`；草稿与焦点在面板重建后自动恢复，补上 `beforeinput` / `compositionend` / `paste` / `drop` 同步。
- 目录跳转改为「平滑滚动 + 容器坐标兜底 + 位置校验后强制到位」，不再依赖可能被裁剪层吞掉的动画。
- 新增 `tools/accept_all.js`：一次跑完配置、开面板、真实鼠标点击目录、真实按键与 IME 组合输入的端到端验收。

## v1.1.17 — 总结目录跳转、追问输入与字号联动（2026-11-09）

- 修复「点击目录不跳转」：跳转改用 `scrollIntoView` 并按滚动容器测量偏移；此前用 `offsetTop`（相对被定位的答案卡片）计算，落点错误。
- 修复目录导致正文被压扁：只让「当前章节」标题吸顶，之前所有标题同时 sticky 会互相覆盖，目录点击看起来毫无变化；同时给总结内容区加最小高度。
- 修复追问框无法输入文字：追问区移出 `.summary-scroll`（该容器被面板 `overflow:hidden` 裁剪），改为固定在正文与操作栏之间的独立区域。
- 追问区字号跟随总结字号：新增统一的 `SUMMARY_TEXT_SELECTOR`，A± 同时作用于追问正文、输入框与角色标签。
- 新增验收脚本 `tools/accept_stream.js`、`tools/accept_followup.js` 与 `tools/acceptance_mock.js`（慢速流式 mock）。

## v1.1.15 — B 站视频下载、抖音错绑与 Markdown 表格（2026-11-08）

- 修复 B 站「下载视频」无文件：B 站播放器用的是音视频分离的 DASH `.m4s`，浏览器无法拼成可播放的 MP4。现在改走 `platform=html5` 渐进式接口，拿到单文件 MP4 再下载；实测 51,973,319 字节、`ftyp/moov` 完整可播。
- B 站音视频解析并行执行，总结时同时准备音频轨与可下载 MP4；可下载 MP4 标记为 `downloadOnly`，绝不会因为它而被选去「总结」。
- 修复抖音偶尔总结成「别的视频」：详情请求现在始终携带从当前播放器推导出的 `aweme_id`，带回的 id 必须完全一致，否则丢弃响应；MAIN-world hook 也优先使用显式 id，不再回退到地址栏/推荐流猜测。
- Markdown 渲染新增 GitHub 风格表格（含 `:---:` 对齐）、图片（仅允许 http(s)/data:image）、任务列表和删除线；表格在窄窗口内横向滚动，表头吸顶。
- 修复 `security_static` 生成物比对在 CRLF 工作区下误报。

## v1.1.14 — 全方位性能提速（2026-11-08）

- 不再把 `i18n.js` 注入每个网页和 iframe；内容脚本不读取这份语言表，弹出页/选项页仍单独加载。每个 frame 少解析约 20 KB。
- 视频总结不再无条件等待 20 秒字幕探测：抖音/TikTok 直接跳过无效字幕探测，普通无字幕视频只探测 3.5 秒，YouTube/B 站保留 12 秒。
- 长音频 ASR 改为最多 2 路并发分包上传，保持分包顺序和失败信息，36 分钟视频的 5 分钟分片不再串行等待。
- 抖音详情结果增加 120 秒内存缓存，总结后立即点下载不会重复请求详情接口。
- 鼠标只是路过链接时取消空闲建壳任务，避免为不会打开的预览提前创建整张 shadow-root UI。
- 无窗口时摘要背景同步和会话保存定时器直接返回，减少常驻页面的无效工作。

## v1.1.13 — 视频/音频下载修复与字幕总结下载（2026-11-08）

- 修复抖音视频“总结完成但下载视频失败”：优先把抖音详情返回的完整 MP4 放进下载候选，下载时先直链优先，不再先录制 MediaSource。
- 下载改为页面内 `fetch` + Blob 保存，保留抖音第一方 Referer，避开 CDN 无 Referer 的 403；页面跨域受限时再回退后台下载。后台下载不再使用无效的 `DownloadOptions.headers`，并补齐 DNR 的 `other` 请求类型。
- 修复视频描述与实际容器不一致：下载文件名按 `.webm`/`.mov`/`.mkv`/`.m4a` 等真实扩展名生成，抖音 MP4 仍为 `.mp4`。
- 字幕总结面板新增“下载视频”“下载音频”按钮；首次点击时才解析媒体详情，抖音字幕总结也能拿到完整 MP4 和专用音频轨。
- 修复抖音详情页 DOM 没有 `data-aweme-id` 时跳过详情请求的问题：只要地址是 `/video/{id}`，仍会请求详情并由返回 ID 校验绑定关系。
- 实测：抖音视频下载 20,486,650 字节 MP4、11,237,849 字节 M4A；字幕总结测试页下载视频成功。

## v1.1.12 — 抖音分享链与详情音轨修复（2026-11-08）

- 修复抖音详情页播放器没有 `data-aweme-id` 时无法绑定视频的问题：从播放器外层 `video_<aweme_id>` 类名读取当前视频 ID；详情返回的 ID 与地址栏视频页一致时也会被接受，不再被误判为“另一个视频”。
- 详情解析现在读取 `bit_rate_audio[].audio_meta.url_list` 的专用音频 DASH 轨，并放在背景音乐之前；抖音视频总结优先下载/转写音轨而不是完整 MP4。
- 新增抖音分享链接的 AI 总结入口：在其他页面点击链接旁的“AI 总结”或通过扩展消息触发时，后台解析短链、复用已打开的抖音标签页读取详情，直接进入音频总结；没有现成标签页时才短暂创建后台标签页并自动关闭。
- 补充回归测试：`video_<id>` 容器识别、专用音轨提取、分享链接解析和内容脚本 ID 校验。

## v1.1.11 — 长视频音轨分包与详情兜底（2026-11-08）

- 修复抖音详情接口的签名兜底：签名函数抛错或返回空时，改用带 Cookie 的简化详情请求，避免整个详情响应丢失、只剩 MSE 缓存或背景音乐。
- 长视频改走独立音轨 + 后台分包转写：36 分钟、188 kbps 的音轨不再塞进 `chrome.runtime.sendMessage` 的超大 data URL；后台按 5 分钟分段上传，避免长音频直接超时或内存失败。
- offscreen 以 16 kHz 解码长音频，降低 30–60 分钟音频的内存占用。

## v1.1.10 — 抖音音轨绑定与 AI 按钮首次定位（2026-11-08）

- 当前播放器优先使用与视频请求同一 `l` 日志令牌绑定的独立音频流；只有解码时长与当前视频时长相符才采用，避免把 26 秒背景音乐当成完整视频音轨。
- 详情视频地址无法直接解码时，增加隐藏媒体元素的音轨捕获兜底，从视频链路本地提取音频，不把原始视频发给模型。
- 修复 AI 按钮首次出现时先闪现在博主头像旁、再跳到视频右上角：创建时置于屏幕外，连续 3 帧确认播放器位置稳定后才定位显示；抖音还排除了明显小于真实播放器的预览卡片。
- 新增音频候选绑定、按钮定位稳定性的回归断言。

## v1.1.9 — 拖拽作用域、原图解析与 AI 按钮范围（2026-11-08）

- 拖动已选中的网页文字不再被当成链接/网址拖放，不显示拖放提示层，也不会打开预览窗口；文字仍保持浏览器原生拖拽。预览拖拽现在只允许从真实链接或图片起始。
- 图片预览继续读取多层祖先的 `data-full`/`data-original`/`data-actualsrc` 等原图属性、父级链接和 `srcset`；缩略图指向查看页时，会抓取该页的 `og:image`/`twitter:image` 元数据并替换为原图。
- 新增常见缩略图文件名变体（`-300x200`、`_thumb`、`/thumb/` 等）的原图推导；多个候选时缩短单个失败候选的等待时间。
- 视频 AI 按钮改为只在鼠标悬停可播放主视频时出现，移除页面加载后的自动扫描展示；评论区、通知、回复、表情、广告、过小或隐藏播放器一律排除。抖音还要求视频位于真实播放器容器内。指针离开视频和按钮范围后按钮会自动收起，不再停留到通知等位置。
- 总结窗口停靠状态下不再显示 `grab` 手型光标；只有自由浮动模式才显示可拖拽手型。
- 新增拖拽选区、原图解析、按钮范围和光标样式回归测试。

## v1.1.8 — 修复抖音 AI 总结绑定到其他视频（2026-11-08）

- 抖音总结只接受与用户点击的 `<video>` 节点及当前 `aweme_id` 明确绑定的媒体源；不再从标签页网络请求里随便取“最新 MP4”，避免把特效、广告、直播或相邻推荐视频当成当前视频。
- 详情接口回复必须返回请求的 `aweme_id` 且时长匹配；不再回显请求 ID 伪装成校验通过。
- 修复 MSE 分片归属：MediaSource owner 与 SourceBuffer id 分开，音轨/视频轨不再混在同一分组；请求只回传当前播放器的音频轨，避免大消息克隆失败。
- 当前视频详情解析失败时，直接从该播放器已缓存的 MSE 音轨离线解码，不再回退到未绑定 CDN 地址。无法证明归属时明确报错，不会生成错误视频的总结。
- 新增对应回归断言。

## v1.1.7 — 抖音 MSE 分片归属与时长兼容（2026-11-08）

- MSE hook 在 `URL.createObjectURL(MediaSource)` 阶段就绑定 MediaSource owner，确保按当前 `<video>` 的 blob URL 精确取分片。
- 详情接口的时长同时兼容秒和毫秒，避免命中有效 `play_addr` 后被错误的时长校验丢弃。
- 继续保留 React/DOM ID 提取、移动端 iteminfo、后台克隆和本地 MSE 解码兜底。

## v1.1.6 — 抖音 MSE 音轨抓取兜底（2026-11-08）

- MAIN-world hook 拦截 `MediaSource.addSourceBuffer` / `SourceBuffer.appendBuffer`，缓存当前播放器的带音频 MSE 分片。
- 详情接口、页面数据、网络请求和后台克隆都失败时，内容脚本按 SourceBuffer 分组取回分片，在本地解码为 WAV 后送 ASR，不需要前台录制或快进。
- 新增移动端 `iteminfo` 接口兜底，并扩大当前 `aweme_id` 的 DOM/React 数据提取。
- 新增 `test/douyin_mse.test.js`。

## v1.1.5 — 修复更新横幅 CSS 强制显示（2026-11-08）

- 修复 `.update-banner { display:flex }` 覆盖 HTML `hidden` 属性的问题；现在无更新时横幅真正不渲染。
- 版本比较、旧配置清理和 GitHub 跳转逻辑继续保留。
- 实测无更新时 `hidden=true` 且 `getComputedStyle(...).display === "none"`；模拟新版本时横幅显示，点击可打开对应 Release。

## v1.1.4 — 修复新版提示误报与更新链接（2026-11-08）

- 更新状态不再信任持久化的 `updateAvailable`，每次按当前扩展版本重新比较。
- 安装新版后旧的“发现新版本”横幅和同版本通知会自动清除。
- 弹窗更新按钮不再依赖后台消息，直接安全打开 GitHub Release 页面，并有 `window.open` 兜底。
- 选项页的更新状态和“打开 GitHub 发布页”使用同一套版本比较和链接校验。

## v1.1.3 — 修复流式总结中途停住（2026-11-08）

- 后台流式请求每 15 秒发送心跳，避免 MV3 Service Worker 在模型长时间停顿后被回收。
- 后台空闲超时改为“距离上一个增量 120 秒”，不再从请求开始计时，避免长总结被过早中断。
- 音视频总结内容脚本在增量间隔期间保持端口心跳；端口断开立即触发非流式兜底，不再干等 90 秒。
- 流式内容渲染改为 60ms 节流，降低长文本反复 Markdown 重排造成的主线程卡顿。
- 新增 `test/streaming_keepalive.test.js`。

## v1.1.2 — 更新检测双通道兜底（2026-11-07）

- 「立即检测」在后台消息失败时，选项页直接请求 GitHub API，再失败则读取公开 Atom Release 源。
- 避免 Service Worker 休眠、扩展刚重载或后台异常时一直显示“检查失败，请检查网络或令牌”。
- 保留 API 令牌、公开 Atom 回退和启动自动检查。

## v1.1.1 — 修复更新检测令牌/后台重试（2026-11-07）

- GitHub 返回 401/403/404 时自动改用公开端点重试；细粒度令牌未勾选仓库时也能检查公开 Release。
- 选项页「立即检测」在后台 Service Worker 刚休眠/重启时自动重试一次，避免误报“检查失败”。
- 保留令牌本地保存、启动自动检查和无自动下载行为。

## v1.1.0 — GitHub 更新检测（2026-11-07）

- 浏览器启动时检查 GitHub 最新 Release，发现新版时发送通知并显示工具栏弹窗更新横幅。
- 只提示，不自动下载；通知、横幅和选项页按钮只打开 GitHub Release 页面。
- 选项页新增「扩展更新」：启用/关闭启动检查、GitHub Personal Access Token、立即检测、状态和发布页链接。
- Token 只保存在本机 `chrome.storage.local`，不会注入网页；公开仓库可留空。
- 新增 `notifications` 权限和 `test/update_checker.test.js`。

## v1.0.10 — 后台克隆等待 MSE 元数据（2026-11-07）

- 离屏克隆播放器的元数据等待从 3.5 秒放宽到 8 秒，给 MediaSource 初始化/首个分片更多时间。
- 支持 `srcObject` 媒体流克隆；继续使用源播放器时长作为捕获截止时间。
- 该版本不改变前台播放，克隆成功时仍按默认 4× 后台捕获；无法克隆时明确失败，不会前台快进。

## v1.0.9 — 抖音播放器 ID 提取再增强（2026-11-07）

- DOM 播放器 ID 提取改为扫描所有祖先节点上的 `data-*` 属性，不再局限于固定字段名。
- `_SSR_HYDRATED_DATA`、canonical URL、页面脚本媒体 URL、MAIN-world 当前节点标记继续作为多路兜底。
- 预计时间与 MediaSource 后台捕获修复继续保留。

## v1.0.8 — 抖音当前视频取流继续增强（2026-11-07）

- 增加 `_SSR_HYDRATED_DATA`、canonical/og:url 和更宽的 DOM 播放器属性/ID 提取。
- 扫描页面脚本中的媒体 URL，补足 hook 未捕获到的完整 `play_addr`。
- 对点击播放器使用临时标记，hook 优先按当前节点解析，而不是旧地址栏或 DOM 中首个视频。
- 继续保留详情 API、快手 GraphQL、页面声明、JSON-LD、网络请求和后台倍速克隆兜底。

## v1.0.7 — 更准确的预计时间与后台音轨兜底（2026-11-07）

- 预计剩余改为基于实际进度样本、阶段下限和停滞时间动态校准，每秒刷新“预计剩余 / 已用”，不再只减不增或过早显示 0 秒。
- 生成总结、ASR/转写、音频捕获等等待阶段分别设置最低剩余时间；阶段卡住时 ETA 会随实际等待增长。
- 离屏克隆播放器不再因为 MediaSource 的 `duration` 为 NaN/Infinity 而直接放弃；改为使用源播放器时长作为录制截止时间。
- 记录后台倍速捕获的源时长，避免克隆流时长不可读时误等 5 分钟。
- 抖音当前视频仍使用精确点击锚点；直达详情和后台克隆兜底并存。

## v1.0.6 — 抖音推荐流总结绑定当前视频（2026-11-07）

- 视频 AI 总结现在以用户点击/悬停的 `<video>` 节点为锚点，不再按 DOM 中第一个或旧播放器的 aweme_id 解析。
- 候选选择优先精确匹配锚点播放器；旧视频节点的直链/详情缓存不能抢占当前视频。
- 详情请求会把锚点节点临时标记给 MAIN-world hook，hook 按当前节点而不是地址栏旧 URL 获取 aweme_id。
- 详情返回的视频 ID 和时长都会与当前播放器校验；不一致则拒绝，避免总结上一条推荐视频。
- 修复精选页面在没有稳定 URL 时无法确定当前视频的问题。

## v1.0.5 — 预览标题栏移除插件品牌图标（2026-11-07）

- 删除预览窗标题栏左侧的 LinkDrag 蓝色链接图标，只保留网页 favicon（未启用 favicon 时只显示标题）。
- 移除标题栏品牌图标相关 CSS；拖拽预览、悬停小窗和画中画标题栏保持一致。
- 新增静态回归检查，确保标题栏不再注入 `.brand` 图标。

## v1.0.4 — 移除总结加载状态后的闪烁白色块（2026-11-07）

- 删除总结面板流式状态末尾的 `▋` 光标（三个加载点后面的白色闪烁块）。
- 保留三个加载点的轻微呼吸动画；总结完成后的正文不再有闪烁光标。
- 同步移除其他面板的流式块光标，并新增静态回归检查。

## v1.0.3 — 自动取色只看页面 UI（2026-11-07）

- 自动明暗判定优先采样页头、导航、侧栏和页面底色，不再把视频、音频、canvas 或播放器舞台当成主题依据。
- 深色视频 + 浅色页面 UI 保持浅色界面；浅色视频 + 深色页面 UI 保持深色界面。
- 修复 `main/#app` 被全屏播放器占据时误判为暗色的情况；强制日间/夜间和手动取色依据不变。
- 新增 `test/theme-ui.html`、`test/theme-ui-dark.html` 以及主题静态回归检查。

## v1.0.2 — 多平台媒体发现与完整视频下载链路（2026-11-07）

- 参考 videdown 增加抖音详情 API（`aweme/v1/web/aweme/detail`）和 `bit_rate.play_addr` 解析，优先拿完整带音频的 MP4。
- 增加快手 GraphQL `VisionVideoDetail` 解析；补充小红书、Instagram、TikTok、X 等平台的 `og:video`/`og:audio`、JSON-LD、页面数据和 CDN 地址发现。
- 页面媒体声明和 JSON-LD 会进入统一候选列表；能直接下载的视频先下载，必要时由扩展抽取音轨，绝不把原始视频直接发给 AI。
- 抖音、快手详情请求与页面媒体请求均有超时和回退，避免换视频后一直等待。

## v1.0.1 — 抖音换视频后的音频取流优化（2026-11-07）

- 抖音详情请求现在会带上当前播放器的 aweme_id，并在详情返回的 ID 与当前视频不一致时拒绝使用。
- 增强当前视频 ID 获取：URL、当前播放器的 data-* 属性、最近详情/API 请求中的 aweme_id，最后才使用页面数据。
- 页面数据按当前 aweme_id 过滤，避免刷新推荐流后把上一条视频的 `play_addr` 当成当前视频。
- 只有在拿不到直接地址时才录制；录制优先克隆离屏播放器，在后台以默认 4×（2–8× 可调）捕获音轨，前台正常播放不受影响。
- 抖音 MSE 流无法克隆时停止录制并提示，不再在用户正在观看的播放器上快进或偷偷改播放速度。
- 参考 videdown 的解析思路补充抖音详情 API（`aweme/v1/web/aweme/detail`）和 `bit_rate.play_addr` 完整视频地址；增加快手 GraphQL 详情解析，以及小红书/Instagram/TikTok/X 等平台的页面声明、JSON-LD 与 CDN 媒体地址发现。

## v1.0 — LinkDrag 首个正式版本（2026-11-07）

- 项目正式更名为 **LinkDrag**，版本号重置为 **1.0**。
- 新增简体中文 / English 界面语言设置，默认简体中文；英文可保存为默认语言。
- 网页 AI 总结面板加入内容区内边距，不再贴窗口边缘；长内容保持单滚动。
- 链接旁预览/AI 按钮避开图标链接本体，避免误触。
- 新增 webRequest 媒体 URL 观察、抖音推荐流当前视频重绑定和网络请求优先取流。
- 录制兜底改为离屏克隆播放器后台捕获，默认 4×（可设 2–8×），前台播放不受影响；抖音 MSE 无法克隆时停止而不是前台快进。
- 首次发布：GitHub `QQQOrange/LinkDrag`。

## v1.9.49 — 网页总结内边距与图标链接 AI 按钮避让（2026-11-07）

- 网页 AI 总结面板改为与音视频总结相同的“内容滚动区 + 外部操作栏”，正文框不再贴窗口边缘，长正文只有一处滚动条。
- 链接旁 AI 总结按钮和预览按钮改为完全避开链接矩形：优先放在链接左右两侧，空间不足时移到下方，不再覆盖 24×24 等小图标链接。
- 图标链接实测：AI 按钮与链接矩形无交叠，预览按钮同样无交叠。

## v1.9.48 — 抖音推荐流单页刷新后的当前视频识别（2026-11-07）

- 点击视频 AI 按钮时重新获取当前连接的 `<video>`，不再使用推荐流刷新前的旧节点。
- 性能资源按开始时间倒序，优先用最近一次加载的抖音视频地址；同时读取播放器父节点的 `data-*` 媒体字段。
- 推荐流刷新后即使 URL 未变化，也优先绑定当前正在播放/可见的视频，减少只能退回播放器录制的情况。

## v1.9.47 — 页面配色参与自动主题（2026-11-07）

- 自动主题从“系统亮暗覆盖一切”改为“页面真实底色 + 系统偏好”共同决定：页面深色优先夜间 UI，页面浅色优先日间 UI。
- AI 浮出按钮、总结进度条、加载卡片和总结窗口使用同一套页面感知主题，不再出现按钮与进度条日夜不一致。
- 抖音推荐流刷新后重新绑定当前 `<video>`，性能资源按最新时间取地址，并读取播放器父节点 `data-*`，避免对已断开的旧视频节点做总结。
- 保持「强制日间 / 强制夜间」设置的最高优先级。

## v1.9.46 — 滚动、抖音当前视频与浮层主题统一（2026-11-07）

- 总结窗口进一步锁定为单一 `.summary-scroll`：窗口和 panel-body 取消滚动，答案卡片不再设置内部滚动/最大高度，操作栏与滚动区完全分离。
- 抖音推荐页按播放中、可见、有画面的 `<video>` 选择当前候选，不再优先使用页面数据里可能属于另一条视频的 URL。
- AI 浮出按钮、顶部总结进度条和加载卡片统一使用同一套亮/暗主题判定：显式主题优先；自动模式同时参考页面真实底色和系统偏好，页面深色用夜间 UI，页面浅色用日间 UI，不再出现按钮黑夜、进度条白天。
- 抖音活动视频跳过可能过期的详情 URL，直接从当前播放器音轨捕获；保留页面数据 URL 作为无活动播放器时的兜底。
- 新增主题与候选选择回归检查。

## v1.9.45 — 抖音音轨、单滚动与真实视频下载修复（2026-11-07）

- 抖音优先解析详情里的视频 `play_addr` 各编码变体，不再让 `music.play_url` 背景音乐抢在视频前面；页面数据同时收集 `music.play_url` 的字符串/对象两种结构。
- 视频总结增加播放器音频节点捕获兜底：`captureStream` 没有音频轨时，改用 `createMediaElementSource` 捕获真实播放音频。
- 视频下载对 Blob/MediaSource 改为 MediaRecorder 录制实际画面与音轨，下载 `.webm`；纯音频流仍会被拦截。
- 总结窗口改为单滚动：内容区独立滚动，底部操作栏固定但不覆盖正文；长文本滚到底部仍完整可见，不再出现内外双滚动条。
- 新增 `test/douyin_urls.test.js` 覆盖抖音 URL 遍历与候选优先级。

## v1.9.44 — 媒体下载校验与视频音频转换修复（2026-11-07）

- 修复 DASH/YouTube 音频流被误判为视频，导致「下载视频」保存出只有声音的 MP4：优先读取 URL 的 `mime`/`mime_type`，并在下载前用媒体元数据探测画面。
- 视频总结改用「直接解封装音频 → 播放器音轨捕获」两级转换；失败时明确停止，绝不把原始视频发给模型。
- 修复总结窗口字号按钮的样式表挂载位置错误：改挂到 closed shadow root 内，A−/A+ 跟随明暗主题。
- 新增 `test/media_url_kind.test.js`，覆盖 `mime=audio`、`mime=video` 与扩展名回退。

## v1.9.43 — 总结窗口美化与 SRT 字幕下载（2026-11-06）

- 音视频/视频总结窗口重做视觉层：渐变强调条、品牌图标、来源卡片、内容卡片、渐变进度条和吸底操作栏。
- 新增「下载字幕 SRT」：原生 VTT/SRT、YouTube、Bilibili 保留真实时间轴；ASR/纯文本按媒体时长生成连续估计时间轴，文件名自动使用视频标题。
- 字幕按钮会随转写状态显示/隐藏，取消、重试、无字幕和文本降级场景不会误触发。
- 新增 `test/srt.test.js` 覆盖时间轴解析、SRT 格式和 1 小时以上时间戳。
- 修复总结窗口宽度过窄导致操作栏拥挤的问题。

## v1.9.42 — 安全加固、长音频修复与构建链重建（2026-11-06）

- 页面内设置面板改用 closed shadow root；已保存的 API Key 不再写入页面 DOM，页面脚本无法读取或改写。
- 阅读模式改用无脚本沙箱；快照移除音视频/表单/内嵌框架，并修复 `<base>` 相对地址解析和异步抓取串页问题。
- 修复长音频（44.1/48 kHz → 16 kHz）分段 WAV 的双重采样问题，后续分段不再加速/静音；增加回归测试。
- 修复媒体取消/重试竞态、AI 流端口未释放、总结窗口下载候选被清理、重复渲染后无法拖动等交互问题。
- HLS 支持 master playlist/音频 rendition，并对 MPEG-TS 明确提示不支持；补齐 B 站分P cid、字幕实体解码和页面状态恢复。
- 收紧 DNR：只对媒体 CDN 补充 Referer，不再改写 Origin，也不再匹配 douyin 主站/API；文档同步披露权限。
- 媒体 URL 拒绝 localhost/私网；媒体抓取、页面注入和后台消息增加来源校验。
- 构建链改为单一源 `src/extension.content.js` + 版本占位符，旧字符串补丁构建器归档到 `tools/legacy/`。

## v1.9.41 — AI 按钮/贴边标签/总结窗口跟随日夜间（2026-11-06）

- 链接 AI 按钮增加深色主题样式。
- 贴边展开按钮和总结窗口在主题变化时实时刷新颜色。
- 视频 AI 按钮跟随主题。

## v1.9.40 — X/Twitter 媒体直链与 HLS 捕获（2026-11-06）

- 捕获 m3u8/ts 媒体 URL，解析 X 页面中的 video.twimg.com mp4 直链。
- 视频不再直接发送后台；没有音轨时明确停止。
- 双下载按钮保留。

## v1.9.39 — 抖音详情 API 与音频优先（2026-11-06）

- 页面 MAIN world 读取 aweme_id，使用 TikTokDownloader 的 A-Bogus 算法调用抖音 detail API。
- 优先使用 aweme_detail.music.play_url 音频；没有音频才使用 video.play_addr。
- 绝不把原始 video payload 发送到 ASR 后台；没有音轨时明确停止。
- 双下载按钮保留。

## v1.9.38 — 音视频总结拆分为下载视频/下载音频（2026-11-06）

- 下载视频按钮只下载视频文件。
- 下载音频按钮优先下载独立音轨；视频源则离线解码音轨后下载完整 WAV。
- 按钮按候选媒体类型显示。

## v1.9.37 — 抖音不再把简介当字幕（2026-11-06）

- 抖音/TikTok 禁用通用字幕 DOM 兜底，避免把视频简介、评论或推荐卡片当作字幕总结。
- 有原生字幕轨道才走字幕；否则强制下载音频/视频并 ASR。
- 保留直接音频优先、403 分层和当前网页 DOM 快路径。

## v1.9.36 — 抖音下载头与媒体 Range 修复（2026-11-06）

- 按 TikTokDownloader 的下载请求头补充 Range: bytes=0-；抖音媒体通过 DNR 设置 Referer/Origin。
- 抖音音频优先读取 music.play_url，另从 music/audio 网络 URL 捕获。
- 403 区分 CDN 与 ASR Key，便于定位。

## v1.9.35 — 抖音音频捕获与 403 诊断（2026-11-06）

- Douyin hook 捕获 music/audio URL；页面数据优先读取 music.play_url。
- HTTP 403 区分媒体 CDN 盗链和硅基流动 ASR Key 权限，不再只显示 HTTP 403。
- 扩展上下文失效提示刷新页面。

## v1.9.34 — 抖音音频优先与扩展上下文失效提示（2026-11-06）

- 抖音优先从 RENDER_DATA / 页面数据读取 music.play_url 音频地址，没有再下载视频。
- 扩展后台 context invalidated 时提示刷新当前页面，不再显示误导性网络错误。
- 当前网页总结走 DOM 快路径，流式输出保留。

## v1.9.33 — 当前网页总结直接读当前 DOM（2026-11-06）

- 当前页面总结不再重新下载同一页面，直接使用已渲染正文。
- 跨页抓取超时缩短到 12 秒；仍保留流式输出和三点动画。
- 四边缩放、空白防护、贴边侧边与长按拖动保留。

## v1.9.32 — 总结空白防护与贴边按钮交互修复（2026-11-06）

- closePanel 增加 summary 防护，不再有任何路径能把总结窗口变成空壳。
- 贴边按钮短按在 pointerup 展开，避免 pointerdown preventDefault 抑制 click。
- 四边/四角缩放、尺寸记忆、贴边侧边与长按拖动保留。

## v1.9.31 — 四边缩放与拖拽预览不再清空总结（2026-11-06）

- 总结窗口支持上下左右及四角拖拽缩放，尺寸持久化。
- 打开新的拖拽预览时不再 closePanel 掉 summary，修复空白遮罩。
- 网页总结字号/透明度、贴边侧边与长按拖拽位置保留。

## v1.9.30 — 总结窗口缩放、右侧贴边、贴边拖拽与网页外观控制（2026-11-06）

- 网页/音视频总结窗口支持右下角拖拽调整宽高，并记住最近尺寸。
- 贴边按钮跟随窗口所在侧（默认右侧），支持长按后沿边缘拖动并记住垂直位置。
- 展开/收起保留滑动和淡入动画。
- 网页 AI 总结增加字号和透明度控制；长正文内部滚动，不覆盖操作按钮。

## v1.9.29 — 直接下载音频与日间配色修正（2026-11-06）

- 音视频不再调用播放器录制；优先直接下载独立音频/视频文件并离线解码。
- 没有可下载音轨时明确停止并说明，不再捕获播放器声音。
- JS 生成的日间调色板改为蓝色调浅色，解决截图中的灰色外框。
- 网页总结正文设置最大高度内部滚动，避免覆盖操作按钮。

## v1.9.28 — 日间淡雅配色与网页总结内容滚动（2026-11-06）

- 日间调色板改为白色/浅蓝灰，去掉预览窗口灰色外框观感。
- `.text-ai-answer` 增加最大高度和内部滚动，长总结不再覆盖复制/重新总结按钮。
- 保留总结弹窗可见、页面可滚动和 AI 按钮入口。

## v1.9.27 — 修复 bare summary 导致的背景滚动锁（2026-11-06）

- hasModal / hasPip 明确排除 bare summary 窗口，避免打开总结后页面无法滚动。
- 保留总结弹窗可见性和页面点击不关闭。

## v1.9.26 — 修复总结窗口被 syncSummaryBackdrop 隐藏与滚动锁（2026-11-06）

- 修复渲染期间 panel.hidden 被误判，导致 summary 窗口 display:none、页面却已 scroll lock 的问题。
- summary 不再参与 lockScrollWhenPip 的滚动锁。
- 工具栏 AI 与链接 AI 都直接打开网页总结弹窗；日间主题保持白色/浅蓝。

## v1.9.25 — 工具栏 AI 直接弹出网页总结（2026-11-06）

- AI 页面助手工具栏按钮改为直接打开独立的网页 AI 总结弹窗，不再先显示需要二次点击的面板。
- 链接旁 AI 按钮与工具栏 AI 按钮都走网页总结；音视频仅由播放器按钮进入。
- 日间主题继续使用白色/浅蓝现代配色。

## v1.9.24 — 现代日间配色与构建校验（2026-11-06）

- 日间主题从灰色改为白色/浅蓝现代配色，窗口边框和投影更轻。
- 修复构建脚本 maxWindows 校验导致 content.js 未写入的问题。
- 链接 AI 永远打开网页总结；音视频总结只由播放器按钮打开。
- 保留 summary 页面点击保护、贴边按钮、流式输出。

## v1.9.23 — 修复 AI 窗口循环阻塞与 pointerdown（2026-11-06）

- 修复 openWindow 淘汰窗口时对受保护 summary 反复调用 closeWindow 导致的无限循环；这会表现为 AI 按钮完全无反应。
- AI 按钮在 pointerdown 即触发，click/pointerup 仍保留兜底。
- 链接旁 AI 永远打开网页总结，音视频总结只由播放器按钮打开。

## v1.9.22 — 链接 AI 强制使用网页总结（2026-11-06）

- 链接旁 AI 按钮无条件进入网页 AI 总结，彻底移除 probeMediaFromPage，避免任何页面视频被误判为音视频总结。
- 音视频总结只由播放器旁的 AI 按钮进入。
- 保留真实 pointerup 兜底和页面点击不关闭 summary 的修复。

## v1.9.21 — AI 按钮 pointerup 兜底（2026-11-06）

- AI 按钮同时监听 click 和 pointerup，页面捕获 click 时仍能打开总结。
- 普通网页链接直接打开网页总结，不探测广告视频。
- 页面点击不再关闭 summary 面板；贴边按钮保持可见。

## v1.9.20 — 链接旁 AI 按钮点击修复（2026-11-06）

- 移除 AI 按钮 pointerdown 的 preventDefault，避免真实鼠标点击被吞。
- AI 按钮点击时捕获当前链接并在异常时显示明确提示。
- 网页 AI 总结打开失败不再静默失败。
- 保留页面点击不关闭 summary 面板的修复。

## v1.9.19 — 页面点击不再关闭总结面板（2026-11-06）

- 修复全局 mousedown 外部点击处理误把 summary 面板 closePanel 的问题；这是“点页面后小窗消失”的直接原因。
- 贴边 AI 标签点击被识别为扩展 UI，不再触发外部点击关闭。
- summary 面板/窗口只有明确关闭动作才关闭。

## v1.9.18 — 贴边按钮露头与展开提示（2026-11-06）

- 贴边隐藏后在页面左侧固定显示 AI 按钮（含“展开”提示），不会被页面内容遮挡。
- 收起时提示点击左侧 AI 按钮展开。
- 修复贴边状态在完成/重绘时被重置，导致没有入口的问题。
- 网页正文总结与音视频总结保持独立窗口。

## v1.9.17 — 贴边收起与网页/媒体总结分流（2026-11-06）

- 网页 AI 总结和音视频总结彻底分流，普通网页不再因页面里的广告视频误开音视频面板。
- 网页正文总结继续使用流式文本端口，状态显示读取正文/生成中/已加载完成。
- 所有总结面板增加左侧贴边按钮：点击后滑出并变成左侧 AI 图标，再点图标滑回。
- 修复 bare 窗口被误判为阅读模式导致网页正文永远读取失败的问题。
- 修复贴边图标在总结完成后被清理、无法展开的问题。

## v1.9.16 — 缓存清理、内存泄漏与速度优化（2026-11-06）

- 清理媒体捕获的 progress/timeupdate 监听、AudioContext、MediaStream tracks 和 AI port。
- 限制 media hook seen/observedTimedTextUrls 增长；后台媒体缓存维持最多 3 条。
- ASR 分段改为最多 3 路并发，减少长视频串行等待。
- 大音频 DataURL 通过 storage 暂存，后台读取后删除临时 key。
- YouTube 优先直接音频 URL，B 站字幕/音频优先，视频捕获 1.25x 保持音高。

## v1.9.15 — YouTube timedtext 捕获与窗口保护（2026-11-06）

- 按 Chrono 实现监听实际 `/api/timedtext` 请求，读取 `pot` 参数并补全字幕 URL。
- 加入 poToken、timedtext URL、JSON3/裸 URL/VTT 回退和原生 textTracks。
- 总结窗口设置为受保护窗口：非关闭按钮/非关闭动作不能关闭。
- 三点加载动画使用独立 DOM 元素，不依赖 markdown 重绘。

## v1.9.14 — Chrono 的 YouTube timedtext/pot 参考实现（2026-11-06）

- 参考 Chrono `youtube-page.js` 记录 `/api/timedtext` URL 与 `pot` 参数。
- YouTube 字幕 URL 使用页面实际 timedtext 参数，不再只请求裸 baseUrl。
- 增加 poToken 提取和 JSON3/VTT/XML 兜底。
- 保留 YouTube 音频直链优先，视频捕获速度 1.25x 保持音高。
- 三点加载动画、已加载完成标记和点击页面不关闭窗口。

## v1.9.13 — 三点加载动画与 YouTube 音频直取（2026-11-06）

- 流式输出末尾增加三个循环闪烁的点，完成后自动消失。
- YouTube 页面 MAIN world 读取 adaptiveFormats 音频 URL；有直链时后台直接下载，不再把 10 分钟视频实时录成音轨。
- 视频捕获速度改为 1.25x 并保持音高，减少 ASR 乱码。
- 完成状态明确显示“已加载完成”。

## v1.9.12 — 媒体流式、步骤条和后台错误修复（2026-11-06）

- 音视频 ASR 完成后使用文本流式输出；面板显示实时部分文本和顶部加载动画。
- 音频 DataURL 过大时通过扩展 storage 暂存，后台读取，避免 message 通道异常。
- 总结窗口按实际路径显示步骤：字幕只显示字幕→AI，音频/视频才显示中间步骤。
- summary 窗口不再因页面点击/backdrop 关闭或变成空白遮罩。

## v1.9.11 — 路径感知步骤、页面点击保持与 YouTube 页面字幕（2026-11-06）

- 字幕路径只显示“扫描字幕 → AI 总结”，不再显示音频/视频/ASR 步骤。
- 音频路径显示“扫描字幕、选择音频、语音转写、AI 总结”；视频路径才显示“视频转音频”。
- YouTube 页面 MAIN world 优先读取 `ytInitialPlayerResponse` / `movie_player` 的 captionTracks，按 subtitle-easy 的 JSON3 规则提取。
- 点击页面非总结区域不再通过 backdrop 关闭 summary，也不会留下空白遮罩。
- 文本总结流式显示，面板保留进度/步骤；完成后进度固定 100%。

## v1.9.10 — 音视频摘要流式输出与空白遮罩修复（2026-11-06）

- 音视频 ASR 完成后不再等待非流式总结：背景先返回 transcript，内容脚本通过 `ldp-ai-stream` 流式显示总结。
- 字幕总结和音视频总结都会在生成过程中实时显示部分文本，不再整段等待。
- 媒体总结面板增加步骤条：扫描字幕、选择音频、视频转音频、语音转写、AI 总结。
- 修复总结窗口隐藏时 resize/scroll 重新出现；`syncStack` 不再把 summary 当作模态遮罩，避免点击页面后留下空白遮罩。
- 媒体面板完成后百分比统一为 100%。

## v1.9.9 — ETA 随进度下降与隐藏窗口修复（2026-11-06）

- `summaryLoadingRemaining` 同时参考实际速度和初始估算，ETA 只下降不反弹。
- `applySummaryWindow` 对 `summaryHidden` 窗口直接返回，避免 resize/scroll 把未开始的总结窗口重新显示。
- 总结面板关闭按钮增加独立事件，不再只依赖父窗口动作。

## v1.9.8 — 严格按 subtitle-easy / bilibili-transcript（2026-11-06）

- YouTube 字幕按 `subtitle-easy` 的 `yt-dlp` 逻辑：优先 JSON3，语言顺序 `zh-Hans → zh-CN → zh → zh-Hant → en → en-orig`，同语言人工字幕优先。
- B 站字幕按 `bilibili-transcript`：
  - `/x/player/wbi/v2?bvid=...&cid=...`
  - 失败后 `/x/web-interface/view` 的 `subtitle.list`
  - 再 WBI 签名备用
  - 页面上下文直接请求 `subtitle_url` 的 `body[].content`
- 隐藏的总结窗口不再因 resize/scroll 重新出现；panel 关闭按钮增加独立关闭处理。
- ETA 改为根据实际进度速度下降，不再只按固定初始值倒计时。

## v1.9.7 — 抖音音轨重试与按钮事件隔离（2026-11-06）

- 抖音 AI 按钮增加 pointer/key 事件隔离、最高层 z-index 和 tabIndex，避免点击穿透到页面控制或触发页面快捷键。
- 抖音媒体候选过滤图片 URL，优先使用真实音频/视频 URL。
- 视频捕获前临时取消静音并恢复；增加音频峰值检测，静音音轨不再送入 ASR。
- `empty-asr` / ASR 失败时自动尝试下一个媒体候选，避免一次空转写就直接失败。
- 仍保持“视频必须先转音频”的后台约束。

## v1.9.6 — 字幕获取优先级与超时修正（2026-11-06）

- B 站页面字幕先走无 WBI 的快速 `/x/player/v2`，只有失败才做 WBI 签名，避免有字幕时先等待 nav/签名。
- B 站字幕页上下文请求超时调整为 3.5 秒；字幕正文在页面上下文直接获取，避免 CORS/Referer 丢失。
- 字幕收集总等待从 8 秒提高到 20 秒，避免字幕刚返回就被音频链路抢先。
- 字幕读取阶段持续显示百分比，减少“长时间没有结果”的错觉。
- 媒体/ASR/后台请求均有明确超时。

## v1.9.5 — B 站字幕正文在页面上下文直接抓取（2026-11-06）

- `media_hook.js` 的 `LPS_BILI_SUBTITLE` 现在不仅返回字幕列表，还在 B 站页面上下文直接请求 `subtitle_url` 并解析 `body[].content`，避免 aisubtitle CORS/Referer 导致正文为空。
- 内容脚本优先使用页面返回的完整字幕文本，不再二次跨域请求。
- 实测 B 站目标页可以取得约 1005 字字幕正文。
- AI 请求失败现在会明确显示 network/detail，不再无限等待。

## v1.9.4 — 按 YouTube.js 参考实现字幕 continuation（2026-11-06）

- 阅读并对照本地 `ytjs-src/LuanRT-YouTube.js` 的 `MediaInfo.getTranscript()`：
  - `engagement-panel-searchable-transcript`
  - `ContinuationItem` token
  - `/youtubei/v1/get_transcript`
- 在 `media_hook.js` MAIN world 中读取 `ytInitialData` / `ytcfg`，避免内容脚本 isolated world 读不到页面对象。
- 字幕获取顺序：timedtext XML → YouTube transcript continuation → 页面字幕面板。
- `requestMediaAI`、`requestRemoteTranscript`、`requestMediaBytes`、ASR 请求全部补上超时。
- 继续禁用视频直发 Qwen，必须先转音频。

## v1.9.3 — 全链路静态审计修复（2026-11-06）

- 发现并修复 B 站通用 DOM 回退会把播放器 UI/侧栏文字误当字幕发给模型的问题；B 站现在只接受播放器接口/页面状态字幕，没有字幕直接走音频。
- 修复总结窗口透明度被外观控件在初始化时重新写回 92% 的问题；现在默认 100% 不透明白色/深灰面板。
- 修复窗口容器背景透明导致白色面板仍被页面色污染的问题。
- 文本模型请求加入明确字幕边界、文本长度检查和普通文本模型检查。
- 所有媒体/ASR 回调增加客户端超时，避免后台无响应时无限等待。
- 进度预计改为基于字幕长度/媒体时长的阶段估算，不再用任意百分比反推。

## v1.9.2 — 全链路审计：字幕上下文、文本模型、音频优先与真实 ETA（2026-11-06）

- B 站字幕增加页面 `__INITIAL_STATE__.videoData.subtitle` 回退，并保留页面 MAIN world + WBI 双层请求。
- AI 文本摘要增加文本模型检查、字幕长度检查和“模型误判空文本”自动重试。
- 预估时间改为基于字幕长度/媒体时长与阶段进度，不再用任意百分比反推。
- 修复总结窗口 header/panel/body 配色覆盖，统一日间白色/夜间深灰。
- 保留音频捕获与“视频必须先转音频”的后台硬约束。

## v1.9.1 — B 站页面字幕请求与总结窗口白色主题（2026-11-06）

- B 站字幕优先通过页面 MAIN world 请求 `/x/player/v2`，确保携带登录 Cookie；再回退 WBI 签名接口。
- 字幕文本确认取到后直接走文本 AI，成功后才显示总结来源“字幕”。
- 总结窗口默认使用不透明白色/深灰面板，并显式设置窗口 header、panel、body 背景，修复仍显示灰色混合的问题。
- 默认透明度改为 100%，仍可在窗口内调整。

## v1.9.0 — B 站总结加速、进度 ETA 与窗口配色（2026-11-06）

### 修复

- B 站字幕接口减少无意义回退，直连超时由 6 秒降到 2.2 秒。
- 总结浮层增加百分比和预计剩余时间；总结面板同步显示进度百分比。
- AI 流式生成期间持续更新进度，不再长时间停在同一条状态。
- 总结窗口改为明确的白底日间 / 深灰夜间主题，不再使用难看的页面灰色混合。
- 保持字体大小、透明度、页面正文不取消总结等交互。
- 抖音 AI 按钮在视频重挂载、滚动和鼠标移出后不再立即消失。

## v1.8.9 — 抖音 AI 按钮稳定与 B 站/YouTube 参考实现（2026-11-06）

### 修复

- 抖音等页面 AI 按钮不再因鼠标移出视频 280ms 就消失；延长隐藏延迟，并增加视频/按钮区域指针检测和定时重定位。
- 视频元素重新挂载后自动恢复按钮，按钮在视频可见时保持可点击。
- B 站字幕接口按参考项目优先 `/x/player/v2`；AI 字幕选择 `ai-zh`；新增登录态 WBI 签名备用请求。
- B 站直连超时由 6 秒降到 2.2 秒，减少反复等待。
- YouTube timedtext 按参考库先请求无 `fmt` 的 XML，再回退 JSON3。
- 后台绝不允许视频直接发 Qwen，必须先转音频。

## v1.8.8 — 严格按参考项目实现字幕/音频链路（2026-11-06）

### 修复

- B 站严格按参考项目：`/x/player/v2` 优先；字幕选择 `ai-zh` → 中文 → 任意；无字幕使用 `/x/player/playurl?fnval=4048&fnver=0&fourk=1` 的最低码率 `dash.audio`。
- YouTube 按参考项目的语言优先级和 timedtext 获取；同时补充播放器响应来源。
- **后台明确禁止视频直接发给 Qwen**：视频必须先转为音频；未拿到音轨返回 `audio-required`，不再触发 50507。
- 视频候选优先音频捕获；blob 无法读取时使用 `video.captureStream()` 录音后 ASR。
- 补充字幕/音频/视频来源显示和具体失败原因。

## v1.8.7 — 多候选音频优先与 Blob 播放器捕获（2026-11-06）

### 修复

- 媒体候选不再只取第一个捕获 URL；同时收集多个 `googlevideo`/媒体地址，并优先选择 `mime=audio`。
- 合成媒体候选绑定当前 `<video>`，无法直接下载时可继续从播放器 `captureStream()` 捕获音轨。
- 视频只有 blob/MediaSource 且音频捕获失败时，不再把视频直接发给 Qwen，避免再次出现 50507，而是显示明确原因。
- 参考 B 站提取器：无字幕时选择最低码率 DASH 音频并 ASR。
- 参考 YouTube 字幕提取器：保留字幕语言优先级和 timedtext 解析路径。

## v1.8.6 — 播放器音频捕获与视频链路兜底（2026-11-06）

### 修复

- YouTube 仅提供 blob/MediaSource 时，使用 `video.captureStream()` 从播放器捕获音轨，转 WebM 后上传 ASR，避免直接把视频发给 Qwen 导致 50507。
- 支持 `ytInitialPlayerResponse`、`movie_player.getPlayerResponse()` 和 `ytplayer.config` 三种 YouTube 播放数据来源。
- YouTube 音频格式支持 `adaptiveFormats` / `formats` 以及 `signatureCipher` 中的 URL。
- 媒体总结失败信息继续细分；下载按钮继续使用直接媒体地址。

## v1.8.5 — 直接媒体下载与跨平台媒体捕获（2026-11-06）

### 新增

- 总结窗口增加“下载媒体”按钮；直链通过 `chrome.downloads` 下载，Blob 媒体通过本地 object URL 下载。
- 在 YouTube、Bilibili、TikTok、X/Twitter、Instagram、Facebook 页面启动阶段安装媒体 URL hook，提前捕获视频/音频流。
- 下载文件名按标题和媒体类型生成，支持音频/视频。
- 下载权限与后台下载处理。

## v1.8.4 — 字幕空直接媒体回退、具体失败原因与统一配色（2026-11-06）

### 修复

- 字幕抓取失败、为空或不可读时，直接进入音频/视频链路；不再反复等待字幕。
- YouTube/B 站页面启动时即安装 MAIN-world 媒体捕获 hook，提前记录音频/视频流地址。
- 媒体错误区分 ASR、解码、空文本、网络、CORS、体积、YouTube 无流等具体原因。
- 总结窗口使用插件主题的 `--surface/--bg/--text/--border`，不再使用网页玻璃色。
- 总结窗口内部提供字号和透明度控制；设置页增加字号配置。
- 自动取色只决定日间/夜间，窗口固定中性配色，不跟随网页色相。

## v1.8.3 — 总结窗口交互、字号透明度与颜色策略（2026-11-06）

### 修复

- 总结期间透明 backdrop 不再拦截页面点击，点击正文不会关闭/取消总结。
- 总结窗口内增加字号 A− / A+ 与透明度滑杆，并持久化到设置。
- 设置页增加“总结文字字号”；透明度继续保留。
- 自动取色现在只决定日间/夜间界面，不再把页面色相带入窗口；调色板固定中性灰。
- 字幕总结显示“总结来源：字幕”，音频/视频总结显示“总结来源：音频（ASR）/视频”。
- YouTube `LOGIN_REQUIRED` 显示明确原因，不再误报普通媒体错误。

## v1.8.2 — 长音频分段、B 站音轨与离线解码（2026-11-06）

### 修复

- 长音频按 5 分钟切成独立 WAV 段上传 ASR，避免 50MB 单文件限制。
- B 站视频无字幕时自动解析 `dash.audio` 最低码率音轨，不再只走视频流。
- B 站播放器 API 增加页面上下文解析，规避扩展后台跨域限制。
- 新增 MV3 offscreen 文档，用浏览器音频上下文解码长音频；解码失败自动回退原始媒体上传。
- YouTube 无字幕时尝试从 `streamingData.adaptiveFormats` 解析音频 URL。
- 流式字幕总结失败时自动切普通请求，避免“抓到字幕却显示 AI 请求失败”。

## v1.8.1 — 字幕总结容错与 B 站字幕面板（2026-11-06）

### 修复

- 字幕提取成功后，流式 AI 连接被 MV3 Service Worker 终止时，自动改用非流式 `ldp:ai` 请求，不再直接显示“AI 请求失败”。
- B 站字幕接口增加 `x/player/wbi/v2`、`x/player/v2` 和 `x/v2/dm/view` 三层回退。
- 任何视频先探测字幕；只有字幕为空才进入媒体链路。
- YouTube 无字幕时尝试从 `streamingData.adaptiveFormats` 获取音频 URL，走 ASR。
- 字幕 AI 请求失败时保留明确错误，便于判断是普通 AI Key 还是字幕问题。

## v1.8.0 — ASR 上传实测与媒体模型搜索（2026-11-06）

### 修复

- 媒体 Key 测试改为真实 multipart 上传一段静音 WAV 到 `/v1/audio/transcriptions`，可以直接验证 ASR 端点与 Key，而不是只测 `/models`。
- 音频上传严格按 OpenAI 兼容接口：`file` + `model` + `Authorization: Bearer`，返回 `{"text":...}`。
- 旧 `chat/completions` 媒体地址自动迁移为 ASR，避免继续走错接口。
- 字幕优先：任何视频先探测字幕，无字幕才进入媒体链路。
- 媒体模型支持拉取、搜索并选择。

## v1.7.9 — ASR 媒体接口、字幕优先与媒体模型选择（2026-11-06）

### 修复

- 媒体接口默认改为正确的音频转写上传地址：`https://api.siliconflow.cn/v1/audio/transcriptions`。
- 音频使用 multipart 上传 `file` + `model`，默认 `FunAudioLLM/SenseVoiceSmall`，返回 `{"text":"..."}` 后再交给普通模型总结。
- 旧版 `.../chat/completions` 媒体配置自动迁移为 ASR 接口，避免继续把音频当文本接口发送。
- 所有含视频页面一律先检测字幕；只有没有字幕时才进入音频/视频链路，修复“有字幕却先提取媒体”的问题。
- 增加媒体模型「拉取模型」和搜索列表，不再只有手填。
- 媒体 Key / 普通 Key 的测试按钮和独立模型继续保留。

## v1.7.8 — B站/抖音链路与 ASR 上传完善（2026-11-06）

### 修复

- B 站字幕优先走页面 Cookie 上下文，再回退后台抓取；支持分 P 的 cid。
- YouTube/B 站字幕请求改为页面上下文优先，避免后台无登录 Cookie 导致空字幕。
- 参考抖音 MCP 方案：解析 `v.douyin.com` 短链 → iesdouyin 分享页 → `_ROUTER_DATA` → `loaderData` → `videoInfoRes` → `item_list[0].video.play_addr.url_list`，并将 `playwm` 替换为 `play`。
- 抖音媒体下载增加移动端 UA/Referer。
- ASR 严格使用 `POST /v1/audio/transcriptions`，multipart 上传 `file` + `model=FunAudioLLM/SenseVoiceSmall`，返回 `{"text":...}`；媒体接口 500/50507 时自动转写再总结。
- 媒体缓存、临时音频、DOM 媒体引用和 hook URL 在结束/关闭时清理。

## v1.7.7 — 字幕/媒体双模型与链接 AI 总结窗（2026-11-06）

### 新增

- AI 接口页的普通 API Key 和媒体 API Key 各自带「测试」按钮。
- 媒体总结模型独立配置，默认 `Qwen/Qwen3-Omni-30B-A3B-Thinking`，不再复用普通文本模型。
- 链接旁 AI 总结不再打开网页预览小窗，改成直接打开右侧/左侧 AI 总结长条窗口。

### 修复

- 设置页改成高对比度的中性浅色主题，不再跟随页面灰色调导致对比度不足。
- 设置页滚动只作用于设置内容，不会关闭设置页。
- 字幕优先总结保持：字幕走普通文本模型；只有无字幕才进入音频/视频媒体模型。
- 媒体下载带页面 Referer，提升 B 站/抖音等 CDN 的抓取成功率。
- 媒体 500/50507 自动 ASR 兜底。

## v1.7.6 — 字幕恢复、媒体回退与设置页修复（2026-11-06）

### 修复

- 恢复 YouTube / Bilibili 字幕优先总结：修复 YouTube 播放器响应解析、字幕轨道选择、B 站请求 Referer、字幕请求超时与页面字幕面板回退。
- 视频没有 `<video src>` 但有 `<track>` 时也进入字幕总结，不再误判为无媒体。
- 媒体失败时增加 ASR 兜底：Qwen3-Omni 返回 500/50507 时，自动调用 SiliconFlow `FunAudioLLM/SenseVoiceSmall` 转写音频，再生成结构化总结。
- 完整设置改为直接打开全屏设置页，不再先开一个空的小预览窗。
- 设置页使用 pinned 独立窗口并拦截滚轮冒泡，鼠标滚轮不再导致设置页消失。
- 媒体缓存、hook URL、音频中间数据在总结结束或关闭窗口时统一释放。

## v1.7.5 — 媒体提取可靠性与缓存清理（2026-11-05）

### 修复

- 媒体 URL 增加按需 MAIN world hook，捕获 Blob/MediaSource 播放器真实请求地址；支持普通页面和抖音。
- 视频无字幕时自动回退音频/视频媒体链路；增加 performance 资源回退，避免只看到 blob 时直接失败。
- 媒体下载增加短期内存缓存，避免音频提取与视频回退重复下载；总结完成后统一清除后台缓存、页面 hook 记录和内容引用。
- 总结完成后释放音频/视频中间数据、DOM 媒体引用和加载浮层，降低内存占用。

## v1.7.4 — 总结耗时显示与背景修复（2026-11-05）

### 修复

- 所有总结完成状态显示本次总耗时。
- 媒体总结的加载和展示阶段彻底移除背景模糊与遮罩染色；页面保持清晰可见。
- 短视频、字幕和当前网页总结共用统一的右侧/左侧长条总结窗。

## v1.7.3 — 总结窗口背景不模糊（2026-11-05）

### 修复

- 音视频总结、字幕总结和当前网页总结的加载及展示阶段都不再对页面背景做模糊或压暗。
- 总结窗口仍保持右侧/左侧贴边、透明度设置和可拖动移动。
- 不改变总结窗口自身的玻璃/阴影样式，只移除遮罩层的 blur 与背景染色。

## v1.7.2 — 紧凑总结窗口与专业视频提示词（2026-11-05）

### 调整

- 当前页总结改为真正独立的紧凑总结框，不再套一个大的空预览窗口。
- 总结框默认以长条形贴右边显示，可在设置中选择贴左侧；支持 40–100% 透明度，并可拖动标题栏移动位置。
- 视频有音轨但用户选择媒体总结时，先在本地解码为 WAV 音频，再上传硅基流动；提取失败才回退视频链路。
- 窗口内显示下载视频、提取音轨、上传音频、生成总结等过程状态。
- 视频总结提示词替换为专业视频内容分析师模板，按一句话概括、内容概要、关键要点、结论、观看价值输出。

## v1.7.1 — 抖音媒体提取修复（2026-11-05）

### 修复

- 抖音页面的 `<video>` 常见 `blob:`（MediaSource）地址无法用 `fetch(blob:)` 读取；改为优先解析页面自身数据：`RENDER_DATA`、`_ROUTER_DATA`、`__INITIAL_STATE__`、`play_addr.url_list` 和 performance 资源记录，提取真实媒体 URL。
- 抖音视频地址在后台 fetch 时补充 `douyin.com` referrer / credentials。
- 当前页面点击总结只打开一个总结框，不再打开预览页或附带其他内容。

## v1.7 — 网页音视频总结与侧边栏（2026-11-05）

### 新增

- 工具栏 popup 新增「总结当前网页」「总结页面音视频」入口。
- 媒体优先音频链路，支持 `<audio>`、`<video>`、直链、Blob、HLS；无媒体自动降级到网页文本。
- 媒体请求固定走硅基流动 `Qwen/Qwen3-Omni-30B-A3B-Thinking`，API Key 在设置页本地保存。
- 新增媒体总结 API Key、媒体接口地址、音频/视频提示词配置。
- 新增总结侧边栏，可在 popup 打开，自动同步最近一次总结。
- 视频旁 AI 按钮同时支持 `<audio>` 元素。
- 支持进度条、取消、复制总结、重新总结和具体失败原因（跨域/加密/格式/体积）。

## v1.6 — 视频一键总结（2026-11-05）

### 新增

- 视频附近新增「AI 总结」浮动按钮，参考 VideoMemo 的字幕优先转写思路。
- 支持 HTML5 `<track>` / YouTube captions / Bilibili 字幕 / 页面字幕区域。
- 取到字幕后使用当前默认 AI 引擎生成 Markdown 视频笔记，不需要下载视频文件。
- 视频总结窗口支持复制总结、重新总结、显示字幕来源和生成用时。
- 设置 → 快捷 AI 新增「视频旁 AI 总结按钮」开关。

## v1.5 — 域名列表编辑（2026-11-05）

### 新增

- 快捷 AI 白名单/黑名单支持直接粘贴网址或域名，自动提取域名。
- 已添加域名在独立列表中展示，不再只是一串逗号分隔文本。
- 每条域名可直接编辑，或点击右侧 × 删除。
- 添加、编辑、删除都会立即保存并同步到快捷 AI 过滤规则。

## v1.4 — 链接快捷 AI 总结（2026-11-05）

### 新增

- 每个链接旁新增「AI 总结此链接」快捷按钮。
- 点击后直接打开该链接的预览并自动抓取正文、用当前默认 AI 配置生成总结。
- 快捷 AI 支持当前页面域名的白名单和黑名单。
- 设置 → 触发方式下方新增「快捷 AI」分组，可开关按钮和配置名单。

## v1.3.1 — 模型记忆与完整输出（2026-11-05）

### 新增

- AI 页面助手会记住上次选择的模型，下次打开或切换厂商时优先恢复上次选择。
- 回答区域改为完整展开显示，内部不再出现折叠滚动条；内容较长时由整个 AI 面板滚动。
- 模型选择改为现代自定义弹层，不再使用浏览器原生灰色 select 列表。
- 模型列表使用高对比度、12px 胶囊和搜索框。

## v1.3 — AI 阅读输出增强（2026-11-05）

### 新增

- AI 总结提示词可编辑，支持恢复默认并持久化。
- AI 回答支持 Markdown 渲染：标题、列表、粗体、代码、引用和链接。
- AI 页面助手面板加宽至 640px，回答区域更大并自动滚动到输出位置。
- 模型胶囊列表提升字号和对比度，方便阅读和选择。

## v1.2.1 — 模型列表显示修复（2026-11-05）

### 修复

- 拉取模型后直接展示模型胶囊列表，不再只依赖隐藏的下拉框。
- 拉取结果立即写入 AI 配置，AI 页面助手的模型选择器可以马上看到新模型。
- 搜索框同时过滤模型列表和下拉选项。
- 拉取模型时会保存当前服务商、接口、模型和 Key，避免切换页面后列表丢失。

## v1.2 — 服务商菜单交互修复（2026-11-05）

### 新增

- AI 页面助手的厂商胶囊只显示当前厂商和箭头，不再显示「切换服务商」文字。
- 厂商菜单、设置页服务商菜单支持点击页面其他位置自动折叠。
- 设置 → AI 接口的服务商行改为可折叠的厂商胶囊菜单，选择后自动收起。

## v1.1 — AI 配置增强（2026-11-05）

### 新增

- AI 配置页增加「测试连接」，显示连通结果、耗时和实际模型。
- 拉取模型后增加搜索框，可快速筛选模型；设置页和选项页均支持。
- AI 页面助手增加模型选择器，可在已拉取的模型列表中切换本次请求使用的模型。
- 服务商预设保留：DeepSeek / 硅基流动 / 通义千问 / Kimi / OpenAI / Ollama。
- AI 回答继续使用流式输出、光标动画和完成用时显示。

## v1.0 — Chromium 扩展版（2026-11-05）

### 新能力

- **完整移植为 Manifest V3 扩展**：内容脚本 + Service Worker + 工具栏弹窗 + 选项页。
- **图片拖拽高清预览**：拖拽图片直接按原图地址加载，自动选择最高清候选；支持缩放、平移、双击 1:1、画中画、版式、会话恢复。
- **后台高权限抓取**：跨域快照、阅读模式、静音快照不再依赖 GM_xmlhttpRequest。
- **扩展级入口**：工具栏弹窗、数字徽标、右键菜单、`Alt+Shift+L` 站点暂停命令、按需补注入。
- **站点/全局暂停**：不修改网页本身，只收起扩展自动入口与已开预览；设置/说明窗口仍可打开。
- **扩展级选项页**：全局开关、右键菜单、徽标、暂停站点、存储诊断、快捷键入口。
- **现代化窗口 UI**：品牌标题栏 + 域名胶囊 + 窗口左侧外挂命令轨道（保留间距），磨砂玻璃层次和统一图标按钮；图片/网页/阅读模式共用新骨架。
- **现代化设置面板**：左侧分类导航 + 分组内容，统一 switch / select / number 控件，长表单拆分为可切换分区。
- **阅读模式增强**：自动提取标题生成文章目录、阅读进度条、浏览器 TTS 朗读、复制正文、下载 TXT。
- **AI 页面助手**：内置 DeepSeek / 硅基流动 / 通义千问 / Kimi / OpenAI / Ollama 预设，填写 Key 后可拉取云端模型；支持流式逐字输出、生成计时和完成用时显示。API Key 仅保存在本机，默认不自动调用。

### 修复

- 预览内部跳转后，阅读模式 / 快照 / 新标签页使用过期 URL。
- 悬停小窗从 A 链接快速移到 B 链接被旧定时器吞掉。
- 悬停预热去重键导致第二次悬停不再预热。
- 设置/说明 bare 窗口占用最大窗口数，打开设置会挤掉真实预览。
- 隐藏标签页中关闭动画不结束，窗口 DOM 幽灵残留。
- 短正文快照被误报成 JavaScript 空壳。
- 消息未指定 frameId 导致 popup 状态可能来自 iframe。
- 右键菜单生命周期并发重建。
- 选项页主按钮白底白字、扩展版本显示「—」。
- 图片窗口关闭后 forceDark 按钮被主题刷新重新显示。
- 页面内拖拽在慢速拖拽时 drop 又开一个相同窗口：用 mousedown/dragstart 序列状态彻底去重，外部拖入仍正常。
- 首次打开预览自动弹完整使用说明：默认关闭自动帮助，仅保留工具栏「?」手动入口；安装后也不再自动打开欢迎/选项页。
- 自动主题不跟随页面明暗：每次打开预览重新采样页面底色，MutationObserver 改为同步重绘。
- 图片布局的 3x/5x 缩放恢复被 2x 上限夹断。
- 图片窗口与网页窗口共用布局 key，图片缩放/几何会覆盖网页窗口布局。
- 图片双击 1:1 被强制成至少 2×，实际不是原始像素。
- 会话恢复关闭旧窗口时过早把当前会话标记为已关闭。
- 含图链接（包括 16px 图标）错误吞掉悬停小窗/浮出按钮。
- 图片快捷键缩放仍使用网页的 0.5–2 范围。
- `innerScroll` / `stage` / `ldpSelect` 等消息在 token 校验前处理，任意页面脚本可伪造；现已统一校验 source+token 并删除无发送方的 `ldpSelect`。

### 保留的既有特性

- 多窗口 / 画中画 / 排列版式 / 智能排列。
- 预览内查找、同步滚动、阅读模式、手机窄屏。
- 悬停迷你预览 + 停止播放 / 恢复按钮 + 静音快照三档。
- 禁止嵌入站点的只读快照与空壳提示。
- 会话记忆、刷新恢复、布局记忆、历史、导入导出。
- 中键完全交还浏览器（不接管）。
