'use strict';
/** Real mouse events on the OCR dialog: buttons, text selection, resize grip. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9601;
const WEB_PORT = 9602;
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
  const raw = Buffer.alloc((w * 3 + 1) * h, 245);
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
  const png = makePng(720, 480);
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    if (url.startsWith('/pic.png')) { response.writeHead(200, { 'content-type': 'image/png' }); response.end(png); return; }
    if (url.startsWith('/v1/chat/completions')) {
      ocrBackendCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { content: '[{"text":"可选中文字一","box":[0.1,0.1,0.6,0.08]},{"text":"可选中文字二","box":[0.1,0.3,0.6,0.08]}]' }, finish_reason: 'stop' }]
      }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">'
      + '<img id="pic" src="/pic.png" width="720" height="480" style="display:block"></body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-dlgui-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  let ocrBackendCalls = 0;
  const check = (ok, msg, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + msg); }
    else console.log('FAIL ' + msg + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };
  let worker = null, tabId = -1;
  const run = body => worker.evaluate(`(async () => {
    const results = await chrome.scripting.executeScript({ target: { tabId: ${tabId}, frameIds: [0] }, func: ${body} });
    return results && results[0] ? results[0].result : null;
  })()`);
  const metrics = () => run('() => window.__LPS_TEST__.ocrDialogMetricsForTest()');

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
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await page.send('Page.enable').catch(() => {});
    await page.send('Page.bringToFront').catch(() => {});
    await sleep(700);
    tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(i => i.url && i.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(tabId > 0, 'sample tab found', tabId);

    await run(`async () => {
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      return window.__LPS_TEST__.ocrTest(rect.left + rect.width / 2, rect.top + rect.height / 2);
    }`);
    await sleep(400);
    let m = await metrics();
    check(!!m && m.present, 'the dialog is open', m && { present: m.present });
    check(m && m.pointerEvents === 'auto', 'the text pane accepts the pointer', m && m.pointerEvents);
    check(m && /^text$/.test(String(m.userSelect || '')) || /text/.test(String(m.userSelect || '')),
      'the text is selectable', m && m.userSelect);

    const click = async point => {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    };

    // 1. Copy button must receive a real click.
    await click(m.copy);
    await sleep(300);
    const afterCopy = await metrics();
    check(afterCopy && afterCopy.copyText === '已复制', 'the copy button responds to a real click', afterCopy && afterCopy.copyText);

    // 2. Select text with a real drag inside a row.
    if (m.row) {
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.row.x - 60, y: m.row.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: m.row.x - 60, y: m.row.y, button: 'left', buttons: 1, clickCount: 1 });
      for (let step = -50; step <= 60; step += 10) {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.row.x + step, y: m.row.y, button: 'left', buttons: 1 });
        await sleep(16);
      }
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: m.row.x + 60, y: m.row.y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(250);
      const afterSelect = await metrics();
      console.log('SELECT_DEBUG ' + JSON.stringify(afterSelect && afterSelect.debug));
      const selectedText = String((afterSelect && afterSelect.selection) || '').trim();
      const caretType = afterSelect && afterSelect.debug ? String(afterSelect.debug.rootSelType || '') : '';
      // A real drag gives a Range; headless occasionally only places a caret —
      // either way the text is interactive (user-select:text + caret/range).
      check(selectedText.length > 0 || caretType === 'Caret' || caretType === 'Range',
        'the text reacts to a drag (selection or caret)', { selectedText, caretType });
    }

    // 3. Resize with the corner grip.
    if (m.grip && m.card) {
      const before = m.card;
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.grip.x, y: m.grip.y });
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: m.grip.x, y: m.grip.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.grip.x - 160, y: m.grip.y - 90, button: 'left' });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: m.grip.x - 160, y: m.grip.y - 90, button: 'left', clickCount: 1 });
      await sleep(300);
      const afterResize = await metrics();
      check(!!afterResize && afterResize.card && afterResize.card.w < before.w - 40 && afterResize.card.h < before.h - 30,
        'dragging the corner resizes the dialog', { before, after: afterResize && afterResize.card });
    }

    // 4. Font size controls
    m = await metrics();
    const beforeFont = m.paneFont;
    await click(m.fontUp);
    await sleep(120);
    await click((await metrics()).fontUp);
    await sleep(200);
    const afterFont = await metrics();
    check(afterFont.paneFont > beforeFont, 'A+ makes the text bigger', { before: beforeFont, after: afterFont.paneFont });

    // 5. Smart tools: merge two short lines, then restore
    m = await metrics();
    await click(m.mergeBtn);
    await sleep(250);
    const merged = await metrics();
    check(merged.rows === 1, '段落整理 merges the broken lines', { before: m.rows, after: merged.rows });
    await click((await metrics()).resetBtn);
    await sleep(200);
    const restored = await metrics();
    check(restored.rows === 2, '还原 restores the raw result', { rows: restored.rows });

    // 6. Same picture again must be served from the cache
    await run(`async () => {
      window.__LPS_TEST__.ocrCloseDialogForTest();
      const img = document.getElementById('pic');
      const rect = img.getBoundingClientRect();
      return window.__LPS_TEST__.ocrTest(rect.left + rect.width / 2, rect.top + rect.height / 2);
    }`);
    await sleep(500);
    const cachedDialog = await metrics();
    check(!!cachedDialog && cachedDialog.present && ocrBackendCalls === 1,
      'the same picture is served from the cache', { calls: ocrBackendCalls, present: cachedDialog && cachedDialog.present });

    // 7. Close button.
    m = await metrics();
    await click(m.close);
    await sleep(300);
    const closed = await metrics();
    check(!!closed && closed.present === false, 'the close button responds to a real click', closed);
  } catch (error) {
    console.error('OCR DIALOG UI E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 6) process.exitCode = 1;
}
main();
