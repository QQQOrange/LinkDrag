/* LinkDrag — Chromium extension v5.3.66
 * ---------------------------------------------------------------------------
 * Ported from the v20.3.0 userscript.  The core engine is kept intact; this
 * wrapper provides the browser-extension runtime: MV3 messaging, privileged
 * fetch, storage, context menus, toolbar popup and site-level pause controls.
 *
 * This file is the maintained source.  tools/build_content.py stamps the
 * manifest version into 5.3.66 and writes extension/content.js.
 * ------------------------------------------------------------------------- */
(function () {
  'use strict';
  // Top frames run the full content bundle; this file is for subframes.
  if (window.self === window.top) return;
  // Idempotence guard: the popup/background may inject this file into an
  // already-open tab after an extension reload.  Never install twice.
  if (window.__LPS_EXTENSION_V21_LOADED__) return;
  window.__LPS_EXTENSION_V21_LOADED__ = true;
  const LPS_MANIFEST = (() => {
    try {
      const m = chrome.runtime.getManifest();
      return { version: String(m.version || '5.3.66'), name: String(m.name || '') };
    } catch (e) { return { version: '5.3.66', name: '' }; }
  })();
  // Registered before the core's drag handlers so the drop handler can tell
  // an in-page link/image drag from an external tab/OS drop.  A page-internal
  // drag may have already opened its preview on mousedown/mousemove, long
  // before drop; the old 1.5s URL dedupe expired on slow drags and opened a
  // second identical window.
  window.__LPS_DRAG_GUARD__ = null;
  window.__LPS_TEXT_DRAG__ = false;
  window.__LPS_LAST_OPEN__ = 0;
  window.addEventListener('mousedown', event => {
    try {
      window.__LPS_TEXT_DRAG__ = false;
      const target = event.target;
      if (target && target.closest && (target.closest('a[href]') || target.closest('img'))) {
        // The gesture layer may open the preview on mousemove, before the
        // browser's native dragstart.  Anchor the drag sequence here so drop
        // can tell whether this exact drag already produced a window.
        window.__LPS_DRAG_GUARD__ = { time: Date.now(), dragging: false };
      }
    } catch (e) { /* ignore */ }
  }, true);
  window.addEventListener('dragstart', event => {
    try {
      // A native drag of selected text also carries text/plain.  Previews are
      // only valid when the drag starts on an actual link or image; everything
      // else (including a selection inside a paragraph) is native text drag.
      let target = event.target;
      if (target && target.nodeType === 3) target = target.parentElement;
      // 图片拖拽已下线：只有链接能开始一次预览手势。
      const previewSource = target && target.closest && target.closest('a[href]');
      if (!previewSource || selectionTouchesEvent(event)) {
        window.__LPS_TEXT_DRAG__ = true;
        window.__LPS_DRAG_GUARD__ = null;
        return;
      }
      window.__LPS_TEXT_DRAG__ = false;
      if (!window.__LPS_DRAG_GUARD__) window.__LPS_DRAG_GUARD__ = { time: Date.now(), dragging: true };
      else window.__LPS_DRAG_GUARD__.dragging = true;
    } catch (e) {
      window.__LPS_TEXT_DRAG__ = false;
      window.__LPS_DRAG_GUARD__ = null;
    }
  }, true);
  window.addEventListener('dragend', () => {
    window.__LPS_TEXT_DRAG__ = false;
    window.__LPS_DRAG_GUARD__ = null;
  }, true);
/* ----------------------------------------------------------------------------------
 *  关于编辑器里那些黄色三角：那不是运行期错误，是油猴编辑器自带的 JSHint 按默认
 *  esversion 5 逐行报的「'const' / 箭头函数 / 模板字符串 is only available in ES6」
 *  之类。下面几行把语言版本与全局符号一次声明清楚，三角就没了：
 *    · esversion 6 —— 本脚本只用 ES6 语法（16 处 ES7 的 .includes() 已全部换成
 *      indexOf()，否则在 esversion 6 下它会被单独报警）；
 *    · global 一行声明 GM_* 与 chrome，避免「未定义变量」类提示；
 *    · unused / undef 关掉，减少与业务无关的噪声；
 *    · eslint-disable 兼容新版编辑器改走 ESLint 的情况。
 * -------------------------------------------------------------------------------- */
/* jshint esversion: 6, browser: true, devel: true, laxbreak: true, laxcomma: true, sub: true, expr: true, loopfunc: true, notypeof: true, unused: false, undef: false */
/* global GM_info, GM_getValue, GM_setValue, GM_setClipboard, GM_xmlhttpRequest, GM_openInTab, GM_addStyle, chrome */
/* eslint-disable */
/*
 *  LinkDrag v1.0 (userscript core v20.3.0)
 *  ────────────────────────────────────────────────────────────────────────────────
 *  v20.3.0 = v20.2.3 + 「渐进显示」：预览窗不再憋到整页加载完才一次性掀开。
 *   用户报「一直在转圈，加载出来之后一次性给我」—— 根因是骨架屏一直盖到 iframe 的
 *   load 事件（所有图片、字体、脚本全部到齐），而 iframe 的网络优先级又天生低于
 *   标签页导航（Chromium 把子框架的资源调度排在主框架导航之后，且 HTTP 缓存按
 *   「顶层站点 × 框架站点」分区 —— 预览 iframe 用的是和标签页完全不同的缓存分区，
 *   哪怕你刚在标签页开过同一个网站，预览里也要整页重新下载）。两件结构性的事任何
 *   用户脚本都改不了，能改的是显示策略：
 *   · 子框架现在会在自身 DOMContentLoaded 时上报 stage='dcl'，宿主收到就撤骨架屏
 *     （revealEarly）—— HTML 解析完、首屏开始上屏的那一刻就掀开，内容边加载边显示，
 *     与直接开新标签页的体感一致；进度条停在 88%，load 到了再收 100%。
 *   · init 不再只等 load 之后发一次：navigate 设完 src 就按 150/600/1400/2400ms 补发，
 *     子框架一应答（ready）即停 —— 子框架要收到 init 才会 enable、才会报 dcl，
 *     设完 src 立刻发的那条大概率会丢（对方还没挂上监听），所以要补发。
 *   · 「ready」消息不再撤骨架屏：它现在在 document-start 就能到（页面还是空白），
 *     真正「可以看了」以 dcl 为准；load 事件与 16 秒超时兜底（子框架脚本没跑起来的
 *     页面 —— 例如被 CSP 拦掉注入 —— 行为与旧版完全一致）。
 *   另：悬停小窗先加载过一遍的话，同一地址的完整预览会命中 HTTP 缓存（两者缓存分区
 *   相同）——「先悬停看一眼再点开」本来就是这个脚本里最快的完整预览路径。
 *
 *  v20.2.3 = v20.2.2 减去三项「提速」（用户报「更卡了，我正常一点就进去了，用这个
 *  等半分钟都没进去」）。这一版只做一件事：把 v20.2.2 里**对普通浏览动过手脚**的地方
 *  全部撤回，让「点一下进网页」回到 v20.2.1 的体感；「打不开时把话说清楚」原样保留。
 *   · 1. 撤回「鼠标划过链接就 preconnect」。它会让一页里被扫过的每个域名都开连接，
 *        链接密集的页面上可能把连接池占住；而预览窗的 iframe 网络优先级天生最低，
 *        只能排在后面等 —— 症状正好就是「正常一点就进去，用这个等半天」。
 *        现在 preconnect 只剩「按下鼠标」这一处，且加了硬上限（PECONNECT_MAX = 8），
 *        到顶就不再建新连接，绝不 clear 重来。
 *   · 2. 撤回「按下鼠标就 prefetch 整页」。那是一次真实的重复下载：**普通点一下链接**
 *        也会在后台把目标页拉一遍，和真正的导航抢带宽、抢同一个 URL 的缓存条目。
 *        prefetch 回到只在「位移过半」与「悬停停够 350ms」这两个意图明确点触发。
 *   · 3. 撤回「页面加载空闲时预建外壳」。它会在**每一个**页面的加载期挂上一个全屏
 *        fixed + isolation 的层并做一次取色重算 —— 对普通浏览是净负担。改为「指针
 *        第一次碰到链接时再排队预建」，收益基本不变，代价挪出页面加载期。
 *  另外顺手改掉 v20.2.2 引入的一处笔误：「中键接管是 v20.2.1 删的」被误写成 v20.2.2。
 *
 *  v20.2.2 = v20.2.1 + 「预览开得更快」与「打不开时把话说清楚」两件事：
 *   · a. [提速 · 已在 v20.2.3 回退] 预热拆两级 + 提前到「指针碰到 / 按下鼠标」：
 *        · preconnectUrl —— 只建 DNS / TCP / TLS，0 字节。
 *        · prefetchUrl  —— 真把 HTML 取回来。
 *      （阶段拆分本身保留：preconnectUrl 仍单独存在，只是调用点收敛到「按下鼠标」。）
 *   · b. [提速 · 已在 v20.2.3 回退] 空闲时预建「外壳」（影子根 + 窗口模板 + 18KB CSS）。
 *      回退原因：会在每个页面的加载期执行，并挂上一个全屏 fixed 层。
 *   · c. [可诊断] 抓取快照带上 HTTP 状态码，4xx/5xx 不再被当成正文渲染 ——
 *      以前站点拒绝抓取（403）会被原样渲染成一张空白页，用户什么都不知道。
 *      阅读模式与小窗静音快照共用同一个抓取函数，一起受益。
 *   · d. [可诊断] 新增「空壳检测」：快照抓回来了、也渲染了，但正文几乎没有内容
 *      （典型是 SPA —— 首屏 HTML 里只有一个空挂载点，正文全靠脚本填，而快照按设计
 *      就是禁用脚本的）。这正是用户报的「预览打开啥都没有，也没提示」。命中后就地
 *      给出原因说明，而不是让用户盯着一片空白。
 *   · e. [新功能] 提示条支持一个动作按钮：上面几种「打不开」的提示现在都直接带一个
 *      「在新标签页打开」，不用再自己跑去工具栏找。跳转用的是 originalUrl ——
 *      进过快照 / 阅读模式的窗口 item.url 可能已经变成 blob: 地址，开那个只会空白。
 *
 *  v20.2.1 = v20.2 + 删除中键接管（用户报「在链接上按中键没开新标签页，反而弹预览小窗」）：
 *   脚本底部原本挂着一个 auxclick 监听：中键点在链接上就 preventDefault() 并直接浮出
 *   预览窗 —— 代价是**吃掉了浏览器原生的「中键 → 后台新标签页打开链接」**。用户明确
 *   表示没设置过、也没要求过这个行为，要求删掉。现已**整段移除**（连监听都不注册），
 *   中键完全走浏览器原生流程。
 *   ⚠️ 不要再把它加回来：中键＝新标签页是用户的既有肌肉记忆，静默改变浏览器既有行为
 *   一旦与预期不符就会显得像 bug。若哪天真要恢复，正确做法是加一个**默认关闭**的设置
 *   项，而不是硬编码接管。
 *   另外，手势层（拖拽 / 长按）本来就只认左键（`event.button !== 0` 直接早退），
 *   Alt+点击走的是另一条分支，所以中键只剩这一处接管点，删掉即彻底干净。
 *
 *  v20.2 = v20.1 + 悬停小窗「声音」治理（用户实测：设了「不自动播放」小窗里照样出声）：
 *   · a. [为什么拦不住] 权限策略只管「有没有用户手势」这一关，浏览器另有两条永远放行的
 *        路：① **静音自动播放永远允许**，而大量视频站的手法就是「先静音起播 → 立刻
 *        取消静音」，这条路径根本不经过 autoplay 权限策略；② 浏览器认为「用户与该
 *        域名互动过 / 该域名 MEI 超阈值」时直接放行有声播放。
 *        更根本的是：小窗里的页面是**跨域**的，父页拿不到它的 DOM —— 点不了暂停、也
 *        调不了音量（HTMLIFrameElement.mute() 只有 Firefox 曾实现，Chromium 没有）。
 *        所以「小窗静音但继续播」在跨域场景下**做不到**，只能靠「改变加载什么」。
 *   · b. [新功能] 小窗标题条新增「停止播放 / 恢复」按钮（一键停声）：点一下立即把
 *        iframe 导航到 about:blank，原文档连同媒体一起销毁 —— 一定停声，且略缩区换成
 *        占位层（点小窗仍可打开完整预览）；再点一下恢复加载。只作用于当前这次小窗，
 *        想要「永远不出声」请把下面的「小窗内视频」设成「静音快照」。
 *   · c. [新功能]「小窗内视频」升级为三档（设置 → 触发方式）：
 *        · 实时页面 · 拒绝自动播放（默认）—— allow="fullscreen; autoplay 'none'"，
 *          挡得住「脚本无手势 play()」，挡不住上面 a 里说的两条路；
 *        · 实时页面 · 不干预 —— 完全交给页面（v20.1 的「不干预」档，行为不变）；
 *        · 静音快照 —— 用 GM_xmlhttpRequest 抓页面 HTML，删掉全部 <script>/<noscript>
 *          与音视频元素、把内嵌播放器（iframe）换成同尺寸占位块，再以
 *          SNAPSHOT_SANDBOX（无 allow-scripts）渲染成 blob。**结构上不存在能发声的
 *          东西 → 100% 无声、100% 不自动播放**。代价：小窗是静态首屏，纯 JS 渲染的
 *          站点会显示不全（这时小窗显示提示文案而不是退回实时页面，以守住「绝对无声」）。
 *          抓取结果按 URL 缓存最近 PEEK_SNAP_MAX 条，并在悬停 350ms 预热时就发起，
 *          因此通常命中缓存、几乎无等待。
 *   · d. [重构] 快照公共预处理（<base> 处理 + 摘 CSP/refresh/x-frame-options meta）
 *        抽成 snapshotPrep(doc, url)，renderSnapshot（禁止嵌入站点）与小窗静音快照共用。
 *
 *  v20.1 = v20.0.1 + 取色重做（色调跟随）+ 悬停小窗视频治理：
 *   · a. [取色] 界面配色不再恒定中性灰 —— 从网页**真实底色**取色相，饱和度封顶 12%，
 *        深色的彩色网页终于会配上同色系的深色窗口；明度映射区间也一并放宽（旧区间太窄，
 *        中间调页面会被硬拽到边缘）。开关：设置 → 动画与外观 →「窗口色调跟随网页」。
 *   · b. [修复] 悬停小窗收起时只做了 hidden，iframe 文档没卸载 —— 页面与其中的视频
 *        继续在后台跑。现在收起即把 iframe 导航到 about:blank（原文档连同媒体一起销毁）。
 *   · c. [新功能] 小窗内视频默认「不自动播放」（显式拒绝 autoplay 权限），可切
 *        「不干预」交给页面。开关：设置 → 触发方式 →「小窗内视频」。
 *        （v20.2 起这一项变成三档，并补上「停止播放」按钮与「静音快照」档。）
 *   · d. [修复] peekGoneTimer 竞态：淡出收尾定时器未在重新展示时清掉，快速「移出→移回」
 *        会让刚出现的小窗立刻又消失；shell 重建时小窗状态也一并作废。
 *
 *  v20.0.1 = v20.0 + 致命样式缺陷修复（含悬停小窗改为「整屏窗口略缩图」）：
 *   · adoptStyles 同根第二次注入会踢掉上一条样式表 → 窗口整片失去样式（见下面 1b）；
 *   · 悬停小窗原本是把 iframe 当视口用，只露出页面左上角一角；现在按窗口内容区的
 *     逻辑尺寸渲染再整体缩放，呈现「完整一屏窗口的略缩图」。
 *
 *  v20.0 四件事（其余逻辑与 v19.2 完全一致）：
 *
 *  1. [新功能] 悬停迷你预览（hover peek）
 *     鼠标在链接上停留超过阈值（默认 600ms，设置里 200–2000ms 可调）弹出一个
 *     比画中画略小的迷你预览窗，标题条带标题 / 域名 / favicon，主体是**完整一屏
 *     窗口的略缩图**（iframe 按窗口内容区的逻辑尺寸 1000×668 渲染，再整体 scale
 *     进小窗 —— 不是页面左上角的一角裁切），点击即用该链接打开完整预览。
 *     移开鼠标 / 滚动 / Esc / 任何 mousedown 都会收起。只在顶层页面生效
 *     （预览窗口内部不嵌套弹小窗，浮出按钮不受影响）。
 *     开关：设置 → 触发方式 →「悬停预览小窗」。
 *     v20.1：小窗里的视频默认不自动播放（拒绝 autoplay 权限），且小窗一收起就把
 *     iframe 导航到 about:blank —— 原文档连同媒体一起销毁，不会在后台继续播。
 *     另有「小窗内视频」开关可切到「不干预」。
 *     v20.2：标题条加「停止播放 / 恢复」按钮（一键停声，一定生效），
 *     「小窗内视频」三档 —— 拒绝自动播放 / 不干预 / 静音快照（绝对无声）。
 *
 *  1b. [致命修复] adoptStyles 在同一根上第二次注入会踢掉上一条样式表
 *     宿主页面的 shell 影子根上先后注入两份 CSS：窗口 CSS（key 'shell'）与浮出按钮
 *     CSS（key 'launcher'）。旧版按「根」只记一条缓存，第二次注入时执行
 *     `list.filter(s => s !== prev.sheet)`，把**上一条别的 key 的样式表**从
 *     adoptedStyleSheets 里剔了出去 —— 浮出按钮一挂上，整份窗口样式表立即失效：
 *     .window 退化成未加样式的块（position:static、宽 730px），标题栏里的 SVG 按默认
 *     尺寸撑成 730×730。用户报的「拖拽不出现窗口、出现很多奇奇怪怪的超大符号」正是
 *     这个（真实 Chromium 已复现；该缺陷 v19.2 就已存在，只是被触发条件掩盖）。
 *     修法：改为「一个根一张 key→样式 的映射表，只替换自己那个 key 的旧条目」，
 *     并在赋值后校验样式表是否真的落地，没落地就走 <style> 回退。
 *
 *  2. [新功能] 禁止嵌入站点的「抓取快照」兜底（embedFallback，默认开）
 *     X-Frame-Options / CSP frame-ancestors 拒绝嵌入的站点，iframe 里只有浏览器
 *     错误页。判定：load 事件后子框架对 init/request 毫无应答（正常嵌入的页面
 *     一定能应答 —— 无论同源还是跨域，脚本在子框架 document-start 就跑了）。
 *     命中后自动用 GM_xmlhttpRequest（不受嵌入限制）抓取 HTML，去掉 <script> 与
 *     CSP / refresh meta、地址全部绝对化，blob URL 渲染进预览窗。sandbox 同时收掉
 *     allow-scripts / allow-same-origin：快照不含脚本，内联 on* 处理器也随 sandbox
 *     一起失效，比逐个剥属性更彻底。样式、图片、链接照常加载；链接点击经
 *     <base target="_blank"> 开新标签页。快照是「只读」的 —— 无法登录、点不动
 *     页面按钮；「刷新」会先重试正常嵌入，仍被拒才再抓一次。
 *
 *  3. [提速] 悬停 350ms 即预热链接（preconnect + prefetch，受「拖拽时预热链接」开关约束）
 *     旧版只在拖拽意图明确（位移过半阈值）时才预热；现在鼠标在链接上停 350ms 就
 *     预热 —— 迷你小窗与完整预览窗命中缓存的概率大幅上升。iframe 的网络优先级
 *     天生低于顶层导航，预热是缩小「预览比直接打开慢」差距的最有效手段。
 *
 *  4. [打磨] 页面底端「已浮出 N 个预览」提示条重做
 *     v19.2 已把它挂进影子宿主、颜色走令牌；本轮把观感收敛：小一号的胶囊
 *     （12px 字号、999px 圆角、78% 透明度的 --toast 底、细至 55% 的描边、
 *     收敛的投影），淡入淡出放缓到 0.3s 且不再有位移弹跳 —— 看得见，但不抢戏。
 *     白夜间跟随：颜色全部来自调色板令牌，主题一变它立刻变。
 *
 *  ── 以下是 v19.2 的改动记录（保留备查） ──────────────────────────────────────────
 *
 *  1. [修复] 页面底端那条「已浮出 N 个预览」的提示不再赖着不走
 *     旧版 toastStandalone() 有三个毛病：
 *       · 提示挂在 document.documentElement 上（在影子宿主外面），读不到 --toast 这些
 *         令牌，颜色是把当时的调色板色值一次性写死进内联样式的 —— 界面换主题它不变；
 *       · 样式里写着 opacity:0!important，随后又用不带 priority 的
 *         setProperty('opacity','1') 去点灯，两者互相打架；
 *       · 收不收得回去只靠一个 3.2 秒定时器，一旦时序或优先级出岔子，它就永远贴在
 *         页面底端（用户报的正是这个）。
 *     修法：提示改挂进宿主影子根，颜色 / 圆角 / 磨砂全部走调色板令牌，界面一变它
 *     立刻跟着变；显示 1.6 秒 → 淡出 0.24 秒 → 再补一个 hidden 兜底，双保险。
 *     顺手清掉旧版可能残留在页面里的 #ldp-standalone-toast 节点。
 *
 *  2. [修复] 拖放提示层（「松手即在此页浮出预览」）不会再永远挂在页面上
 *     旧版只看 dragenter / dragleave 计数，可浏览器并不保证一定派发 dragleave：
 *     松手落在预览窗口的 iframe 里、或拖到窗口外再松手，宿主页面一个事件都收不到，
 *     计数永远减不回 0。现在每次 dragenter / dragover 都续一次期，900ms 内没有新的
 *     拖拽事件就自动收干净（dragend / pagehide 也一并收尾）。
 *
 *  3. [清理] 油猴编辑器里成片的黄色三角警告
 *       · 脚本头补 jshint esversion / global 声明，并关掉 unused / undef 噪声；
 *       · 16 处 .includes() 换成 indexOf()（ES7 API，esversion 6 下会单独报警）；
 *       · 删掉 v18 之后就没人引用的死常量 ACCENT_SELECTORS；
 *       · void win.offsetHeight 改成 Number(win.offsetHeight)（JSHint 对「非赋值、
 *         非调用的表达式语句」会报 W030）；
 *       · CSSStyleSheet / CustomEvent / NodeFilter / MutationObserver / URL 一律写成
 *         window.xxx，避免「未定义变量」类警告。
 *
 *  ── 以下是 v19.1 的改动记录（保留备查） ──────────────────────────────────────────
 *  承接 v19.0（液态玻璃下线、极简材质），v19.1 修四个问题：
 *
 *  1. [修复] 同步滚动从未真正生效（用户报「开了没什么用」，属实）
 *     两个断点：
 *       · 断点一：预览窗口滚动时子框架上报 innerScroll，宿主的转发逻辑却写在了
 *         「token 校验失败」分支里 —— 正常初始化的窗口 token 必然匹配，于是走到
 *         「已找到 item」分支直接 return，转发代码永远不执行。修法：innerScroll
 *         的转发提到 token 校验之前，与 token 无关。
 *       · 断点二：宿主页面滚动广播的 'sync' 消息不带 token，子框架脚本在
 *         `data.token !== bridgeToken` 处直接丢弃，子框架也从来没有 'sync' 的
 *         处理分支。修法：子框架把 'sync' 并入 setScroll 同一条应用逻辑。
 *     另加防回环：A 滚动 → 宿主转发 setScroll 给 B → B 的程序滚动不再回传
 *     innerScroll（240ms 抑制窗），否则 A↔B 会互相触发形成抖动循环。
 *
 *  2. [调整] 同步滚动按钮从工具条移除（按用户要求）
 *     功能保留：设置面板的「多窗口同步滚动」复选框 + Alt+Shift+S 快捷键。
 *     新语义：任意预览窗口内滚动，其余预览窗口按比例跟随 —— 谁滚动谁就是源，
 *     不再依赖「焦点切换主窗口」那套（连同误导性的切换提示一并删掉）。
 *
 *  3. [修复] 设置里的「强制暗色滤镜」是死设置
 *     settings.forceDark 定义了、面板里能勾，但全脚本没有任何地方读它 ——
 *     勾了什么都不发生（标题栏按钮是另一套 per-window 状态，一直正常）。
 *     修法：勾选立即对全部已开窗口生效（上滤镜 / 摘滤镜）；新窗口以它为初始值。
 *
 *  4. [打磨] 两类动画重做
 *     · 苹果线性：对称 ease-in-out 起手慢、显得肉。换成 iOS 抽屉/表单同族的
 *       cubic-bezier(0.32,0.72,0,1) —— 起手快、长滑行、无过冲。
 *     · 物理回弹：过冲 1.32 收敛为 1.28 并加快起手；关闭方向加「预备动作」
 *       （先微微鼓一下再被吸走，easeInBack 的反向用法）。
 *     · 透明度与缩放分离编排：打开时透明度在前 45% 就位（窗口先「显形」再生长）、
 *       关闭时透明度保持到最后 45% 才淡出（先收缩、后消失，回到拖拽点而不是
 *       原地变没）。此前两者共用同一条曲线，观感糊成一片。
 *
 *  ── 结构 ────────────────────────────────────────────────────────────────────────
 *     §1 常量与配置      §2 环境适配与存储   §3 通用工具
 *     §4 颜色与主题引擎  §5 材质（唯一来源）  §6 样式与模板
 *     §7 手势与浮出按钮  §8 子框架桥接        §9 宿主状态与几何
 *     §10 窗口渲染       §11 生命周期与动画   §12 面板
 *     §13 阅读模式       §14 会话与恢复       §15 宿主接入
 *  边缘算法（阅读模式密度打分、主题多信号投票、嵌套桥接、会话双闸恢复）逐字保留。
 */
(function () {
  'use strict';

  /* ==================================================================================
   *  §1 常量与配置
   * ================================================================================== */
  const CHANNEL = 'FOX_QQQORANGE_PREVIEW_140';   // 与子框架通信的 channel（沿用，避免旧子框架失联）
  const STORE = 'FOX_QQQORANGE_PREVIEW_140';
  const SETTINGS_KEY = STORE + '_SETTINGS';
  const LAYOUTS_KEY = STORE + '_LAYOUTS';
  const HISTORY_KEY = STORE + '_HISTORY';
  const SESSIONS_KEY = STORE + '_SESSIONS';
  const AI_CONFIG_KEY = STORE + '_AI';
  const AI_PROVIDERS = [
    { id: 'deepseek', label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat' },
    { id: 'siliconflow', label: '硅基流动', endpoint: 'https://api.siliconflow.cn/v1/chat/completions', model: 'deepseek-ai/DeepSeek-V3' },
    { id: 'qwen', label: '通义千问', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-plus' },
    { id: 'kimi', label: 'Kimi', endpoint: 'https://api.moonshot.cn/v1/chat/completions', model: 'moonshot-v1-8k' },
    { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
    { id: 'ollama', label: 'Ollama', endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'llama3.2' },
  { id: 'lmstudio', label: 'LM Studio', endpoint: 'http://127.0.0.1:1234/v1/chat/completions', model: 'local-model' },
    { id: 'custom', label: '自定义接口', endpoint: '', model: '' }
  ];
  const DEFAULT_SUMMARY_PROMPT = '请用 Markdown 的 ## 二级标题把下面网页正文总结成 3–6 个部分（例如「核心观点」「关键事实」「结论」「行动建议」），每个部分用简洁要点展开；再给出一句话总览。';
const DEFAULT_AI_CONFIG = { provider: 'deepseek', endpoint: AI_PROVIDERS[0].endpoint, model: AI_PROVIDERS[0].model, apiKey: '', apiKeys: {}, models: {}, providerConfigs: {}, selectedModels: {}, mediaApiKey: '', mediaModel: 'FunAudioLLM/SenseVoiceSmall', mediaEndpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions', summaryPrompt: DEFAULT_SUMMARY_PROMPT };
  const TAB_MARK_KEY = STORE + '_TAB_MARK';
  const SCHEMA_KEY = STORE + '_SCHEMA';
  const SCHEMA_VERSION = 210;
  const SCRIPT_VERSION = (() => {
    try {
      if (typeof LPS_MANIFEST === 'object' && LPS_MANIFEST && LPS_MANIFEST.version) {
        return String(LPS_MANIFEST.version);
      }
    } catch (e) { /* 忽略 */ }
    try {
      if (typeof GM_info === 'object' && GM_info && GM_info.script && GM_info.script.version) {
        return String(GM_info.script.version);
      }
    } catch (e) { /* 忽略 */ }
    return '5.3.66';
  })();

  const TOP = window.self === window.top;
  // Per-document nonce shared with the MAIN-world hook scripts.  Requests carry
  // it and every hook reply / captured-media push must echo it, so stray or
  // replayed window messages posted by the page are ignored.
  const HOOK_TOKEN = (() => {
    try {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    } catch (e) {
      return 'ldp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    }
  })();
  function announceHookToken() {
    if (!TOP) return;
    try { window.postMessage({ source: 'LPS_HOOK_HELLO', token: HOOK_TOKEN }, '*'); } catch (e) { /* 忽略 */ }
  }
  const LONG_PRESS_MOVE = 4;      // 长按期间允许的手指抖动
  const PIP_SCALE = 0.3;          // 非紧凑画中画的缩放
  const PIP_BAR_H = 36;           // 紧凑画中画小条高度
  const LAUNCHER_SIZE = 22;
  const MAX_HISTORY = 20;
  const MAX_FIND = 1200;          // 单次查找最多高亮处数
  const MAX_FIND_NODES = 9000;    // 单次查找最多扫描的文本节点数
  const THEME_SAMPLE_TTL = 1200;  // 取色缓存时长
  const THEME_MUTATE_DEBOUNCE = 320;
  const READY_TIMEOUT = 16000;
  const INFO_TIMEOUT = 2200;
  /* v20.3：navigate 之后 init 的重发时刻（毫秒）。子框架脚本跑在 document-start，
     但它挂上 message 监听的具体时刻我们无从得知 —— 设完 src 立刻发的第一条大概率
     会丢。按这几个时刻各补发一次，直到子框架回 ready。目的见 navigate 里的说明。 */
  const INIT_PING_MS = [150, 600, 1400, 2400];
  const FRAME_FOCUS_HZ = 400;
  const GLASS_MAX = 40;           // 「界面玻璃磨砂」量程上限，t = 值 / GLASS_MAX
  /* v20：预览 iframe 的两种 sandbox 形态。
     FULL_SANDBOX —— 正常嵌入（与模板里的 iframe sandbox 一致，改一处必须同步另一处）；
     SNAPSHOT_SANDBOX —— 只读快照：没有 allow-scripts（页面脚本与内联 on* 全部失效）、
     没有 allow-same-origin（快照与宿主彻底隔离），保留 allow-popups 供
     <base target="_blank"> 的链接开新标签页。 */
  const FULL_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox';
  // Reader and snapshot documents contain fetched third-party HTML.  They must
  // never execute scripts.  Reader keeps allow-same-origin only so the host
  // can read its DOM for find/TTS/export; snapshots get an opaque origin.
  const READER_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox';
  const SNAPSHOT_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox';
  /* v20：悬停迷你预览的几何 —— 呈现的是「完整窗口的一屏略缩」，比非紧凑画中画
     （0.3×默认窗 = 300×216）略小一号。iframe 按窗口内容区的逻辑尺寸渲染，再整体
     缩放到小窗里，所以看到的是整屏窗口，而不是页面左上角的一角裁切。 */
  const PEEK_W = 260;             // 小窗（= 略缩图）宽度上限（略缩比例由此推导）
  const PEEK_HEAD_H = 26;         // 标题条高度
  const PEEK_MAX_BODY_H = 190;    // 略缩图区高度上限（按窗口宽高比自动收缩）
  const PEEK_REF_CHROME_H = 52;   // 窗口标题栏所占高度：略缩的是「内容区」而不是整窗外框
  const PEEK_WARM_MS = 350;       // 悬停多久后开始预热链接
  /* 悬停小窗内视频的策略（设置项 peekVideo，v20.2 起三档）。
     · block    —— 显式拒绝 autoplay 权限：页面脚本无手势的 play() 会被拒，<video autoplay>
       属性也被忽略。跨域 iframe 本来就默认拒绝（autoplay 的默认允许列表是 self），
       写出来是为了把意图固定住 —— 同源渲染（例如抓取快照）时同样生效。
       ⚠ 但它**只管「有没有用户手势」这一关**：浏览器另有两条永远放行的路 —— 静音自动
       播放永远允许（站点的「先静音起播 → 立刻取消静音」因此绕过整套策略），以及
       浏览器认定「用户与该域名互动过 / 该域名 MEI 超阈值」时直接放行有声播放。
     · allow    —— 不写任何声明，完全交给页面自己。
     · snapshot —— 不加载实时页面，改渲染脚本自己抓取并清洗过的静态快照（删掉全部
       脚本、音视频元素与内嵌播放器），结构上不存在能发声的东西，绝对无声。
     另外无论哪一档，小窗收起时都会把 iframe 导航到 about:blank（peekStopFrame），
     把原文档连同它的媒体一起销毁 —— 否则页面会在隐藏的 iframe 里继续播放。 */
  const PEEK_ALLOW_BLOCK = "fullscreen; autoplay 'none'";
  const PEEK_ALLOW_OPEN = 'fullscreen';
  const PEEK_SNAP_MAX = 6;        // 小窗静音快照缓存条数（按 URL 去重）

  /* v19.1 动画曲线重做：
     · EASE_APPLE —— iOS 抽屉/表单同族曲线：起手快（窗口立刻「弹出」）、长滑行、
       无过冲。v19.0 的对称 ease-in-out(0.42,0,0.58,1) 起手太慢，观感发肉。
     · EASE_SPRING —— 单次轻回弹：起手快、过冲收敛到 1.28、落位干脆。
     · EASE_SINK   —— 关闭收拢用：加速曲线，窗口「被吸入」拖拽点而不是匀速缩没。
     · EASE_ANTIC  —— 物理回弹的关闭方向：先微微鼓一下（scale 略过 1）再被吸走，
       easeInBack 的反向用法，给「关」一个可感知的预备动作。 */
  const EASE_APPLE = 'cubic-bezier(0.32,0.72,0,1)';
  const EASE_SPRING = 'cubic-bezier(0.18,0.89,0.32,1.28)';
  const EASE_SINK = 'cubic-bezier(0.55,0.06,0.68,0.19)';
  const EASE_ANTIC = 'cubic-bezier(0.36,0,0.66,-0.56)';
  const APPLE_FROM_SCALE = 0.22;      // 从拖拽点生长时的起始缩放（v17 由 .965 放开）
  const SPRING_FROM = 'translate3d(0,14px,0) scale(.94)';

  /* backdrop-filter 能力探测。CSS 这个标识符在本文件里被样式常量占用了，所以走 window.CSS。 */
  const CAN_BLUR = (() => {
    try {
      const s = window.CSS && window.CSS.supports;
      if (!s) return true;
      return !!(s('backdrop-filter', 'blur(4px)') || s('-webkit-backdrop-filter', 'blur(4px)'));
    } catch (e) { return true; }
  })();

  /* v19：液态玻璃三件套（边缘透镜 / 指针跟随高光 / 真实边缘折射）已按用户要求
     整体下线。这里曾有一段 64×64 位移贴图（LENS_MAP）+ feDisplacementMap 的
     SVG 滤镜定义（refractFilterMarkup / ensureRefractDefs）与指针高光的
     rAF 换算（setSheen / flushSheen），全部删除；材质回归「细描边 + 投影 + 轻磨砂」。 */

  /* ---- 运行环境适配：同一份核心，油猴 / 扩展内容脚本都能跑 ---------------------------- */
  const EXT = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) ? chrome : null;
  const HAS = {
    gmStore: typeof GM_getValue === 'function' && typeof GM_setValue === 'function',
    gmClip: typeof GM_setClipboard === 'function',
    gmTab: typeof GM_openInTab === 'function',
    extStore: !!(EXT && EXT.storage && EXT.storage.local),
    clipApi: !!(navigator && navigator.clipboard && navigator.clipboard.writeText)
  };
  const T = {
    openInTab(url, active) {
      const target = httpUrl(url);
      if (!target) return false;
      const anchorFallback = () => {
        try {
          const a = document.createElement('a');
          a.href = target;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.style.cssText = 'position:fixed;left:-9999px;top:0';
          (document.body || document.documentElement).appendChild(a);
          a.click();
          setTimeout(() => { try { a.remove(); } catch (e) { /* 忽略 */ } }, 0);
          return true;
        } catch (e) { return false; }
      };
      // v21: extension background owns tab creation.  This works even when the
      // page has a sandbox/CSP that blocks window.open, and it keeps the new tab
      // out of the host page's opener chain.
      if (EXT && EXT.runtime && EXT.runtime.sendMessage) {
        try {
          EXT.runtime.sendMessage({
            namespace: 'LPS_EXT', type: 'ldp:openTab', url: target,
            active: active !== false
          }, response => {
            let err = null;
            try { err = EXT.runtime.lastError; } catch (e) { /* 忽略 */ }
            if (err || !response || !response.ok) anchorFallback();
          });
          return true;
        } catch (e) { /* 落到浏览器兜底 */ }
      }
      try { if (HAS.gmTab) { GM_openInTab(target, { active: active !== false, insert: true, setParent: true }); return true; } } catch (e) { /* 继续兜底 */ }
      return anchorFallback();
    },
    copy(text) {
      const value = String(text == null ? '' : text);
      if (!value) return false;
      try { if (HAS.gmClip) { GM_setClipboard(value, 'text'); return true; } } catch (e) { /* 继续兜底 */ }
      // document.execCommand('copy') is synchronous, so it gives an honest
      // success/failure answer (the Clipboard API promise is intentionally
      // fire-and-forget).  Try it before the async API.
      try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        const prevFocus = document.activeElement;
        (document.body || document.documentElement).appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        try { if (prevFocus && prevFocus.focus) prevFocus.focus(); } catch (e2) { /* 忽略 */ }
        if (ok) return true;
      } catch (e) { /* 继续兜底 */ }
      try { if (HAS.clipApi) { navigator.clipboard.writeText(value).catch(() => {}); return true; } } catch (e) { /* 忽略 */ }
      return false;
    }
  };

  const DEFAULTS = {
    language: 'zh-CN',
    // 网页图片 OCR（默认硅基流动视觉模型）
    imageOcr: true,
    ocrProvider: 'siliconflow',
    ocrSiliconflowKey: '', ocrSiliconflowModel: 'Qwen/Qwen2.5-VL-32B-Instruct',
    ocrBaiduKey: '', ocrBaiduSecret: '', ocrBaiduEndpoint: 'https://aip.baidubce.com',
    ocrCustomEndpoint: '', ocrCustomKey: '', ocrCustomModel: '',
    ocrBaiduVersion: 'general',
    ocrCompressLevel: 'small',
    ocrButtonScale: 100,
    videoButtonScale: 100,
    remember: true, grouping: 'site', theme: 'auto',
    blur: true, blurAmount: 8, glassBlur: 22, windowOpacity: 100, radius: 26,
    themeSource: 'smart', themeFollow: true,
    // v18：界面配色改回恒定色相，原来这里是 pageAccent / followPageHue 两个开关，
    // 默认都开着 —— 近白偏蓝的页面（如 #e8f0fe）会越过极差闸门，把整窗染蓝；
    // pageAccent 还会直接把页面 <a> 的默认蓝色拿来当强调色。按用户要求整体删掉，
    // 页面底色只再影响窗口的深浅（明度），不再影响色调（色相/饱和度）。
    // v19：液态玻璃三项（liquidRefract / refractAmount / liquidSheen）整体删除，
    // 旧存档里的字段由 normalizeSettings() 按「不在 DEFAULTS 里就删」自动清理。
    // v20.1 曾临时用 pageTint 开关跟随网页底色；现行 generatePalette() 已固定为
    // 品牌蓝灰（日间 218° / 夜间 220°），pageTint 不再被读取，字段一并移除，
    // 旧存档里的 pageTint 由 normalizeSettings() 自动清掉。
    lockScroll: true, lockScrollWhenPip: false, pauseVideos: true,
    backdropClose: true, escapeClose: true,
    animation: 'apple', duration: 300, closeAnimation: 'apple', closeDuration: 320,
    pipAnimation: 'apple', pipDuration: 300,
    unifyAnim: false, unifiedAnim: 'apple',
    longPressOpen: true, longPressDelay: 500, altClickOpen: true, linkButton: true,
    aiQuick: true, aiQuickWhitelist: '', aiQuickBlacklist: '',
    videoAI: true, videoDownload: true, downloadNameTemplate: '{title}', downloadQualityMemory: {}, saveExtrasWithVideo: false, audioFormat: 'original', downloadConcurrency: 2, exportWebhook: '', summaryDock: 'right', summaryOpacity: 100, summaryFontSize: 14, summaryTemplate: 'general', summaryLanguage: 'auto', autoFallback: true, cloudSync: false, captureRate: 4,
    // v20.2：peekVideo 三档 —— block（拒绝自动播放）/ snapshot（静音快照，绝对无声）/ allow（不干预）
    hoverPeek: true, hoverDelay: 600, peekVideo: 'block',
    dragHold: 150, warmup: true, embedFallback: true,
    threshold: 12, zoomStep: 10, desktopWidth: 1000, desktopHeight: 720,
    offsetX: 0, offsetY: -8, blacklist: '', snapEnabled: true, pipEnabled: true,
    pipSide: 'right', pipStack: 'down', pipCompact: true, pipBarWidth: 220,
    maxWindows: 8,
    phoneMode: true, phoneWidth: 420, readerHideImages: false, forceDark: false,
    readerFontSize: 17, readerLineHeight: 190,
    autoFocus: true, favicon: true,
    sessionMemory: true, sessionAuto: false,
    syncScroll: false, findBar: true,
    spawnMode: 'default', toolbarSide: 'auto', dblClick: 'center',
    shortcuts: true,
    shortcutsMap: 'alt+shift+f=find,alt+shift+s=sync,alt+shift+r=restore,alt+shift+h=help,alt+shift+w=close,alt+shift+q=closeall,alt+shift+e=reader,alt+shift+p=pipall,alt+shift+k=palette,alt+shift+a=summary,alt+shift+x=selection,alt+shift+d=download,alt+shift+g=diagnostics,alt+shift+j=downloads,alt+shift+t=fullshot',
    showHelpOnce: false,
    // v21 extension integration
    enabled: true, disabledSites: '', contextMenu: true, badgeCount: true,
  };
  const RANGES = {
    ocrButtonScale: [50, 200, 5], videoButtonScale: [50, 200, 5],
    blurAmount: [0, 24, 1], glassBlur: [0, 40, 1], radius: [0, 40, 1],
    duration: [0, 10000, 50], closeDuration: [0, 10000, 50],
    windowOpacity: [60, 100, 5], pipDuration: [0, 2000, 50],
    longPressDelay: [200, 2000, 50], dragHold: [0, 800, 20],
    hoverDelay: [200, 2000, 50],
    threshold: [5, 80, 1], zoomStep: [1, 25, 1],
    desktopWidth: [280, 3000, 10], desktopHeight: [220, 2000, 10],
    offsetX: [-50, 50, 1], offsetY: [-50, 50, 1], maxWindows: [2, 12, 1],
    pipBarWidth: [120, 400, 10], phoneWidth: [280, 900, 20],
    readerFontSize: [12, 28, 1], readerLineHeight: [120, 260, 10],
    summaryOpacity: [40, 100, 2],
    summaryFontSize: [12, 22, 1],
    downloadConcurrency: [1, 4, 1],
    captureRate: [2, 8, 1]
  };
  const ANIM_CHOICES = [['none', '关闭'], ['apple', '苹果线性'], ['spring', '物理回弹']];
  const ENUMS = {
    language: ['zh-CN', 'en'],
    animation: ['none', 'apple', 'spring'],
    closeAnimation: ['none', 'apple', 'spring'],
    pipAnimation: ['none', 'apple', 'spring'],
    unifiedAnim: ['none', 'apple', 'spring'],
    theme: ['auto', 'light', 'dark'],
    themeSource: ['smart', 'page', 'scheme', 'system'],
    peekVideo: ['block', 'snapshot', 'allow'],
    grouping: ['site', 'section', 'page'],
    pipSide: ['left', 'right'],
    pipStack: ['down', 'up'],
    spawnMode: ['default', 'cursor', 'cascade'],
    toolbarSide: ['auto', 'left', 'right', 'inside'],
    dblClick: ['center', 'maximize', 'none']
  };
  const LEGACY_SHORTCUT_DEFAULT = 'alt+shift+f=find,alt+shift+s=sync,alt+shift+r=restore,alt+shift+h=help';
  const THEME_ATTRS = ['class', 'style', 'data-theme', 'data-color-mode', 'data-color-scheme',
    'data-scheme', 'data-mode', 'data-bs-theme', 'data-darkreader-scheme'];

  /* ---- 最底层纯工具 --------------------------------------------------------------
     这几个必须放在 §2 之前：§2 的 readStore() 用到 isObj()，§1 末尾的 normalizeSettings()
     用到 clampNum()。它们都是 const 箭头函数，没有函数声明那种提升，放在 §3 里会在
     初始化阶段直接撞 TDZ（Cannot access 'clampNum' before initialization），整个脚本
     一行功能都跑不起来。                                                             */
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const clampNum = (n, min, max, fallback, isInt) => {
    let v = Number(n);
    if (!Number.isFinite(v)) v = fallback;
    v = clamp(v, min, max);
    return isInt ? Math.round(v) : v;
  };
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isStr = v => typeof v === 'string';
  const pct = n => (Math.round(n * 1000) / 10) + '%';

  /* ==================================================================================
   *  §2 环境适配与存储
   * ================================================================================== */
  const extCache = Object.create(null);
  let extReady = !HAS.extStore;
  const extReadyHooks = [];
  function onExtStoreReady() {
    extReady = true;
    for (const fn of extReadyHooks.splice(0)) { try { fn(); } catch (e) { /* 忽略 */ } }
  }
  function whenStoreReady(fn) {
    if (extReady) { try { fn(); } catch (e) { /* 忽略 */ } return; }
    extReadyHooks.push(fn);
  }
  // Only the keys this script actually consumes are loaded.  A full-area
  // get(null) snapshot used to copy every cached summary answer / history
  // blob into each frame's heap.  Summary-history shards are fetched in a
  // second step, addressed by the lightweight id index.
  const EXT_INIT_KEYS = [
    SETTINGS_KEY, LAYOUTS_KEY, HISTORY_KEY, SESSIONS_KEY, AI_CONFIG_KEY,
    TAB_MARK_KEY, SCHEMA_KEY, STORE + '_SUMMARY_HISTORY'
  ];
  const SUMMARY_HISTORY_INDEX_KEY = STORE + '_SUMMARY_HISTORY';
  const SUMMARY_HISTORY_SHARD_PREFIX = SUMMARY_HISTORY_INDEX_KEY + '_E_';
  if (HAS.extStore) {
    try {
      EXT.storage.local.get(EXT_INIT_KEYS, all => {
        try { void EXT.runtime.lastError; } catch (e) { /* 忽略 */ }
        const first = all && typeof all === 'object' ? all : {};
        for (const k of Object.keys(first)) extCache[k] = first[k];
        const index = first[SUMMARY_HISTORY_INDEX_KEY];
        const ids = Array.isArray(index) ? index.filter(id => typeof id === 'string' && id) : [];
        if (!ids.length) { onExtStoreReady(); return; }
        try {
          EXT.storage.local.get(ids.map(id => SUMMARY_HISTORY_SHARD_PREFIX + id), shards => {
            try { void EXT.runtime.lastError; } catch (e) { /* 忽略 */ }
            if (shards && typeof shards === 'object') {
              for (const k of Object.keys(shards)) extCache[k] = shards[k];
            }
            onExtStoreReady();
          });
        } catch (e) { onExtStoreReady(); }
      });
    } catch (e) { onExtStoreReady(); }
  }
  /** 读只认对象/数组：形态不对（或标量）一律当「读不到」 */
  function readStore(key, fallback) {
    try {
      const v = HAS.extStore ? extCache[key] : GM_getValue(key, fallback);
      if (isObj(v)) return v;
      if (Array.isArray(v) && Array.isArray(fallback)) return v;
      return fallback;
    } catch (e) { return fallback; }
  }
  let lastStoreWriteErrorAt = 0;
  /** A failed chrome.storage write (quota, IO, extension context lost) must not vanish silently. */
  function reportStoreWriteFailure(error) {
    const now = Date.now();
    if (now - lastStoreWriteErrorAt < 5000) return;
    lastStoreWriteErrorAt = now;
    try { console.warn('[LinkDrag] storage write failed:', error && (error.message || error) || error); } catch (e) { /* ignore */ }
    try {
      if (typeof toastStandalone === 'function') {
        toastStandalone('设置保存失败：' + String((error && error.message) || error || '未知错误').slice(0, 80));
      }
    } catch (e) { /* ignore */ }
  }
  /**
   * Persist a batch of keys into chrome.storage.local with one `set()` call.
   * MV3 returns a Promise from `set()`; calling it without handling that
   * Promise used to hide quota and IO failures (and trigger unhandled
   * rejection warnings).  Both the callback (runtime.lastError) and the
   * Promise rejection paths are observed here.
   */
  function persistLocalMap(payload) {
    try {
      if (!EXT || !EXT.storage || !EXT.storage.local) return false;
      let result = null;
      try {
        result = EXT.storage.local.set(payload, () => {
          try {
            const err = EXT.runtime && EXT.runtime.lastError;
            if (err) reportStoreWriteFailure(err);
          } catch (e) { /* ignore */ }
        });
      } catch (e) {
        // Some contexts reject the callback overload; fall back to the Promise form.
        result = EXT.storage.local.set(payload);
      }
      if (result && typeof result.catch === 'function') result.catch(reportStoreWriteFailure);
      return true;
    } catch (e) {
      reportStoreWriteFailure(e);
      return false;
    }
  }
  function persistLocal(key, value) {
    return persistLocalMap({ [key]: value });
  }
  /* ---- 写入节流合并 ------------------------------------------------------------
     settings / sessions / 总结历史这些键每次都是整对象写盘。拖透明度滑杆时 input
     事件一秒能触发上百次 updateSetting，每次都序列化整个 settings 再走一次
     storage IPC，纯属浪费。这里做成「首写立即、随后 250ms 内的写按 key 合并成
     一次 set()」：
       · 单次写入（绝大多数场景）仍然同步落盘，行为和以前一致；
       · 连续写只保留每个 key 的最新值，窗口结束时打包成一次 storage.local.set；
       · pagehide / 页面隐藏时立刻冲刷，避免节流窗口里的尾写丢失。
     extCache 始终在调用 writeStore 的当下同步更新，readStore 永远读到最新值。 */
  const STORE_WRITE_COALESCE_MS = 250;
  const pendingStoreWrites = Object.create(null);
  let pendingStoreCount = 0;
  let storeFlushTimer = 0;
  let storeLastFlushAt = -Infinity;
  function flushStoreWrites() {
    if (storeFlushTimer) { clearTimeout(storeFlushTimer); storeFlushTimer = 0; }
    const keys = Object.keys(pendingStoreWrites);
    pendingStoreCount = 0;
    if (!keys.length) return false;
    const payload = {};
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      payload[key] = pendingStoreWrites[key];
      delete pendingStoreWrites[key];
    }
    storeLastFlushAt = Date.now();
    return persistLocalMap(payload);
  }
  /** 扩展环境的统一写入入口：缓存同步更新，落盘走首写立即 + 250ms 尾写合并。 */
  function writeExtKey(key, value) {
    extCache[key] = value;
    const now = Date.now();
    if (!storeFlushTimer && !pendingStoreCount && now - storeLastFlushAt >= STORE_WRITE_COALESCE_MS) {
      storeLastFlushAt = now;
      return persistLocal(key, value);
    }
    if (!(key in pendingStoreWrites)) pendingStoreCount += 1;
    pendingStoreWrites[key] = value;
    if (!storeFlushTimer) {
      const wait = Math.max(16, storeLastFlushAt + STORE_WRITE_COALESCE_MS - now);
      storeFlushTimer = setTimeout(() => { storeFlushTimer = 0; flushStoreWrites(); }, wait);
    }
    return true;
  }
  function writeStore(key, value) {
    try {
      if (HAS.extStore) return writeExtKey(key, value);
      GM_setValue(key, value);
      return true;
    } catch (e) { return false; }
  }
  /** 原样读写：配置架构版本号这类标量走这两个 */
  function readRaw(key, fallback) {
    try {
      if (HAS.extStore) return (key in extCache) ? extCache[key] : fallback;
      return GM_getValue(key, fallback);
    } catch (e) { return fallback; }
  }
  function writeRaw(key, value) {
    try {
      if (HAS.extStore) return writeExtKey(key, value);
      GM_setValue(key, value);
      return true;
    } catch (e) { return false; }
  }
  try {
    if (HAS.extStore && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const flushOnHide = () => { try { flushStoreWrites(); } catch (e) { /* ignore */ } };
      window.addEventListener('pagehide', flushOnHide, true);
      if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') flushOnHide();
        }, true);
      }
    }
  } catch (e) { /* ignore */ }
  /** v12 / v13 → 现有存储键的一次性搬运 */
  function migrateLegacy() {
    if (HAS.extStore) return;   // extension uses chrome.storage, not GM_* legacy keys
    let done = true;
    try { done = GM_getValue(STORE + '_MIGRATED', false) === true; } catch (e) { done = true; }
    if (done) return;
    try {
      const cur = {
        settings: readStore(SETTINGS_KEY, {}),
        layouts: readStore(LAYOUTS_KEY, {}),
        history: readStore(HISTORY_KEY, [])
      };
      const pick = suf => {
        for (const base of ['FOX_QQQORANGE_PREVIEW_130', 'FOX_QQQORANGE_PREVIEW_121']) {
          const a = readStore(base + suf, {});
          if (a && Object.keys(a).length) return a;
        }
        return {};
      };
      if (!Object.keys(cur.settings).length) {
        const old = pick('_SETTINGS');
        if (Object.keys(old).length) writeStore(SETTINGS_KEY, old);
      }
      if (!Object.keys(cur.layouts).length) {
        const old = pick('_LAYOUTS');
        if (Object.keys(old).length) writeStore(LAYOUTS_KEY, old);
      }
      if (!cur.history.length) {
        const old = pick('_HISTORY');
        if (Array.isArray(old) && old.length) writeStore(HISTORY_KEY, old);
      }
      writeStore(STORE + '_MIGRATED', true);
    } catch (e) { /* 忽略迁移失败 */ }
  }

  let settings = Object.assign({}, DEFAULTS, readStore(SETTINGS_KEY, {}));
  let layouts = readStore(LAYOUTS_KEY, {});
  let history = (() => { const h = readStore(HISTORY_KEY, []); return Array.isArray(h) ? h : []; })();
  let sessions = readStore(SESSIONS_KEY, {});
  let aiConfig = Object.assign({}, DEFAULT_AI_CONFIG, readStore(AI_CONFIG_KEY, {}));
  if (aiConfig.mediaEndpoint && /chat\/completions/i.test(aiConfig.mediaEndpoint)) { aiConfig.mediaEndpoint = 'https://api.siliconflow.cn/v1/audio/transcriptions'; if (!aiConfig.mediaModel || /Qwen3-Omni/i.test(String(aiConfig.mediaModel || ''))) aiConfig.mediaModel = 'FunAudioLLM/SenseVoiceSmall'; }
  let dirtySettings = false;

  /** 字段级规范化：类型不对回默认、数值夹进量程、枚举不在表里回默认、未知字段删除 */
  function normalizeSettings() {
    const before = JSON.stringify(settings);
    for (const key of Object.keys(DEFAULTS)) {
      const def = DEFAULTS[key];
      const val = settings[key];
      if (typeof def === 'boolean') { if (typeof val !== 'boolean') settings[key] = def; continue; }
      if (typeof def === 'string') { if (typeof val !== 'string') settings[key] = def; continue; }
      if (typeof def === 'number') {
        const range = RANGES[key];
        settings[key] = range
          ? clampNum(val, range[0], range[1], def, range[2] === 1)
          : (Number.isFinite(Number(val)) ? Number(val) : def);
      }
    }
    for (const key of Object.keys(ENUMS)) if (ENUMS[key].indexOf(settings[key]) < 0) settings[key] = DEFAULTS[key];
    for (const key of Object.keys(settings)) if (!(key in DEFAULTS)) delete settings[key];
    if (JSON.stringify(settings) !== before) dirtySettings = true;
  }
  if (settings.shortcutsMap === LEGACY_SHORTCUT_DEFAULT) settings.shortcutsMap = DEFAULTS.shortcutsMap;
  normalizeSettings();
  try {
    if (window.LinkDragI18N) window.LinkDragI18N.setLanguage(settings.language, false);
  } catch (e) { /* ignore */ }

  /** 架构迁移：处理「同一个字段换了含义」的情况 —— 旧仓里的旧值仍是合法值，靠 DEFAULTS 补不上 */
  function migrateSchema() {
    // 扩展环境下 chrome.storage 是异步就绪的，此时判断「有没有存过配置」必然错，推迟到 reloadFromStore()
    if (!extReady) return;
    const cur = Number(readRaw(SCHEMA_KEY, 0)) || 0;
    if (cur >= SCHEMA_VERSION) return;
    const stored = readStore(SETTINGS_KEY, {});
    if (Object.keys(stored).length) {
      // 任何一处真的改动都要落盘，否则迁移结果只活在本次加载里（下次 SCHEMA 已更新，不会再迁）
      if (stored.sessionAuto === true) { settings.sessionAuto = false; dirtySettings = true; }
      if (stored.dragHold === 260) { settings.dragHold = DEFAULTS.dragHold; dirtySettings = true; }
      if (stored.duration === 400) { settings.duration = DEFAULTS.duration; dirtySettings = true; }
      // v18：删掉两个染色开关。老存档里它们若是 true，必须显式压掉 —— 光靠 DEFAULTS
      // 补不上（旧值本身是合法值），留着就会继续把界面染蓝。
      // （键本身由紧随其后的 normalizeSettings() 按「不在 DEFAULTS 里就删」清掉。）
      if (stored.pageAccent === true || stored.followPageHue === true) {
        settings.pageAccent = false;
        settings.followPageHue = false;
        dirtySettings = true;
      }
    }
    writeRaw(SCHEMA_KEY, SCHEMA_VERSION);
    if (dirtySettings) { writeStore(SETTINGS_KEY, settings); dirtySettings = false; }
  }
  migrateLegacy();
  migrateSchema();
  normalizeSettings();
  if (dirtySettings) { writeStore(SETTINGS_KEY, settings); dirtySettings = false; }

  /* ==================================================================================
   *  §3 通用工具
   * ================================================================================== */
  // clamp / clampNum / isObj / isStr / pct 定义在 §1 末尾（§2 与本段都需要，必须前置）

  /**
   * 事件目标是否落在我们自己的 UI 里。
   * UI 全挂在影子宿主下，事件跨影子边界会被重定向到宿主元素本身，所以判 identity / contains
   * 就够 —— 比每次拼一条 composedPath() 数组便宜得多，而 mouseover 是整站最高频的事件之一。
   */
  function targetInHost(event, hostEl) {
    const t = event && event.target;
    if (!hostEl || !t) return false;
    if (t === hostEl) return true;
    return t.nodeType === 1 && hostEl.contains(t);
  }

  function addToHistory(url, title) {
    history = history.filter(h => h && h.url !== url);
    history.unshift({ url, title: title || url, time: Date.now() });
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
    writeStore(HISTORY_KEY, history);
  }
  function isBlacklisted(url) {
    const list = settings.blacklist;
    if (!list) return false;
    try {
      const host = new window.URL(url).hostname;
      return list.split(',').some(b => { const t = b.trim(); return t && host.indexOf(t) >= 0; });
    } catch (e) { return false; }
  }
  function httpUrl(value, base) {
    if (!isStr(value) || !value.trim()) return '';
    try {
      const url = new window.URL(value, base || location.href);
      return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch (e) { return ''; }
  }
  function pageTitle(doc) {
    if (!doc) return '';
    // 取属性 / 取文本都要先判空再读：这里不用可选链，是为了让脚本整体停在 ES2017
    // 语法内（油猴编辑器的语法检查按 esversion 6 报，出现 ?. 会整行标感叹号）。
    const pick = sel => {
      const node = doc.querySelector(sel);
      return node ? (node.content || node.textContent || '') : '';
    };
    const raw = doc.title
      || pick('meta[property="og:title"]')
      || pick('meta[name="twitter:title"]')
      || pick('h1')
      || '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 500);
  }
  function viewport() { return { w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight) }; }
  function prefersDark() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); }
    catch (e) { return false; }
  }
  /** 标题栏图标候选：先取站点自己的 favicon，再走两个图标服务兜底 */
  function faviconCandidates(url) {
    let origin = '', host = '';
    try {
      const u = new window.URL(url);
      if (!/^https?:$/.test(u.protocol)) return [];
      origin = u.origin;
      host = u.hostname;
    } catch (e) { return []; }
    if (!host) return [];
    return [
      origin + '/favicon.ico',
      'https://icons.duckduckgo.com/ip3/' + host + '.ico',
      'https://favicon.im/' + host + '?larger=true'
    ];
  }
  /** 中文/字母数字都算「词字符」，用于全词匹配 */
  function isWordChar(ch) { return !!ch && /[\w\u4e00-\u9fff]/.test(ch); }
  function wordBounded(text, idx, len) {
    const before = idx > 0 ? text.charAt(idx - 1) : '';
    const after = idx + len < text.length ? text.charAt(idx + len) : '';
    return !isWordChar(before) && !isWordChar(after);
  }
  function findUrlInText(text) {
    if (!text) return '';
    const m = text.match(/https?:\/\/[^\s"'<>]+/i);
    if (m) return httpUrl(m[0].replace(/[),.，。；;]+$/, ''));
    const m2 = text.match(/\b((?:[\w-]+\.)+[a-z]{2,})(\/[^\s"'<>]*)?/i);
    if (m2) return httpUrl('https://' + m2[0]);
    return '';
  }
  function parseShortcuts(text) {
    const map = Object.create(null);
    String(text || '').split(',').forEach(item => {
      const i = item.indexOf('=');
      if (i < 0) return;
      const key = item.slice(0, i).trim().toLowerCase().replace(/\s+/g, '');
      const action = item.slice(i + 1).trim().toLowerCase();
      if (key && action) map[key] = action;
    });
    return map;
  }
  function keyCombo(event) {
    const parts = [];
    if (event.ctrlKey) parts.push('ctrl');
    if (event.altKey) parts.push('alt');
    if (event.shiftKey) parts.push('shift');
    if (event.metaKey) parts.push('meta');
    let key = String(event.key || '').toLowerCase();
    if (!key || key === 'control' || key === 'alt' || key === 'shift' || key === 'meta') return '';
    // macOS Option+Shift can turn letters into symbols (e.g. Ï).  Physical
    // code keeps the documented Alt+Shift+F style shortcuts working.
    const letter = /^Key([A-Z])$/.exec(String(event.code || ''));
    if (letter) key = letter[1].toLowerCase();
    const digit = /^(?:Digit|Numpad)(\d)$/.exec(String(event.code || ''));
    if (digit) key = digit[1];
    if (key === ' ') key = 'space';
    if (key === 'escape') key = 'esc';
    parts.push(key);
    return parts.join('+');
  }
  function isEditingInPage() {
    // A field inside our own closed shadow root is invisible to
    // document.activeElement (it reports the host), so consult the tracked node.
    if (shadowEditingEl && shadowEditingEl.isConnected) {
      try { if (shadowEditingEl.matches(':focus')) return true; } catch (e) { /* ignore */ }
    }
    const ae = document.activeElement;
    if (!ae || ae === document.body) return false;
    if (ae.isContentEditable) return true;
    if (ae.localName === 'input' || ae.localName === 'textarea' || ae.localName === 'select') return true;
    // With a closed shadow root document.activeElement is the host element;
    // the real focused field is the first item of composedPath().
    return false;
  }
  function isEditingEvent(event) {
    if (isEditingInPage()) return true;
    let path = [];
    try { path = event && event.composedPath ? event.composedPath() : []; } catch (e) { path = []; }
    const node = (path && path[0]) || (event && event.target);
    if (!node || node.nodeType !== 1) return false;
    if (node.isContentEditable) return true;
    const tag = String(node.localName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  /** 按钮行的统一构建（面板底部、说明、会话管理都在用） */
  function buttonRow(html, marginTop) {
    const row = el('div', 'pa-buttons');
    if (marginTop) row.style.marginTop = marginTop;
    row.innerHTML = html;
    return row;
  }
  const styleCache = new WeakMap();
  /**
   * CSP 安全地注入样式：构造式样式表优先，失败回退 <style>。
   *
   * ⚠️ v20.0.0 修掉一个致命缺陷（真实引擎里实测复现）：旧版按「根」只记一条缓存
   * （`{ key, sheet }`），第二次以不同 key 注入同一根时执行
   * `list.filter(s => s !== prev.sheet)` —— 把**上一条别的 key 的样式表**从
   * adoptedStyleSheets 里剔了出去。宿主页面上 shell 根会先后注入两份：窗口 CSS（'shell'）
   * 与浮出按钮 CSS（'launcher'），于是浮出按钮一挂上，整份窗口样式表就被踢掉：
   * `.window` 退化成未加样式的块（position:static、宽 730px），标题栏里的 SVG 按默认
   * 尺寸撑成 730×730 —— 用户看到的「拖拽后不出现窗口、全是超大符号」就是这个。
   * 现在改成「一个根一张 key→样式 的映射表，只替换自己那个 key 的旧条目」，
   * 并在赋值后**校验是否真的落地**（某些环境里赋值会被静默忽略），没落地就走 <style>。
   */
  function adoptContentStylesheet(root) {
    if (!root) return;
    try {
      if (root.querySelector('link[data-ldp-shell-css]')) return;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = EXT.runtime.getURL('content.css');
      link.dataset.ldpShellCss = '1';
      root.appendChild(link);
    } catch (e) {
      try { adoptStyles(root, CSS, 'shell'); } catch (e2) { /* ignore */ }
    }
  }

  function adoptStyles(root, cssText, key) {
    let map = styleCache.get(root);
    if (!map) { map = Object.create(null); styleCache.set(root, map); }
    const prev = map[key];
    if (prev && prev.css === cssText) return;          // 同一份文本，一个 DOM 都不碰
    let sheet = null;
    try {
      sheet = new window.CSSStyleSheet();
      sheet.replaceSync(cssText);
    } catch (e) { sheet = null; }
    if (sheet) {
      try {
        let list = root.adoptedStyleSheets ? [...root.adoptedStyleSheets] : [];
        // 只摘掉「同一个 key 的上一条」，别的 key 的样式表一律留着
        if (prev && prev.sheet) list = list.filter(s => s !== prev.sheet);
        list.push(sheet);
        root.adoptedStyleSheets = list;
        if (root.adoptedStyleSheets && Array.prototype.indexOf.call(root.adoptedStyleSheets, sheet) >= 0) {
          // 旧的 <style> 回退节点（如果之前用过）清掉，避免同一份 CSS 生效两遍
          if (prev && prev.el && prev.el.parentNode) prev.el.parentNode.removeChild(prev.el);
          map[key] = { sheet, css: cssText };
          return;
        }
      } catch (e) { /* 回退到 <style> */ }
    }
    let node = prev && prev.el;
    if (!node || !node.isConnected) {
      node = document.createElement('style');
      node.setAttribute('data-ldp-style', key);
      (root === document ? document.head || document.documentElement : root).appendChild(node);
    }
    if (node.textContent !== cssText) node.textContent = cssText;
    map[key] = { el: node, css: cssText };
  }

  /* ==================================================================================
   *  §4 颜色与主题引擎
   *  ──────────────────────────────────────────────────────────────────────────────────
   *  明暗判定走「多信号加权投票」：color-scheme 声明、html/body 的 dark/light 标记、
   *  真实背景色（透明回溯 + 面积加权）、正文文字色、系统偏好，谁证据多听谁的。
   *  配色生成锚定「页面实际底色」而不是固定档位 —— 深色页就是深色窗，且色相 / 饱和度 /
   *  明度都贴近页面。
   * ================================================================================== */
  const PAGE_COLOR_SELECTORS = [
    'main', 'article', '[role="main"]', '#app', '#root', '#content', '#main',
    '.container', '.wrapper', '.main', '.app', '.layout', '[class*="layout"]', '[class*="page-"]'
  ];
  // 自动取色只判断「页面 UI」的明暗；视频/音频/画布只是内容，不是 UI。
  // 先看页头、导航、侧栏等真正的界面区域，再回退到 body/html。
  const UI_COLOR_SELECTORS = [
    'header', 'nav', '[role="banner"]', '[role="navigation"]', 'aside',
    '[class*="header"]', '[class*="topbar"]', '[class*="toolbar"]', '[class*="sidebar"]'
  ];
  const KIND_DARK_RE = /(^|[-_\s])(dark|night|dim|darkmode|dark-mode|dark-theme|theme-dark|night-mode|nightmode)([-_\s]|$)/i;
  const KIND_LIGHT_RE = /(^|[-_\s])(light|day|daymode|day-mode|light-theme|theme-light)([-_\s]|$)/i;
  /* v19.2：这里原先还有一个 ACCENT_SELECTORS（强调色候选按钮选择器）。v18 删掉
     collectAccent() 之后它就没人引用了，JSHint 会报「已定义未使用」，一并删除。 */
  const NAMED_COLORS = {
    white: [255, 255, 255, 1], black: [0, 0, 0, 1], transparent: [0, 0, 0, 0],
    red: [255, 0, 0, 1], lime: [0, 255, 0, 1], green: [0, 128, 0, 1], blue: [0, 0, 255, 1],
    gray: [128, 128, 128, 1], grey: [128, 128, 128, 1], silver: [192, 192, 192, 1], gainsboro: [220, 220, 220, 1],
    whitesmoke: [245, 245, 245, 1], snow: [255, 250, 250, 1], ivory: [255, 255, 240, 1],
    aliceblue: [240, 248, 255, 1], navy: [0, 0, 128, 1], teal: [0, 128, 128, 1],
    purple: [128, 0, 128, 1], olive: [128, 128, 0, 1], orange: [255, 165, 0, 1],
    yellow: [255, 255, 0, 1], gold: [255, 215, 0, 1], dimgray: [105, 105, 105, 1],
    dimgrey: [105, 105, 105, 1], darkslategray: [47, 79, 79, 1], midnightblue: [25, 25, 112, 1]
  };

  function getLuminance(r, g, b) { return (0.299 * r + 0.587 * g + 0.114 * b) / 255; }
  /** 只认 rgb()/rgba()/#hex 的轻量解析（读计算样式用，不需要完整 CSS 颜色语法） */
  function parseColorStr(str) {
    if (!str) return null;
    str = String(str).trim();
    const m = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (m) return { r: +m[1], g: +m[2], b: +m[3] };
    if (str.startsWith('#')) {
      let hex = str.slice(1);
      if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      if (hex.length === 6) return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
    }
    return null;
  }
  function parseColor(value) {
    if (value == null) return null;
    const s = String(value).trim().toLowerCase();
    if (!s) return null;
    if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
      const n = NAMED_COLORS[s];
      return { r: n[0], g: n[1], b: n[2], a: n[3] };
    }
    if (s.charAt(0) === '#') {
      let hex = s.slice(1);
      if (hex.length === 3 || hex.length === 4) hex = hex.split('').map(ch => ch + ch).join('');
      if (hex.length !== 6 && hex.length !== 8) return null;
      const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
      return { r, g, b, a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1 };
    }
    const alphaOf = (arr) => {
      if (arr.length < 4) return 1;
      const raw = parseFloat(arr[3]);
      if (!Number.isFinite(raw)) return 1;
      return clamp(/[-+]?[\d.]+%$/.test(arr[3]) ? raw / 100 : raw, 0, 1);
    };
    let m = s.match(/^rgba?\(([^)]*)\)$/);
    if (m) {
      const parts = m[1].split(/[,\s/]+/).filter(Boolean);
      if (parts.length < 3) return null;
      const to255 = t => {
        const v = parseFloat(t);
        if (!Number.isFinite(v)) return NaN;
        return /%$/.test(t) ? Math.round(v * 255 / 100) : Math.round(v);
      };
      const r = to255(parts[0]), g = to255(parts[1]), b = to255(parts[2]);
      if (![r, g, b].every(v => Number.isFinite(v) && v >= 0)) return null;
      return { r: clamp(r, 0, 255), g: clamp(g, 0, 255), b: clamp(b, 0, 255), a: alphaOf(parts) };
    }
    m = s.match(/^hsla?\(([^)]*)\)$/);
    if (m) {
      const parts = m[1].split(/[,\s/]+/).filter(Boolean);
      if (parts.length < 3) return null;
      const rgb = hslToRgb(parseFloat(parts[0]) || 0, (parseFloat(parts[1]) || 0) / 100, (parseFloat(parts[2]) || 0) / 100);
      return { r: rgb.r, g: rgb.g, b: rgb.b, a: alphaOf(parts) };
    }
    return null;
  }
  function hslToRgb(h, s, l) {
    h = (((h % 360) + 360) % 360) / 360;
    s = clamp(s, 0, 1); l = clamp(l, 0, 1);
    if (s === 0) { const v = Math.round(l * 255); return { r: v, g: v, b: v }; }
    const hue2rgb = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return {
      r: Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
      g: Math.round(hue2rgb(p, q, h) * 255),
      b: Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
    };
  }
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
    return { h: h * 360, s, l };
  }
  const cssRgb = c => `rgb(${c.r},${c.g},${c.b})`;
  const makeCss = (h, s, l) => cssRgb(hslToRgb(h, s, l));

  /* ---- 采样 ------------------------------------------------------------------------ */
  let themeSampleCache = { at: 0, data: null };
  let themeSampleDirty = true;
  function invalidateThemeSample() { themeSampleDirty = true; }

  function readBackground(node, name) {
    if (!node) return null;
    try {
      const c = parseColor(getComputedStyle(node).backgroundColor);
      if (!c) return null;
      return { color: c, lum: getLuminance(c.r, c.g, c.b), alpha: c.a === undefined ? 1 : c.a, name };
    } catch (e) { return null; }
  }
  function isMediaSurface(node) {
    if (!node || node === document.documentElement || node === document.body) return false;
    try {
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'video' || tag === 'audio' || tag === 'canvas' || tag === 'img' || tag === 'picture') return true;
      const media = node.querySelector && node.querySelector('video,audio,canvas');
      if (!media) return false;
      const nodeRect = node.getBoundingClientRect();
      const mediaRect = media.getBoundingClientRect();
      const area = Math.max(0, nodeRect.width * nodeRect.height);
      const mediaArea = Math.max(0, mediaRect.width * mediaRect.height);
      // A player stage whose visible area is mostly media is content, not UI.
      // Keep a page shell with a real header/nav even if it contains a video.
      return area > 0 && mediaArea / area > 0.55
        && !node.querySelector('header,nav,[role="banner"],[role="navigation"]');
    } catch (e) { return false; }
  }
  /** color-scheme 声明：现代站点表达「我支持暗色」的标准方式 */
  function schemeTokens() {
    let tokens = '';
    try {
      const cs = getComputedStyle(document.documentElement).colorScheme;
      if (cs) tokens += ' ' + String(cs).toLowerCase();
    } catch (e) { /* 忽略 */ }
    try {
      document.querySelectorAll('meta[name="color-scheme"]').forEach(meta => {
        tokens += ' ' + String(meta.getAttribute('content') || '').toLowerCase();
      });
    } catch (e) { /* 忽略 */ }
    return tokens;
  }
  function classHints(node) {
    if (!node) return null;
    try {
      const cls = String(node.getAttribute('class') || '');
      if (KIND_DARK_RE.test(cls)) return true;
      if (KIND_LIGHT_RE.test(cls)) return false;
      const hint = THEME_ATTRS.slice(2)
        .map(a => node.getAttribute(a)).filter(Boolean).join(' ');
      if (hint) {
        if (/dark|night|dim/i.test(hint)) return true;
        if (/light|day/i.test(hint)) return false;
      }
    } catch (e) { /* 忽略 */ }
    return null;
  }
  /* v18 删除了 collectAccent()：它会把页面 <a> 的默认蓝色 (#0000EE) 或 meta theme-color
     （站点主色，多半是蓝的）直接拿来当界面强调色，实测能让 --accent 变成 rgb(19,19,195)。
     界面强调色由 generatePalette() 直接给出（v20.1 起会跟着页面底色沾一点色调，
     但始终是 luminance 合适的中性偏灰），不再从页面采集。 */
  function collectThemeSignals() {
    const out = { dark: false, base: null, reasons: [], score: 0 };
    const want = ENUMS.themeSource.indexOf(settings.themeSource) >= 0 ? settings.themeSource : 'smart';
    const useScheme = want === 'smart' || want === 'scheme';
    const usePage = want === 'smart' || want === 'page';
    const useSystem = want === 'smart' || want === 'system';
    const sysDark = prefersDark();
    let score = 0, weight = 0;
    const vote = (isDark, w, reason) => {
      if (!(w > 0)) return;
      score += isDark ? w : -w;
      weight += w;
      if (reason) out.reasons.push(reason);
    };

    if (useScheme) {
      const tokens = schemeTokens();
      const hasDark = /\bdark\b/.test(tokens);
      const hasLight = /\blight\b/.test(tokens);
      if (hasDark && hasLight) vote(sysDark, 2.2, 'color-scheme: light dark → 跟随系统');
      else if (hasDark) vote(true, 3.4, 'color-scheme: dark');
      else if (hasLight) vote(false, 1.8, 'color-scheme: light');
    }

    if (usePage) {
      for (const node of [document.documentElement, document.body]) {
        const hint = classHints(node);
        if (hint === null) continue;
        vote(hint, hint ? 2.4 : 1.8, hint ? 'html/body 标记了暗色' : 'html/body 标记了亮色');
      }
      // 系统偏好只当平票时的微弱倾向，别把页面自己的明确声明顶掉
      vote(sysDark, 0.6, sysDark ? '系统偏好暗色' : '系统偏好亮色');
    } else if (useSystem) {
      vote(sysDark, 1, sysDark ? '系统偏好暗色' : '系统偏好亮色');
    }

    if (usePage) {
      const cands = [];
      const consider = (node, name, w, ui) => {
        if (!node || isMediaSurface(node)) return false;
        const info = readBackground(node, name);
        if (!info) return false;
        let big = true;
        try {
          const rect = node.getBoundingClientRect();
          const v = viewport();
          big = rect.width * rect.height > v.w * v.h * 0.35;
        } catch (e) { /* 忽略 */ }
        if (!big && w < 2) return false;
        // A visible UI header/nav is stronger evidence than a full-screen
        // media stage, even if it is physically shorter than 35% of viewport.
        cands.push({ info, w: big ? w : w * (ui ? 0.85 : 0.45), big, ui: !!ui });
        return true;
      };
      // UI chrome has priority over a full-screen video stage.  A dark player
      // on a light page must not make the extension choose dark.
      let uiExtra = 0;
      for (const sel of UI_COLOR_SELECTORS) {
        if (uiExtra >= 4) break;
        let node = null;
        try { node = document.querySelector(sel); } catch (e) { node = null; }
        if (!node || node === document.body || node === document.documentElement) continue;
        if (consider(node, 'UI ' + sel, 3.4, true)) uiExtra++;
      }
      consider(document.body, 'body', 2.6);
      consider(document.documentElement, 'html', 2.2);
      let extra = 0;
      for (const sel of PAGE_COLOR_SELECTORS) {
        if (extra >= 3) break;
        let node = null;
        try { node = document.querySelector(sel); } catch (e) { node = null; }
        if (!node || node === document.body || node === document.documentElement) continue;
        if (consider(node, sel, 1)) extra++;
      }
      for (const c of cands) {
        if (c.info.alpha < 0.9) continue;                        // 蒙层/卡片不能代表整页底色
        // 实际观测到的底色是所有信号里最直接的一条，权重压过声明类信号
        const w = c.w * (0.5 + Math.abs(c.info.lum - 0.5) * 2.2);
        vote(c.info.lum < 0.5, w, `${c.info.name} 底色 ${cssRgb(c.info.color)}`);
      }
      const solid = cands.find(c => c.ui && c.info.alpha >= 0.9)
        || cands.find(c => c.big && c.info.alpha >= 0.9)
        || cands.find(c => c.info.alpha >= 0.9);
      if (solid) out.base = solid.info.color;
      /* v18：这里原本还有一路「meta theme-color 兜底」。删掉了 ——
         它是站点主色（工具栏 / 状态栏的颜色），不是页面底色。多数站点的主色是蓝的，
         拿它当整页底色就是「界面不知道为什么整体偏蓝」的直接来源；而且它在
         document-start 阶段是唯一能拿到的东西，于是这份蓝样本一路被缓存沿用下去。
         现在取不到真正的底色就留 null，调色板会退回中性灰 —— 这才是想要的结果。 */
      // 文字色：浅字配暗底、深字配亮底（弱信号，但能兜住「底色全是蒙层」）
      if (document.body && !out.base) {
        try {
          const tc = parseColor(getComputedStyle(document.body).color);
          if (tc) {
            const tLum = getLuminance(tc.r, tc.g, tc.b);
            if (tLum < 0.4) vote(false, 1.1, '正文文字偏深');
            else if (tLum > 0.62) vote(true, 1.1, '正文文字偏浅');
          }
        } catch (e) { /* 忽略 */ }
      }
    }

    out.score = weight ? Math.round(score / weight * 100) / 100 : 0;
    out.dark = weight ? (score > 0 ? true : score < 0 ? false : sysDark) : sysDark;
    return out;
  }
  function sampleTheme(force) {
    const now = Date.now();
    if (!force && !themeSampleDirty && themeSampleCache.data && now - themeSampleCache.at < THEME_SAMPLE_TTL) {
      return themeSampleCache.data;
    }
    let data;
    try { data = collectThemeSignals(); }
    catch (e) { data = { dark: prefersDark(), base: null, reasons: ['采集失败，回退系统偏好'], score: 0 }; }
    themeSampleCache = { at: now, data };
    themeSampleDirty = false;
    return data;
  }
  function getEffectiveDark() {
    if (settings.theme === 'light') return false;
    if (settings.theme === 'dark') return true;
    return sampleTheme().dark;
  }
  /** 诊断行：把色调跟随的实际取值说清楚，方便用户判断「取色对不对」 */
  function tintReport(base) {
    return '不跟随页面色相（自动取色只决定日间/夜间）';
  }
  function themeReport() {
    const st = sampleTheme(true);
    return {
      dark: st.dark,
      label: st.dark ? '暗色' : '亮色',
      reasons: st.reasons.slice(0, 4).join('；') || '没有明确信号，按系统偏好处理',
      base: st.base ? cssRgb(st.base) : '—',
      tint: tintReport(st.base),
      mode: settings.theme === 'auto' ? '自动取色' : (settings.theme === 'dark' ? '强制夜间' : '强制日间')
    };
  }
  /**
   * 调色板 —— 明度来自页面，色相/饱和度固定为品牌蓝灰。
   *
   * v18 曾因为采集源取错（<a> 默认蓝 #0000EE、meta theme-color 站点主色）把整窗
   * 染蓝；v20.1 短暂用 pageTint 跟随网页底色后又收回。现在色相/饱和度是固定值
   * （夜间 220° / 0.08，日间 218° / 0.16），自动取色只决定日间或夜间；
   * TINT_MAX_S 仅为历史常量保留（旧存档迁移时被引用），不参与当前调色。
   *
   * 明度映射：中间调的页面（#4d4d4d、#cccccc 之类）不应被硬拽到区间边缘，
   * 所以暗色 / 亮色的明度区间都留得较宽，保证窗口与页面底色错位不明显。
   */
  const TINT_MAX_S = 0.12;
  function generatePalette(baseColor, isDark) {
    // Auto color only decides light/dark.  The light palette is deliberately
    // blue-grey rather than neutral grey: brighter cards, crisp soft borders.
    const hue = isDark ? 220 : 218;
    const sat = isDark ? 0.08 : 0.16;
    const g = l => makeCss(hue, sat, l);
    const gt = l => makeCss(hue, sat * 0.35, l);
    if (isDark) {
      return {
        bg: g(0.13),
        surface: g(0.175),
        head: g(0.16),
        hover: g(0.22),
        selected: g(0.25),
        border: g(0.31),
        text: gt(0.93),
        muted: gt(0.64),
        accent: gt(0.84),
        overlay: 'rgba(2,2,4,.58)',
        scrim: 'rgba(2,2,4,.44)',
        shadow: '0 12px 34px -12px rgba(0,0,0,.55),0 34px 80px -32px rgba(0,0,0,.66),0 2px 10px -4px rgba(0,0,0,.50)',
        toast: gt(0.93),
        'toast-text': gt(0.10)
      };
    }
    return {
      bg: g(0.975),
      surface: g(0.995),
      head: g(0.99),
      hover: g(0.94),
      selected: g(0.91),
      border: g(0.855),
      text: gt(0.19),
      muted: gt(0.47),
      accent: gt(0.47),
      overlay: 'rgba(15,23,42,.18)',
      scrim: 'rgba(15,23,42,.16)',
      shadow: '0 18px 50px -20px rgba(31,56,98,.24),0 42px 90px -38px rgba(31,56,98,.22),0 2px 8px -3px rgba(31,56,98,.10)',
      toast: gt(0.20),
      'toast-text': gt(0.97)
    };
  }
  const PALETTE_VARS = ['bg', 'surface', 'head', 'text', 'muted', 'border', 'hover', 'accent', 'selected', 'overlay', 'scrim', 'shadow', 'toast', 'toast-text'];

  /* ==================================================================================
   *  §5 材质 —— 全脚本唯一的材质配方
   *  ──────────────────────────────────────────────────────────────────────────────────
   *  t ∈ [0,1]：0 = 干净的实心面（macOS「降低透明度」观感），1 = 最厚磨砂。
   *  所有量随 t 连续插值，没有任何突变点。
   *
   *  v19 相比 v18 的改动（按用户要求撤掉液态玻璃，回归极简）：
   *    · 边缘透镜（box-shadow 负扩散柔光）、四向棱线、环形描边、指针跟随高光、
   *      真实边缘折射全部删除 —— 返回值只剩 fill / filter / off 三样；
   *    · 描边与投影不再由本配方给出：边框统一用调色板的 --border（取色引擎按明暗与
   *      页面色调给出），投影统一用调色板的 --shadow，一处定义全 UI 共用；
   *    · 轻磨砂原样保留：blur + 极轻 brightness，无 saturate（v18 已去掉，
   *      它是乘性滤镜，会放大被预览页面自己的颜色，任何闸门都拦不住）。
   *
   *  返回的所有值都是 CSS 片段，由 renderTheme() 一次性写到宿主上，窗口外框与
   *  所有内部层引用同一组令牌 —— 滑块一动整窗一起变。
   * ================================================================================== */
  function glassRecipe(t, isDark, alpha) {
    const k = clamp(t, 0, 1);
    const solid = 1, glassy = isDark ? 0.42 : 0.26;
    const fillA = clamp((solid + (glassy - solid) * k) * alpha, 0, 1);
    const blur = (k * GLASS_MAX).toFixed(1);
    const bri = (1 + (isDark ? -0.02 : 0.03) * k).toFixed(3);
    const filter = k <= 0 ? 'none' : `blur(${blur}px) brightness(${bri})`;
    return {
      fill: pct(fillA),
      filter,
      off: k <= 0
    };
  }

  /* ==================================================================================
   *  §6 样式与模板
   * ================================================================================== */
  const ICONS = {
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    pin: '<path d="M8 3h8l-1.5 6 3.5 4v2H6v-2l3.5-4L8 3ZM12 15v7"/>',
    external: '<path d="M14 3h7v7M21 3l-11 11M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/>',
    link: '<path d="M10 13l4-4M8 16l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m4 2 1-1a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0" transform="translate(1 1) scale(.9)"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    reset: '<path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/>',
    refresh: '<path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M16 21h3a2 2 0 0 0 2-2v-3M8 21H5a2 2 0 0 1-2-2v-3"/>',
    moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    sun: '<circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>',
    settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
    grip: '<path d="M8 6h.01M16 6h.01M8 12h.01M16 12h.01M8 18h.01M16 18h.01"/>',
    pip: '<path d="M22 14h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-4a2 2 0 0 0-2-2z M15 11V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h7"/>',
    read: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
    grid: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>',
    history: '<path d="M3 3v5h5M3.05 13A9 9 0 1 0 6 5.3L3 8"/><path d="M12 7v5l4 2"/>',
    dark: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    layout: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 10h18M10 10v11"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
    sync: '<path d="M21 2v6h-6M3 22v-6h6"/><path d="M21 8A9 9 0 0 0 6 5.7L3 8M3 16a9 9 0 0 0 15 2.3L21 16"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4"/><path d="M12 17h.01"/>',
    // v20.2：悬停小窗「停止播放 / 恢复」按钮用（action 图标 —— 图标即将要执行的动作）
    mute: '<path d="M11 5 6.6 9H3v6h3.6L11 19V5Z"/><path d="M15.6 9.6a3.5 3.5 0 0 1 0 4.8"/><path d="m4 4 16 16"/>',
    play: '<path d="M8 5.4v13.2L19 12 8 5.4Z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    volume: '<path d="M11 5 6.6 9H3v6h3.6L11 19V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 6a9 9 0 0 1 0 12"/>',
    download: '<path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16"/>',
    spark: '<path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z"/><path d="M19 16v4M17 18h4"/>'
  };
  function icon(name) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
  }
  /**
   * The extension's own artwork, embedded as the exact PNG the toolbar uses.
   *
   * In-page UI lives in the host document, so `chrome-extension://…/icons/128.png`
   * cannot be referenced without making the artwork web-accessible (and the
   * page's img-src CSP may block it).  A data URI is the same product icon with
   * no extra permission and no CSP dependency.
   */
  const BRAND_IMAGE = 'data:image/png;base64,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';
  const BRAND_ICON = '<img class="ldp-brand-img" src="' + BRAND_IMAGE + '" alt="" width="26" height="26" draggable="false">';

  const button = (action, name, title) =>
    `<button type="button" class="btn" data-action="${action}" title="${title}" aria-label="${title}">${icon(name)}</button>`;

  /* ---- 浮出按钮（全局与子框架共用，性能敏感） ---------------------------------------- */
  const LAUNCHER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9.5h18M6.6 7h.01M9.6 7h.01"/></svg>';
  const LAUNCHER_AI_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3Z"/><path d="M5 16.5 5.8 18.2 7.5 19l-1.7.8L5 21.5l-.8-1.7L2.5 19l1.7-.8L5 16.5Z"/><path d="M19 14.5l.7 1.5 1.5.7-1.5.7-.7 1.5-.7-1.5-1.5-.7 1.5-.7.7-1.5Z"/></svg>';
  const LAUNCHER_CSS = `[hidden]{display:none!important}
.ldp-launcher{--glass-base:var(--head,#dfe2e7);--glass-fill:color-mix(in srgb,var(--glass-base) var(--glass-a,100%),transparent);position:absolute;z-index:6;width:${LAUNCHER_SIZE}px;height:${LAUNCHER_SIZE}px;padding:0;display:flex;align-items:center;justify-content:center;border:1px solid var(--border,#cbcbcb);border-radius:var(--r-ctl,9px);background:var(--glass-fill,#dfe2e7);backdrop-filter:var(--glass-filter,none);-webkit-backdrop-filter:var(--glass-filter,none);color:var(--accent,#4a4a4a);box-shadow:0 1px 5px -1px rgba(10,10,14,.22);pointer-events:auto;cursor:pointer;animation:ldp-in .16s cubic-bezier(.42,0,.58,1)}
.ldp-launcher:hover{background:var(--hover,#d1d8e3);border-color:color-mix(in srgb,var(--accent,#396bb5) 55%,transparent)}
.ldp-launcher-ai{color:var(--accent,#396bb5);border-color:color-mix(in srgb,var(--accent,#396bb5) 48%,var(--border,#cbcbcb));background:color-mix(in srgb,var(--accent,#396bb5) 9%,var(--glass-fill,#dfe2e7))}
.ldp-launcher-ai:hover{background:color-mix(in srgb,var(--accent,#396bb5) 18%,var(--hover,#d1d8e3))}
.ldp-launcher:active{transform:scale(.95)}
.ldp-launcher:focus-visible{outline:2px solid var(--accent,#396bb5);outline-offset:1px}
.ldp-launcher svg{width:15px;height:15px;display:block;pointer-events:none}
/* 子框架里没有取色引擎，深色时只覆盖底色与强调色；磨砂与圆角仍由 applyFrameChrome 统一写入 */
:host([data-ldp-frame][data-theme="dark"]) .ldp-launcher{--glass-base:#20222d;--hover:#2c2e3a;--accent:#c9c9c9}
:host([data-theme="dark"]) .ldp-launcher{--glass-base:#20242c;--hover:#2c3442;--accent:#a9c4ff;--border:#3a4658}
:host([data-theme="dark"]) .ldp-launcher-ai{color:#b9ceff;border-color:#526a9b;background:color-mix(in srgb,#121923 86%,#2f6fed 14%)}
:host([data-theme="dark"]) .ldp-launcher-ai:hover{background:#26344a}
@keyframes ldp-in{from{opacity:0;transform:scale(.72)}}`;

  /* ---- 主样式 ----------------------------------------------------------------------
     v19 极简材质：一组令牌（--glass-a / --glass-fill / --glass-filter）由 JS 的
     renderTheme() 写入，描边统一走调色板的 --border、投影统一走 --shadow ——
     液态玻璃那套 --glass-in / --glass-hair / --glass-ring / --hl / --edge /
     --sx / --sy / --sheen-* 已全部删除。
     「界面玻璃磨砂」一动，窗口外框与所有内部层一起变（填充不透明度 + 磨砂强度）。
     实体形状：窗口外壳保持透明（否则子元素的 backdrop-filter 采样不到身后的网页）；
     正文由 iframe 自己铺满；窗口不透明度走 iframe 遮罩（见 iframe 规则）。            */
  const CSS = '';

  const TEMPLATE_HTML = `<template id="ldp-win-tpl"><section class="window" role="dialog" aria-modal="true" aria-label="LinkDrag 窗口"><div class="header"><span class="grip">${icon('grip')}</span><span class="title"></span><span class="domain" hidden></span>${button('read', 'read', '阅读模式')}${button('pip', 'pip', '画中画')}${button('forceDark', 'dark', '强制暗色')}${button('theme', 'moon', '切换主题')}${button('pin', 'pin', '固定窗口')}${button('reload', 'refresh', '刷新')}${button('new', 'external', '新标签页')}${button('close', 'close', '关闭')}</div><div class="findbar" hidden><input type="text" class="fb-input" placeholder="在预览页内查找（回车下一个 / Shift+回车上一个）"><span class="fb-label">0/0</span><button type="button" class="btn fb-btn" data-action="findPrev" title="上一个（Shift+回车）">▲</button><button type="button" class="btn fb-btn" data-action="findNext" title="下一个（回车）">▼</button><label class="fb-opt" title="区分大小写"><input type="checkbox" class="fb-case">Aa</label><label class="fb-opt" title="全词匹配"><input type="checkbox" class="fb-ww">词</label><span class="fb-hint"></span><button type="button" class="btn fb-btn" data-action="findClose" title="关闭（Esc）">✕</button></div><div class="content"><div class="progress-bar"></div><iframe title="网页预览" sandbox="${FULL_SANDBOX}" allow="fullscreen"></iframe><div class="image-viewer" hidden><div class="image-stage"><img class="image-el" alt="" draggable="false"></div><div class="image-meta" hidden></div></div><div class="shield" hidden></div><div class="loader" hidden><div class="globe-icon">${icon('globe')}</div><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div><div class="hint" hidden><button type="button" class="hint-close" data-action="hideHint">×</button><button type="button" class="hint-act" data-action="openTab" hidden></button><span class="hint-text"></span></div></div><div class="toolbar">${button('url', 'link', '复制网址')}<div class="divider"></div>${button('plus', 'plus', '放大')}${button('minus', 'minus', '缩小')}${button('resetZoom', 'reset', '100%')}<span class="zoom-label">100%</span><div class="divider"></div>${button('resetSize', 'fit', '重置尺寸')}<button type="button" class="btn" data-action="grid" title="排列版式" hidden>${icon('layout')}</button><button type="button" class="btn" data-action="arrange" title="智能排列" hidden>${icon('grid')}</button>${button('find', 'search', '预览内查找')}${button('history', 'history', '预览历史')}<button type="button" class="btn reader-tool" data-action="outline" title="文章目录" hidden>${icon('list')}</button><button type="button" class="btn reader-tool" data-action="speak" title="朗读正文" hidden>${icon('volume')}</button><button type="button" class="btn reader-tool" data-action="saveReader" title="导出正文" hidden>${icon('download')}</button>${button('ai', 'spark', 'AI 页面助手')}${button('help', 'help', '使用说明')}${button('settings', 'settings', '设置')}</div><div class="panel" hidden></div><div class="toast" hidden></div>${['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(d => `<div class="resize ${d}" data-direction="${d}"></div>`).join('')}</section></template><div class="backdrop" hidden></div><div class="snap-indicator"></div><div class="drop-overlay" hidden><div class="drop-ring"></div><div class="drop-card"><span class="drop-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11"/><path d="m7.6 10.6 4.4 4.4 4.4-4.4"/><path d="M4.5 20.5h15"/></svg></span><span class="drop-text">松手即在此页浮出预览</span></div></div><div class="hover-peek" hidden><div class="peek-head"><span class="peek-title"></span><button type="button" class="peek-btn peek-mute" title="停止播放（静音）" aria-label="停止播放">${icon('mute')}</button><button type="button" class="peek-btn peek-open" title="打开完整预览" aria-label="打开完整预览">${icon('external')}</button></div><div class="peek-body"><div class="peek-stage"><iframe class="peek-frame" title="悬停预览" sandbox="${FULL_SANDBOX}" allow="${PEEK_ALLOW_BLOCK}"></iframe></div><div class="peek-note" hidden><span class="peek-note-ico">${icon('mute')}</span><span class="peek-note-text"></span></div><div class="peek-shield" title="点击打开完整预览"></div></div></div>`;

  /* ==================================================================================
   *  §7 手势：链接命中 / 预热 / 拖拽与长按 / 浮出按钮
   * ================================================================================== */
  /** 从事件路径里找出真正指向外链的那个 <a>（顶层与子框架共用的唯一权威实现） */
  function findLink(event) {
    const path = event.composedPath ? event.composedPath() : [event.target];
    for (let node of path) {
      if (node && node.nodeType === 3) node = node.parentElement;
      while (node && node !== document && node !== window) {
        if (node.nodeType === 1 && node.localName && node.localName.toLowerCase() === 'a' && node.hasAttribute('href')) {
          if (node.hasAttribute('download') || node.isContentEditable) return null;
          const href = node.getAttribute('href');
          if (!href || /^\s*(?:#|javascript:|mailto:|tel:|blob:|data:)/i.test(href)) return null;
          const url = httpUrl(href, node.baseURI || location.href);
          if (!url || isBlacklisted(url)) return null;
          const img = node.querySelector('img');
          const title = (node.getAttribute('title') || node.textContent || (img && img.alt) || '')
            .replace(/\s+/g, ' ').trim().slice(0, 300);
          return { element: node, url, title };
        }
        node = node.parentNode || node.host || null;
      }
    }
    return null;
  }

  function selectionIntersectsElement(selection, element) {
    if (!selection || selection.isCollapsed || !selection.rangeCount || !element) return false;
    const node = element.nodeType === 3 ? element.parentElement : element;
    if (!node || node.nodeType !== 1) return false;
    try { return selection.containsNode(node, true); } catch (e) { return false; }
  }
  /** True while the current mouse/drag gesture is moving selected page text. */
  function selectionTouchesEvent(event) {
    const target = event && event.target;
    if (target && /^(INPUT|TEXTAREA)$/.test(String(target.tagName || '').toUpperCase())
      && Number(target.selectionStart) !== Number(target.selectionEnd)) return true;
    let selection = null;
    try { selection = window.getSelection ? window.getSelection() : null; } catch (e) { selection = null; }
    if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
    const path = event && event.composedPath ? event.composedPath() : [target];
    for (const node of path) {
      if (selectionIntersectsElement(selection, node)) return true;
    }
    return false;
  }

  /**
   * 链接预热。拖拽触发是「位移 + 按住时长」双条件，从按下到窗口出现客观上有一段等待；
   * 位移过半阈值时用户意图已经明确（是「拖」不是「选」），此时补 preconnect + prefetch，
   * 等按住时长走完时请求往往已经回来 —— 窗口一出现就是内容而不是空壳。
   *
   * v20.2.3 把这件事**拆成两级**，好在不同确信度上用不同代价的动作：
   *   · preconnectUrl —— 只建 DNS / TCP / TLS，0 字节。按下鼠标时打一次。
   *   · prefetchUrl  —— 真把 HTML 拉回来。只在「意图已经明确」时发：位移过半、
   *     在链接上停够 350ms（悬停小窗预热）。
   *   · warmLink(url, stage) —— stage === 'press' 只建连接，否则两级都做。
   *
   * v20.2.2 曾经把两级都提前到「指针刚碰到链接」和「按下鼠标」：划过链接就 preconnect
   * 会让一页里被扫过的域名全去开连接，而按下鼠标就 prefetch 是一次真实的重复下载
   * （普通点一下打开链接也会在后台再拉一整页）。用户反馈「正常一点就进去了，用这个
   * 等半分钟都没进去」，两项都已回退 —— preconnect 只留「按下鼠标」一处，
   * prefetch 只留「位移过半 / 悬停 350ms」。
   */
  /* preconnect 的并发上限。到顶就**不再建新连接** —— 早期写法是超过阈值就 clear()
     重来，那等于让同一批域名反复重连；链接密集的页面上这会把连接池占住，而预览窗的
     iframe 网络优先级天生最低，只能排在后面等。 */
  const PECONNECT_MAX = 8;
  const warmedUrls = new Set();
  const warmedOrigins = new Set();
  /** 只建连接，不下载：0 字节，安全 */
  function preconnectUrl(url) {
    const target = httpUrl(url);
    if (!target) return '';
    let origin = '';
    try { origin = new window.URL(target).origin; } catch (e) { origin = ''; }
    if (!origin || warmedOrigins.has(origin)) return origin;
    if (warmedOrigins.size >= PECONNECT_MAX) return origin;
    warmedOrigins.add(origin);
    try {
      const head = document.head || document.documentElement;
      if (!head) return origin;
      const pc = document.createElement('link');
      pc.rel = 'preconnect';
      pc.href = origin;
      pc.crossOrigin = '';
      head.appendChild(pc);
      setTimeout(() => { try { pc.remove(); } catch (e) { /* 忽略 */ } }, 20000);
    } catch (e) { /* 忽略 */ }
    return origin;
  }
  /** 真的把 HTML 取回来（顺带补一次 preconnect） */
  function prefetchUrl(url) {
    const target = httpUrl(url);
    if (!target || warmedUrls.has(target)) return;
    /* 只清 URL 去重表；warmedOrigins 不动 —— preconnect 的上限必须是硬的，
       否则同一个域名会被反复重连。 */
    if (warmedUrls.size > 60) warmedUrls.clear();
    warmedUrls.add(target);
    preconnectUrl(target);
    try {
      const head = document.head || document.documentElement;
      if (!head) return;
      const link = document.createElement('link');
      link.rel = 'prefetch';
      // 用 setAttribute 而不是 link.as = 'document'：属性反射在部分引擎里不落地，
      // 而预取 HTML 文档必须显式声明 as，否则浏览器会按默认类型猜。
      link.setAttribute('as', 'document');
      link.href = target;
      head.appendChild(link);
      setTimeout(() => { try { link.remove(); } catch (e) { /* 忽略 */ } }, 20000);
    } catch (e) { /* 预热失败无所谓，静默 */ }
  }
  /**
   * @param stage 传 'press' 表示「只是按下了鼠标」—— 这时只建连接（0 字节），绝不下载；
   *              省略 / 其他值表示「意图已经明确」—— 建连接 + 真取 HTML。
   */
  function warmLink(url, stage) {
    if (!settings.warmup) return;
    if (stage === 'press') { preconnectUrl(url); return; }
    prefetchUrl(url);
  }

  /**
   * 链接拖拽 / 长按 / Alt 点击。
   * 拖拽是双条件：按住 ≥ getDragHold() 且位移 ≥ getThreshold()。只看位移的话划选必然误触，
   * 而划选一段文字几乎必然超过 12px，所以旧版误触是结构性的。
   * getDragHold() 返回 0 时等同不等待。onIntent(link, stage) 会被调两次：
   * stage === 'press'（刚按下鼠标，只该建连接、不下载）与 stage === undefined
   * （位移过半，意图明确）。
   * @param cfg 触发方式配置 { longPressOpen, altClickOpen }（子框架由宿主实时下发）
   */
  function installLinkDrag(allowed, activate, getThreshold, getLongPressDelay, getDragHold, cfg, onIntent) {
    let candidate = null, suppressed = null, pressTimer = 0, holdTimer = 0;
    // Read the live settings object on demand.  Capturing `settings` here used
    // to freeze the initial defaults: after chrome.storage finished loading,
    // reloadSettingsFromExternal() replaced the object, so longPressOpen /
    // altClickOpen changes silently stopped working.
    const getConf = typeof cfg === 'function' ? cfg : () => (cfg || settings);
    const modifiers = e => e.ctrlKey || e.shiftKey || e.altKey || e.metaKey;
    const clearTimer = (id) => { if (id) clearTimeout(id); return 0; };
    function reset() { candidate = null; pressTimer = clearTimer(pressTimer); holdTimer = clearTimer(holdTimer); }
    function fire(link, event) {
      reset();
      // 记一笔「刚刚由手势浮出过」，1.6 秒内对同一个链接的 click / dragstart 一律吞掉
      suppressed = { element: link.element, url: link.url, until: performance.now() + 1600 };
      activate(link, event);
    }
    window.addEventListener('mousedown', event => {
      reset();
      if (event.button !== 0 || modifiers(event) || !allowed(event)) return;
      if (selectionTouchesEvent(event)) return;
      const link = findLink(event);
      if (!link) return;
      candidate = Object.assign({}, link, {
        x: event.clientX, y: event.clientY,
        t: performance.now(), moved: false, intent: false,
        lastX: event.clientX, lastY: event.clientY
      });
      /* v20.2.3：按下鼠标只做「建连接」（0 字节），**不预取**。
         v20.2.2 这里直接调 onIntent（= warmLink = 整页 prefetch），于是连「普通点一下
         打开链接」都会在后台把目标页再拉一遍，和真正的导航抢带宽、抢同一个 URL 的
         缓存条目 —— 用户报的「正常一点就进去，用这个等半分钟」多半就是它。
         这里**故意不置 candidate.intent = true**：下面 mousemove 的「位移过半」那一步
         仍要补一次真正的 prefetch（那时才是确定要拖）。
         第二个参数 stage = 'press' 让 warmLink 降级成只建连接。 */
      if (onIntent) {
        try { onIntent(candidate, 'press'); } catch (e) { /* 忽略 */ }
      }
      if (getConf().longPressOpen) {
        const source = event;
        pressTimer = setTimeout(() => {
          pressTimer = 0;
          if (candidate && allowed(source)) fire(candidate, { clientX: candidate.x, clientY: candidate.y });
        }, getLongPressDelay());
      }
    }, true);
    window.addEventListener('mousemove', event => {
      if (!candidate) return;
      if (!(event.buttons & 1) || modifiers(event) || !allowed(event)) { reset(); return; }
      try {
        if (selectionIntersectsElement(window.getSelection && window.getSelection(), candidate.element)) { reset(); return; }
      } catch (e) { /* ignore */ }
      const c = candidate;
      c.lastX = event.clientX;
      c.lastY = event.clientY;
      const dist = Math.hypot(event.clientX - c.x, event.clientY - c.y);
      if (pressTimer && dist > LONG_PRESS_MOVE) pressTimer = clearTimer(pressTimer);
      if (!c.intent && onIntent && dist >= Math.max(4, getThreshold() / 2)) {
        c.intent = true;
        try { onIntent(c); } catch (e) { /* 忽略 */ }
      }
      if (dist < getThreshold()) return;
      // 位移达标，再看按住时长够不够
      const wait = getDragHold() - (performance.now() - c.t);
      if (wait <= 0) { fire(c, event); return; }
      c.moved = true;
      // 时长没到就先记下「已越过阈值」，到点补发一次 —— 「猛拖一下再停住」之后不会再有
      // mousemove，只靠 mousemove 判断会永远等不到触发。candidate 被清掉时自然不触发。
      if (!holdTimer) {
        holdTimer = setTimeout(() => {
          holdTimer = 0;
          const cur = candidate;
          if (!cur || !cur.moved) return;
          fire(cur, { clientX: cur.lastX, clientY: cur.lastY });
        }, wait);
      }
    }, true);
    window.addEventListener('dragstart', event => {
      if (selectionTouchesEvent(event)) { reset(); return; }
      const link = findLink(event);
      if (!link) return;
      // 原生拖拽同样受「按住时长」约束：还没按够就交给页面自己处理
      const hold = getDragHold();
      if (candidate && hold > 0 && performance.now() - candidate.t < hold) return;
      if (suppressed && performance.now() < suppressed.until && link.url === suppressed.url) { event.preventDefault(); return; }
      if (modifiers(event) || !allowed(event)) return;
      event.preventDefault();
      fire(candidate || link, event);
    }, true);
    window.addEventListener('click', event => {
      if (getConf().altClickOpen && event.button === 0 && event.altKey
        && !event.ctrlKey && !event.shiftKey && !event.metaKey && allowed(event)) {
        const link = findLink(event);
        if (link) {
          event.preventDefault();
          event.stopImmediatePropagation();
          fire(link, event);
          return;
        }
      }
      if (!suppressed || performance.now() > suppressed.until) return;
      const link = findLink(event);
      if (link && (link.element === suppressed.element || link.url === suppressed.url)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        suppressed = null;
      }
    }, true);
    const cancel = () => reset();
    window.addEventListener('mouseup', cancel, true);
    window.addEventListener('pointerup', cancel, true);
    window.addEventListener('dragend', cancel, true);
    window.addEventListener('blur', cancel);
  }

  function aiQuickAllowed() {
    if (settings.aiQuick === false) return false;
    const host = String(location.hostname || '').toLowerCase();
    const match = raw => String(raw || '').split(/[\s,，]+/).filter(Boolean).some(token => {
      const value = token.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/^\*?\./, '').replace(/:\d+$/, '').toLowerCase();
      return value && (host === value || host.endsWith('.' + value));
    });
    if (match(settings.aiQuickBlacklist)) return false;
    const white = String(settings.aiQuickWhitelist || '').trim();
    return !white || match(white);
  }

  /**
   * 悬停浮出按钮。性能敏感：指针停在同一链接内走 O(1) 快路径，不重复查 DOM；
   * 位置计算合并到 rAF，滚动/缩放期间最多每帧一次。
   */
  function installLauncher(opts) {
    let host = null, btn = null, aiBtn = null, current = null, hideTimer = 0, themeDark = false;
    let lastX = 0, lastY = 0, rafId = 0;
    const setVisible = () => {
      const preview = opts.isPreviewEnabled ? !!opts.isPreviewEnabled() : true;
      const ai = !!(opts.onAskAI && opts.isAIEnabled && opts.isAIEnabled());
      if (btn) btn.hidden = !preview;
      if (aiBtn) aiBtn.hidden = !ai;
      return preview || ai;
    };
    function ensure() {
      const target = opts.mount && opts.mount();
      if (!target || !target.root) return false;
      host = target.host || null;
      if (opts.owned && host) {
        host.dataset.theme = themeDark ? 'dark' : 'light';
        if (opts.applyChrome) { try { opts.applyChrome(host); } catch (e) { /* 忽略 */ } }
      }
      adoptStyles(target.root, LAUNCHER_CSS, 'launcher');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ldp-launcher';
        btn.title = '浮出预览此链接';
        btn.innerHTML = LAUNCHER_ICON;
        btn.hidden = true;
        btn.addEventListener('mouseenter', () => { hideTimer = clearTimeout(hideTimer); });
        btn.addEventListener('mouseleave', () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, 300); });
        btn.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
        btn.addEventListener('click', e => {
          e.preventDefault(); e.stopPropagation();
          const link = current;
          hide();
          if (link) opts.onLaunch(link, { x: lastX, y: lastY, clientX: lastX, clientY: lastY });
        });
        target.root.append(btn);
      } else if (!btn.isConnected) {
        target.root.append(btn);
      }
      if (opts.onAskAI) {
        if (!aiBtn) {
          aiBtn = document.createElement('button');
          aiBtn.type = 'button';
          aiBtn.className = 'ldp-launcher ldp-launcher-ai';
          aiBtn.title = 'AI 总结此链接';
          aiBtn.innerHTML = LAUNCHER_AI_ICON;
          aiBtn.hidden = true;
          aiBtn.addEventListener('mouseenter', () => { hideTimer = clearTimeout(hideTimer); });
          aiBtn.addEventListener('mouseleave', () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, 300); });
          aiBtn.addEventListener('pointerdown', e => {
            e.stopPropagation();
            // Open on press as well as click.  A few sites stop click events
            // globally, and the link-side AI button must still respond.
            try { if (typeof invokeAI === 'function') invokeAI(); } catch (e2) { /* ignore */ }
          });
          aiBtn.addEventListener('mousedown', e => { e.stopPropagation(); });
          let lastAIInvoke = 0;
          const invokeAI = () => {
            const now = Date.now();
            if (now - lastAIInvoke < 350) return;
            lastAIInvoke = now;
            const link = current;
            const point = { x: lastX, y: lastY, clientX: lastX, clientY: lastY };
            if (!link || !opts.onAskAI) return;
            hide();
            try {
              opts.onAskAI(link, point);
            } catch (err) {
              try { toastStandalone('AI 总结打开失败：' + (err && err.message ? err.message : '未知错误')); } catch (e2) { /* ignore */ }
            }
          };
          aiBtn.addEventListener('click', e => {
            e.preventDefault(); e.stopPropagation();
            invokeAI();
          });
          // Some page-level capture handlers can swallow the synthetic click
          // even though the pointer interaction reached our button.  A pointerup
          // fallback keeps the AI action reliable in those pages.
          aiBtn.addEventListener('pointerup', e => {
            e.stopPropagation();
            invokeAI();
          });
          // Page-level capture handlers occasionally stop pointer events before
          // they reach our shadow-root button.  A document capture listener is
          // the final fallback for those pages.
          if (!aiBtn.__ldpDocPointerBound) {
            aiBtn.__ldpDocPointerBound = true;
            document.addEventListener('pointerdown', event => {
              let path = [];
              try { path = event.composedPath ? event.composedPath() : []; } catch (e) { path = []; }
              if (path.indexOf(aiBtn) >= 0) invokeAI();
            }, true);
          }
          target.root.append(aiBtn);
        } else if (!aiBtn.isConnected) {
          target.root.append(aiBtn);
        }
      }
      return true;
    }
    function hide() {
      clearTimeout(hideTimer); hideTimer = 0;
      current = null;
      if (btn && !btn.hidden) btn.hidden = true;
      if (aiBtn && !aiBtn.hidden) aiBtn.hidden = true;
    }
    function place(link, x, y) {
      const rect = link.element.getBoundingClientRect();
      if (!(rect.width > 0 || rect.height > 0)) return false;
      const vw = window.innerWidth, vh = window.innerHeight, gap = 4;
      const size = LAUNCHER_SIZE;
      const fitsRight = rect.right + gap + size <= vw - 4;
      const fitsLeft = rect.left - gap - size >= 4;
      const anchorY = Number.isFinite(y) ? y : rect.top + rect.height / 2;
      const low = Math.min(rect.top, rect.bottom - size);
      const high = Math.max(rect.top, rect.bottom - size);
      let top = clamp(anchorY - size / 2, low, high);
      top = clamp(top, 4, Math.max(4, vh - size - 4));

      // Never put either launcher over the link itself.  This matters for
      // icon-only links where a 22px button used to cover almost the whole
      // target and caused accidental AI clicks.
      let previewLeft = fitsRight ? rect.right + gap : (fitsLeft ? rect.left - gap - size : rect.left);
      let previewTop = top;
      if (!fitsRight && !fitsLeft) {
        previewLeft = clamp(rect.left, 4, Math.max(4, vw - size - 4));
        previewTop = rect.bottom + gap;
        if (previewTop + size > vh - 4) previewTop = Math.max(4, rect.top - gap - size);
      }
      if (btn) {
        btn.style.left = Math.round(previewLeft) + 'px';
        btn.style.top = Math.round(previewTop) + 'px';
      }
      if (aiBtn) {
        let aiLeft = 0, aiTop = top;
        if (fitsRight) {
          // Preview is on the right of the link; place AI on the left, or
          // outside the preview when the link is at the left edge.
          aiLeft = fitsLeft ? rect.left - gap - size : previewLeft + size + 2;
        } else if (fitsLeft) {
          aiLeft = rect.right + gap;
        } else {
          aiLeft = previewLeft + size + 2;
          if (aiLeft + size > vw - 4) aiLeft = Math.max(4, previewLeft - size - 2);
          aiTop = previewTop;
        }
        aiLeft = clamp(aiLeft, 4, Math.max(4, vw - size - 4));
        aiTop = clamp(aiTop, 4, Math.max(4, vh - size - 4));
        aiBtn.style.left = Math.round(aiLeft) + 'px';
        aiBtn.style.top = Math.round(aiTop) + 'px';
      }
      return true;
    }
    function schedulePlace() {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!current) return;
        if (!place(current, lastX, lastY)) hide();
      });
    }
    function show(link, x, y) {
      lastX = Number.isFinite(x) ? x : 0;
      lastY = Number.isFinite(y) ? y : 0;
      if (!ensure()) return;
      if (!place(link, lastX, lastY)) { hide(); return; }
      current = link;
      clearTimeout(hideTimer); hideTimer = 0;
      if (!setVisible()) hide();
    }
    function setTheme(dark) {
      themeDark = !!dark;
      if (opts.owned && host) {
        host.dataset.theme = themeDark ? 'dark' : 'light';
        if (opts.applyChrome) { try { opts.applyChrome(host); } catch (e) { /* 忽略 */ } }
      }
    }
    function handleEnter(link, x, y) {
      if (!opts.isEnabled()) { hide(); return; }
      if (current && current.element === link.element && current.element.isConnected) {
        lastX = Number.isFinite(x) ? x : 0; lastY = Number.isFinite(y) ? y : 0;
        clearTimeout(hideTimer); hideTimer = 0;
        if (ensure()) { if (!setVisible()) hide(); }
        return;
      }
      show(link, x, y);
    }
    function handleLeave() {
      if (!current) return;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, 300);
    }
    return { hide, show, setTheme, handleEnter, handleLeave, schedulePlace, isShowing: () => !!current && ((btn && !btn.hidden) || (aiBtn && !aiBtn.hidden)) };
  }

  /* ==================================================================================
   *  §8 子框架桥接（!TOP）
   *  ──────────────────────────────────────────────────────────────────────────────────
   *  子框架分支是懒挂载的：只有真的收到宿主下发的 init 之后才安装 mousemove / scroll /
   *  链接手势这些「热」监听。页面里那些广告、埋点、统计 iframe 永远收不到 init，
   *  只会多挂一个 message 监听，开销接近 0 —— 这也是可以去掉 @noframes、
   *  从而支持预览窗口无限嵌套的前提。
   * ================================================================================== */
  if (!TOP) {
    let enabled = false, bridgeToken = '', bridgeNavSeq = 0, parentOrigin = '*', threshold = 12,
      longPressDelay = 500, dragHold = 150, launcherEnabled = true,
      frameGlassPx = 22, frameRadiusPx = 26, frameDark = false,
      frameHost = null, frameRoot = null, lastFocusSent = 0, frameBound = false,
      scrollReportSuppressUntil = 0;   // setScroll/sync 引发的程序滚动不回传（防 A↔B 回环）
    // 触发方式以宿主实时下发为准，不读取子框架本地的 settings（那只是宿主配置的副本）
    const bridgeCfg = { longPressOpen: true, altClickOpen: true };
    let frameLauncher = null;
    function send(data) {
      if (!enabled) return;
      try {
        window.parent.postMessage(Object.assign({
          channel: CHANNEL, token: bridgeToken, navSeq: bridgeNavSeq
        }, data), parentOrigin);
      } catch (e) { /* 忽略 */ }
    }
    /* v20.3：把自身的加载阶段报给宿主。宿主原来要等整个 load 完成才撤骨架屏 ——
       而 iframe 的网络优先级天生低于标签页导航（资源调度靠后、缓存又是另一个分区），
       憋到整页加载完就显得特别久。dcl（DOMContentLoaded）一到就上报，宿主立刻掀开
       骨架屏，页面边加载边显示 —— 和直接开新标签页的体感一致。 */
    function reportStage() {
      send({ type: 'stage', stage: 'dcl' });
    }
    if (document.readyState !== 'loading') reportStage();
    else document.addEventListener('DOMContentLoaded', reportStage);
    function openHere(link, event) {
      const vw = Math.max(1, window.innerWidth), vh = Math.max(1, window.innerHeight);
      let nx = 0.5, ny = 0.5;
      if (Number.isFinite(event && event.clientX) && Number.isFinite(event && event.clientY)) {
        nx = clamp(event.clientX / vw, 0, 1);
        ny = clamp(event.clientY / vh, 0, 1);
      }
      send({ type: 'open', url: link.url, title: link.title, nx, ny });
    }
    /**
     * 浮出按钮的材质：把宿主的「界面玻璃磨砂 / 统一圆角」算出来的同一份材质配方
     * 搬到本框架的宿主元素上。宿主侧怎么变、预览窗里的浮出按钮就怎么变。
     */
    function applyFrameChrome(host) {
      if (!host) return;
      try {
        let dark = frameDark;
        try { dark = getEffectiveDark(); } catch (e) { /* 忽略 */ }
        const t = CAN_BLUR ? clamp(frameGlassPx / GLASS_MAX, 0, 1) : 0;
        const rec = glassRecipe(t, dark, 1);
        host.dataset.glass = rec.off ? 'off' : 'on';
        host.style.setProperty('--glass-a', rec.fill);
        host.style.setProperty('--glass-filter', rec.filter);
        host.style.setProperty('--r-ctl', Math.round(frameRadiusPx * 0.42) + 'px');
      } catch (e) { /* 忽略 */ }
    }
    function mountFrameLauncher() {
      if (!frameHost || !frameHost.isConnected) {
        if (!document.documentElement) return null;
        if (!frameHost) {
          frameHost = document.createElement('div');
          frameHost.dataset.ldpFrame = 'true';
          frameHost.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;display:block!important;pointer-events:none!important;z-index:2147483647!important';
          frameRoot = frameHost.attachShadow({ mode: 'open' });
        }
        document.documentElement.append(frameHost);
      }
      return { root: frameRoot, host: frameHost };
    }
    function bindFrame() {
      if (frameBound) return;
      frameBound = true;
      frameLauncher = installLauncher({
        isEnabled: () => enabled && launcherEnabled,
        onLaunch: openHere,
        mount: mountFrameLauncher,
        owned: true,
        applyChrome: applyFrameChrome
      });
      frameLauncher.setTheme(prefersDark());
      installLinkDrag(() => enabled, openHere, () => threshold, () => longPressDelay, () => dragHold, bridgeCfg,
        (link, stage) => warmLink(link.url, stage));

      // 子框架内无法用 mouseover（按钮挂在 shadow root 上，指针在按钮内时不会再产生
      // 页面级事件），因此用捕获阶段的 mousemove 做一次 closest('a[href]') 判定，
      // 命中后走 O(1) 快路径。
      window.addEventListener('mousemove', event => {
        if (!enabled || !launcherEnabled) { frameLauncher.handleLeave(); return; }
        const t = event.target;
        const node = t && t.nodeType === 1 ? t : (t && t.parentElement) || null;
        const anchor = node && node.closest ? node.closest('a[href]') : null;
        if (!anchor || anchor.hasAttribute('download') || anchor.isContentEditable) { frameLauncher.handleLeave(); return; }
        const url = httpUrl(anchor.getAttribute('href') || '', anchor.baseURI || location.href);
        if (!url || isBlacklisted(url)) { frameLauncher.handleLeave(); return; }
        const title = (anchor.getAttribute('title') || anchor.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        frameLauncher.handleEnter({ element: anchor, url, title }, event.clientX, event.clientY);
      }, true);
      window.addEventListener('scroll', () => frameLauncher.schedulePlace(), true);
      let frameRaf = 0;
      window.addEventListener('resize', () => {
        if (frameRaf) return;
        frameRaf = requestAnimationFrame(() => { frameRaf = 0; frameLauncher.schedulePlace(); });
      });
      window.addEventListener('blur', () => frameLauncher.hide());
      window.addEventListener('mousedown', () => {
        const now = performance.now();
        if (now - lastFocusSent < FRAME_FOCUS_HZ) return;
        lastFocusSent = now;
        send({ type: 'focus' });
      }, true);
      // 自己内部滚动时上报比例，供宿主同步到其它预览窗口。
      // scrollReportSuppressUntil 在子框架顶层声明：宿主带过来的 setScroll/sync 会引发
      // 程序滚动，滚动事件同样会触发这段上报 —— 不拦住就会 A→B→A 互相触发，
      // 形成抖动循环（v19.1 的防回环）。
      let innerScrollTimer = 0;
      window.addEventListener('scroll', () => {
        if (performance.now() < scrollReportSuppressUntil) return;
        if (innerScrollTimer) return;
        innerScrollTimer = setTimeout(() => {
          innerScrollTimer = 0;
          const doc = document.scrollingElement || document.documentElement;
          if (!doc) return;
          const max = doc.scrollHeight - window.innerHeight;
          send({ type: 'innerScroll', ratio: max > 0 ? clamp(doc.scrollTop / max, 0, 1) : 0 });
        }, 120);
      }, true);
      window.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) send({ type: 'escape' }); });
    }

    window.addEventListener('message', event => {
      const data = event.data;
      if (event.source !== window.parent || !isObj(data) || data.channel !== CHANNEL) return;
      if (data.type === 'init' && isStr(data.token)) {
        enabled = true;
        bridgeToken = data.token;
        bridgeNavSeq = Number.isFinite(Number(data.navSeq)) ? Number(data.navSeq) : 0;
        parentOrigin = event.origin === 'null' ? '*' : event.origin;
        threshold = clampNum(data.threshold, 5, 80, 12, true);
        longPressDelay = clampNum(data.longPressDelay, 200, 2000, 500, true);
        dragHold = clampNum(data.dragHold, 0, 800, 150, true);
        frameGlassPx = clampNum(data.glass, 0, 40, 22, true);
        frameRadiusPx = clampNum(data.radius, 0, 40, 26, true);
        frameDark = data.dark === true;
        if (frameHost) applyFrameChrome(frameHost);
        bridgeCfg.longPressOpen = data.longPressOpen !== false;
        bridgeCfg.altClickOpen = data.altClickOpen !== false;
        launcherEnabled = data.linkButton !== false;
        // The child frame does not run the host's async storage loader, so the
        // parent must push these policy values with init.  Otherwise nested
        // link gestures silently use DEFAULTS (empty blacklist, warmup on).
        if (isStr(data.blacklist)) settings.blacklist = data.blacklist;
        if (typeof data.warmup === 'boolean') settings.warmup = data.warmup;
        bindFrame();
        // 按钮贴在预览页上，用「这个页面自己的底色」判断明暗比用宿主页面的更准
        try { frameLauncher.setTheme(getEffectiveDark()); } catch (e) { frameLauncher.setTheme(data.dark === true); }
        if (!launcherEnabled) frameLauncher.hide();
        send({ type: 'ready', title: pageTitle(document), url: location.href });
        /* v20.3：如果 init 到达时 DCL 已经过了（页面很小 / 加载很快 / 宿主补发得晚），
           上面的监听不会再触发 —— 这里立刻补一次上报，两条路谁后到谁负责。 */
        if (document.readyState !== 'loading') reportStage();
        return;
      }
      /* setScroll：宿主转发的「其它窗口滚动到这个比例了」。
         sync：宿主页面自己滚动时的广播。v19.1 之前子框架在 token 校验处直接把它丢掉
         （sync 消息不带 token），这是同步滚动「开了没反应」的断点二 —— 两种消息
         走同一条应用逻辑，且都无需 token：滚动同步本来就不关心发送方身份。 */
      if ((data.type === 'setScroll' || data.type === 'sync') && typeof data.ratio === 'number') {
        const doc = document.scrollingElement || document.documentElement;
        if (doc) {
          const max = doc.scrollHeight - window.innerHeight;
          if (max > 0) {
            scrollReportSuppressUntil = performance.now() + 240;
            window.scrollTo(0, Math.round(max * clamp(data.ratio, 0, 1)));
          }
        }
        return;
      }
      if (!enabled || data.token !== bridgeToken) return;
      if (data.type === 'request' && data.action === 'info' && isStr(data.id)) {
        send({ type: 'response', id: data.id, title: pageTitle(document), url: location.href });
      }
    });

    return;   // 子框架不再执行宿主逻辑
  }
})();
})();
