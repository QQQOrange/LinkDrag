'use strict';
/** Baidu already returns one box per line: the dialog must keep them separate. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9605;
const WEB_PORT = 9606;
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
  // four dark bands so the local projection finds four lines as well
  const bands = [[60, 100], [140, 180], [220, 260], [300, 340]];
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    for (const [top, bottom] of bands) {
      if (y < top || y > bottom) continue;
      for (let x = 60; x < w - 60; x += 1) {
        if (Math.floor((x - 60) / 14) % 2 === 0) {
          const off = y * (w * 3 + 1) + 1 + x * 3;
          raw[off] = 25; raw[off + 1] = 25; raw[off + 2] = 25;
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

async function main() {
  const png = makePng(640, 400);
  let wordsOnly = false;
  const words = [
    { words: '第一行百度结果', location: { left: 60, top: 60, width: 300, height: 40 } },
    { words: '第二行百度结果', location: { left: 60, top: 140, width: 300, height: 40 } },
    { words: '第三行百度结果', location: { left: 60, top: 220, width: 300, height: 40 } },
    { words: '第四行百度结果', location: { left: 60, top: 300, width: 300, height: 40 } }
  ];
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/pic.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(png); return; }
    if (url.startsWith('/oauth/2.0/token')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'mock-token' }));
      return;
    }
    if (url.startsWith('/rest/2.0/ocr/v1/general')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      // Phase 2 asks for the words-only shape (no location), like a
      // general_basic answer: the window must still list one line per word.
      if (String(url).indexOf('basic') >= 0 || wordsOnly) {
        response.end(JSON.stringify({
          direction: 0,
          words_result: words.map(item => ({ words: item.words })),
          words_result_num: words.length
        }));
        return;
      }
      response.end(JSON.stringify({ words_result_num: words.length, words_result: words }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">'
      + '<img id="pic" src="/pic.png" width="640" height="400" style="display:block"></body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-bd-' + Date.now().toString(36));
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
        imageOcr: true, ocrProvider: 'baidu',
        ocrBaiduKey: 'k', ocrBaiduSecret: 's',
        ocrBaiduEndpoint: 'http://127.0.0.1:${WEB_PORT}'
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

    const state = await run(`async () => {
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      await window.__LPS_TEST__.ocrTest(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return window.__LPS_TEST__.ocrDialogStateForTest();
    }`);
    check(!!state && state.present, 'the dialog opens', state);
    check(!!state && state.rows === 4, 'Baidu lines stay one per row', state && state.texts);
    const expected = words.map(item => item.words);
    check(!!state && JSON.stringify(state.texts) === JSON.stringify(expected),
      'the text is neither merged nor split', state && state.texts);

    // Phase 2: the provider answers words WITHOUT boxes.
    wordsOnly = true;
    const fallback = await run(`async () => {
      const img = document.getElementById('pic');
      img.src = '/pic.png?v=2';
      await new Promise(r => { img.onload = r; setTimeout(r, 800); });
      const rect = img.getBoundingClientRect();
      await window.__LPS_TEST__.ocrTest(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return window.__LPS_TEST__.ocrDialogStateForTest();
    }`);
    check(!!fallback && fallback.present, 'a words-only answer still opens the window', fallback);
    check(!!fallback && fallback.rows === 4, 'each word becomes its own row', fallback && fallback.texts);
  } catch (error) {
    console.error('BAIDU LINES E2E ERROR', (error && error.stack) || error);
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
