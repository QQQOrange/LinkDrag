# LinkDrag

**LinkDrag** is a Chromium Manifest V3 extension for previewing links in place, inspecting images at full resolution, generating AI summaries for pages and media, and downloading videos from the supported platforms. This is **v5.3.62**.

**LinkDrag** 是一款 Chromium Manifest V3 扩展：直接在网页中预览链接、查看高清原图、为网页正文和音视频生成 AI 总结，并把支持平台上的视频下载下来。这是 **v5.3.62**。

<p>
  <a href="#中文">简体中文</a> ·
  <a href="#english">English</a>
</p>

---

<a id="中文"></a>

## 简体中文

### 功能

#### 链接预览

- 拖拽链接、长按链接、`Alt + 点击`链接，或把鼠标停在链接上约 600ms，即可在当前页面浮出预览。
- 支持多窗口、窗口层叠/排列、画中画、贴边收起、拖拽移动、缩放和会话恢复。
- 链接旁的预览按钮和 AI 总结按钮永远不会覆盖链接本体；图标型小链接也会自动避让。
- 支持嵌套预览、阅读模式、只读快照、查找栏、强制暗色、窗口透明度、字号和动画设置。
- 站点可单独暂停；工具栏弹窗提供全局开关、当前站点状态、最近预览和快捷入口。
- 右键菜单可预览链接、选中网址或打开设置。
- 快捷键 `Alt+Shift+L` 暂停/恢复当前站点，可在浏览器扩展快捷键页修改。
- 拖动已选中的网页文字只会执行浏览器原生文字拖拽，不会误开链接或图片预览。

#### 图片预览

- 拖拽图片直接查看原图，不会先打开一个缩略网页。
- 自动从 `srcset`、`data-full`/`data-original` 等原图属性、父级链接和链接页的 `og:image` 元数据中选择最高清版本，避免只放大缩略图。
- 支持图片缩放、平移、适应窗口和会话恢复。

#### AI 页面总结

- 点击链接旁的 AI 按钮，读取网页正文并发送到你配置的 AI 接口。
- 支持 DeepSeek、硅基流动、通义千问、Kimi、OpenAI、Ollama，以及任意 OpenAI 兼容接口。
- API Key 只保存在本机 `chrome.storage.local`，不写入页面 DOM。
- 可配置模型、接口地址、提示词，并支持拉取模型/测试连接。

#### AI 音视频总结

- 点击视频旁的 AI 按钮或工具栏「总结页面音视频」；按钮只在悬停可播放的主视频时出现，评论区、通知、小图标和隐藏播放器不会显示。
- 优先读取字幕；没有字幕时优先寻找独立音频流；只有视频时先抽取音轨，再送 ASR，最后把转写文本交给文本 AI。
- 支持原生 VTT/SRT、YouTube 字幕、Bilibili 字幕与音频流。
- 多平台媒体发现：抖音、快手、B站、YouTube、TikTok、小红书、Instagram、X/Twitter 等公开视频；优先使用页面声明、JSON-LD、`og:video`/`og:audio` 和平台 CDN 地址。快手额外走 GraphQL 详情接口，抖音走详情 API + 当前播放器 MSE 音轨兜底。
- 抖音详情解析会优先读取专用音频 DASH 轨；从其他页面点击抖音分享链接的 AI 按钮时，插件会自动解析视频 ID 并直接进入音频总结，不必先手动打开视频页。
- 即使视频是通过字幕完成总结，总结窗口仍提供“下载视频”和“下载音频”；首次点击时按需解析详情直链，抖音会返回完整 MP4 与专用 M4A。
- 性能优化：抖音/TikTok 跳过无意义的字幕等待，普通无字幕视频 3.5 秒后转 ASR；长音频按 2 路并发上传；抖音详情缓存 120 秒；链接只是路过时不会提前构建整张预览 UI。
- 抖音推荐流/精选流会严格绑定用户点击的播放器：只接受同一 `aweme_id` 的详情结果、页面数据或该播放器自己的 MSE 音轨，不会拿网络请求里未绑定的 MP4 兜底。
- **抖音网页版式 AI 总结**：答案先给一张概览卡，用不超过 200 字讲清整个视频大概讲了什么；接着按内容自动划分章节卡片（带可点击时间戳的段标题 + 1–3 句概括这一段讲了什么），流式输出期间保持平铺，完成时整篇排版为卡片。
- 音视频总结窗口支持下载视频、下载音频、下载 SRT 字幕和复制总结。
- **SRT 字幕**：有真实字幕后保留时间轴；纯 ASR 没有时间戳时按媒体时长生成连续、合法的估计时间轴。
- 媒体流只有在没有可访问的直接地址时才使用播放器音轨捕获作为最后兜底；不会把原始视频直接发给 AI。
- **抖音音视频总结**先复用播放器的 MSE 音轨（秒级），其次用最小码率的直链 MP4 转写，不会再先整段下载高清视频；「背景音乐」不会被当成视频音轨。
- 需要录制兜底时会优先克隆一个**离屏播放器**，在后台以默认 4×（设置范围 2–8×）加速播放并捕获音轨；前台正常播放不受影响。抖音的 MSE 流无法克隆时会直接停止，不会在你看的播放器上偷偷快进。

#### 视频下载

- 工具栏弹窗「下载页面视频」，或在音视频总结窗口点「下载视频 / 下载音频」打开下载面板：左侧（弹窗里）会列出**当前页面解析出的全部画质**，选一个再点下载。纯音频入口只预选音频卡片并显示「下载音频」，不会自动开始，需点击主按钮后才会弹出系统文件夹选择框。工具栏弹窗的「下载任务」按钮可直接打开页面内的下载任务中心与下载历史；失败或取消的任务可点「重试」，重新弹出系统文件夹选择框并按原画质、原标题重新下载。
- 支持站点与解析方式：

  | 站点 | 解析方式 | 画质 / 音轨 |
  |---|---|---|
  | 哔哩哔哩 | `x/player/playurl`（fnval=4048）、番剧 `pgc/player/web/playurl`、课程 `pugv/player/web/playurl`、音乐 `music-service-c` | 8K / 4K / HDR / 杜比视界、1080P60、AVC/HEVC/AV1 全编码；杜比全景声 / Hi-Res FLAC / 192K 音轨；多 P 逐集下载 |
  | YouTube | `youtubei/v1/player`（VISIONOS 客户端，返回直链）+ 页面响应兜底 | 从 144P 到 4K/8K、60fps、AVC/AV1，AAC 音轨，字幕（VTT） |
  | 抖音 | 页面数据 + `aweme/v1/web/aweme/detail`（带登录 Cookie） | 无水印 MP4、`bit_rate` 多档画质、独立 M4A 音轨、背景音乐、封面 |
  | 快手 | `visionVideoDetail` GraphQL + 页面 manifest | manifest 各档 MP4、原画 / H.265 |
  | 小红书 | 页面 `__INITIAL_STATE__` 的 `media.stream` | H.264 / H.265 / AV1 / HLS、图片笔记原图 |
  | 西瓜视频 | 页面 `_SSR_HYDRATED_DATA` 的 `video_list` | 各清晰度 main/backup 地址 |
  | TikTok | 页面 `__UNIVERSAL_DATA_FOR_REHYDRATION__` | `bitrateInfo` 各档无水印地址、背景音乐 |
  | Instagram / X / Facebook | 页面 JSON、`og:video`、播放器网络地址；X 另走 `cdn.syndication.twimg.com/tweet-result` 取全部清晰度 | MP4 / HLS |
  | 其他网站 | 通用兜底：页面元数据 + 播放器地址 + 网络嗅探（HTTP 请求捕获） | 直接文件 / HLS（m3u8）/ DASH（mpd） |

- **音视频分离的站点会自动合流**：B 站/YouTube 的 DASH 视频轨与音频轨在浏览器内直接封装成一个标准 MP4（内置 ISO-BMFF 解析与重封装，不依赖 ffmpeg），下载下来就是一个能直接播放的文件，不需要你自己拿工具合并。
- **HLS 完整支持**：主播放列表自动选最高码率（下载面板可选上限）、`EXT-X-MAP` fMP4、`EXT-X-BYTERANGE`、AES-128 解密、MPEG-TS 分片转封装为 MP4；直播流会明确提示无法整段下载。主播放列表里的每个清晰度都会作为独立画质列出，可在下载面板逐个切换下载。
- **DASH 完整支持**：`SegmentTemplate`（`$Number$`/`$Time$`/`$RepresentationID$`）、`SegmentTimeline`、`SegmentList`、`SegmentBase` 单文件与多 Period；音视频分别下载后合流。
- 下载全程显示真实进度（已接收字节 / 总字节），可以随时取消。
- **下载前就显示文件名**：下载面板的每个画质卡片会实时显示「将保存为：视频标题.mp4」（随所选画质更新）；点下载后页面顶部进度条显示「正在下载：视频标题.mp4」。
- **直接调用系统文件夹选择框**：点击下载时立即打开 Windows 系统的文件夹选择对话框（File System Access API `showDirectoryPicker`），选好的文件夹用于保存本次下载的所有文件（含同时保存的封面、字幕）；取消系统对话框即取消下载。下载完成后由页面把文件分块写入所选文件夹（不经过 `chrome.downloads`，IDM 等下载扩展无法改名或写坏文件），同名文件自动避让为 `名称 (1).mp4`。浏览器不支持或页面无法调用时回退到默认下载目录（offscreen `<a download>` 路径）。
- **下载历史**：每次保存完成都会记录到持久化的下载历史（`chrome.storage.local`，最多 200 条），包含文件名、画质、大小、SHA-256、保存位置（所选文件夹或下载文件夹）与时间；可在下载任务中心查看历史，点击「重新下载」按记录重新下载对应视频（URL 过期时自动打开原视频页面并在下载面板预选原画质），点击「打开所在文件夹」打开下载文件夹并定位文件。受浏览器安全模型限制，File System Access API 不会向页面暴露自定义文件夹的绝对路径，因此自定义文件夹无法用资源管理器直接定位，界面会提示该文件夹名称；默认下载文件夹仍可打开并定位文件。
- 附加内容：B 站字幕（转成 SRT）、弹幕 XML、封面；抖音/小红书图片笔记的图片；YouTube 字幕（VTT）。
- 参考实现：B 站的质量/编码/音轨矩阵参考 [Bili23-Downloader](https://github.com/ScottSloan/Bili23-Downloader)，站点嗅探与视频号类资源的思路参考 [res-downloader](https://github.com/putyy/res-downloader)，多平台覆盖参考 [videdown](https://github.com/cshuangyy/videdown)。本项目**不捆绑** yt-dlp / ffmpeg，全部解析与封装在扩展内完成。

#### 界面与主题

- 亮色/暗色 UI 自动主题只看**页面 UI 的颜色**（页头、导航、侧栏、页面底色等），并排除视频、音频、画布和播放器舞台；深色视频不会把浅色页面误判成夜间 UI。系统偏好作为辅助，也可以强制日间或强制夜间。
- 中文/英文两种界面语言，默认简体中文，可在「选项与诊断」或页面内完整设置中切换为 English。
- 工具栏弹窗、选项页与总结侧边栏共用 `tokens.css` / `components.css` 的设计令牌与组件样式，按钮焦点、禁用态和暗色次级文字对比度保持一致；弹窗里的「下载任务」会显示进行中的任务数。选项页的字段改动后会标记并可直接「恢复默认」，搜索命中标题会高亮。
- 总结窗口采用单滚动内容区和独立底部操作栏，长内容不会被按钮遮挡；章节较多时，吸顶的「当前章节」标题前会出现一个小目录图标：点开章节列表可直接跳转，当前章节吸顶并高亮「当前」。
- 设置、帮助、AI 配置、动画和快捷键均可在扩展中调整。

### 安装

#### 从 ZIP 安装（开发版）

1. 下载 `dist/LinkDrag-v5.3.62.zip` 并解压。
2. 打开 `edge://extensions` 或 `chrome://extensions`。
3. 开启右上角「开发人员模式」。
4. 点击「加载解压缩的扩展」，选择解压后的 `LinkDrag` 文件夹。
5. 打开普通网页测试拖拽、悬停、长按或 `Alt + 点击`。

也可以直接加载仓库中的 `extension` 目录。

#### 文件页面

若需要预览 `file://` 页面，在扩展详情页打开「允许访问文件网址」，然后刷新本地页面。

### 使用

| 操作 | 效果 |
|---|---|
| 拖拽链接 | 在当前页打开预览窗口 |
| 长按链接 | 打开预览 |
| `Alt + 点击` | 打开预览 |
| 悬停链接约 600ms | 打开悬停小窗 |
| 链接旁预览按钮 | 打开预览 |
| 链接旁 AI 按钮 | 打开网页 AI 总结 |
| 视频旁 AI 按钮 | 打开视频总结 |
| 工具栏图标 | 全局开关、当前站点控制、最近预览 |
| 右键菜单 | 预览链接 / 选中网址 / 页面设置 |

### AI 配置

打开「选项与诊断」或「页面内完整设置」：

1. 选择 AI 服务商。
2. 填写接口地址和模型。
3. 填写 API Key；本地 Ollama 可留空。
4. 需要音视频总结时，单独填写媒体总结 API Key（硅基流动 ASR）。
5. 保存并测试连接。

只有点击 AI 按钮、总结入口或追问时，才会向配置的接口发送对应正文/音频转写文本。API Key 不会注入页面 DOM。

### 更新检测

- 浏览器启动时自动检查 GitHub 最新 Release；发现新版时发送桌面通知，并在工具栏弹窗显示更新横幅。
- 只提示版本差异，**不会自动下载或安装**。点击通知、弹窗横幅或选项页按钮只会打开 GitHub Release 页面。
- 在「选项与诊断 → 扩展更新」中可填写 GitHub Personal Access Token。令牌只保存在本机 `chrome.storage.local`，不会注入网页；公开仓库可留空，填写令牌主要用于避免 GitHub API 限流。
- 可关闭自动检查，或随时点击「立即检测」。

### 语言

- 默认：**简体中文**
- 可选：**English**
- 入口：选项与诊断页的「界面语言」，或页面内完整设置顶部的「界面语言」。
- 选择 English 后，该选择会持久保存，后续页面和总结窗口使用英文 UI；可以随时切回简体中文。

### 权限与隐私

扩展申请以下权限：

- `storage` / `unlimitedStorage`：保存设置、布局、历史和本地 API 配置。
- `tabs` / `scripting`：读取当前标签页并注入内容脚本。
- `contextMenus`：提供右键预览菜单。
- `sidePanel`：显示内容总结侧边栏。
- `offscreen`：在后台处理音视频转写。
- `downloads`：下载视频、音频和 SRT 字幕。
- `declarativeNetRequest`：仅对受支持的媒体 CDN 补充必要请求头，不修改页面响应。
- `webRequest`：只观察当前标签页的媒体请求 URL，用于找到抖音等站点的真实视频/音频地址；不读取账号密码，不修改请求内容。
- `notifications`：发现 LinkDrag 新版本时发送桌面通知；不会自动下载更新。
- `<all_urls>`：在普通网页中注入预览和总结能力。

API Key 保存在本机 `chrome.storage.local`。扩展不会自动上传浏览历史；只有你主动触发 AI 总结时才会发送对应内容到你自己配置的接口。

### 已知限制

- `chrome://`、`edge://`、扩展商店和 PDF 内置查看器属于浏览器保护页面，无法注入。
- 受 DRM 保护或站点严格禁止读取的媒体无法导出。
- **视频号（微信）**不提供直接可下载地址：它的媒体流由页面脚本解密后喂给 MSE，扩展拿不到明文文件；res-downloader 通过系统代理抓包 + 视频解密实现，扩展内不做中间人解密，因此暂不支持。
- 直播流（HLS/DASH live）只能提示，不能下载完整视频。
- `SAMPLE-AES` 加密的 HLS 无法下载。YouTube 网页播放器已改为 SABR 流（`serverAbrStreamingUrl`，格式不带直链），扩展改为请求 VISIONOS 播放器接口拿直链；如果该接口也被限制（例如机房 IP 触发风控），弹窗会明确提示改用登录会话重试。
- 需要登录、会员或地区限制的内容，以当前浏览器登录状态与账号权限为准。
- 纯 ASR 没有原始时间戳时，SRT 时间轴是按媒体时长生成的估计值。
- MediaSource 流无法直接读取且没有可用网络地址时，才使用播放器音轨录制作为兜底；录制优先走离屏克隆和后台倍速，若无法克隆则停止，不会在前台快进。

### 开发与测试

要求：Node.js、Python 3、Chromium/Edge 120+。

```powershell
# 生成 extension/content.js
python tools\build_content.py

# 检查生成物
python tools\build_content.py --check

# 回归测试（解析 / 合流 / 下载引擎 / 品牌图标）
node --test test\dash_engine.test.js
node --test test\hls_plan.test.js
node --test test\mp4_engine.test.js
node --test test\mp2t_engine.test.js
node --test test\downloader_engine.test.js
node --test test\branding.test.js
node --test test\summary_toc_download.test.js
node --test test\security_static.test.js

# 浏览器内端到端验收（真实 B 站视频 + HLS + DASH + 下载面板）
node tools\e2e_download.js

# 只验收下载面板 / 站点解析（不重复下载大文件）
node tools\e2e_download.js --skip-engine

# 下载面板交互（鼠标命中 / 单选 / 滚轮隔离 / 关闭）与总结目录
node tools\e2e_dialog_ui.js
node tools\e2e_summary_toc.js
node tools\e2e_settings_close.js
node tools\e2e_image_preview.js

# 打包
powershell -ExecutionPolicy Bypass -File .\打包ZIP.ps1
```

### 目录结构

```text
LinkDrag/
├─ extension/            可直接加载的扩展目录
│  ├─ manifest.json
│  ├─ i18n.js            中英文 UI 层
│  ├─ content.js         页面内预览 / AI / 媒体 / 下载面板
│  ├─ background.js      Service Worker（下载任务调度、进度转发）
│  ├─ site_hook.js       MAIN world 站点解析（B 站/YouTube/抖音/快手/小红书…）
│  ├─ media_hook.js      网络媒体地址嗅探
│  ├─ offscreen.*        后台下载宿主（引擎运行环境）
│  ├─ engines/           下载引擎：dash / hlsplan / mp4 / mp2t / downloader
│  ├─ options.*          选项与诊断页
│  ├─ popup.*            工具栏弹窗
│  └─ sidepanel.*        内容总结侧边栏
├─ src/                  内容脚本的唯一维护源
├─ tools/                构建与测试辅助
├─ test/                 回归测试
└─ README.md
```

### 版本

**v1.2.9** — 全站统一 UI（与工具栏弹窗同色板、禁用按钮可读）、总结置顶标题贴边、追问示例句移除、Markdown 全量渲染（表格/嵌套列表/任务/脚注/代码/链接/图片）、视频下载（多站点画质、DASH/HLS、合流）、抖音横竖屏分档、目录居中贴边、直链音轨转写、图片拖拽高清预览、品牌图标使用插件原始 PNG。

---

<a id="english"></a>

## English

### Features

#### Link previews

- Drag a link, long-press it, `Alt + click` it, or hover for about 600ms to open an in-page preview.
- Multiple windows, cascading/tiling, picture-in-picture, edge collapse, drag/resize and session restore.
- Preview and AI buttons beside links never cover the link itself, including small icon-only links.
- Nested previews, reader mode, read-only snapshots, find bar, forced dark mode, opacity, font size and animation settings.
- Pause per site; the toolbar popup provides global controls, current-site status, recent previews and shortcuts.
- Right-click menu for links, selected URLs and settings.
- `Alt+Shift+L` pauses/resumes the current site; rebind it from the browser's extension shortcuts page.
- Dragging selected page text keeps the browser's native text drag and never opens a link or image preview.

#### Image preview

- Drag an image to inspect the original, without opening a thumbnail page first.
- Picks the highest-resolution candidate from `srcset`, `data-full`/`data-original` attributes, wrapping links, and the linked page's `og:image` metadata, so a thumbnail is not merely enlarged.
- Zoom, pan, fit-to-window and session restore.

#### AI page summaries

- Click the AI button beside a link to read the page and send it to your configured AI endpoint.
- Presets for DeepSeek, SiliconFlow, Qwen, Kimi, OpenAI, Ollama and any OpenAI-compatible endpoint.
- API keys stay in local `chrome.storage.local`; they are not written into page DOM.
- Configurable endpoint/model/prompt, model discovery and connection tests.

#### AI media summaries

- Use the AI button beside a video or the toolbar's “Summarize page media”. The button appears only while hovering a visible, playable main player; comment, notification, tiny-icon and hidden players are excluded.
- Subtitles first; otherwise an independent audio stream; otherwise extract audio from video, run ASR, then send the transcript to a text model.
- Native VTT/SRT, YouTube captions, Bilibili captions and audio streams are supported.
- Multi-platform discovery: Douyin, Kuaishou, Bilibili, YouTube, TikTok, Xiaohongshu, Instagram and X/Twitter when the page exposes public media. It uses page declarations, JSON-LD, `og:video`/`og:audio` and platform CDN URLs; Kuaishou also has a GraphQL detail resolver; Douyin uses a detail API plus the clicked player's own MSE audio track as its fallback.
- Douyin detail parsing prefers the dedicated audio-only DASH track. Clicking the AI button beside a Douyin share link on any other page resolves the video id and starts the audio summary directly, without opening the video page first.
- Even when a summary was generated from subtitles, the summary window still offers “Download video” and “Download audio”; the media URLs are resolved on first click, and Douyin supplies the full MP4 plus the audio-only M4A.
- Performance: Douyin/TikTok skip the meaningless subtitle wait, generic videos fall back to ASR after 3.5 seconds, long ASR uploads use two concurrent chunks, Douyin details are cached for 120 seconds, and merely passing over a link no longer prebuilds the full preview UI.
- On Douyin recommendation/featured feeds, LinkDrag binds strictly to the clicked player: only a detail response, page record, or MSE audio track with the same `aweme_id` is accepted. Unbound CDN MP4s are never used as a fallback.
- **Douyin-style AI summary layout**: the answer opens with an overview card (at most 200 characters on what the whole video is about), followed by auto-generated chapter cards (a timestamped heading plus 1–3 sentences summarizing that part). Streaming stays flat and the finished answer is laid out as cards.
- Media summary windows can download video, download audio, download SRT subtitles and copy the summary.
- **SRT subtitles**: real subtitle cues keep their timestamps; plain ASR without timestamps receives a valid continuous estimated timeline based on media duration.
- Player capture is a last-resort fallback only when no accessible direct URL exists; raw video is never sent to the AI model.
- **Douyin media summaries** reuse the player's MSE audio first (seconds), then transcribe the smallest muxed rendition; the full-quality MP4 is never downloaded first, and the post's background music is never treated as the video audio.
- When capture is unavoidable, LinkDrag first clones the player off-screen and records its audio at 4× by default (2–8× configurable); the visible player keeps normal playback. If a Douyin MSE stream cannot be cloned, LinkDrag stops instead of silently fast-forwarding the player you are watching.

#### Video downloads

- Use **Download page video** in the toolbar popup, or the **Download video / Download audio** buttons in a media summary window. A download panel lists every quality the page actually exposes; pick one and download. An audio-only entry only preselects the audio card and reads **Download audio**; it never starts by itself, so the system folder picker opens on the main button click. The toolbar popup's **Download tasks** button opens the in-page download task center and download history directly; failed or cancelled tasks offer **Retry**, which opens the system folder picker again and re-runs the job with its original title and quality.
- Supported sites and resolution:

  | Site | How it is resolved | Quality / audio |
  |---|---|---|
  | Bilibili | `x/player/playurl` (fnval=4048), bangumi `pgc/player/web/playurl`, courses `pugv/player/web/playurl`, music `music-service-c` | 8K / 4K / HDR / Dolby Vision, 1080P60, AVC/HEVC/AV1; Dolby Atmos / Hi-Res FLAC / 192K audio; every part of a multi-P video |
  | YouTube | `youtubei/v1/player` with the VISIONOS client (returns direct URLs) + page response fallback | 144P to 4K/8K, 60fps, AVC/AV1, AAC audio, VTT captions |
  | Douyin | page data + `aweme/v1/web/aweme/detail` with the page cookies | watermark-free MP4, every `bit_rate` gear, audio-only M4A, music, cover |
  | Kuaishou | `visionVideoDetail` GraphQL + page manifest | every manifest representation, original / H.265 |
  | Xiaohongshu | `__INITIAL_STATE__` → `media.stream` | H.264 / H.265 / AV1 / HLS, original note images |
  | Xigua | `_SSR_HYDRATED_DATA` → `video_list` | each definition with main/backup URLs |
  | TikTok | `__UNIVERSAL_DATA_FOR_REHYDRATION__` | every `bitrateInfo` watermark-free URL, music |
  | Instagram / X / Facebook | page JSON, `og:video`, player network requests; X also uses `cdn.syndication.twimg.com/tweet-result` for every rendition | MP4 / HLS |
  | Any other site | generic fallback: page metadata + player URLs + network sniffer | direct file / HLS / DASH |

- **Separate audio and video tracks are merged in the browser**: Bilibili/YouTube DASH downloads are remuxed into one standard MP4 by the built-in ISO-BMFF parser/muxer (no ffmpeg needed), so the saved file plays everywhere.
- **Full HLS support**: master playlist variant selection (with a quality cap), `EXT-X-MAP` fMP4, `EXT-X-BYTERANGE`, AES-128 decryption and MPEG-TS → MP4 remuxing. Live playlists are reported as not downloadable as a complete file. Every rendition in a master playlist is offered as its own quality card in the download dialog.
- **Full DASH support**: `SegmentTemplate` (`$Number$`/`$Time$`/`$RepresentationID$`), `SegmentTimeline`, `SegmentList`, single-file `SegmentBase` and multi-period manifests; video and audio are downloaded separately and merged.
- Real progress (bytes received / total), cancel at any time, and the file name is announced before downloading.
- **Native system folder picker**: clicking Download immediately opens the Windows folder dialog (`showDirectoryPicker`, File System Access API) inside the click handler and saves every file of the job (including extras such as cover/subtitles) into the chosen folder; cancelling the dialog cancels the download. Finished blobs are streamed chunk by chunk from the offscreen document into the folder, bypassing `chrome.downloads` so IDM-style extensions cannot rename or corrupt files; duplicate names become `name (1).mp4`. When the picker is unavailable the job falls back to the browser's downloads folder through the offscreen `<a download>` path.
- **Download history**: every finished save is stored persistently (`chrome.storage.local`, up to 200 entries) with file names, quality, size, SHA-256, destination folder and time. The download center lists history entries; "Redownload" re-runs the stored job or reopens the source page with the recorded quality preselected when URLs expired, and "Open containing folder" opens the downloads folder and locates the file. Because the File System Access API never exposes the absolute path of a custom folder, custom folders cannot be revealed in Explorer directly and the UI names the folder instead; the default Downloads folder can still be opened.
- Extras: Bilibili subtitles (converted to SRT), danmaku XML and cover; Douyin/Xiaohongshu image notes; YouTube captions (VTT).
- Research references: Bilibili's quality/codec/audio matrix follows [Bili23-Downloader](https://github.com/ScottSloan/Bili23-Downloader), site sniffing follows [res-downloader](https://github.com/putyy/res-downloader), platform coverage follows [videdown](https://github.com/cshuangyy/videdown). No yt-dlp or ffmpeg binary is bundled; all parsing and remuxing happen inside the extension.

#### UI and themes

- Automatic light/dark UI samples **page UI surfaces** (header, navigation, sidebar, page background) and explicitly excludes video, audio, canvas and player stages; a dark video cannot make a light page switch to the night UI. The OS preference is a secondary signal; explicit light/dark remains available.
- Simplified Chinese and English UI. Simplified Chinese is the default; English can be selected and becomes the persisted default for subsequent pages.
- The toolbar popup, options page and summary side panel share the design tokens and primitives in `tokens.css` / `components.css`, keeping focus rings, disabled states and dark secondary text contrast consistent; the popup's **Download tasks** row shows how many jobs are running. In the options page, changed fields are marked with a one-click **Reset**, and search matches in field labels are highlighted.
- Summary windows use one content scroller with a separate fixed action bar, so long content is never hidden behind buttons. Long answers get a small **目录 / Contents** icon in front of the pinned chapter title: it opens the chapter list, jumps to a section, pins the current heading and marks it as current.
- Settings, help, AI configuration, animation and shortcuts are configurable.

### Installation

#### Install from ZIP (development build)

1. Download and extract `dist/LinkDrag-v5.3.62.zip`.
2. Open `edge://extensions` or `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted `LinkDrag` folder.
5. Open a normal webpage and try dragging, hovering, long-pressing or `Alt + clicking` a link.

You can also load the repository's `extension` directory directly.

#### Local files

To preview `file://` pages, enable **Allow access to file URLs** in the extension details and refresh the local page.

### Usage

| Action | Result |
|---|---|
| Drag a link | Open a preview window in the current page |
| Long-press a link | Open a preview |
| `Alt + click` | Open a preview |
| Hover a link for ~600ms | Open the hover preview |
| Link preview button | Open a preview |
| Link AI button | Open page AI summary |
| Video AI button | Open video summary |
| Toolbar icon | Global controls, current-site controls, recent previews |
| Context menu | Preview link / selected URL / page settings |

### AI setup

Open **Options & diagnostics** or **In-page settings**:

1. Choose an AI provider.
2. Set the endpoint and model.
3. Enter an API key; local Ollama can be left empty.
4. For media summaries, configure the separate SiliconFlow ASR key.
5. Save and test the connection.

Text/audio is sent only when you explicitly click an AI button, summary entry point or follow-up. API keys are never injected into page DOM.

### Update checks

- At browser startup, LinkDrag checks GitHub for the latest Release. When a newer version exists it shows a desktop notification and an update banner in the toolbar popup.
- It only reports the version difference and **never downloads or installs automatically**. Clicking the notification, popup banner or options button only opens the GitHub Release page.
- In **Options & diagnostics → Extension updates** you can add a GitHub personal access token. The token stays in local `chrome.storage.local`, is never injected into pages, and is optional for the public repository (mainly useful to avoid GitHub API rate limits).
- Automatic checks can be disabled, and **Check now** is always available.

### Language

- Default: **Simplified Chinese (zh-CN)**
- Optional: **English (en)**
- Location: **Options & diagnostics → Interface language**, or the top of **In-page settings**.
- Selecting English persists the choice for future pages and summary windows; you can switch back at any time.

### Permissions and privacy

- `storage` / `unlimitedStorage`: settings, layouts, history and local API configuration.
- `tabs` / `scripting`: inspect the active tab and inject content scripts.
- `contextMenus`: right-click preview actions.
- `sidePanel`: content summary side panel.
- `offscreen`: background audio/video transcription work.
- `downloads`: download video, audio and SRT subtitles.
- `declarativeNetRequest`: add only required headers for supported media CDNs; page responses are not modified.
- `webRequest`: observe media request URLs in the current tab to discover real video/audio URLs (for example Douyin). It does not read credentials or alter request bodies.
- `notifications`: show a desktop notification when a newer LinkDrag release exists; updates are never downloaded automatically.
- `<all_urls>`: enable previews and summaries on normal webpages.

API keys remain in local `chrome.storage.local`. LinkDrag does not automatically upload browsing history; content is sent only when you explicitly start an AI action and only to the endpoint you configured.

### Known limitations

- `chrome://`, `edge://`, extension stores and the built-in PDF viewer are protected and cannot be injected.
- DRM-protected media and media that the site blocks from reading cannot be exported.
- **WeChat Channels (视频号)** does not expose a downloadable file: the page decrypts the stream in JavaScript and feeds it to MSE. res-downloader implements this with a local proxy plus a video decryptor; this extension does not perform MITM decryption, so it is not supported.
- Live HLS/DASH streams cannot be saved as a complete file (the panel explains this).
- `SAMPLE-AES` HLS cannot be downloaded. The YouTube web player now streams SABR (`serverAbrStreamingUrl`, formats carry no direct URL), so the extension asks the VISIONOS player API for direct URLs instead; when that API is restricted (datacenter IPs, bot checks) the panel says so instead of failing silently.
- Content that requires login, membership or a specific region follows the browser's current session and account permissions.
- For plain ASR without timestamps, SRT timing is estimated from media duration.
- If a MediaSource stream has no readable network URL, player audio recording is used only as a final fallback; it prefers an off-screen clone and background speed-up, and stops rather than fast-forwarding the visible player when cloning is impossible.

### Development and tests

Requirements: Node.js, Python 3, Chromium/Edge 120+.

```powershell
python tools\build_content.py
python tools\build_content.py --check

node --test test\dash_engine.test.js
node --test test\hls_plan.test.js
node --test test\mp4_engine.test.js
node --test test\mp2t_engine.test.js
node --test test\downloader_engine.test.js
node --test test\branding.test.js
node --test test\summary_toc_download.test.js
node --test test\security_static.test.js

# in-browser acceptance (live Bilibili + HLS + DASH + dialog)
node tools\e2e_download.js

# dialog / resolver only, without downloading the large fixtures
node tools\e2e_download.js --skip-engine

# dialog interaction (hit testing, single selection, wheel isolation, close)
node tools\e2e_dialog_ui.js
node tools\e2e_summary_toc.js
node tools\e2e_settings_close.js
node tools\e2e_image_preview.js

powershell -ExecutionPolicy Bypass -File .\打包ZIP.ps1
```

### Version

**v1.2.9** — unified UI matching the toolbar popup (readable disabled buttons), flush sticky summary heading, follow-up example removed, full Markdown rendering (tables, nested/task lists, footnotes, code, links, images), video downloads, Douyin landscape/portrait tiers, centered edge-aligned outline, direct-MP4 audio transcription, image drag high-res preview, original PNG branding.

---

## License / 许可

This repository is provided as-is for personal and educational use. Third-party service names and trademarks belong to their respective owners. Media-discovery and download research references [cshuangyy/videdown](https://github.com/cshuangyy/videdown) (MIT), [Bili23-Downloader](https://github.com/ScottSloan/Bili23-Downloader) (GPL-3.0) and [res-downloader](https://github.com/putyy/res-downloader) (Apache-2.0 / see upstream). No yt-dlp or ffmpeg binary is bundled. / 本项目按现状提供，供个人与学习用途；第三方服务名称与商标归各自所有者。媒体解析与下载功能参考 [cshuangyy/videdown](https://github.com/cshuangyy/videdown)（MIT）、[Bili23-Downloader](https://github.com/ScottSloan/Bili23-Downloader)（GPL-3.0）与 [res-downloader](https://github.com/putyy/res-downloader)（许可见上游）；本项目不捆绑 yt-dlp / ffmpeg 二进制。


















