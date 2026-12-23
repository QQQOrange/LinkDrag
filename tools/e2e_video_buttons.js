'use strict';
/**
 * A "下载视频" button must sit next to the video-side "AI 总结" button and open
 * the in-page download dialog for the current video.
 *
 * Usage: node tools/e2e_video_buttons.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 9493;
const WEB = 8098;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>video buttons</title>
<style>body{margin:0;background:#111}video{display:block;width:640px;height:360px;margin:80px auto;background:#000}</style>
</head><body><video id="player" controls src="/sample.mp4"></video></body></html>`;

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
  await sleep(900);
}

async function main() {
  const server = http.createServer((request, response) => {
    if (String(request.url || '').split('?')[0] === '/sample.mp4') {
      const body = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'bili_video.mp4'));
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': body.length, 'accept-ranges': 'bytes' });
      response.end(body);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'self'; img-src * data: blob:; media-src * blob:; script-src 'self' 'unsafe-inline'" });
    response.end(PAGE);
  });
  await new Promise(resolve => server.listen(WEB, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-video-btn-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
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
    const extensionId = await findLinkDragId();
    if (!extensionId) throw new Error('LinkDrag extension not loaded');

    const pageTarget = await openTarget(`http://127.0.0.1:${WEB}/`);
    await sleep(3000);
    const page = connect(pageTarget.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('DOM.enable').catch(() => {});
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false }).catch(() => {});

    // v5.3.5 design: the overlay only appears inside the top-right hot zone.
    const videoRect = await page.evaluate("(() => { const r = document.getElementById('player').getBoundingClientRect(); return { cx: r.right - 70, cy: r.top + 34, center: { x: r.left + r.width / 2, y: r.top + r.height / 2 } }; })()");
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: videoRect.center.x, y: videoRect.center.y, button: 'none' });
    await sleep(250);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: videoRect.cx, y: videoRect.cy, button: 'none' });
    await sleep(700);

    const allVideoButtons = await findNodes(page, 'ldp-video-ai');
    const downloadButtons = await findNodes(page, 'ldp-video-dl');
    const aiButtons = allVideoButtons.filter(node => !String(node.attributes.class || '').split(/\s+/).includes('ldp-video-dl'));
    check(aiButtons.length === 1 && downloadButtons.length === 1, 'video overlay renders AI and download buttons together', {
      ai: aiButtons.length, download: downloadButtons.length
    });
    const attrsOf = node => (node && node.attributes ? node.attributes : null);
    check(!!attrsOf(aiButtons[0]) && !('hidden' in attrsOf(aiButtons[0])), 'the AI button is visible', { found: aiButtons.length });
    check(!!attrsOf(downloadButtons[0]) && !('hidden' in attrsOf(downloadButtons[0])), 'the download button is visible', { found: downloadButtons.length });

    if (aiButtons.length && downloadButtons.length) {
      // Measure the download button first: re-snapshotting for the AI button
      // invalidates every node id taken before it.
      const downloadRect = await nodeRect(page, downloadButtons[0].nodeId);
      const freshAi = (await findNodes(page, 'ldp-video-ai')).filter(node => !String(node.attributes.class || '').split(/\s+/).includes('ldp-video-dl'));
      const aiRect = await nodeRect(page, freshAi[0].nodeId);
      const adjacent = downloadRect.left < aiRect.left && aiRect.left - (downloadRect.left + downloadRect.width) <= 12;
      check(adjacent, 'the download button sits directly beside the AI button', {
        download: { left: Math.round(downloadRect.left), width: Math.round(downloadRect.width) },
        ai: { left: Math.round(aiRect.left), width: Math.round(aiRect.width) }
      });
      try {
        const shot = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(ROOT, 'test', 'video-overlay-buttons.png'), Buffer.from(shot.data, 'base64'));
      } catch (e) { /* ignore */ }
      await clickAt(page, downloadRect.cx, downloadRect.cy);
      const backdrops = await findNodes(page, 'ldp-dl-backdrop');
      check(backdrops.length === 1, 'clicking it opens the download dialog', { backdrops: backdrops.length });
      const kinds = await findNodes(page, 'ldp-dl-option');
      check(kinds.length >= 1, 'the dialog lists download options', { options: kinds.length });
      const primary = (await findNodes(page, 'ldp-dl-primary'))[0];
      if (primary) {
        const primaryRect = await nodeRect(page, primary.nodeId);
        await clickAt(page, primaryRect.cx, primaryRect.cy);
        await sleep(700);
        const backdropsDuring = await findNodes(page, 'ldp-dl-backdrop');
        check(backdropsDuring.length === 0, 'the media dialog closes as soon as the download starts', { backdrops: backdropsDuring.length });
        const bars = await findNodes(page, 'ldp-download-pill');
        check(bars.length === 1 && !('hidden' in bars[0].attributes), 'a docked progress capsule appears at the top of the page', {
          bars: bars.length, hidden: bars.length ? bars[0].attributes.hidden : null
        });
        const barStyle = bars.length
          ? await (async () => {
            const resolvedBar = await page.send('DOM.resolveNode', { nodeId: bars[0].nodeId });
            return page.send('Runtime.callFunctionOn', {
              objectId: resolvedBar.object.objectId,
              functionDeclaration: 'function () { const cs = getComputedStyle(this); const r = this.getBoundingClientRect(); const fill = this.querySelector(".ldp-download-pill-fill"); const text = this.querySelector(".ldp-download-pill-text"); return { top: r.top, left: r.left, width: r.width, height: r.height, radius: parseFloat(cs.borderTopLeftRadius) || 0, filter: cs.backdropFilter || cs.webkitBackdropFilter || "none", position: cs.position, fill: fill ? fill.getBoundingClientRect().width : 0, text: text ? (text.textContent || "").trim() : "" }; }',
              returnByValue: true
            }).then(result => result.result && result.result.value);
          })()
          : null;
        check(barStyle && barStyle.position === 'fixed' && barStyle.top >= 6 && barStyle.top <= 20 && barStyle.height >= 28 && barStyle.height <= 44 && barStyle.radius >= 16,
          'the progress capsule is docked just below the top edge', barStyle);
        check(barStyle && barStyle.filter === 'none', 'the download overlay does not frost the page', barStyle);
        check(barStyle && barStyle.text && /下载|正在|%/.test(barStyle.text), 'the capsule says it is downloading', barStyle);
        check(barStyle && barStyle.width > 0 && barStyle.width < 900, 'the capsule is a compact pill, not a full-width bar', barStyle);
        check(barStyle && barStyle.fill > 0, 'the capsule progress fill advances', barStyle);
        try {
          const shot = await page.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(ROOT, 'test', 'video-download-progress.png'), Buffer.from(shot.data, 'base64'));
        } catch (e) { /* ignore */ }
        const chips = await findNodes(page, 'ldp-download-pill-text');
        if (chips.length) {
          const chipRect = await nodeRect(page, chips[0].nodeId);
          await clickAt(page, chipRect.cx, chipRect.cy);
          await sleep(500);
          const center = await findNodes(page, 'ldp-download-center');
          const tasks = await findNodes(page, 'ldp-dl-task');
          check(center.length === 1 && tasks.length >= 1, 'the top capsule opens the download task center', {
            center: center.length, tasks: tasks.length
          });
        }
        await sleep(1800);
        const offscreenTarget = await openTarget(`chrome-extension://${extensionId}/offscreen.html`);
        await sleep(500);
        const offscreen = connect(offscreenTarget.webSocketDebuggerUrl);
        await offscreen.ready;
        await offscreen.send('Runtime.enable').catch(() => {});
        const saved = await offscreen.evaluate(`new Promise(resolve => chrome.downloads.search({ limit: 5, orderBy: ['-startTime'] }, items => resolve((items || []).map(item => ({ name: item.filename, state: item.state, bytes: item.bytesReceived })))))`);
        check(saved.some(item => /\.mp4$/.test(String(item.name || '')) && item.state === 'complete'), 'clicking download still saves the file', { saved });
      }
      const close = await findNodes(page, 'ldp-dl-close');
      if (close.length) {
        const closeRect = await nodeRect(page, close[0].nodeId);
        await clickAt(page, closeRect.cx, closeRect.cy);
        await sleep(500);
        check((await findNodes(page, 'ldp-dl-backdrop')).length === 0, 'the dialog closes again');
      }
    }

    console.log('\n' + passed + ' checks passed');
    if (passed < 4) process.exitCode = 1;
  } catch (error) {
    console.error('VIDEO BUTTON E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
}

main();
