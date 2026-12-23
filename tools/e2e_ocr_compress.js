'use strict';
/** The local compressor must shrink a big picture quickly, on-device. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9607;
const WEB_PORT = 9608;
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
function makeNoisyPng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x += 1) {
      const off = row + 1 + x * 3;
      raw[off] = (x * 7 + y * 13) & 0xff;
      raw[off + 1] = (x * 11 + y * 3) & 0xff;
      raw[off + 2] = (x * 5 + y * 17) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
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
  const png = makeNoisyPng(2400, 1600);
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/big.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(png); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">'
      + '<img id="pic" src="/big.png" width="900" height="600" style="display:block"></body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-cmp-' + Date.now().toString(36));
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

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2400);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await sleep(800);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    const result = await run(`async () => {
      const img = document.getElementById('pic');
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const source = canvas.toDataURL('image/png');
      const vision = await window.__LPS_TEST__.ocrCompressForTest(source, 'siliconflow');
      const baidu = await window.__LPS_TEST__.ocrCompressForTest(source, 'baidu');
      return { sourceBytes: Math.round(source.length * 0.75), vision, baidu };
    }`);
    check(!!result, 'the compressor runs', result && { sourceBytes: result.sourceBytes });
    check(!!result && result.vision.bytes > 0 && result.vision.bytes <= 700 * 1024
      && result.baidu.bytes <= 900 * 1024,
      'both payloads fit their byte budget', result && { vision: result.vision.bytes, baidu: result.baidu.bytes });
    check(!!result && result.vision.width <= 800 && result.baidu.width <= 1120,
      'dimensions follow the provider limit', result && { vision: result.vision.width, baidu: result.baidu.width });
    check(!!result && result.vision.ms < 700 && result.baidu.ms < 700,
      'compression is fast (under 700ms each)', result && { vision: result.vision.ms, baidu: result.baidu.ms });
  } catch (error) {
    console.error('OCR COMPRESS E2E ERROR', (error && error.stack) || error);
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
