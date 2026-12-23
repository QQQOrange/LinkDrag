'use strict';
/**
 * Projection-profile line detection: the picture has three known text bands and
 * the OCR mock deliberately returns coarse boxes.  The overlay must land on the
 * real bands, not on the model's guesses.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9571;
const WEB_PORT = 9572;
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
/** White 600×400 picture with three dark "text" bars at known rows. */
function makeTextPng() {
  const w = 600, h = 400;
  const bands = [[30, 80], [150, 200], [270, 320]];
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 3 + 1)] = 0;
    for (const [top, bottom] of bands) {
      if (y < top || y > bottom) continue;
      for (let x = 40; x < 540; x += 1) {
        // short dashes look like glyphs and keep the projection realistic
        if (Math.floor((x - 40) / 14) % 2 === 0) {
          const off = y * (w * 3 + 1) + 1 + x * 3;
          raw[off] = 20; raw[off + 1] = 20; raw[off + 2] = 20;
        }
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return { png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]), bands };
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
  const { png, bands } = makeTextPng();
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/text.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(png); return; }
    if (url.startsWith('/v1/chat/completions')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify([
              { text: '第一段文字', box: [0.05, 0.02, 0.90, 0.20] },
              { text: '第二段文字', box: [0.05, 0.30, 0.90, 0.20] },
              { text: '第三段文字', box: [0.05, 0.60, 0.90, 0.20] }
            ])
          }, finish_reason: 'stop'
        }]
      }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">'
      + '<img id="pic" src="/text.png" width="600" height="400" style="display:block">'
      + '</body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-lines-' + Date.now().toString(36));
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
        ocrOverlayStyle: 'cover', ocrFontScale: 72, ocrOverlayOpacity: 85,
        ocrCustomEndpoint: 'http://127.0.0.1:${WEB_PORT}/v1/chat/completions',
        ocrCustomKey: 't', ocrCustomModel: 'mock'
      }
    }, () => r(true)))`);

    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2500);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(800);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    const detected = await run(`() => window.__LPS_TEST__.ocrDetectLinesForTest('pic')`);
    const lines = (detected && detected.lines) || [];
    check(lines.length === 3, 'the projection finds exactly three text lines', lines.map(l => [l.y.toFixed(3), l.h.toFixed(3)]));
    const expected = bands.map(([top, bottom]) => ({ y: top / 400, h: (bottom - top) / 400 }));
    let geometryOk = lines.length === 3;
    expected.forEach((want, index) => {
      const got = lines[index];
      if (!got) { geometryOk = false; return; }
      if (Math.abs(got.y - want.y) > 0.02 || Math.abs(got.h - want.h) > 0.03) geometryOk = false;
    });
    check(geometryOk, 'each detected band matches the drawn rows (±2%)', { got: lines, want: expected });

    const ocr = await run(`async () => {
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      const result = await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const geom = window.__LPS_TEST__.ocrLinesGeometryForTest();
      return { result, geom };
    }`);
    check(!!ocr && ocr.result.ok && ocr.result.lines.length === 3, 'three lines are rendered', ocr && ocr.result);
    const placed = (ocr && ocr.geom && ocr.geom.lines) || [];
    let snappedOk = placed.length === 3;
    expected.forEach((want, index) => {
      const got = placed[index];
      if (!got) { snappedOk = false; return; }
      // The rendered line must start on the detected band (not the model's box,
      // which started at 0.02 / 0.30 / 0.60).
      if (Math.abs(got.top - want.y) > 0.02) snappedOk = false;
    });
    check(snappedOk, 'coarse model boxes are snapped onto the real lines', { placed: placed.map(l => ({ top: Number(l.top.toFixed(3)), font: l.font })), want: expected });
    const maxFont = placed.reduce((max, item) => Math.max(max, item.font), 0);
    // Bands are 50px tall on a 600×400 picture: est = min(50, 32) = 32 → 24px.
    const expectedFont = 0.75 * Math.min(50, 32);
    check(maxFont <= 40 && Math.abs(maxFont - expectedFont) <= 2,
      'font follows the detected line height (0.75 × band)', { maxFont, expectedFont, imageH: ocr.geom.imageH });
    // shiyi-overlay-trans / A9T9 both paint the original text area with the
    // paper colour before drawing the new text.
    const backgrounds = placed.map(item => String(item.background || ''));
    const looksWhite = backgrounds.every(value => {
      const m = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      return Number(m[1]) >= 235 && Number(m[2]) >= 235 && Number(m[3]) >= 235;
    });
    check(backgrounds.length === 3 && looksWhite, 'each line is covered with the sampled paper colour', backgrounds);
  } catch (error) {
    console.error('OCR LINES E2E ERROR', (error && error.stack) || error);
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
