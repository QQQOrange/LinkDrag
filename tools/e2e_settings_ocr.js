'use strict';
/** Verifies the in-page settings panel really exposes the OCR tools. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9553;
const WEB_PORT = 9554;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function browserPath() { for (const c of BROWSERS) if (fs.existsSync(c)) return c; throw new Error('no browser'); }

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

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>settings</title><body>settings probe</body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'ld-set-ocr-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });
  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };
  try {
    for (let i = 0; i < 60; i++) { try { await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); break; } catch (e) { await sleep(300); } }
    await sleep(1300);
    let worker = null;
    for (const t of await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()) {
      if (t.type !== 'service_worker' || !String(t.url).startsWith('chrome-extension://')) continue;
      const conn = connect(t.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('extension not loaded');
    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2400);
    const tabId = await worker.evaluate(`new Promise(r => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      r(tab ? tab.id : -1);
    }))`);
    check(Number.isInteger(tabId) && tabId > 0, 'the sample tab is found', tabId);
    const info = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: () => (window.__LPS_TEST__ && window.__LPS_TEST__.openSettingsForTest)
          ? window.__LPS_TEST__.openSettingsForTest()
          : { ok: false, reason: 'no-hook' }
      });
      return results && results[0] ? results[0].result : null;
    })()`);
    check(!!(info && info.ok), 'the in-page settings panel opens', info);
    check(!!info && info.hasList, 'the 拉取模型 button is in the OCR group', info);
    check(!!info && info.hasTest, 'the 测试连接 button is in the OCR group', info);
    check(!!info && info.hasSearch, 'the model field is in the OCR group', info);
    check(!!info && info.hasDatalist, 'the model list (datalist) is wired', info);
    check(!!info && info.textInputs === 1, 'only one text box is shown', info);
  } catch (error) {
    console.error('SETTINGS OCR E2E ERROR', (error && error.stack) || error);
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
