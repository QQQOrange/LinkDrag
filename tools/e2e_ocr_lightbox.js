'use strict';
/** Douyin image viewer: a full-screen overlay picture must still offer OCR. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9641;
const WEB_PORT = 9642;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function browserPath() { for (const c of BROWSERS) if (fs.existsSync(c)) return c; throw new Error('no browser'); }

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff];
  return crc ^ -1;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}
function makePng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h, 250);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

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

// Douyin-like viewer: fixed full-screen container + scrim + a near-full image.
const PAGE = `<!doctype html><meta charset="utf-8"><title>lightbox probe</title>
<body style="margin:0;background:#111">
  <div id="page" style="padding:40px;color:#fff">评论区内容</div>
  <div class="swiper-container" role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,.92);z-index:50;display:flex;align-items:center;justify-content:center">
    <div class="swiper-slide" style="position:relative">
      <img id="viewer" src="/big.png" style="max-width:96vw;max-height:96vh;display:block">
      <div id="swipe" style="position:absolute;inset:0;background:transparent"></div>
    </div>
  </div>
</body>`;

async function main() {
  const big = makePng(1200, 1600);
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/big.png')) { response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); response.end(big); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-lb-' + Date.now().toString(36));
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
      'FOX_QQQORANGE_PREVIEW_140_SETTINGS': { imageOcr: true, ocrProvider: 'custom' }
    }, () => r(true)))`);

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2500);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(1200);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    const probe = await run(`() => {
      const img = document.getElementById('viewer');
      const r = img.getBoundingClientRect();
      // The pointer really lands on the transparent swipe layer above it.
      const topmost = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const res = window.__LPS_TEST__.ocrProbeAt(r.left + r.width / 2, r.top + r.height / 2);
      return {
        found: !!res.found,
        size: [Math.round(r.width), Math.round(r.height)],
        topmost: topmost ? (topmost.id || topmost.tagName) : '',
        state: window.__LPS_TEST__.ocrButtonStateForTest()
      };
    }`);
    check(!!probe && probe.topmost === 'swipe', 'the pointer is on the gesture layer, not the image', probe && probe.topmost);
    check(!!probe && probe.found, 'the full-screen viewer picture offers OCR', probe && probe.size);
    check(!!probe && probe.state && probe.state.visible, 'the OCR button appears on it', probe && probe.state);

    // A plain full-bleed background without any dialog wrapper is still skipped.
    const backdrop = await run(`() => {
      const img = document.getElementById('viewer');
      // A page background is a fixed/absolute layer with NO dialog semantics,
      // reached through the body (the wrapper we tested above is a real dialog).
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;inset:0;z-index:20;background:transparent';
      const clone = document.createElement('img');
      clone.id = 'plainback';
      clone.src = img.src;
      clone.style.cssText = 'width:100vw;height:100vh;object-fit:cover;display:block';
      wrap.appendChild(clone);
      document.body.appendChild(wrap);
      document.querySelector('.swiper-container').remove();
      const r = clone.getBoundingClientRect();
      const res = window.__LPS_TEST__.ocrProbeAt(r.left + r.width / 2, r.top + r.height / 2);
      return { found: !!res.found, size: [Math.round(r.width), Math.round(r.height)] };
    }`);
    check(!!backdrop && !backdrop.found, 'a plain full-viewport backdrop stays excluded', backdrop);
  } catch (error) {
    console.error('LIGHTBOX OCR E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 3) process.exitCode = 1;
}
main();
