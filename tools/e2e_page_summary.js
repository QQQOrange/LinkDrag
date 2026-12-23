'use strict';
/**
 * "总结当前网页" must open the page/text summary even when the page also has
 * a video element; only the explicit "音视频总结" action probes media.
 *
 * Usage: node tools/e2e_page_summary.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9495;
const WEB_PORT = 8101;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>一篇带视频卡片的文章</title>
<style>body{font:16px/1.8 system-ui;max-width:760px;margin:40px auto;padding:0 20px;color:#222}
video{width:640px;height:360px;background:#000;display:block;margin:24px 0}</style></head><body>
<h1>带视频卡片的文章</h1>
<p>这是文章正文的第一段，用来验证“总结当前网页”确实是在总结网页文本，而不是页面里恰好出现的一个视频。</p>
<video id="card" controls src="/sample.mp4"></video>
<h2>第一节：背景</h2>
<p>知乎等页面经常在正文中嵌入视频卡片或推荐视频，但用户点击的是网页总结，应该读取正文。</p>
<h2>第二节：结论</h2>
<p>因此网页总结入口必须与音视频总结入口分开，不能因为页面里存在 video 元素就跳到音视频流程。</p>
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
        return { id: new URL(target.url).host, conn };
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

async function nodeText(page, nodeId) {
  const resolved = await page.send('DOM.resolveNode', { nodeId });
  return page.send('Runtime.callFunctionOn', {
    objectId: resolved.object.objectId,
    functionDeclaration: 'function () { return String(this.textContent || "").trim(); }',
    returnByValue: true
  }).then(result => result.result && result.result.value);
}

async function main() {
  const server = http.createServer((request, response) => {
    if (String(request.url || '').split('?')[0] === '/sample.mp4') {
      const body = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'bili_video.mp4'));
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': body.length, 'accept-ranges': 'bytes' });
      response.end(body);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-page-summary-' + Date.now().toString(36));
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

    const ping = await worker.conn.evaluate(`new Promise(resolve => chrome.tabs.sendMessage(${tab.id}, { namespace: 'LPS_EXT', type: 'ldp:ping' }, response => resolve(response || { ok: false })))`);
    check(ping && ping.summaryFormat, 'summary formatting module is loaded', ping);

    const reply = await worker.conn.evaluate(`new Promise(resolve => chrome.tabs.sendMessage(${tab.id}, { namespace: 'LPS_EXT', type: 'ldp:summary-page' }, response => resolve(response || { ok: false })))`);
    check(reply && reply.ok, 'the page-summary action was accepted', reply);
    await sleep(2200);

    const windows = await findNodes(page, 'summary-window');
    check(windows.length === 1, 'one summary window opens', { windows: windows.length });

    const textPanels = await findNodes(page, 'text-ai-panel');
    const mediaPanels = await findNodes(page, 'media-panel');
    check(textPanels.length === 1, 'it is the web-page text summary, not the media panel', {
      text: textPanels.length, media: mediaPanels.length
    });

    const headers = await findNodes(page, 'panel-head');
    let headerText = '';
    if (headers.length) headerText = await nodeText(page, headers[0].nodeId);
    check(/网页\s*AI\s*总结|网页总结/.test(headerText) && !/音视频/.test(headerText),
      'the window header says web-page summary', { headerText });
    check(mediaPanels.length === 0, 'no audio/video summary window was opened', { media: mediaPanels.length });
    // A second summary must replace the first one instead of stacking windows.
    const second = await worker.conn.evaluate(`new Promise(resolve => chrome.tabs.sendMessage(${tab.id}, { namespace: 'LPS_EXT', type: 'ldp:summary-page' }, response => resolve(response || { ok: false })))`);
    check(second && second.ok, 'a second page summary is accepted', second);
    await sleep(1600);
    const after = await findNodes(page, 'summary-window');
    check(after.length === 1, 'the previous summary window is replaced, not stacked', { windows: after.length });
  } catch (error) {
    console.error('PAGE SUMMARY E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
}

main();
