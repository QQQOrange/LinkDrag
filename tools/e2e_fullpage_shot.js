'use strict';
/**
 * Full-page long screenshot: clicking "整页长截图" must scroll the whole page,
 * capture every viewport and stitch a PNG taller than one screen.
 *
 * Usage: node tools/e2e_fullpage_shot.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9497;
const WEB_PORT = 8103;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Tall page: fixed header (must NOT repeat in the long image) plus coloured
// bands so the stitched output is easy to reason about.
const BANDS = Array.from({ length: 10 }, (_, index) => {
  const hue = index * 36;
  return `<section class="band" style="background:hsl(${hue} 70% 88%)"><h2>第 ${index + 1} 段</h2><p>${'这一段用来撑高页面，验证整页长截图会从头截到尾。'.repeat(4)}</p></section>`;
}).join('\n');

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>整页截图测试页</title>
<style>body{margin:0;font:16px/1.7 system-ui;color:#222}
.fixed{position:fixed;top:0;left:0;right:0;height:56px;background:#1f2937;color:#fff;display:flex;align-items:center;padding:0 20px;z-index:10}
main{padding:80px 24px 40px}
.band{padding:28px;margin:18px 0;border-radius:12px}
h2{margin:0 0 8px}</style></head><body>
<div class="fixed">固定页头（长图里只需出现一次）</div>
<main>${BANDS}</main>
</body></html>`;

function browserPath() {
  for (const candidate of BROWSERS) if (fs.existsSync(candidate)) return candidate;
  throw new Error('no Chromium/Edge binary found');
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
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return {
    ws,
    ready,
    send(method, params) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('CDP timeout: ' + method)); }, 25000);
        pending.set(requestId, {
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }
        });
        ws.send(JSON.stringify({ id: requestId, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(result.exceptionDetails).slice(0, 300));
      return result.result ? result.result.value : undefined;
    }
  };
}

async function targets() { return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json(); }
async function openTarget(url) {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' });
  return response.json();
}

async function findLinkDragWorker() {
  for (const target of await targets()) {
    if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
    const conn = connect(target.webSocketDebuggerUrl);
    let keep = false;
    try {
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') {
        keep = true;
        return { id: new URL(target.url).host, conn };
      }
    } catch (e) { /* built-in extension */ } finally {
      if (!keep) { try { conn.ws.close(); } catch (e) { /* ignore */ } }
    }
  }
  return null;
}

/** PNG pixel size from the IHDR chunk. */
function pngSize(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.length < 24 || buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), bytes: buffer.length };
}

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-fullshot-' + Date.now().toString(36));
  const downloadDir = path.join(profile, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  // LPS_HEADED=1 runs a real window: captureVisibleTab behaves differently
  // when the tab is not the focused, visible tab of a real window.
  const headed = process.env.LPS_HEADED === '1';
  const child = spawn(browserPath(), [
    ...(headed ? ['--window-position=0,0', '--window-size=1000,900'] : ['--headless=new']),
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail ? ' :: ' + JSON.stringify(detail) : ''));
  };

  try {
    for (let index = 0; index < 60; index++) {
      try { await targets(); break; } catch (e) { await sleep(300); }
    }
    await sleep(1200);
    const worker = await findLinkDragWorker();
    if (!worker) throw new Error('LinkDrag extension not loaded');

    const pageTarget = await openTarget(`http://127.0.0.1:${WEB_PORT}/`);
    await sleep(2600);
    const page = connect(pageTarget.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Browser.grantPermissions', {
      origin: `http://127.0.0.1:${WEB_PORT}`,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
    }).catch(() => {});
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await sleep(400);

    const metrics = await page.evaluate('({ scroll: document.documentElement.scrollHeight, view: window.innerHeight, host: !!document.querySelector("[data-ldp-host]") })');
    check(metrics && metrics.scroll > metrics.view * 2, 'the test page is taller than one viewport', metrics);

    const tabs = await worker.conn.evaluate('new Promise(resolve => chrome.tabs.query({}, tabs => resolve(tabs || [])))');
    const tab = tabs.find(item => item.url && item.url.indexOf('127.0.0.1:' + WEB_PORT) >= 0);
    if (!tab) throw new Error('test tab not found');

    const reply = await worker.conn.evaluate(`new Promise(resolve => chrome.tabs.sendMessage(${tab.id}, { namespace: 'LPS_EXT', type: 'ldp:capture-fullpage' }, response => resolve(response || { ok: false })))`);
    check(reply && reply.ok, 'the full-page screenshot action is accepted', reply);

    // The long image now goes to the clipboard instead of the download folder.
    await sleep(1800);
    const saved = await worker.conn.evaluate(`new Promise(resolve => chrome.downloads.search({ limit: 6, orderBy: ['-startTime'] }, items => resolve(items || [])))`);
    const pngDownloads = (saved || []).filter(item => /\.png$/i.test(String(item.filename || item.name || '')));
    check(pngDownloads.length === 0, 'the long screenshot is not downloaded any more', pngDownloads.length);

    const clip = await page.evaluate(`(async () => {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.indexOf('image/') !== 0) continue;
            const blob = await item.getType(type);
            const buffer = new Uint8Array(await blob.arrayBuffer());
            let binary = '';
            for (let index = 0; index < Math.min(buffer.length, 32); index += 1) binary += String.fromCharCode(buffer[index]);
            return { type: type, bytes: buffer.length, head: btoa(binary) };
          }
        }
        return { type: '', types: items.map(entry => entry.types.join('+')) };
      } catch (error) { return { error: String((error && error.message) || error) }; }
    })()`);
    check(!!clip && /^image\//.test(String(clip.type || '')), 'the long screenshot is on the clipboard', clip);
    let size = null;
    if (clip && clip.head) {
      const head = Buffer.from(clip.head, 'base64');
      if (head.length >= 24 && head.toString('ascii', 12, 16) === 'IHDR') {
        size = { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
      }
    }
    check(!!size && size.height > 1200, 'the clipped image is much taller than one viewport', size);
    check(!!size && size.width >= 800, 'the clipped image keeps the page width', size);

    const restored = await page.evaluate('({ y: window.scrollY, hiddenFixed: (() => { const n = document.querySelector(".fixed"); return n ? getComputedStyle(n).visibility : ""; })() })');
    check(restored && restored.y === 0 && restored.hiddenFixed !== 'hidden', 'the page scroll and fixed header are restored', restored);
  } catch (error) {
    console.error('FULLSHOT E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }

  console.log('\n' + passed + ' checks passed');
  if (passed < 4) process.exitCode = 1;
  void downloadDir;
}

main();
