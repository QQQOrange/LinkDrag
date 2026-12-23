'use strict';
/**
 * Long-screenshot stop control + frozen page height.
 *
 * 1. The capture card exposes a 「停止」 button; stopping ends the capture
 *    immediately and still exports the frames collected so far.
 * 2. Pages with continuous reading ("看完自动拼接下一篇") must NOT extend the
 *    capture: the image height is frozen when the capture starts.
 *
 * Usage: node tools/e2e_fullpage_stop.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9499;
const WEB_PORT = 8105;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function buildPage(sections) {
  const bands = Array.from({ length: sections }, (_, index) => {
    const hue = index * 26;
    return `<section class="band" style="background:hsl(${hue} 70% 88%)"><h2>原文第 ${index + 1} 节</h2><p>${'这是用户点击截图时已经存在的原文内容。'.repeat(8)}</p></section>`;
  }).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>连续阅读测试页</title>
<style>body{margin:0;font:16px/1.7 system-ui;color:#222}
.fixed{position:fixed;top:0;left:0;right:0;height:52px;background:#111827;color:#fff;display:flex;align-items:center;padding:0 20px;z-index:10}
main{padding:76px 24px 40px}
.band{padding:26px;margin:16px 0;border-radius:12px}
.appended{background:#fee2e2!important;border:3px dashed #dc2626}
h2{margin:0 0 8px}</style></head><body>
<div class="fixed">固定页头</div>
<main id="main">${bands}</main>
<script>
// Continuous reading: any scroll appends another "article".
let appended = 0;
window.__appended = () => appended;
function appendNext() {
  if (appended >= 8) return;
  appended += 1;
  const section = document.createElement('section');
  section.className = 'band appended';
  section.innerHTML = '<h2>自动拼接的新文章 ' + appended + '</h2><p>' + '这段内容是在用户截图之后才被网页自动加载的，不应该出现在长图里。'.repeat(6) + '</p>';
  document.getElementById('main').appendChild(section);
}
window.addEventListener('scroll', appendNext, { passive: true });
</script>
</body></html>`;
}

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
  return {
    ws,
    ready: new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }),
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
  return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' })).json();
}

async function findWorker() {
  for (const target of await targets()) {
    if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
    const conn = connect(target.webSocketDebuggerUrl);
    let keep = false;
    try {
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { keep = true; return { conn }; }
    } catch (e) { /* ignore */ } finally { if (!keep) try { conn.ws.close(); } catch (e) { /* ignore */ } }
  }
  return null;
}

async function findNodes(page, className) {
  const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const walk = node => {
    if (!node) return;
    const attrs = node.attributes || [];
    const map = {};
    for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
    if (map.class && String(map.class).split(/\s+/).includes(className)) found.push({ nodeId: node.nodeId, attributes: map });
    for (const child of node.children || []) walk(child);
    for (const shadow of node.shadowRoots || []) walk(shadow);
  };
  walk(doc.root);
  return found;
}

function pngSize(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.length < 24 || buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function pressEscape(page) {
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
}

async function clearClipboard(page) {
  await page.evaluate(`navigator.clipboard.writeText('linkdrag-clear-${Date.now()}').then(() => true, () => false)`).catch(() => {});
}

async function readClipboardSize(page) {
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
          return { type: type, head: btoa(binary) };
        }
      }
      return { type: '' };
    } catch (error) { return { error: String((error && error.message) || error) }; }
  })()`).catch(() => null);
  if (!clip || !clip.head) return null;
  const head = Buffer.from(clip.head, 'base64');
  if (head.length < 24 || head.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

async function waitForClipboard(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(500);
    const size = await readClipboardSize(page);
    if (size) return size;
  }
  return null;
}

async function tabFor(worker, port, marker) {
  const tabs = await worker.conn.evaluate('new Promise(resolve => chrome.tabs.query({}, tabs => resolve(tabs || [])))');
  return (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:' + port) >= 0 && (!marker || item.url.indexOf(marker) >= 0)) || null;
}

async function startCapture(worker, tabId) {
  await worker.conn.send('Runtime.evaluate', {
    expression: `chrome.tabs.sendMessage(${tabId}, { namespace: 'LPS_EXT', type: 'ldp:capture-fullpage' }, () => { void chrome.runtime.lastError; })`,
    awaitPromise: false
  });
}

async function main() {
  const server = http.createServer((request, response) => {
    const url = String(request.url || '/');
    const sections = url.indexOf('appending') >= 0 ? 14 : 14;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(buildPage(sections));
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-stop-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new',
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
    const worker = await findWorker();
    if (!worker) throw new Error('LinkDrag extension not loaded');

    const openPage = async (url) => {
      const target = await openTarget(url);
      await sleep(2400);
      const page = connect(target.webSocketDebuggerUrl);
      await page.ready;
      await page.send('Runtime.enable').catch(() => {});
      await page.send('DOM.enable').catch(() => {});
      await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false }).catch(() => {});
      await page.send('Browser.grantPermissions', {
        origin: `http://127.0.0.1:${WEB_PORT}`,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
      }).catch(() => {});
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await sleep(400);
      return page;
    };

    /* ---------- run 1: the stop button is present and cancels ------------- */
    const pageA = await openPage(`http://127.0.0.1:${WEB_PORT}/stop`);
    const tabA = await tabFor(worker, WEB_PORT, '/stop');
    if (!tabA) throw new Error('stop tab not found');
    const heightA = await pageA.evaluate('document.documentElement.scrollHeight');

    await clearClipboard(pageA);
    await startCapture(worker, tabA.id);
    let stopNodes = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(150);
      stopNodes = await findNodes(pageA, 'ldp-shot-progress-stop');
      if (stopNodes.length) break;
    }
    check(stopNodes.length === 1, 'the capture card shows a stop button', { found: stopNodes.length });
    await pressEscape(pageA);
    const sizeA = await waitForClipboard(pageA, 30000);
    check(!!sizeA, 'stopping early still copies a long image', sizeA);
    check(!!sizeA && sizeA.height < heightA + 40, 'the stopped image is shorter than the whole page', { sizeA, heightA });

    // Wait until the capture fully finished (the card is removed).
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await findNodes(pageA, 'ldp-shot-progress')).length) break;
      await sleep(200);
    }
    const restoredA = await pageA.evaluate('({ y: window.scrollY, header: getComputedStyle(document.querySelector(".fixed")).visibility })');
    check(restoredA && restoredA.y === 0 && restoredA.header !== 'hidden', 'the page is restored after stopping', restoredA);

    /* ---------- run 2: continuous reading cannot extend the capture ------- */
    const pageB = await openPage(`http://127.0.0.1:${WEB_PORT}/appending`);
    const tabB = await tabFor(worker, WEB_PORT, '/appending');
    if (!tabB) throw new Error('appending tab not found');
    const frozen = await pageB.evaluate('document.documentElement.scrollHeight');
    await clearClipboard(pageB);
    await startCapture(worker, tabB.id);
    const sizeB = await waitForClipboard(pageB, 60000);
    const nowHeight = await pageB.evaluate('document.documentElement.scrollHeight');
    const appended = await pageB.evaluate('window.__appended ? window.__appended() : -1');
    check(!!sizeB, 'a normal capture still finishes on a self-appending page', sizeB);
    check(appended > 0 || nowHeight > frozen + 100, 'the page appended new articles during the capture', { frozen, nowHeight, appended });
    check(!!sizeB && sizeB.height <= frozen + 80, 'the long image stops at the frozen page height', { height: sizeB && sizeB.height, frozen, nowHeight });
  } catch (error) {
    console.error('STOP E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }

  console.log('\n' + passed + ' checks passed');
  if (passed < 6) process.exitCode = 1;
}

main();
