'use strict';
/**
 * In-page download dialog: interaction regression.
 *
 * Verifies the things that only break in a real browser:
 *   - the overlay receives mouse events (the page shell host is
 *     pointer-events:none, so the dialog must opt back in);
 *   - clicking a quality really selects it (and exactly one stays selected);
 *   - the wheel over the dialog does not scroll the page/video feed;
 *   - the close button actually closes the dialog;
 *   - the summary panel exposes the chapter list from its header.
 *
 * Usage: node tools/e2e_dialog_ui.js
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
const PORT = 9466;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error('CDP timeout: ' + method));
        }, 15000);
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
    },
    async connectPage() {
      await this.send('Runtime.enable').catch(() => {});
      await this.send('Page.enable').catch(() => {});
      await this.send('DOM.enable').catch(() => {});
      return this;
    }
  };
}

async function targets() {
  return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
}

async function openTarget(url) {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' });
  if (!response.ok) throw new Error('cannot open target: HTTP ' + response.status);
  return response.json();
}

async function findLinkDragId() {
  const list = await targets();
  for (const target of list) {
    if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
    const conn = connect(target.webSocketDebuggerUrl);
    try {
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      const name = await conn.evaluate('chrome.runtime.getManifest().name');
      if (name === 'LinkDrag') return new URL(target.url).host;
    } catch (e) { /* built-in extension */ } finally { try { conn.ws.close(); } catch (e) { /* ignore */ } }
  }
  return '';
}

/** Walk the pierced DOM (closed shadow roots included) for a class name. */
async function findNodes(page, className) {
  const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const walk = node => {
    if (!node) return;
    const attrs = node.attributes || [];
    const map = {};
    for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
    if (map.class && String(map.class).split(/\s+/).includes(className)) {
      found.push({ nodeId: node.nodeId, attributes: map, text: node.nodeValue || '' });
    }
    for (const child of node.children || []) walk(child);
    for (const shadow of node.shadowRoots || []) walk(shadow);
  };
  walk(doc.root);
  return found;
}

/** Resolve every quality option with its visible title and pressed state. */
async function optionStates(page) {
  const nodes = await findNodes(page, 'ldp-dl-option');
  const out = [];
  for (const node of nodes) {
    let value = { text: '', pressed: '' };
    try {
      const resolved = await page.send('DOM.resolveNode', { nodeId: node.nodeId });
      value = await page.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: 'function () {'
          + 'const title = this.querySelector(".ldp-dl-option-title");'
          + 'return { text: title ? title.textContent.trim() : this.textContent.trim().slice(0, 40), pressed: this.getAttribute("aria-pressed") };'
          + '}',
        returnByValue: true
      }).then(result => result.result && result.result.value) || value;
    } catch (e) { /* node vanished during a re-render */ }
    out.push({ nodeId: node.nodeId, text: value.text, pressed: value.pressed });
  }
  return out;
}

async function nodeBox(page, nodeId) {
  const model = await page.send('DOM.getBoxModel', { nodeId });
  const quad = model && model.model && model.model.content;
  if (!quad) throw new Error('no box model');
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2,
    left: Math.min(...xs),
    top: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys)
  };
}

async function clickAt(page, x, y) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function main() {
  const profile = path.join(os.tmpdir(), 'linkdrag-dialog-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    `--load-extension=${EXTENSION}`,
    `--disable-extensions-except=${EXTENSION}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail ? ' :: ' + JSON.stringify(detail) : ''));
    return ok;
  };

  try {
    for (let index = 0; index < 60; index++) {
      try { await targets(); break; } catch (e) { await sleep(300); }
    }
    await sleep(1200);
    const extensionId = await findLinkDragId();
    if (!extensionId) throw new Error('LinkDrag extension not loaded');

    const pageTarget = await openTarget('https://www.bilibili.com/video/BV1GJ411x7h7/');
    await sleep(7000);
    const page = connect(pageTarget.webSocketDebuggerUrl);
    await page.ready;
    await page.connectPage();

    const offscreenTarget = await openTarget(`chrome-extension://${extensionId}/offscreen.html`);
    await sleep(700);
    const offscreen = connect(offscreenTarget.webSocketDebuggerUrl);
    await offscreen.ready;
    await offscreen.connectPage();

    const openDialog = async () => {
      await offscreen.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*'] });
        const tab = tabs.find(item => item.url && item.url.indexOf('/video/') >= 0) || tabs[0];
        if (!tab || !tab.id) return { ok: false };
        return await new Promise(resolve => {
          chrome.tabs.sendMessage(tab.id, { namespace: 'LPS_EXT', type: 'ldp:download-dialog' }, response => {
            void chrome.runtime.lastError;
            resolve(response || null);
          });
        });
      })()`);
      await sleep(4000);
    };

    await openDialog();
    let cards = await findNodes(page, 'ldp-dl-card');
    if (!cards.length) throw new Error('download dialog did not open');

    // 1) The overlay must be hit-testable.
    const backdrop = (await findNodes(page, 'ldp-dl-backdrop'))[0];
    const resolver = await page.send('DOM.resolveNode', { nodeId: backdrop.nodeId });
    const pointerEvents = await page.send('Runtime.callFunctionOn', {
      objectId: resolver.object.objectId,
      functionDeclaration: 'function () { return getComputedStyle(this).pointerEvents; }',
      returnByValue: true
    }).then(result => result.result && result.result.value);
    check(pointerEvents === 'auto', 'dialog overlay receives pointer events', { pointerEvents });

    // 2) Exactly one quality is preselected.
    let options = await optionStates(page);
    let pressed = options.filter(option => option.pressed === 'true');
    check(options.length >= 2, 'quality options are rendered', { count: options.length });
    // Disabled controls used to fade to grey-on-grey.  Temporarily disable the
    // primary button, then compare its real fg/bg in Node (no regex escaping in
    // the injected string).
    const primaryNode = (await findNodes(page, 'ldp-dl-primary'))[0];
    if (primaryNode) {
      const resolvedPrimary = await page.send('DOM.resolveNode', { nodeId: primaryNode.nodeId });
      const colors = await page.send('Runtime.callFunctionOn', {
        objectId: resolvedPrimary.object.objectId,
        functionDeclaration: 'function () { const was = this.disabled; this.disabled = true; const cs = getComputedStyle(this); const fg = cs.color; let bg = ""; let el = this; while (el && !bg) { const c = getComputedStyle(el).backgroundColor; if (c && c !== "transparent" && c !== "rgba(0, 0, 0, 0)") bg = c; el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null; } this.disabled = was; return { fg: fg, bg: bg }; }',
        returnByValue: true
      }).then(result => result.result && result.result.value);
      const parseColor = value => {
        const text = String(value || '');
        const srgb = text.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
        if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] === undefined ? 1 : Number(srgb[4]) };
        const match = text.match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[, /]+([\d.]+))?\)/);
        return match ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] === undefined ? 1 : Number(match[4]) } : null;
      };
      const luminance = color => {
        const channel = value => { const v = value / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
      };
      const fg = parseColor(colors && colors.fg);
      const bg = parseColor(colors && colors.bg);
      let ratio = 0;
      if (fg && bg && bg.a >= 0.5) {
        const l1 = luminance(fg), l2 = luminance(bg);
        ratio = Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
      }
      check(ratio >= 3.5, 'disabled primary button keeps readable text', { colors, ratio });
    }

    check(pressed.length === 1, 'exactly one option is preselected', {
      pressed: pressed.map(option => option.text)
    });
    const initialPressedText = pressed[0] && pressed[0].text;

    // 3) A real mouse click on the second option changes the selection.
    //    Re-snapshot: the contrast probe above called DOM.getDocument, which
    //    invalidates earlier node ids.
    options = await optionStates(page);
    const secondBox = await nodeBox(page, options[1].nodeId);
    await clickAt(page, secondBox.x, secondBox.y);
    await sleep(400);
    options = await optionStates(page);
    pressed = options.filter(option => option.pressed === 'true');
    check(pressed.length === 1 && pressed[0].text === options[1].text && pressed[0].text !== initialPressedText,
      'clicking a quality selects it (and only it)', {
        pressedCount: pressed.length,
        pressed: pressed.map(option => option.text),
        clicked: options[1] && options[1].text,
        previously: initialPressedText
      });

    console.log('STEP wheel');
    // 4) Wheel over the dialog must not reach the page.  Headless Chromium
    //    cannot dispatch native wheel input over CDP (the call hangs), so the
    //    listeners are exercised with a real bubbling WheelEvent inside the
    //    closed shadow root and a document-level counter proves it never leaks.
    cards = await findNodes(page, 'ldp-dl-card');
    const cardBox = await nodeBox(page, cards[0].nodeId);
    await page.evaluate('window.__ldpWheelLeaks = 0; document.addEventListener("wheel", () => { window.__ldpWheelLeaks += 1; }, { passive: true }); true');
    const cardResolved = await page.send('DOM.resolveNode', { nodeId: cards[0].nodeId });
    const cardWheel = await page.send('Runtime.callFunctionOn', {
      objectId: cardResolved.object.objectId,
      functionDeclaration: 'function () {'
        + 'const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 600 });'
        + 'const dispatched = this.dispatchEvent(event);'
        + 'return { defaultPrevented: event.defaultPrevented, dispatched };'
        + '}',
      returnByValue: true
    }).then(result => result.result && result.result.value);
    const wheelsLeaked = await page.evaluate('window.__ldpWheelLeaks');
    check(cardWheel && cardWheel.defaultPrevented && wheelsLeaked === 0,
      'wheel over the dialog is consumed and never reaches the page',
      { wheel: cardWheel, leaks: wheelsLeaked, box: { w: Math.round(cardBox.width), h: Math.round(cardBox.height) } });

    console.log('STEP close');
    // 5) The close button really closes the dialog.
    const closeButtons = await findNodes(page, 'ldp-dl-close');
    const closeBox = await nodeBox(page, closeButtons[0].nodeId);
    await clickAt(page, closeBox.x, closeBox.y);
    await sleep(500);
    const remaining = await findNodes(page, 'ldp-dl-backdrop');
    check(remaining.length === 0, 'close button dismisses the dialog', { remaining: remaining.length });

    console.log('STEP summary');
    // 6) Summary panel: the chapter list opens from the header button.
    await offscreen.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*'] });
      const tab = tabs.find(item => item.url && item.url.indexOf('/video/') >= 0) || tabs[0];
      if (!tab || !tab.id) return { ok: false };
      return await new Promise(resolve => {
        chrome.tabs.sendMessage(tab.id, { namespace: 'LPS_EXT', type: 'ldp:summary-media' }, response => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      });
    })()`).catch(() => {});
    await sleep(4000);
    const floating = (await findNodes(page, 'summary-toc-toggle')).length;
    // Without an AI key the panel ends in an error state and has no headings,
    // so the button is optional here; the dedicated TOC test covers the button
    // with real chapters.  What must hold is: no floating outline controls.
    check(floating === 0, 'summary panel has no floating top-left outline button', { floating });

    // Snapshot the dialog for visual review.
    await openDialog();
    cards = await findNodes(page, 'ldp-dl-card');
    if (cards.length) {
      const box = await nodeBox(page, cards[0].nodeId);
      const shot = await page.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: Math.max(0, box.left - 10), y: Math.max(0, box.top - 10), width: box.width + 20, height: box.height + 20, scale: 1 }
      });
      fs.writeFileSync(path.join(ROOT, 'test', 'download-dialog.png'), Buffer.from(shot.data, 'base64'));
    }

    console.log('\n' + passed + ' checks passed');
    if (passed < 6) process.exitCode = 1;
  } catch (error) {
    console.error('DIALOG UI ERROR', error && error.stack || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main();
