'use strict';
/**
 * Web image OCR: hover button, provider routing (SiliconFlow vision / Baidu /
 * custom) and the geometry that puts recognised text back onto the image.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const options = fs.readFileSync(path.join(ROOT, 'extension', 'options.js'), 'utf8');

/** Extract a top-level function by brace matching. */
function extract(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' must exist');
  let depth = 0;
  for (let index = text.indexOf('{', start); index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  throw new Error('unbalanced ' + name);
}

test('the OCR button appears on hover and disappears immediately', () => {
  assert.ok(source.includes('function installImageOcr()'));
  assert.ok(source.includes('function ocrEligibleImage(node)'));
  assert.ok(source.includes("const button = el('button', 'ldp-ocr-btn', 'OCR');"));
  assert.ok(source.includes("button.textContent = '识别中…'"));
  assert.ok(source.includes('clearTimeout(ocrHideTimer);'));
  assert.ok(source.includes('}, 160);'));
  assert.ok(source.includes('installImageOcr();'));
  // Images need a real size before the button shows up.
  assert.ok(source.includes('if (!rect || rect.width < 64 || rect.height < 48) return false;'));
});

test('recognised lines are painted at their position inside the image', () => {
  assert.ok(source.includes('function renderOcrLayer(img, result)'));
  // The painter places runs in picture-relative pixels (layer == image rect).
  assert.ok(source.includes("+ 'left:' + left.toFixed(1) + 'px;top:' + top.toFixed(1) + 'px;'"));
  assert.ok(source.includes("+ 'width:' + coverW.toFixed(1) + 'px;height:' + coverH.toFixed(1) + 'px;'"));
  assert.ok(source.includes('font:600 '));
  assert.ok(source.includes('fontSize.toFixed(1)'));
});

test('every provider is routed from one request', () => {
  assert.ok(background.includes('const DEFAULT_OCR_CONFIG = {'));
  assert.ok(background.includes("provider: 'siliconflow'"));
  assert.ok(background.includes('Qwen/Qwen2.5-VL-32B-Instruct'));
  assert.ok(background.includes("if (provider === 'baidu')"));
  assert.ok(background.includes("} else if (provider === 'custom')"));
  assert.ok(background.includes('async function ocrViaBaidu(dataUrl, config)'));
  assert.ok(background.includes('async function ocrViaVision(dataUrl, config)'));
  assert.ok(background.includes('async function runOcr(request)'));
  assert.ok(background.includes("type === 'ldp:ocr'"));
  assert.ok(background.includes("type === 'ldp:fetchImage'"));
  assert.ok(source.includes("type: 'ldp:ocr'"));
});

test('pixel boxes are normalised and text parsed out of a model answer', () => {
  const ctx = vm.createContext({});
  vm.runInContext(
    extract(background, 'parseOcrJson') + '\n' + extract(background, 'normalizeOcrBlocks')
    + '\nthis.api = { parseOcrJson, normalizeOcrBlocks };',
    ctx
  );
  const { parseOcrJson, normalizeOcrBlocks } = ctx.api;

  const blocks = parseOcrJson('```json\n[{"text":"你好","box":[0.1,0.2,0.3,0.05]},{"text":"世界","box":[0.1,0.4,0.2,0.05]}]\n```');
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0].box, [0.1, 0.2, 0.3, 0.05]);

  const pixels = normalizeOcrBlocks(parseOcrJson('[{"text":"A","box":[100,50,200,40]}]'), 1000, 500);
  assert.equal(pixels.length, 1);
  assert.equal(pixels[0].x, 0.1);
  assert.equal(pixels[0].y, 0.1);
  assert.equal(pixels[0].w, 0.2);
  assert.equal(pixels[0].h, 0.08);

  const sorted = normalizeOcrBlocks([
    { text: 'second', box: [0.1, 0.6, 0.2, 0.05] },
    { text: 'first', box: [0.1, 0.1, 0.2, 0.05] }
  ], 100, 100);
  assert.deepEqual(sorted.map(item => item.text), ['first', 'second']);
});

test('OCR settings are declared with SiliconFlow as the default', () => {
  assert.ok(source.includes("ocrProvider: 'siliconflow',"));
  assert.ok(source.includes("ocrSiliconflowModel: 'Qwen/Qwen2.5-VL-32B-Instruct',"));
  assert.ok(source.includes("ocrBaiduKey: '', ocrBaiduSecret: '',"));
  assert.ok(source.includes("['ocrProvider', 'OCR 引擎', 'select', [['siliconflow', '硅基流动 AI（默认）'], ['baidu', '百度 OCR'], ['custom', '自定义接口']]]"));
  assert.ok(source.includes("['imageOcr', '图片上显示 OCR 按钮', 'checkbox']"));
});

test('a non-image response is rejected instead of reaching the OCR worker', () => {
  assert.ok(source.includes('function blobAsDataUrl(blob)'));
  assert.ok(source.includes('function canvasDataUrl(source, width, height)'));
  assert.ok(source.includes("if (!/^image\\//i.test(String(blob.type || ''))) {"));
  assert.ok(source.includes("throw new Error('接口返回的不是图片（' + String(blob.type || 'unknown') + '）');"));
  // Canvas re-encode, then a worker fetch, then a clear message.
  assert.ok(source.includes('const fromCanvas = canvasDataUrl(img, Number(img.naturalWidth) || img.width, Number(img.naturalHeight) || img.height);'));
  assert.ok(source.includes("resolve(/^data:image\\//i.test(dataUrl) ? dataUrl : '');"));
  assert.ok(source.includes('读不到这张图片的原始数据'));
});

test('images are coerced and sniffed on the worker side', () => {
  assert.ok(background.includes('function sniffImageMime(bytes)'));
  assert.ok(background.includes('function coerceImageDataUrl(value)'));
  assert.ok(background.includes("return mime ? 'data:' + mime + ';base64,' + match[1] : '';"));
  assert.ok(background.includes("const dataUrl = coerceImageDataUrl(request && request.imageDataUrl);"));
});

test('the OCR overlay bootstraps the shadow shell when the page never showed it', () => {
  assert.ok(source.includes('function ensureShellForOcr()'));
  assert.ok(source.includes("try { if (typeof ensureShell === 'function') ensureShell(); } catch (e) { /* ignore */ }"));
  assert.ok(source.includes('if (!ensureShellForOcr()) return null;'));
  assert.ok(source.includes('if (!ensureShellForOcr()) return;'));
});

test('the in-page settings panel exposes the same OCR tools as the options page', () => {
  assert.ok(source.includes("groups.find(g => g.title === '图片 OCR')"));
  assert.ok(source.includes('data-action="ocrListModels"'));
  assert.ok(source.includes('data-action="ocrTest"'));
  // One text box only: it doubles as the model field and the search field.
  assert.ok(source.includes('data-ocr-model-input'));
  assert.ok(source.includes('<datalist id="ocrModelOptions">'));
  assert.ok(!source.includes('data-ocr-model-search'));
  assert.ok(source.includes("case 'ocrListModels': {"));
  assert.ok(source.includes("case 'ocrTest': {"));
  assert.ok(source.includes("if (input && !input.value) input.value = String(settings.ocrSiliconflowModel || models[0]);"));
});

test('an oversized picture is fitted to the provider limits before upload', () => {
  assert.ok(source.includes('async function normalizeOcrPayload(dataUrl, provider, overrideLimit)'));
  assert.ok(source.includes("const COMPRESS_LEVELS = {"));
  assert.ok(source.includes('const maxEdge = Math.max(320, Math.min(1600, Number(overrideLimit) || level.edge));'));
  assert.ok(source.includes('budgetBytes: level.budget'));
  // imgo-style: decode once, encode asynchronously, quality ladder then size.
  assert.ok(source.includes('async function compressImageForOcr(blob, options)'));
  assert.ok(source.includes('await createImageBitmap(blob)'));
  assert.ok(source.includes('new OffscreenCanvas(width, height)'));
  assert.ok(source.includes("await canvas.convertToBlob({ type: 'image/jpeg', quality })"));
  assert.ok(source.includes('for (const quality of [0.82, 0.68, 0.55])'));
  assert.ok(source.includes('edge = Math.round(edge * 0.78);'));
  assert.ok(source.includes('budgetBytes: level.budget'));
  assert.ok(source.includes('const payload = await normalizeOcrPayload(raw, config.provider);'));
});

test('Baidu error codes are translated instead of shown raw', () => {
  assert.ok(background.includes('const BAIDU_ERRORS = {'));
  assert.ok(background.includes("216201: '图片尺寸或体积超出限制"));
  assert.ok(background.includes('function baiduErrorText(code, fallback)'));
  assert.ok(background.includes('const detail = baiduErrorText(data.error_code, data.error_msg);'));
  assert.ok(background.includes("'API Key 或 Secret Key 不正确'"));
});

test('the OCR button never appears on a video or its poster', () => {
  assert.ok(source.includes('function videoCoversPoint(x, y)'));
  assert.ok(source.includes("if (tag === 'VIDEO' || tag === 'AUDIO') return true;"));
  assert.ok(source.includes('if (videoCoversPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) return false;'));
  assert.ok(source.includes('if (imageBelongsToPlayer(node)) return false;'));
});

test('recognised text is drawn in the boxes with a matching font size', () => {
  assert.ok(source.includes('function paintOcrLayer()'));
  assert.ok(source.includes("+ 'left:' + left.toFixed(1) + 'px;top:' + top.toFixed(1) + 'px;'"));
  // Formula taken from shiyi/ui/overlay.py: est = min(boxH, 32); 0.75 × est.
  assert.ok(source.includes('const estH = Math.min(boxH, 32);'));
  assert.ok(source.includes('let fontSize = Math.max(9, Math.min(40, estH * 0.75 * scale));'));
  assert.ok(source.includes('const coverH = Math.max(boxH, fontSize * 1.15);'));
  assert.ok(source.includes('user-select:text;-webkit-user-select:text;'));
  // Reference implementations cover the original glyphs with the paper colour.
  assert.ok(source.includes('function sampleBoxColor(img, box)'));
  assert.ok(source.includes("const cover = style === 'cover' ? (sampleBoxColor(img, block) || '') : '';"));
  assert.ok(source.includes('const scale = 1;'));
  assert.ok(source.includes('while (measure.measureText(text).width > Math.max(20, boxW - 2) && fontSize > 8 && guard < 30)'));
  // The overlay follows the picture when the page scrolls (through the shared
  // single scroll dispatcher instead of its own window listener).
  assert.ok(source.includes('addGlobalScroll(reflowOcr);'));
  assert.ok(source.includes('if (ocrLayer && ocrLayerData) paintOcrLayer();'));
});

test('prose answers are retried and coordinate shapes are accepted', () => {
  assert.ok(background.includes('async function requestOcrJson(dataUrl, config, strict)'));
  assert.ok(background.includes('const retried = await requestOcrJson(dataUrl, config, true);'));
  assert.ok(background.includes("data = data.lines || data.regions || data.blocks || data.items || data.result || null;"));
  assert.ok(background.includes('item.rect'));
  // A prose answer now opens the window with the raw lines.
  assert.ok(source.includes('模型没有返回坐标，已按原文分行显示'));
});

test('only the selected OCR provider\'s settings stay visible', () => {
  assert.ok(source.includes('function applyOcrProviderVisibilityInPanel(panel)'));
  assert.ok(source.includes("siliconflow: ['ocrSiliconflowKey', 'ocrSiliconflowModel'],"));
  assert.ok(source.includes("baidu: ['ocrBaiduKey', 'ocrBaiduSecret', 'ocrBaiduEndpoint'],"));
  assert.ok(source.includes("custom: ['ocrCustomEndpoint', 'ocrCustomKey', 'ocrCustomModel']"));
  assert.ok(source.includes("if (input.dataset.setting === 'ocrProvider') {"));
  assert.ok(options.includes('function applyOcrProviderVisibility()'));
  assert.ok(options.includes('const OCR_PROVIDER_FIELDS = {'));
  assert.ok(options.includes('applyOcrProviderVisibility();'));
});

test('OCR shows a progress bar with stages', () => {
  assert.ok(source.includes('function showOcrProgress(percent, label)'));
  assert.ok(source.includes("showOcrProgress(8, '正在读取图片')"));
  assert.ok(source.includes("showOcrProgress(28, '正在压缩图片')"));
  assert.ok(source.includes("showOcrProgress(52, config.provider === 'baidu' ? '正在请求百度 OCR' : '正在请求视觉模型')"));
  assert.ok(source.includes("showOcrProgress(94, '正在整理文字')"));
  assert.ok(source.includes('setTimeout(hideOcrProgress, 900);'));
});

test('the Baidu endpoint is configurable and used by both calls', () => {
  assert.ok(source.includes("ocrBaiduEndpoint: 'https://aip.baidubce.com',"));
  assert.ok(background.includes("baiduEndpoint: 'https://aip.baidubce.com',"));
  assert.ok(background.includes("const base = String(config.baiduEndpoint || 'https://aip.baidubce.com').replace(/\\/+$/, '');"));
  assert.ok(background.includes("const tokenRes = await fetch(base + '/oauth/2.0/token?"));
  assert.ok(background.includes("const res = await fetch(base + '/rest/2.0/ocr/v1' + versionPath + '?access_token='"));
});

test('pixel boxes survive an unknown image size', () => {
  assert.ok(background.includes('const extentW = blocks.reduce('));
  assert.ok(background.includes('const scaleW = w || extentW;'));
  assert.ok(background.includes('const scaleH = h || extentH;'));
  assert.ok(background.includes('x /= scaleW; y /= scaleH; bw /= scaleW; bh /= scaleH;'));
});

test('an overlay above the picture still offers OCR', () => {
  assert.ok(source.includes('const containsPoint = img => {'));
  assert.ok(source.includes('const scopes = [node];'));
  assert.ok(source.includes("for (const selector of ['a', 'picture', 'figure', '[data-e2e]', 'div']) {"));
  assert.ok(source.includes('if (!containsPoint(img)) continue;'));
  // Full-screen backdrops stay excluded, but a big article image is fine.
  // v5.3.41: the full-screen rejection now yields to genuine image viewers.
  assert.ok(source.includes('if (!lightbox && area > viewportArea * 0.92) return false;'));
  assert.ok(source.includes('if (!lightbox && area > viewportArea * 0.35 && pinnedAncestor(node)) return false;'));
});

test('the overlay survives clicks and keeps a proportional font', () => {
  // Closed shadow roots retarget event.target to the host: only the composed
  // path can tell "clicked the text" from "clicked the page".
  assert.ok(source.includes("const path = typeof event.composedPath === 'function' ? event.composedPath() : null;"));
  assert.ok(source.includes("if (path && ocrLayer && path.indexOf(ocrLayer) >= 0) return;"));
  assert.ok(source.includes("if (ocrLayer && event.target && ocrLayer.contains(event.target)) return;"));
  // Font: shiyi's "match original size" formula (0.75 × line height, 72% = neutral).
  assert.ok(source.includes('const estH = Math.min(boxH, 32);'));
  assert.ok(source.includes('let fontSize = Math.max(9, Math.min(40, estH * 0.75 * scale));'));
});

test('overlapping runs are nudged apart like shiyi does', () => {
  assert.ok(source.includes('const overlaps = (x, y, w, h) => placed.some('));
  assert.ok(source.includes('for (let dy = 5; dy <= 100 && !solved; dy += 5)'));
  assert.ok(source.includes('for (let dx = 5; dx <= 50 && !solved; dx += 5)'));
  assert.ok(source.includes('for (let dy = 105; dy <= 400 && !solved; dy += 10)'));
});

test('PaddleOCR-style quads are converted to boxes', () => {
  const vm = require('node:vm');
  const extract = name => {
    const start = background.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    let depth = 0;
    for (let i = background.indexOf('{', start); i < background.length; i += 1) {
      if (background[i] === '{') depth += 1;
      else if (background[i] === '}') { depth -= 1; if (depth === 0) return background.slice(start, i + 1); }
    }
    throw new Error('unbalanced ' + name);
  };
  const ctx = vm.createContext({});
  vm.runInContext(extract('quadToBox') + '\nthis.quadToBox = quadToBox;', ctx);
  const box = ctx.quadToBox([[60, 60], [340, 58], [342, 100], [58, 102]]);
  assert.deepEqual(Array.from(box), [58, 58, 284, 44]);
  const flat = ctx.quadToBox([10, 20, 110, 20, 110, 60, 10, 60]);
  assert.deepEqual(Array.from(flat), [10, 20, 100, 40]);
  assert.equal(ctx.quadToBox([[1, 2], [3, 4]]), null);
  // The parser accepts the quad shapes the article's PaddleOCR returns.
  assert.ok(background.includes('item.polygon || item.points'));
  assert.ok(background.includes('box = quadToBox(box) || box;'));
});

test('a stalled provider is retried once with a smaller picture', () => {
  // 84% used to be the last tick, so a slow request looked frozen for minutes.
  assert.ok(source.includes("showOcrProgress(52 + tick * 0.45, '正在识别文字 ' + seconds + ' 秒')"));
  assert.ok(source.includes('const slow = tooLarge || dropped;'));
  // A timeout no longer triggers a retry; only size/network problems do.
  assert.ok(source.includes('const tooLarge = /413|too large|payload|size|图片.*(大|尺寸)/i.test(reasonText)'));
  assert.ok(source.includes('const dropped = !reply || /network|no-response/i.test(reasonCode)'));
  assert.ok(source.includes("const small = await normalizeOcrPayload(raw, config.provider, 640);"));
  assert.ok(source.includes("'图像较大，正在用更小尺寸重试'"));
  // The worker gives up after 25s instead of two minutes.
  assert.ok(background.includes('const timer = setTimeout(() => controller.abort(), 25000);'));
  // Smaller upload for the first attempt.
  assert.ok(source.includes('const maxEdge = Math.max(320, Math.min(1600, Number(overrideLimit) || level.edge));'));
  // imgo-style: decode once, encode asynchronously, quality ladder then size.
  assert.ok(source.includes('async function compressImageForOcr(blob, options)'));
  assert.ok(source.includes('await createImageBitmap(blob)'));
  assert.ok(source.includes('new OffscreenCanvas(width, height)'));
  assert.ok(source.includes("await canvas.convertToBlob({ type: 'image/jpeg', quality })"));
  assert.ok(source.includes('for (const quality of [0.82, 0.68, 0.55])'));
  assert.ok(source.includes('edge = Math.round(edge * 0.78);'));
});

test('OCR results open a dialog with the picture on the left and text on the right', () => {
  assert.ok(source.includes('function openOcrDialog(img, blocks, meta)'));
  assert.ok(source.includes("const left = el('div', 'ldp-ocr-image-pane');"));
  assert.ok(source.includes("const right = el('div', 'ldp-ocr-text-pane');"));
  assert.ok(source.includes("picture.className = 'ldp-ocr-picture';"));
  assert.ok(source.includes("const ol = el('ol', 'ldp-ocr-lines');"));
  assert.ok(source.includes("el('span', 'ldp-ocr-line-text', String(block.text || ''))"));
  assert.ok(source.includes("'复制全部'"));
  assert.ok(!source.includes("ldp-ocr-mark', '在图片上标注'"));
  assert.ok(source.includes('function closeOcrDialog()'));
  // The OCR run opens the dialog instead of painting straight onto the page.
  assert.ok(source.includes('showOcrResult(img, placed, {'));
});

test('the OCR dialog resizes text, offers smart tools, and caches results', () => {
  assert.ok(source.includes("el('button', 'text-button ldp-ocr-font-down', 'A−')"));
  assert.ok(source.includes("el('button', 'text-button ldp-ocr-font-up', 'A+')"));
  assert.ok(source.includes("fontState.size = Math.min(24, fontState.size + 1)"));
  // Tools only act when clicked; the raw result is what opens the dialog.
  assert.ok(source.includes("mkTool('ldp-ocr-merge', '段落整理'"));
  assert.ok(source.includes("mkTool('ldp-ocr-clean', '清理空格断行'"));
  assert.ok(source.includes("mkTool('ldp-ocr-ai', 'AI 润色'"));
  assert.ok(source.includes("mkTool('ldp-ocr-reset', '还原'"));
  assert.ok(source.includes('renderRows(current);'));
  // The useless overlay button is gone.
  assert.ok(!source.includes("ldp-ocr-mark', '在图片上标注'"));
  // Second click on the same picture is served from memory.
  assert.ok(source.includes('const ocrResultCache = new Map();'));
  assert.ok(source.includes('已使用上次的识别结果'));
});

test('line-shaped answers are not redistributed across detected lines', () => {
  assert.ok(source.includes('function shouldDistributeText(blocks, lines)'));
  assert.ok(source.includes('return lineLike < blocks.length * 0.6;'));
  assert.ok(source.includes('function sortBlocksForReading(blocks)'));
  assert.ok(source.includes('snapOcrBlocks(sortBlocksForReading(blocks), lines)'));
  // The Baidu path keeps its own boxes; VLM paragraphs still get distributed.
  assert.ok(source.includes('shouldDistributeText(blocks, lines)'));
});

test('Baidu is asked for boxes and degrades to words-only answers', () => {
  // general_basic has no location; the standard endpoint does.
  assert.ok(background.includes("'?access_token=' + encodeURIComponent(token)"));
  assert.ok(background.includes("'/rest/2.0/ocr/v1/general_basic?access_token='"));
  assert.ok(background.includes("if (String(data.error_code) === '6'"));
  // Words without boxes are still listed one per row.
  assert.ok(background.includes('linesOnly: noGeometry ?'));
  assert.ok(source.includes('if (!blocks.length && Array.isArray(reply.linesOnly) && reply.linesOnly.length)'));
  assert.ok(source.includes('y: Math.min(0.94, 0.06 + index * 0.075)'));
});

test('pictures are compressed locally before upload', () => {
  assert.ok(source.includes('function dataUrlToBlob(dataUrl)'));
  assert.ok(source.includes('async function compressImageForOcr(blob, options)'));
  assert.ok(source.includes('await createImageBitmap(blob)'));
  assert.ok(source.includes("await canvas.convertToBlob({ type: 'image/jpeg', quality })"));
  assert.ok(source.includes('for (const quality of [0.82, 0.68, 0.55])'));
  assert.ok(source.includes('edge = Math.round(edge * 0.78);'));
  assert.ok(source.includes("toastStandalone('已识别 ' + blocks.length + ' 行文字 · 本地压缩 '"));
});

test('Baidu version and compression level are configurable', () => {
  assert.ok(source.includes("ocrBaiduVersion: 'general',"));
  assert.ok(source.includes("['ocrBaiduVersion', '百度 OCR 版本', 'select',"));
  assert.ok(source.includes("['accurate', '高精度版（含坐标）']"));
  assert.ok(background.includes("const versionPath = { general: '/general', accurate: '/accurate', general_basic: '/general_basic' }"));
  assert.ok(source.includes("ocrCompressLevel: 'small',"));
  assert.ok(source.includes("small: { edge: 640, budget: 350 * 1024 },"));
  assert.ok(source.includes("const level = COMPRESS_LEVELS[String(settings.ocrCompressLevel || 'small')]"));
});

test('dragged thumbnails are upgraded to the original picture', () => {
  assert.ok(source.includes('function upgradeImageUrl(raw)'));
  assert.ok(source.includes("url.hostname = 'raw.githubusercontent.com';"));
  assert.ok(source.includes("const upgraded = upgradeImageUrl(url);"));
  assert.ok(source.includes('.replace(/[-_](\\d{2,4})x(\\d{2,4})(?=\\.[a-z0-9]{2,5}$)/i, \'\')'));
});

test('floating button sizes are configurable', () => {
  assert.ok(source.includes("ocrButtonScale: 100,"));
  assert.ok(source.includes("videoButtonScale: 100,"));
  assert.ok(source.includes("['ocrButtonScale', '图片 OCR 按钮大小(%)', 'number']"));
  assert.ok(source.includes("['videoButtonScale', '视频按钮大小（总结 / 下载，%）', 'number']"));
  assert.ok(source.includes('ocrButtonScale: [50, 200, 5], videoButtonScale: [50, 200, 5],'));
  assert.ok(source.includes('function overlayButtonScale(key)'));
  assert.ok(source.includes('return Math.max(0.5, Math.min(2, percent / 100));'));
  // The OCR button is built from the scale…
  assert.ok(source.includes("const ocrScale = overlayButtonScale('ocrButtonScale');"));
  assert.ok(source.includes("+ 'height:' + Math.round(26 * ocrScale) + 'px;"));
  // …and the video buttons scale through a CSS variable.
  assert.ok(source.includes('function applyVideoButtonScale()'));
  assert.ok(source.includes("button.style.setProperty('--ldp-btn-scale', String(scale));"));
  assert.ok(source.includes('calc(28px * var(--ldp-btn-scale,1))'));
  assert.ok(source.includes("const AI_W = measured(videoAIButton, Math.round(112 * btnScale));"));
});

test('comment thumbnails get a button even when a player sits behind them', () => {
  // A visible video no longer vetoes the point unless it is actually on top.
  const body = source.slice(source.indexOf('function videoCoversPoint(x, y) {'), source.indexOf('function imageBelongsToPlayer(img) {'));
  assert.ok(!body.includes('document.querySelectorAll(\'video\')'), 'no document-wide video scan');
  assert.ok(source.includes('function imageBelongsToPlayer(img)'));
  assert.ok(source.includes('if (imageBelongsToPlayer(node)) return false;'));
  // Comment thumbnails are ~112px wide.
  assert.ok(source.includes('if (!rect || rect.width < 64 || rect.height < 48) return false;'));
  // Web components: descend through open shadow roots before hit-testing.
  assert.ok(source.includes('function deepElementFromPoint(x, y)'));
  assert.ok(source.includes('try { inner = root.elementFromPoint(x, y); } catch (e) { inner = null; }'));
});

test('a full-screen image viewer is not treated as a page background', () => {
  assert.ok(source.includes('function imageInLightbox(node)'));
  assert.ok(source.includes("role === 'dialog' || role === 'alertdialog'"));
  assert.ok(source.includes('/dialog|modal|lightbox|viewer|preview|mask|overlay|swiper|gallery|zoom/i.test(cls + \' \' + id)'));
  assert.ok(source.includes('if (!lightbox && area > viewportArea * 0.92) return false;'));
  assert.ok(source.includes('if (!lightbox && area > viewportArea * 0.35 && pinnedAncestor(node)) return false;'));
});

test('the hit test walks the whole element stack, not just the top node', () => {
  assert.ok(source.includes('function deepElementsFromPoint(x, y)'));
  assert.ok(source.includes('document.elementsFromPoint(x, y)'));
  assert.ok(source.includes('const stack = deepElementsFromPoint(x, y);'));
  assert.ok(source.includes('for (const candidate of stack) {'));
  // Viewer overlays paint a gesture layer above the picture: top node alone
  // never reaches the <img>.
  assert.ok(source.includes("if (String(candidate.tagName || '').toUpperCase() !== 'IMG') continue;"));
});

test('the button disappears when its picture is gone or hidden', () => {
  assert.ok(source.includes('function ocrTargetAlive(node)'));
  assert.ok(source.includes("if (!node.isConnected) return false;"));
  assert.ok(source.includes("if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;"));
  // Closing a viewer is a pure click: no mousemove follows, so a watchdog and a
  // mutation observer keep the button honest.
  assert.ok(source.includes('if (!ocrTargetAlive(img)) { hideOcrButton(); return false; }'));
  assert.ok(source.includes('function startOcrWatch()'));
  assert.ok(source.includes("ocrWatchTimer = setInterval(() => {"));
  // The document-wide observer only runs while the button is on screen.
  assert.ok(source.includes('new window.MutationObserver(() => {'));
  assert.ok(source.includes('setOcrObserver(true);'));
  assert.ok(source.includes('setOcrObserver(false);'));
  assert.ok(source.includes('if (!inTarget && !inButton) { hideOcrButton(); return; }'));
});
