'use strict';
/** The OCR / video buttons must follow the size setting. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9621;
const WEB_PORT = 9622;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function browserPath() { for (const c of BROWSERS) if (fs.existsSync(c)) return c; throw new Error('no browser'); }

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (!m.id || !pending.has(m.id)) return;
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
  };
  return {
    ws, ready: new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }),
    send(method, params) {
      return new Promise((resolve, reject) => {
        const rid = ++id;
        const t = setTimeout(() => reject(new Error('timeout ' + method)), 60000);
        pending.set(rid, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
        ws.send(JSON.stringify({ id: rid, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result ? r.result.value : undefined;
    }
  };
}
async function targets() { return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); }

function connectPage(wsUrl) { return connect(wsUrl); }

const PAGE = `<!doctype html><meta charset="utf-8"><title>scale probe</title>
<body style="margin:0;padding:40px;background:#fff;font:14px sans-serif">
  <img id="pic" src="/pic.png" width="420" height="300" style="display:block">
  <video id="player" poster="/pic.png" width="520" height="300" muted style="display:block;margin-top:30px"></video>
</body>`;

async function main() {
  const server = http.createServer((request, response) => {
    if (String(request.url || '').startsWith('/pic.png')) {
      // 1x1 PNG is enough: only geometry matters here.
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(png);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-scale-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, msg, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + msg); }
    else console.log('FAIL ' + msg + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };
  let worker = null, tabId = -1;
  const run = body => worker.evaluate(`(async () => {
    const results = await chrome.scripting.executeScript({ target: { tabId: ${tabId}, frameIds: [0] }, func: ${body} });
    return results && results[0] ? results[0].result : null;
  })()`);

  try {
    for (let i = 0; i < 60; i++) { try { await targets(); break; } catch (e) { await sleep(300); } }
    await sleep(1300);
    for (const t of await targets()) {
      if (t.type !== 'service_worker' || !String(t.url).startsWith('chrome-extension://')) continue;
      const conn = connect(t.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('extension not loaded');

    await worker.evaluate(`new Promise(r => chrome.storage.local.set({
      'FOX_QQQORANGE_PREVIEW_140_SETTINGS': {
        imageOcr: true, ocrProvider: 'custom',
        ocrButtonScale: 100, videoButtonScale: 100
      }
    }, () => r(true)))`);

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2500);
    const page = connectPage(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(900);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    const measure = () => run(`() => {
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      const state = window.__LPS_TEST__.ocrProbeAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const sizes = window.__LPS_TEST__.overlayButtonsForTest();
      return {
        found: !!state.found,
        ocrHeight: sizes.ocr ? sizes.ocr.height : 0,
        ocrFont: sizes.ocr ? sizes.ocr.font : 0,
        ocrScale: sizes.ocrScale,
        videoScale: sizes.videoScale,
        videoHeights: sizes.video.map(item => item.height)
      };
    }`);

    const base = await measure();
    check(!!base && base.found && base.ocrHeight > 0, 'the OCR button is measured at 100%', base);

    await worker.evaluate(`new Promise(r => chrome.storage.local.get('FOX_QQQORANGE_PREVIEW_140_SETTINGS', all => {
      const cur = (all && all['FOX_QQQORANGE_PREVIEW_140_SETTINGS']) || {};
      chrome.storage.local.set({ 'FOX_QQQORANGE_PREVIEW_140_SETTINGS': Object.assign({}, cur, { ocrButtonScale: 200, videoButtonScale: 180 }) }, () => r(true));
    }))`);
    await worker.evaluate(`new Promise(r => chrome.tabs.reload(${tabId}, {}, () => r(true)))`);
    await sleep(3000);
    const scaled = await measure();
    check(!!scaled && Math.abs((scaled.ocrScale || 0) - 2) < 0.01, 'the OCR scale reads 200%', scaled && scaled.ocrScale);
    check(!!scaled && scaled.ocrHeight > base.ocrHeight * 1.5,
      '200% makes the OCR button twice as tall', { before: base.ocrHeight, after: scaled && scaled.ocrHeight });
    check(!!scaled && scaled.ocrFont > base.ocrFont * 1.5,
      'the OCR label scales with the button', { before: base.ocrFont, after: scaled && scaled.ocrFont });

    // Video overlay: hover the hot zone so the buttons appear.
    const hit = await page.evaluate("(() => { const r = document.getElementById('player').getBoundingClientRect(); return { x: r.right - 80, y: r.top + 30 }; })()");
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y, button: 'none' });
    await sleep(900);
    const withVideo = await measure();
    check(Array.isArray(withVideo && withVideo.videoHeights) && withVideo.videoHeights.length > 0,
      'the video buttons appeared', withVideo && withVideo.videoHeights);
    if (withVideo && withVideo.videoHeights && withVideo.videoHeights.length) {
      check(Math.max(...withVideo.videoHeights) >= 28 * 1.5,
        '180% makes the video buttons taller', { heights: withVideo.videoHeights });
      check(Math.abs((withVideo.videoScale || 0) - 1.8) < 0.01, 'the video scale reads 180%', withVideo.videoScale);
    }
  } catch (error) {
    console.error('BUTTON SCALE E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 4) process.exitCode = 1;
}
main();
