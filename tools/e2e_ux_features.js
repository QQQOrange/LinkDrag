'use strict';
/**
 * New workflow entry points:
 *  - "总结选中内容" opens a text summary scoped to the selection;
 *  - the command palette opens and runs commands;
 *  - the site-diagnostics and download-center panels open.
 *
 * Usage: node tools/e2e_ux_features.js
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

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>一篇带导航的文章</title>
<style>body{font:16px/1.8 system-ui;max-width:760px;margin:40px auto;padding:0 20px;color:#222}
nav{background:#eee;padding:12px}aside{display:none}</style></head><body>
<nav><a href="/">首页</a> · <a href="/hot">热门</a> · <a href="/about">关于</a></nav>
<article><h1>一篇带导航的文章</h1>
<p id="p1">这是文章正文的第一段。它应该被正文抽取器识别为正文，而不是把导航、推荐位和评论区一起发给模型。</p>
<h2>第一节：正文抽取</h2>
<p>正文抽取会根据段落密度、链接密度和容器语义选择主要内容，并剔除导航、侧栏和评论。</p>
<h2>第二节：选中内容</h2>
<p>选中一段文字后，可以让 AI 只总结这部分内容。</p></article>
<aside>侧栏推荐</aside>
<footer>页脚版权信息</footer>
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
    if (!message.id) {
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params && message.params.exceptionDetails;
        console.log('PAGE-EXCEPTION', JSON.stringify(details && (details.exception || details.text)).slice(0, 600));
      }
      return;
    }
    if (!pending.has(message.id)) return;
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
        const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('CDP timeout: ' + method)); }, 20000);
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
        return { conn };
      }
    } catch (e) { /* built-in extension */ } finally {
      if (!keep) { try { conn.ws.close(); } catch (e) { /* ignore */ } }
    }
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

async function nodeRect(page, nodeId) {
  const resolved = await page.send('DOM.resolveNode', { nodeId });
  return page.send('Runtime.callFunctionOn', {
    objectId: resolved.object.objectId,
    functionDeclaration: 'function () { const r = this.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; }',
    returnByValue: true
  }).then(result => result.result && result.result.value);
}

async function clickAt(page, x, y) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(700);
}

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-ux-' + Date.now().toString(36));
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
    const worker = await findLinkDragWorker();
    if (!worker) throw new Error('LinkDrag extension not loaded');

    const pageTarget = await openTarget(`http://127.0.0.1:${WEB_PORT}/`);
    await sleep(2600);
    const page = connect(pageTarget.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('DOM.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false }).catch(() => {});

    const tabs = await worker.conn.evaluate('new Promise(resolve => chrome.tabs.query({}, tabs => resolve(tabs || [])))');
    const tab = tabs.find(item => item.url && item.url.indexOf('127.0.0.1:' + WEB_PORT) >= 0);
    if (!tab) throw new Error('test tab not found');
    const send = (type, extra) => worker.conn.evaluate(`new Promise(resolve => chrome.tabs.sendMessage(${tab.id}, Object.assign({ namespace: 'LPS_EXT', type: ${JSON.stringify(type)} }, ${JSON.stringify(extra || {})}), response => resolve(response || { ok: false })))`);

    // Select the first paragraph with a real drag so the content script's
    // isolated world sees the same selection a user would.
    const paragraphRect = await page.evaluate(`(() => {
      const p = document.getElementById('p1');
      const range = document.createRange();
      range.selectNodeContents(p);
      const r = range.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    })()`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: paragraphRect.left + 3, y: paragraphRect.top + 10, button: 'none' });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: paragraphRect.left + 3, y: paragraphRect.top + 10, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: paragraphRect.right - 3, y: paragraphRect.top + 10, button: 'left', buttons: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: paragraphRect.right - 3, y: paragraphRect.top + 10, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(250);
    const selected = await page.evaluate('String(window.getSelection().toString().trim().length)');
    check(Number(selected) > 20, 'a paragraph is selected', { selected });
    const reply = await send('ldp:summary-selection');
    check(reply && reply.ok, 'the selection-summary action is accepted', reply);
    await sleep(1400);
    const textPanels = await findNodes(page, 'text-ai-panel');
    check(textPanels.length === 1, 'selection summary opens the text panel', { panels: textPanels.length });
    const notes = await findNodes(page, 'note');
    let noteText = '';
    if (notes.length) {
      const resolved = await page.send('DOM.resolveNode', { nodeId: notes[0].nodeId });
      noteText = await page.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: 'function () { return String(this.textContent || ""); }',
        returnByValue: true
      }).then(result => result.result && result.result.value);
    }
    check(/仅总结选中内容/.test(noteText), 'the panel says it only summarized the selection', { noteText });

    // Command palette.
    const paletteReply = await send('ldp:open-command-palette');
    check(paletteReply && paletteReply.ok, 'the command palette opens', paletteReply);
    await sleep(300);
    const items = await findNodes(page, 'ldp-cmd-item');
    check(items.length >= 4, 'the palette lists commands', { items: items.length });
    let openedDiagnostics = false;
    for (const item of items) {
      const resolved = await page.send('DOM.resolveNode', { nodeId: item.nodeId });
      const label = await page.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: 'function () { return String(this.textContent || ""); }',
        returnByValue: true
      }).then(result => result.result && result.result.value);
      if (/站点解析诊断/.test(label)) {
        const resolvedItem = await page.send('DOM.resolveNode', { nodeId: item.nodeId });
        await page.send('Runtime.callFunctionOn', {
          objectId: resolvedItem.object.objectId,
          functionDeclaration: 'function () { this.click(); }',
          returnByValue: true
        });
        openedDiagnostics = true;
        break;
      }
    }
    check(openedDiagnostics, 'the palette can run the diagnostics command');
    await sleep(1200);
    const diag = await findNodes(page, 'ldp-diag');
    check(diag.length >= 1, 'the site diagnostics panel opens', { diag: diag.length });

    const libraryReply = await send('ldp:open-summary-library');
    check(libraryReply && libraryReply.ok, 'the summary library opens', libraryReply);
    await sleep(500);
    const libraries = await findNodes(page, 'ldp-history');
    check(libraries.length >= 1, 'the library renders its search and list', { libraries: libraries.length });

    const centerReply = await send('ldp:open-download-center');
    check(centerReply && centerReply.ok, 'the download center opens', centerReply);
    await sleep(500);
    const centers = await findNodes(page, 'ldp-download-center');
    check(centers.length === 1, 'the download center renders its task list', { centers: centers.length });
  } catch (error) {
    console.error('UX E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
}

main();
