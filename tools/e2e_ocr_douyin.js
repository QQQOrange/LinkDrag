'use strict';
/**
 * Douyin feed layout: a full-bleed <video> behind a comment panel that holds
 * thumbnails.  Comment pictures must offer OCR; the player itself must not.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9631;
const WEB_PORT = 9632;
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

// Douyin-ish: fixed feed video behind, a comment panel above it with thumbnails.
const PAGE = `<!doctype html><meta charset="utf-8"><title>douyin comment probe</title>
<body style="margin:0;background:#111;font:14px sans-serif">
  <video id="feed" poster="/big.png" style="position:fixed;left:0;top:0;width:100vw;height:100vh;object-fit:contain" muted></video>
  <div style="position:fixed;right:0;top:0;width:420px;height:100vh;background:#fff;overflow:auto;z-index:5">
    <div style="padding:12px">
      <p style="margin:0 0 8px">评论 128</p>
      <div id="thread" style="display:flex;gap:8px;margin-bottom:12px">
        <img id="avatar" src="/small.png" width="36" height="36" style="border-radius:50%">
        <img id="comment" src="/small.png" width="112" height="84" style="display:block">
      </div>
      <img id="bigcomment" src="/big.png" width="380" height="285" style="display:block">
    </div>
  </div>
</body>`;

async function main() {
  const big = makePng(640, 480);
  const small = makePng(112, 84);
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/big.png')) { response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); response.end(big); return; }
    if (url.startsWith('/small.png')) { response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); response.end(small); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-dy-' + Date.now().toString(36));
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
      const hit = id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        const res = window.__LPS_TEST__.ocrProbeAt(r.left + r.width / 2, r.top + r.height / 2);
        return { found: !!res.found, size: [Math.round(r.width), Math.round(r.height)], id };
      };
      return {
        comment: hit('comment'),
        bigcomment: hit('bigcomment'),
        avatar: hit('avatar'),
        state: window.__LPS_TEST__.ocrButtonStateForTest()
      };
    }`);
    check(!!probe && probe.comment.found, 'a comment thumbnail offers OCR', probe && probe.comment);
    check(!!probe && probe.bigcomment.found, 'a large comment picture offers OCR', probe && probe.bigcomment);
    check(!!probe && !probe.avatar.found, 'a 36px avatar stays ignored', probe && probe.avatar);
    check(!!probe && probe.state.visible, 'the OCR button is visible', probe && probe.state);

    // The player itself must still be excluded.
    const onPlayer = await run(`() => {
      const v = document.getElementById('feed').getBoundingClientRect();
      const res = window.__LPS_TEST__.ocrProbeAt(v.left + 40, v.top + v.height / 2);
      return { found: !!res.found };
    }`);
    check(!!onPlayer && !onPlayer.found, 'the video area itself offers no OCR', onPlayer);
  } catch (error) {
    console.error('DOUYIN OCR E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 5) process.exitCode = 1;
}
main();
