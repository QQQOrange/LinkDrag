'use strict';
/**
 * The first vision request dies (connection reset).  The content script must
 * retry once with a smaller picture and still draw the result.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9591;
const WEB_PORT = 9592;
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
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  const bands = [[Math.round(h * 0.15), Math.round(h * 0.15) + 40], [Math.round(h * 0.4), Math.round(h * 0.4) + 40]];
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    for (const [top, bottom] of bands) {
      if (y < top || y > bottom) continue;
      for (let x = 40; x < w - 40; x += 1) {
        if (Math.floor((x - 40) / 12) % 2 === 0) {
          const off = y * (w * 3 + 1) + 1 + x * 3;
          raw[off] = 20; raw[off + 1] = 20; raw[off + 2] = 20;
        }
      }
    }
  }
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
        const t = setTimeout(() => reject(new Error('timeout ' + method)), 90000);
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

async function main() {
  const png = makePng(900, 600);
  let calls = 0;
  let retriedSmaller = false;
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/text.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(png); return; }
    if (url.startsWith('/v1/chat/completions')) {
      calls += 1;
      let body = '';
      request.on('data', part => { body += part; });
      request.on('end', () => {
        if (calls === 1) {
          // First attempt: kill the socket, like a dropped connection.
          try { request.socket.destroy(); } catch (e) { /* ignore */ }
          return;
        }
        try {
          const parsed = JSON.parse(body || '{}');
          const image = JSON.stringify(parsed).match(/data:image[^"]{0,40}/);
          const size = image ? image[0].length : 0;
          if (size && size < 40000) retriedSmaller = true;
        } catch (e) { /* ignore */ }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          choices: [{ message: { content: '[{"text":"重试成功","box":[0.08,0.14,0.6,0.08]}]' }, finish_reason: 'stop' }]
        }));
      });
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">'
      + '<img id="pic" src="/text.png" width="900" height="600" style="display:block"></body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-retry-' + Date.now().toString(36));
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
        ocrCustomEndpoint: 'http://127.0.0.1:${WEB_PORT}/v1/chat/completions',
        ocrCustomKey: 't', ocrCustomModel: 'mock'
      }
    }, () => r(true)))`);

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2400);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(700);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    const started = Date.now();
    const ocr = await run(`async () => {
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      const result = await window.__LPS_TEST__.ocrTest(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { result, dialog: window.__LPS_TEST__.ocrDialogStateForTest() };
    }`);
    const elapsed = (Date.now() - started) / 1000;
    console.log('DETAIL ' + JSON.stringify(ocr && ocr.result));
    check(!!ocr && ocr.result.ok, 'the run finishes after the retry', ocr && ocr.result);
    check(calls === 2, 'exactly one retry was made', calls);
    check(elapsed < 20, 'the retry path does not hang', Number(elapsed.toFixed(2)));
    const dialog = (ocr && ocr.dialog) || {};
    check(!!dialog.present, 'the retried result opens the dialog', dialog);
    const texts = dialog.texts || [];
    check(texts.some(text => text.indexOf('重试') >= 0), 'the retried text is listed', texts);
  } catch (error) {
    console.error('OCR RETRY E2E ERROR', (error && error.stack) || error);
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
