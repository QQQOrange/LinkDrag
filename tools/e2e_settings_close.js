'use strict';
/**
 * In-page full settings window: it must be closable.
 *
 * Repro for the reported bug: opening "页面内完整设置" on any page leaves a
 * full-screen shell behind that only a page refresh removes.
 *
 * Usage: node tools/e2e_settings_close.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const PORT = 9488;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function browserPath() {
  for (const candidate of BROWSERS) if (fs.existsSync(candidate)) return candidate;
  throw new Error('no Chromium/Edge binary found');
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  const events = [];
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (!message.id) { events.push(message); return; }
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
    events,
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

async function targets() { return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); }

async function openTarget(url) {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' });
  return response.json();
}

async function findLinkDragId() {
  for (const target of await targets()) {
    if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
    const conn = connect(target.webSocketDebuggerUrl);
    try {
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') return new URL(target.url).host;
    } catch (e) { /* built-in extension */ } finally { try { conn.ws.close(); } catch (e) { /* ignore */ } }
  }
  return '';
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

async function nodeBox(page, nodeId) {
  const model = await page.send('DOM.getBoxModel', { nodeId });
  const quad = model.model.content;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2,
    visible: Math.max(...xs) - Math.min(...xs) > 0 && Math.max(...ys) - Math.min(...ys) > 0
  };
}

async function clickAt(page, x, y) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function main() {
  const profile = path.join(os.tmpdir(), 'linkdrag-settings-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    `--load-extension=${EXTENSION}`,
    `--disable-extensions-except=${EXTENSION}`,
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
    const extensionId = await findLinkDragId();
    if (!extensionId) throw new Error('LinkDrag extension not loaded');

    const pageTarget = await openTarget('https://example.com/');
    await sleep(4000);
    const page = connect(pageTarget.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Page.enable').catch(() => {});
    await page.send('DOM.enable').catch(() => {});

    const offscreenTarget = await openTarget(`chrome-extension://${extensionId}/offscreen.html`);
    await sleep(700);
    const offscreen = connect(offscreenTarget.webSocketDebuggerUrl);
    await offscreen.ready;
    await offscreen.send('Runtime.enable').catch(() => {});

    await offscreen.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const tab = tabs.find(item => item.url && item.url.startsWith('https://example.com/'));
      if (!tab || !tab.id) return { ok: false };
      return await new Promise(resolve => {
        chrome.tabs.sendMessage(tab.id, { namespace: 'LPS_EXT', type: 'ldp:open-settings' }, response => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      });
    })()`);
    await sleep(2500);

    const shells = await findNodes(page, 'settings-standalone');
    check(shells.length === 1, 'settings window opened', { shells: shells.length });
    if (shells.length) {
      const resolvedShell = await page.send('DOM.resolveNode', { nodeId: shells[0].nodeId });
      const geometry = await page.send('Runtime.callFunctionOn', {
        objectId: resolvedShell.object.objectId,
        functionDeclaration: 'function () {'
          + 'const r = this.getBoundingClientRect();'
          + 'return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), vw: window.innerWidth, vh: window.innerHeight };'
          + '}',
        returnByValue: true
      }).then(result => result.result && result.result.value);
      console.log('DEBUG settings geometry:', JSON.stringify(geometry));
      check(geometry && geometry.width < geometry.vw * 0.95 && geometry.left > geometry.vw * 0.01,
        'settings opens as a docked sheet, not a full-page takeover', geometry);
    }

    // One snapshot for all node ids; never call DOM.getDocument again between
    // resolve and use, otherwise CDP invalidates the ids.
    // The settings sheet must follow the page theme, not a hard-coded light palette.
    await page.evaluate("(() => { const host = document.querySelector('[data-ldp-host]'); if (host) host.setAttribute('data-theme', 'dark'); return true; })()");
    await sleep(350);
    const darkShell = (await findNodes(page, 'settings-standalone'))[0];
    if (darkShell) {
      const resolvedDark = await page.send('DOM.resolveNode', { nodeId: darkShell.nodeId });
      const darkColors = await page.send('Runtime.callFunctionOn', {
        objectId: resolvedDark.object.objectId,
        functionDeclaration: 'function () { const bg = getComputedStyle(this).backgroundColor; const nav = this.querySelector(".settings-nav-item"); const navColor = nav ? getComputedStyle(nav).color : ""; return { bg: bg, navColor: navColor }; }',
        returnByValue: true
      }).then(result => result.result && result.result.value);
      const rgb = value => {
        const match = String(value || '').match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/);
        return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
      };
      const bg = rgb(darkColors && darkColors.bg);
      const fg = rgb(darkColors && darkColors.navColor);
      const darkBg = bg && (bg[0] + bg[1] + bg[2]) / 3 < 80;
      const lightText = fg && (fg[0] + fg[1] + fg[2]) / 3 > 140;
      check(darkBg && lightText, 'the settings sheet follows the dark theme', darkColors);
    }

    const closeButtons = await findNodes(page, 'panel-close');
    check(closeButtons.length > 0, 'settings panel renders a close button', { buttons: closeButtons.length });
    if (closeButtons.length) {
      const resolved = await page.send('DOM.resolveNode', { nodeId: closeButtons[0].nodeId });
      const info = await page.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: 'function () {'
          + 'window.__ldpCloseHits = 0;'
          + 'this.addEventListener("click", () => { window.__ldpCloseHits += 1; }, true);'
          + 'return { pe: getComputedStyle(this).pointerEvents, display: getComputedStyle(this).display, action: this.getAttribute("data-action") };'
          + '}',
        returnByValue: true
      }).then(result => result.result && result.result.value);
      const box = await nodeBox(page, closeButtons[0].nodeId);
      console.log('DEBUG close button:', JSON.stringify(info), 'box:', JSON.stringify(box));
      check(box.visible, 'close button is visible', box);
      try {
        const shot = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(ROOT, 'test', 'settings-standalone.png'), Buffer.from(shot.data, 'base64'));
      } catch (e) { /* ignore */ }
      if (box.visible) {
        // What does the shadow tree itself think is at that point?
        const root = await page.send('DOM.getDocument', { depth: -1, pierce: true }).then(async doc => {
          let winNodeId = 0;
          const walk = node => {
            if (!node || winNodeId) return;
            const attrs = node.attributes || [];
            const map = {};
            for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
            if (map.class && String(map.class).split(/\s+/).includes('settings-standalone')) { winNodeId = node.nodeId; return; }
            for (const child of node.children || []) walk(child);
            for (const shadow of node.shadowRoots || []) walk(shadow);
          };
          walk(doc.root);
          return winNodeId;
        });
        if (root) {
          const resolvedWin = await page.send('DOM.resolveNode', { nodeId: root });
          const probe = await page.send('Runtime.callFunctionOn', {
            objectId: resolvedWin.object.objectId,
            functionDeclaration: 'function () {'
              + 'const shadow = this.getRootNode();'
              + 'const r = this.getBoundingClientRect();'
              + 'const x = r.left + r.width / 2, y = r.top + r.height / 2;'
              + 'const el = shadow.elementFromPoint && shadow.elementFromPoint(x, y);'
              + 'const hitTop = el ? (el.tagName + "." + el.className + " action=" + (el.getAttribute("data-action") || "")) : "none";'
              + 'return { x, y, width: r.width, height: r.height, top: hitTop };'
              + '}',
            returnByValue: true
          }).then(result => result.result && result.result.value);
          console.log('DEBUG shadow hit at window centre:', JSON.stringify(probe));
        }
        await clickAt(page, box.x, box.y);
        await sleep(1000);
        const hits = await page.evaluate('window.__ldpCloseHits || 0');
        let after = await findNodes(page, 'settings-standalone');
        console.log('DEBUG real click hits:', hits, 'remaining windows:', after.length);
        check(after.length === 0, 'clicking close removes the settings window', { remaining: after.length, hits });
        if (after.length && hits > 0) {
          // The button received the click, so the action pipeline itself failed.
          const state = await (async () => {
            const wins = await findNodes(page, 'settings-standalone');
            if (!wins.length) return null;
            const rw = await page.send('DOM.resolveNode', { nodeId: wins[0].nodeId });
            return await page.send('Runtime.callFunctionOn', {
              objectId: rw.object.objectId,
              functionDeclaration: 'function () { const item = this.__ldpItem || null; return item ? { closed: !!item.closed, mode: item.panelMode, bare: !!item.bare, prot: !!item.summaryProtected } : null; }',
              returnByValue: true
            }).then(result => result.result && result.result.value);
          })();
          console.log('DEBUG item after click:', JSON.stringify(state));
        }
      }
    }

    console.log('\n' + passed + ' checks passed');
    if (passed < 3) process.exitCode = 1;
  } catch (error) {
    console.error('SETTINGS E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main();
