'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9551;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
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
        const t = setTimeout(() => reject(new Error('timeout ' + method)), 40000);
        pending.set(rid, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
        ws.send(JSON.stringify({ id: rid, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result ? r.result.value : undefined;
    }
  };
}

async function main() {
  const profile = path.join(os.tmpdir(), 'ld-probe-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); break; } catch (e) { await sleep(300); } }
    await sleep(1200);
    let worker = null;
    for (const t of await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()) {
      if (t.type !== 'service_worker' || !String(t.url).startsWith('chrome-extension://')) continue;
      const conn = connect(t.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('no worker');
    const origin = String(worker.ws.url).replace('ws://', 'http://').split('/')[0];
    const extId = await worker.evaluate('chrome.runtime.id');
    const url = `chrome-extension://${extId}/options.html`;
    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' })).json();
    await sleep(2500);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await sleep(1500);
    const info = await page.evaluate(`(() => {
      const q = s => document.querySelectorAll(s).length;
      return {
        schemaDefined: !!window.__LPS_SETTINGS_SCHEMA__,
        schemaLen: window.__LPS_SETTINGS_SCHEMA__ ? window.__LPS_SETTINGS_SCHEMA__.length : 0,
        fields: q('#allSettings .field'),
        groups: q('#allSettings .settings-group'),
        fetchBtn: !!document.getElementById('ocrFetchModels'),
        testBtn: !!document.getElementById('ocrTestBtn'),
        modelInput: !!document.getElementById('ocrModelInput'),
        modelDatalist: !!document.getElementById('ocrModelList'),
        textInputsInOcr: document.querySelectorAll('.ocr-tools input[type=text], .ocr-tools input[type=search]').length,
        hiddenKeys: Array.from(document.querySelectorAll('#allSettings .field[hidden]')).map(n => n.dataset.key),
        errors: window.__probeErrors || []
      };
    })()`);
    console.log(JSON.stringify(info, null, 2));
  } catch (error) {
    console.error('PROBE ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}
main();
