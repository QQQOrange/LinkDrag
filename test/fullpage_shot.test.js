'use strict';
/**
 * Full-page long screenshot: captures every viewport with
 * chrome.tabs.captureVisibleTab, hides repeating overlays and stitches the
 * frames into one PNG.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const source = read('src/extension.content.js');
const background = read('extension/background.js');
const popup = read('extension/popup.js');
const popupHtml = read('extension/popup.html');
const css = read('extension/content.css');

test('the background can snapshot the visible tab with a rate limit', () => {
  assert.match(background, /type === 'ldp:captureVisibleTab'/);
  assert.match(background, /chrome\.tabs\.captureVisibleTab\(/);
  assert.match(background, /lastCaptureAt/);
  assert.match(background, /const shoot = attempt =>/);
  assert.match(background, /attempt < 2/);
});

test('the worker drives the whole capture with one message', () => {
  assert.match(background, /type === 'ldp:captureFullPage'/);
  assert.match(background, /async function runFullPageCapture\(tabId, windowId, plan, captureId\)/);
  assert.match(background, /async function scrollTabTo\(tabId, y, hideOverlay\)/);
  assert.match(background, /if \(hide\) \{/);
  assert.match(background, /const hideOverlay = index === 0;/);
  assert.match(background, /type: 'ldp:captureProgress'/);
  assert.match(background, /type === 'ldp:captureStop'/);
  assert.match(source, /function requestFullPageCapture\(captureId, plan\)/);
  assert.match(source, /type: 'ldp:captureFullPage'/);
  assert.match(source, /type: 'ldp:captureStop'/);
  assert.match(source, /viewportH \* 0\.8/);
});

test('the content script stitches frames into one long PNG', () => {
  assert.match(source, /async function captureFullPageScreenshot\(\)/);
  assert.match(source, /function captureVisibleTabOnce\(attempt\)/);
  assert.match(source, /function repeatingOverlayNodes\(\)/);
  assert.match(source, /canvas\.toBlob\(value => resolve\(value\), 'image\/png'\)/);
  assert.match(source, /-长截图\.png/);
});

test('repeating fixed and sticky nodes are hidden after the first frame', () => {
  assert.match(source, /position !== 'fixed' && position !== 'sticky'/);
  assert.match(source, /node\.style\.visibility = 'hidden'/);
  assert.match(source, /entry\.node\.style\.visibility = entry\.visibility/);
});

test('the extension overlay and scrollbars stay out of the screenshot', () => {
  assert.match(source, /hostEl\.style\.setProperty\('visibility', 'hidden', 'important'\)/);
  assert.match(source, /progress\.remove\(\)/);
  assert.match(source, /progressParent\.appendChild\(progress\)/);
  assert.match(source, /::-webkit-scrollbar/);
  assert.match(css, /\.ldp-shot-progress\{/);
});

test('the action is reachable from shortcut, palette, message and toolbar', () => {
  assert.match(source, /alt\+shift\+t=fullshot/);
  assert.match(source, /if \(action === 'fullshot'\)/);
  assert.match(source, /type === 'ldp:capture-fullpage'/);
  assert.match(read('extension/tools-panel.js'), /整页长截图/);
  assert.match(popupHtml, /id="captureFullPage"/);
  assert.match(popup, /sendTab\('ldp:capture-fullpage'\)/);
});

test('the capture can be stopped and still exports what it has', () => {
  assert.match(source, /let fullPageShotCancel = false;/);
  assert.match(source, /ldp-shot-progress-stop/);
  assert.match(source, /stop\.textContent = '正在输出…'/);
  assert.match(source, /fullPageShotCancel = true;/);
  assert.match(source, /if \(fullPageShotCancel\) break;/);
  // Esc has the same effect as the card's stop button.
  assert.match(source, /const onShotKey = event => \{/);
  assert.match(source, /document\.addEventListener\('keydown', onShotKey, true\)/);
  // Stopping before the first frame still exports the current viewport.
  assert.match(source, /const fallbackUrl = await captureVisibleTabOnce\(0\)/);
});

test('the capture height is frozen so auto-appended articles stay out', () => {
  assert.match(source, /function currentArticleBottom\(viewportH\)/);
  assert.match(source, /const frozenHeight = articleBottom/);
  assert.match(source, /const shotTitle = String\(document\.title/);
  // The FIRST article in document order is the current one; the next story that
  // MSN renders underneath must not be included.
  assert.match(source, /for \(const node of nodes\.slice\(0, 6\)\)/);
  assert.match(source, /return bottom \+ 24;/);
  assert.match(source, /if \(y > frozenHeight\) break;/);
  assert.match(source, /const capturedCss = Math\.max\(viewportH, Math\.min\(plannedHeight, lastFrame\.y \+ viewportH\)\)/);
  assert.match(background, /type === 'ldp:saveImage'/);
  assert.match(source, /function saveImageViaBackground\(blob, filename\)/);
});

test('the capture shows a pinned progress bar with a fill', () => {
  assert.match(source, /ldp-shot-progress-track/);
  assert.match(source, /ldp-shot-progress-fill/);
  assert.match(source, /progress\.__fill\.style\.width/);
  assert.match(css, /\.ldp-shot-progress\{[^}]*top:14px/);
  assert.match(css, /\.ldp-shot-progress-track\{height:6px/);
});

test('a stale or unresponsive extension is reported instead of hanging', () => {
  assert.match(source, /function extensionContextAlive\(\)/);
  assert.match(source, /扩展已更新，当前页面还是旧脚本，请刷新本页/);
  assert.match(source, /后台截图没有返回/);
  assert.match(source, /const watchdog = setTimeout/);
  assert.match(source, /if \(consecutiveFailures >= 2\) break;/);
});

test('the progress card stays visible and is cropped out of the stitched image', () => {
  assert.match(source, /let cardBand = 0;/);
  assert.match(source, /cardBand = Math\.min\(Math\.round\(cardRect\.bottom \+ 10\), Math\.floor\(viewportH \* 0\.18\)\)/);
  assert.match(source, /const band = index > 0 && frame\.y > 0 \? Math\.round\(cardBand \* cssToShot\) : 0;/);
  assert.match(background, /const hideOverlay = index === 0;/);
});

test('the page scroll position is restored afterwards', () => {
  assert.match(source, /window\.scrollTo\(\{ left: originalX, top: originalY, behavior: 'instant' \}\)/);
});
