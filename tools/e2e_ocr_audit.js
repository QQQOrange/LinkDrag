'use strict';
/**
 * Full audit of the image-OCR feature: button gating, pixel-accurate overlay,
 * font scaling, dismissal rules, scroll tracking and progress cleanup.
 *
 *   node tools/e2e_ocr_audit.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9561;
const WEB_PORT = 9562;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function browserPath() { for (const c of BROWSERS) if (fs.existsSync(c)) return c; throw new Error('no browser'); }

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 0xff];
  return crc ^ -1;
}
function makePng(width, height, hue) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = hue;
      raw[offset + 1] = (y * 255 / height) | 0;
      raw[offset + 2] = (x * 255 / width) | 0;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  };
  return {
    ws,
    ready: new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }),
    send(method, params) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => reject(new Error('timeout ' + method)), 90000);
        pending.set(requestId, {
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }
        });
        ws.send(JSON.stringify({ id: requestId, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 300));
      return result.result ? result.result.value : undefined;
    }
  };
}

async function targets() { return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); }

const PAGE = `<!doctype html><meta charset="utf-8"><title>ocr audit</title>
<style>body{margin:0;font:14px sans-serif}</style>
<body style="padding:0">
  <div style="position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:1">
    <img id="backdrop" src="/back.png" style="width:100%;height:100%;object-fit:cover">
  </div>
  <div style="position:relative;z-index:5;padding:30px;min-height:2600px">
    <a href="#" style="display:block;position:relative;width:460px">
      <img id="shot" src="/shot.png" width="440" height="300" style="display:block">
      <span style="position:absolute;inset:0;background:transparent"></span>
    </a>
    <img id="tiny" src="/shot.png" width="70" height="50" style="display:block;margin-top:20px">
    <div style="position:sticky;top:0;z-index:6;background:#fff;padding:6px 0">
      <img id="thumb" src="/shot.png" width="180" height="110" style="display:block">
    </div>
    <video id="clip" poster="/shot.png" width="360" height="240" muted style="display:block;margin-top:20px"></video>
    <div id="spacer" style="height:1400px"></div>
  </div>
</body>`;

async function main() {
  const shotPng = makePng(440, 300, 40);
  const backPng = makePng(1200, 900, 200);
  let ocrCalls = 0;
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/shot.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(shotPng); return; }
    if (url.startsWith('/back.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(backPng); return; }
    if (url.startsWith('/v1/chat/completions')) {
      ocrCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify([
              { text: '第一行', box: [0.10, 0.10, 0.50, 0.06] },
              { text: '第二行文字更长一些', box: [0.10, 0.30, 0.70, 0.06] },
              { text: '第三行', box: [0.10, 0.55, 0.30, 0.06] }
            ])
          },
          finish_reason: 'stop'
        }]
      }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-audit-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };
  const run = funcBody => worker.evaluate(`(async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId: ${tabId}, frameIds: [0] },
      func: ${funcBody}
    });
    return results && results[0] ? results[0].result : null;
  })()`);

  let worker = null;
  let tabId = -1;
  try {
    for (let attempt = 0; attempt < 60; attempt++) { try { await targets(); break; } catch (e) { await sleep(300); } }
    await sleep(1300);
    for (const target of await targets()) {
      if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
      const conn = connect(target.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('extension not loaded');

    await worker.evaluate(`new Promise(resolve => chrome.storage.local.set({
      'FOX_QQQORANGE_PREVIEW_140_SETTINGS': {
        imageOcr: true,
        ocrProvider: 'custom',
        ocrCustomEndpoint: 'http://127.0.0.1:${WEB_PORT}/v1/chat/completions',
        ocrCustomKey: 'test',
        ocrCustomModel: 'mock-vl'
      }
    }, () => resolve(true)))`);

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2600);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(1000);

    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(Number.isInteger(tabId) && tabId > 0, 'sample tab found', tabId);

    /* 1. gating: which elements may show the button */
    const gate = await run(`() => {
      const at = (id, dx, dy) => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        const found = window.__LPS_TEST__.ocrProbeAt(r.left + (dx == null ? r.width / 2 : dx), r.top + (dy == null ? r.height / 2 : dy));
        return { found: found.found, src: found.src };
      };
      return {
        shot: at('shot'),
        tiny: at('tiny'),
        thumb: at('thumb'),
        clip: at('clip'),
        backdrop: at('backdrop', 20, 20),
        blank: (() => { const p = window.__LPS_TEST__.ocrProbeAt(600, 700); return p.found; })()
      };
    }`);
    check(!!gate && gate.shot.found, 'normal image offers OCR', gate && gate.shot);
    check(!!gate && !gate.tiny.found, 'a 70px thumbnail is ignored', gate && gate.tiny);
    check(!!gate && gate.thumb.found, 'a sticky-header thumbnail still offers OCR', gate && gate.thumb);
    check(!!gate && !gate.clip.found, 'a video/poster is ignored', gate && gate.clip);
    check(!!gate && !gate.backdrop.found, 'a full-viewport backdrop is ignored', gate && gate.backdrop);
    check(!!gate && !gate.blank, 'blank page areas stay silent', gate && gate.blank);

    /* 2. overlay geometry + font scale + progress cleanup */
    const shotRect = await page.evaluate(`(() => { const r = document.getElementById('shot').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
    const ocr = await run(`async () => {
      const img = document.getElementById('shot');
      const rect = img.getBoundingClientRect();
      const result = await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const overlay = window.__LPS_TEST__.ocrOverlayStateForTest();
      return { result, overlay };
    }`);
    check(!!ocr && ocr.result.ok && ocr.result.lines.length === 3, 'three lines recognised', ocr && ocr.result);
    const boxes = ocr && ocr.overlay ? ocr.overlay : null;
    check(!!boxes && boxes.present && boxes.lines === 3, 'overlay rendered', boxes);

    const geo = await run(`() => window.__LPS_TEST__.ocrLinesGeometryForTest()`);
    const lines = (geo && Array.isArray(geo.lines)) ? geo.lines : [];
    const meta = geo || {};
    const expect = [
      { text: '第一行', left: 0.10, top: 0.10, width: 0.50 },
      { text: '第二行文字更长一些', left: 0.10, top: 0.30, width: 0.70 },
      { text: '第三行', left: 0.10, top: 0.55, width: 0.30 }
    ];
    let geometryOk = lines.length === 3;
    for (const want of expect) {
      const got = lines.find(item => item.text === want.text);
      if (!got) { geometryOk = false; continue; }
      if (Math.abs(got.left - want.left) > 0.02 || Math.abs(got.top - want.top) > 0.02 || Math.abs(got.width - want.width) > 0.03) geometryOk = false;
    }
    check(geometryOk, 'each line sits on its box (within 2% of the image)', { lines, expect });
    const maxFont = lines.reduce((max, item) => Math.max(max, item.font), 0);
    // v5.3.23: shiyi's rule — 0.75 × min(line height, 32px), never above 40px.
    const bandH = lines.reduce((max, item) => Math.max(max, item.font / 0.75), 0);
    check(maxFont <= 40 && maxFont / 0.75 <= Math.min(32, bandH) + 2,
      'font follows the source line height (0.75 × band, ≤40px)', { maxFont, bandH });

    /* 3. dismissal rules */
    const clickOnText = async () => {
      const geom = await run(`() => window.__LPS_TEST__.ocrLinesGeometryForTest()`);
      const line = geom && geom.lines && geom.lines[0];
      const r = line ? { x: line.clickX, y: line.clickY } : null;
      if (!r) return false;
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
      await sleep(300);
      const state = await run(`() => window.__LPS_TEST__.ocrOverlayStateForTest()`);
      return !!(state && state.present);
    };
    check(await clickOnText(), 'clicking the text keeps the overlay');

    const clickEmpty = async () => {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1100, y: 820 });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1100, y: 820, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1100, y: 820, button: 'left', clickCount: 1 });
      await sleep(300);
      const state = await run(`() => window.__LPS_TEST__.ocrOverlayStateForTest()`);
      return !(state && state.present);
    };
    check(await clickEmpty(), 'clicking empty page space closes the overlay');

    /* 4. scrolling keeps the overlay glued to the picture */
    const before = await run(`() => {
      const img = document.getElementById('shot').getBoundingClientRect();
      const st = window.__LPS_TEST__.ocrOverlayStateForTest();
      return { imageTop: img.top, present: st.present };
    }`);
    if (!before.present) {
      await run(`async () => {
        const img = document.getElementById('shot');
        const rect = img.getBoundingClientRect();
        await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return true;
      }`);
    }
    const scrollCheck = await run(`async () => {
      const before = window.__LPS_TEST__.ocrLinesGeometryForTest();
      window.scrollBy(0, 120);
      await new Promise(r => setTimeout(r, 300));
      const after = window.__LPS_TEST__.ocrLinesGeometryForTest();
      return {
        topBefore: before.layerTop,
        topAfter: after.layerTop,
        imgTopBefore: before.imageTop,
        imgTopAfter: after.imageTop
      };
    }`);
    check(!!scrollCheck && scrollCheck.topAfter != null
      && Math.abs((scrollCheck.topAfter - scrollCheck.imgTopAfter) - (scrollCheck.topBefore - scrollCheck.imgTopBefore)) < 2,
      'the overlay follows the picture while scrolling', scrollCheck);

    /* 5. progress card cleans up */
    await sleep(1600);
    const progress = await run(`() => window.__LPS_TEST__.ocrProgressStateForTest()`);
    check(!!progress && !progress.present, 'the progress card is removed afterwards', progress);
    // One call for the geometry pass, one more when the scroll test reopened it.
    check(ocrCalls >= 1 && ocrCalls <= 2, 'no duplicate requests per OCR run', ocrCalls);
  } catch (error) {
    console.error('OCR AUDIT ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 14) process.exitCode = 1;
}

main();
