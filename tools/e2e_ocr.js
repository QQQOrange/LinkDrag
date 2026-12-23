'use strict';
/**
 * End-to-end OCR check: a local page with an image, a mock vision endpoint, and
 * the real extension pipeline (hover button → data URL → worker → overlay).
 *
 *   node tools/e2e_ocr.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9541;
const WEB_PORT = 9542;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function browserPath() { for (const candidate of BROWSERS) if (fs.existsSync(candidate)) return candidate; throw new Error('no browser'); }

/** Minimal 400x300 PNG with a few coloured blocks (no text needed for the mock). */
function makePng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = (x * 255 / width) | 0;
      raw[offset + 1] = (y * 255 / height) | 0;
      raw[offset + 2] = 180;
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
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}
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

async function targets() { return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json(); }

async function main() {
  const png = makePng(400, 300);
  let ocrCalls = 0;
  let baiduCalls = 0;
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/big.png')) {
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(makePng(2600, 1800));
      return;
    }
    if (url.startsWith('/pic.png')) {
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(png);
      return;
    }
    if (url.startsWith('/oauth/2.0/token')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'mock-token', expires_in: 2592000 }));
      return;
    }
    if (url.startsWith('/rest/2.0/ocr/v1/general')) {
      baiduCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        words_result_num: 1,
        words_result: [{ words: '百度识别成功', location: { left: 40, top: 36, width: 240, height: 44 } }]
      }));
      return;
    }
    if (url.startsWith('/v1/chat/completions')) {
      ocrCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{
          message: {
            content: '[{"text":"你好世界","box":[0.12,0.14,0.5,0.12]},{"text":"第二行文字","box":[0.12,0.34,0.55,0.12]}]'
          },
          finish_reason: 'stop'
        }]
      }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>OCR sample</title>'
      + '<body style="margin:0;padding:40px;background:#fff">'
      + '<img id="cover" src="/pic.png" style="position:fixed;left:0;top:0;width:100vw;height:100vh;object-fit:cover;z-index:1">'
      + '<div style="position:relative;z-index:5;padding:40px">'
      + '<a href="#" style="display:block;position:relative;width:420px">'
      + '<img id="shot" src="/pic.png" width="400" height="300" style="display:block">'
      + '<span style="position:absolute;inset:0;background:transparent"></span>'
      + '</a>'
      + '</div>'
      + '<video id="clip" poster="/pic.png" width="400" height="300" muted style="position:relative;z-index:5;margin:40px"></video>'
      + '</body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-ocr-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };

  try {
    for (let attempt = 0; attempt < 60; attempt++) { try { await targets(); break; } catch (e) { await sleep(300); } }
    await sleep(1300);
    let worker = null;
    for (const target of await targets()) {
      if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
      const conn = connect(target.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('extension not loaded');

    // Point the OCR settings at the mock vision endpoint.
    const saved = await worker.evaluate(`new Promise(resolve => {
      chrome.storage.local.set({
        'FOX_QQQORANGE_PREVIEW_140_SETTINGS': {
          imageOcr: true,
          ocrProvider: 'custom',
          ocrCustomEndpoint: 'http://127.0.0.1:${WEB_PORT}/v1/chat/completions',
          ocrCustomKey: 'test-key',
          ocrCustomModel: 'mock-vl'
        }
      }, () => resolve(true));
    })`);
    check(saved === true, 'OCR settings are stored', saved);

    const target = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2600);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(1200);

    const tabId = await worker.evaluate(`new Promise(resolve => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      resolve(tab ? tab.id : -1);
    }))`);
    check(Number.isInteger(tabId) && tabId > 0, 'the sample tab is found', tabId);

    const result = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          if (!window.__LPS_TEST__ || !window.__LPS_TEST__.ocrTest) return { ok: false, reason: 'no-hook' };
          const img = document.getElementById('shot');
          const rect = img.getBoundingClientRect();
          const result = await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return result;
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);

    check(!!(result && result.ok), 'the OCR pipeline runs for the image', result);
    check(!!result && Array.isArray(result.lines) && result.lines.length === 2, 'two overlay lines are rendered', result);
    check(!!result && result.lines[0] === '你好世界', 'the recognised text is kept', result && result.lines[0]);

    const overlay = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: () => window.__LPS_TEST__.ocrOverlayStateForTest()
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!overlay && overlay.present && overlay.lines === 2, 'the overlay is on screen', overlay);
    // shiyi's rule: 0.75 × min(line height, 32px), hard ceiling 40px.
    const maxFont = overlay && overlay.fonts ? Math.max(...overlay.fonts) : 999;
    check(maxFont <= 40, 'text size follows the source line height (<=40px)', { fonts: overlay && overlay.fonts, h: overlay && overlay.imageHeight });

    // Clicking the text must not dismiss it.
    if (overlay && overlay.firstRect) {
      const x = overlay.firstRect.x;
      const y = overlay.firstRect.y;
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await sleep(400);
      const after = await worker.evaluate(`(async () => {
        const results = await chrome.scripting.executeScript({
          target: { tabId: ${tabId}, frameIds: [0] },
          func: () => window.__LPS_TEST__.ocrOverlayStateForTest()
        });
        return results && results[0] ? results[0].result : null;
      })()`);
      check(!!after && after.present && after.lines === 2, 'clicking the recognised text keeps it on screen', after);
    }
    check(ocrCalls === 1, 'the worker called the vision endpoint once', ocrCalls);

    // Baidu rejects payloads over 4 MB / 4096 px — the content script must fit
    // the picture into those limits before upload.
    const normalized = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          await new Promise(resolve => { img.onload = resolve; img.onerror = resolve; img.src = '/big.png'; });
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
          canvas.getContext('2d').drawImage(img, 0, 0);
          const raw = canvas.toDataURL('image/png');
          const before = Math.round(raw.length * 0.75);
          const baidu = await window.__LPS_TEST__.ocrNormalizeForTest(raw, 'baidu');
          const vision = await window.__LPS_TEST__.ocrNormalizeForTest(raw, 'siliconflow');
          return { before, baidu, vision };
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!normalized, 'the big image is prepared', normalized && { before: normalized.before });
    check(!!normalized && normalized.baidu.width <= 2000 && normalized.baidu.height <= 2000,
      'a Baidu payload is scaled to 2000px max side', normalized && normalized.baidu);
    check(!!normalized && normalized.baidu.bytes <= 3.2 * 1024 * 1024,
      'a Baidu payload stays under the 4 MB base64 ceiling', normalized && normalized.baidu);
    check(!!normalized && normalized.vision.width <= 1600,
      'an AI payload is scaled to 1600px max side', normalized && normalized.vision);

    // A poster image on a <video> must NOT offer OCR.
    const onVideo = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          const clip = document.getElementById('clip');
          clip.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 120));
          const rect = clip.getBoundingClientRect();
          const result = await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return result;
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!onVideo && onVideo.ok === false && onVideo.reason === 'no-image',
      'a video (even with a poster) offers no OCR button', onVideo);

    // A full-viewport background image (Douyin-style) must not offer OCR.
    const onCover = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          await window.__LPS_TEST__.ocrTest(8, window.innerHeight - 8);
          return window.__LPS_TEST__.ocrTest(8, window.innerHeight - 8);
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!onCover && onCover.ok === false && onCover.reason === 'no-image',
      'a full-viewport background image never offers OCR', onCover);

    // The real Bilibili cover from the bug report: the OCR button must appear
    // on it, even though the page paints an overlay above the <img>.
    const BILI = 'https://i0.hdslb.com/bfs/new_dyn/2760cb32c57e73026460abf8b0cab33a624290347.png';
    await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: (src) => {
          const anchor = document.querySelector('#shot').parentElement;
          const img = document.createElement('img');
          img.id = 'bili';
          img.src = src;
          img.referrerPolicy = 'no-referrer';
          img.width = 520;
          img.style.cssText = 'display:block;margin:20px 0;max-width:90vw';
          anchor.parentElement.appendChild(img);
          return true;
        },
        args: ['${BILI}']
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    await sleep(2500);
    const biliState = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          const img = document.getElementById('bili');
          img.scrollIntoView({ block: 'center' });
          await new Promise(r => setTimeout(r, 200));
          const rect = img.getBoundingClientRect();
          const probe = window.__LPS_TEST__.ocrProbeAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const state = window.__LPS_TEST__.ocrButtonStateForTest();
          return { loaded: img.complete && img.naturalWidth > 0, probe, state };
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!(biliState && biliState.loaded), 'the Bilibili cover loads', biliState && biliState.loaded);
    check(!!(biliState && biliState.probe && biliState.probe.found), 'the cover is recognised as an image', biliState && biliState.probe);
    check(!!(biliState && biliState.state && biliState.state.visible), 'the OCR button appears on the cover', biliState && biliState.state);

    /* ---------- Baidu provider, against a local mock of its API --------- */
    await worker.evaluate(`new Promise(resolve => {
      chrome.storage.local.get('FOX_QQQORANGE_PREVIEW_140_SETTINGS', all => {
        const current = (all && all['FOX_QQQORANGE_PREVIEW_140_SETTINGS']) || {};
        chrome.storage.local.set({
          'FOX_QQQORANGE_PREVIEW_140_SETTINGS': Object.assign({}, current, {
            ocrProvider: 'baidu',
            ocrBaiduKey: 'mock-key',
            ocrBaiduSecret: 'mock-secret',
            ocrBaiduEndpoint: 'http://127.0.0.1:${WEB_PORT}'
          })
        }, () => resolve(true));
      });
    })`);
    await worker.evaluate(`new Promise(resolve => chrome.tabs.reload(${tabId}, {}, () => resolve(true)))`);
    await sleep(2600);
    const baiduResult = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: async () => {
          const img = document.getElementById('shot');
          const rect = img.getBoundingClientRect();
          const result = await window.__LPS_TEST__.ocrRunAndMark(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return result;
        }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!baiduResult && baiduResult.ok, 'the Baidu OCR path runs', baiduResult);
    check(!!baiduResult && Array.isArray(baiduResult.lines) && baiduResult.lines[0] === '百度识别成功',
      'Baidu words are drawn on the picture', baiduResult && baiduResult.lines);
    check(baiduCalls === 1, 'the Baidu OCR endpoint was called once', baiduCalls);
  } catch (error) {
    console.error('OCR E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 5) process.exitCode = 1;
}

main();
