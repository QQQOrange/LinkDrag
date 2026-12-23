'use strict';
/**
 * Clicks the 追问 button in a real summary window and checks that the turn was
 * submitted (the button used to be dead because a capture-phase
 * stopPropagation on the composer swallowed its click).
 *
 *   node tools/e2e_followup_click.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9531;
const WEB_PORT = 9532;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function browserPath() { for (const c of BROWSERS) if (fs.existsSync(c)) return c; throw new Error('no browser'); }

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
        const timer = setTimeout(() => reject(new Error('timeout ' + method)), 60000);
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

/** Finds a shadow-pierced node by class name. */
async function findNode(page, cls) {
  const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const walk = node => {
    if (!node) return;
    const attrs = node.attributes || [];
    const map = {};
    for (let index = 0; index < attrs.length; index += 2) map[attrs[index]] = attrs[index + 1];
    const classes = String(map.class || '').split(/\s+/);
    if (classes.indexOf(cls) >= 0) found.push(node);
    for (const child of node.children || []) walk(child);
    for (const shadow of node.shadowRoots || []) walk(shadow);
    if (node.contentDocument) walk(node.contentDocument);
  };
  walk(doc.root);
  return found;
}

async function callOn(page, nodeId, body) {
  const resolved = await page.send('DOM.resolveNode', { nodeId });
  const result = await page.send('Runtime.callFunctionOn', {
    objectId: resolved.object.objectId,
    functionDeclaration: body,
    returnByValue: true
  });
  return result.result ? result.result.value : undefined;
}

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>followup</title><body style="font:16px sans-serif">'
      + '<p>用于验证追问按钮的测试页面。</p></body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-followup-' + Date.now().toString(36));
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

    const target = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2400);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('DOM.enable').catch(() => {});
    await sleep(800);

    const tabId = await worker.evaluate(`new Promise(resolve => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      resolve(tab ? tab.id : -1);
    }))`);
    check(Number.isInteger(tabId) && tabId > 0, 'the sample tab is found', tabId);

    const opened = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: () => (window.__LPS_TEST__ && window.__LPS_TEST__.openFollowupTestWindow)
          ? window.__LPS_TEST__.openFollowupTestWindow()
          : { ok: false, reason: 'no-hook' }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!(opened && opened.ok), 'a summary window with the composer opens', opened);
    await sleep(600);

    const clicked = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: () => (window.__LPS_TEST__ && window.__LPS_TEST__.followupClickForTest)
          ? window.__LPS_TEST__.followupClickForTest('这个结论的适用范围是什么？')
          : { ok: false, reason: 'no-hook' }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!(clicked && clicked.ok), 'the composer click runs', clicked);
    check(!!clicked && clicked.value === '', 'clicking 追问 clears the input', clicked && clicked.value);
    check(!!clicked && clicked.turns.length >= 2, 'clicking 追问 appends the question and an answer slot', clicked && clicked.turns);
    await sleep(400);
  } catch (error) {
    console.error('FOLLOWUP CLICK E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 4) process.exitCode = 1;
}

main();
