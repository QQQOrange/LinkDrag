'use strict';
/**
 * Summary outline regression (no AI key required).
 *
 * The chapter list is built from the headings of a rendered answer.  This test
 * opens a real media-summary panel, injects headings into its answer, triggers
 * the same "re-apply window" path a resize/dock change uses, and then checks
 * that:
 *   - the panel header shows the product icon (the shipped PNG, not a glyph);
 *   - the header "目录" button exists and opens the list with every chapter;
 *   - clicking an entry pins the matching heading (toc-sticky);
 *   - the removed floating outline button is nowhere in the DOM.
 *
 * Usage: node tools/e2e_summary_toc.js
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
const PORT = 9477;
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

/** One DOM snapshot for several class names (node ids die on the next snapshot). */
async function findNodesFor(page, classNames) {
  const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const walk = node => {
    if (!node) return;
    const attrs = node.attributes || [];
    const map = {};
    for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
    if (map.class) {
      const classes = String(map.class).split(/\s+/);
      const matched = classNames.find(name => classes.includes(name));
      if (matched) found.push({ nodeId: node.nodeId, className: matched, attributes: map });
    }
    for (const child of node.children || []) walk(child);
    for (const shadow of node.shadowRoots || []) walk(shadow);
  };
  walk(doc.root);
  return found;
}

/** Painted rect of a node (getBoundingClientRect), unlike DOM.getBoxModel. */
async function nodeRect(page, nodeId) {
  const resolved = await page.send('DOM.resolveNode', { nodeId });
  return page.send('Runtime.callFunctionOn', {
    objectId: resolved.object.objectId,
    functionDeclaration: 'function () { const r = this.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; }',
    returnByValue: true
  }).then(result => result.result && result.result.value);
}

async function nodeBox(page, nodeId) {
  const model = await page.send('DOM.getBoxModel', { nodeId });
  const quad = model.model.content;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2
  };
}

async function clickAt(page, x, y) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function main() {
  const profile = path.join(os.tmpdir(), 'linkdrag-toc-' + Date.now().toString(36));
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

    const pageTarget = await openTarget('https://www.bilibili.com/video/BV1GJ411x7h7/');
    await sleep(7000);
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

    // Open the media summary panel.  Without an AI key it ends in an error
    // state, which is fine: this test only needs the panel shell.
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
    })()`);
    await sleep(3500);

    const windowsFound = await findNodes(page, 'summary-window');
    check(windowsFound.length > 0, 'summary window opened', { windows: windowsFound.length });
    if (!windowsFound.length) throw new Error('no summary window');

    // The header must show the shipped PNG artwork (data URI), not a glyph.
    const brandImages = await findNodes(page, 'panel-brand');
    let brandSrc = '';
    if (brandImages.length) {
      try {
        const resolved = await page.send('DOM.resolveNode', { nodeId: brandImages[0].nodeId });
        brandSrc = await page.send('Runtime.callFunctionOn', {
          objectId: resolved.object.objectId,
          functionDeclaration: 'function () { const img = this.querySelector("img"); return img ? img.src.slice(0, 30) : ""; }',
          returnByValue: true
        }).then(result => result.result && result.result.value);
      } catch (e) { brandSrc = 'unreadable'; }
    }
    check(brandImages.length > 0 && /^data:image\/png/.test(brandSrc),
      'summary header shows the extension PNG icon', { brands: brandImages.length, src: brandSrc });

    // Inject chapters into the summary scroller, then trigger the same
    // "re-apply window" path a resize/dock change uses.
    const scrollers = await findNodes(page, 'summary-scroll');
    if (!scrollers.length) throw new Error('no summary scroller');
    const resolvedScroll = await page.send('DOM.resolveNode', { nodeId: scrollers[0].nodeId });
    await page.send('Runtime.callFunctionOn', {
      objectId: resolvedScroll.object.objectId,
      functionDeclaration: `function () {
        const host = document.createElement('div');
        host.className = 'markdown summary-answer-card ldp-toc-test';
        host.style.padding = '17px 18px';
        host.style.border = '1px solid var(--border)';
        host.style.borderRadius = '15px';
        host.innerHTML = '<h2>第一章 概览</h2><p>背景介绍。</p>'
          + '<h2>第二章 关键事实</h2><p>事实一。</p><p>事实二。</p>'
          + '<h2>第三章 结论</h2><p>结论。</p>';
        this.insertBefore(host, this.firstChild);
        this.scrollTop = 0;
        return true;
      }`,
      returnByValue: true
    });
    await page.evaluate('window.dispatchEvent(new Event("resize")); true');
    await sleep(1200);

    const tocButtons = await findNodes(page, 'toc-inline-trigger');
    check(tocButtons.length > 0, 'chapter bar exposes the inline outline icon', {
      buttons: tocButtons.length,
      hidden: tocButtons.map(node => node.attributes.hidden)
    });
    check((await findNodes(page, 'summary-toc-toggle')).length === 0, 'the old floating outline button is gone');

    if (tocButtons.length) {
      // Node ids are only valid until the next DOM.getDocument, so re-fetch
      // right before measuring and always use ids from the latest snapshot.
      // One snapshot for the icon and the pinned heading: CDP node ids are
      // invalidated by every new DOM.getDocument call.
      const snapshot = await findNodesFor(page, ['toc-inline-trigger', 'toc-sticky']);
      const triggerNode = snapshot.find(item => item.className === 'toc-inline-trigger');
      const stickyHeading = snapshot.find(item => item.className === 'toc-sticky');
      if (triggerNode && stickyHeading) {
        const relation = await (async () => {
          const resolved = await page.send('DOM.resolveNode', { nodeId: triggerNode.nodeId });
          return page.send('Runtime.callFunctionOn', {
            objectId: resolved.object.objectId,
            functionDeclaration: 'function () { const p = this.parentElement; return { parentTag: p ? p.tagName : "", parentClass: p ? String(p.className) : "", first: p ? p.firstElementChild === this : false, hidden: !!this.hidden }; }',
            returnByValue: true
          }).then(result => result.result && result.result.value);
        })();
        check(relation && relation.first && /toc-sticky/.test(relation.parentClass) && !relation.hidden,
          'the outline icon is the first child of the pinned chapter title', relation);
        const cardPair = await findNodesFor(page, ['toc-sticky']);
        const barNode = cardPair.find(item => item.className === 'toc-sticky');
        if (barNode) {
          const resolvedBar = await page.send('DOM.resolveNode', { nodeId: barNode.nodeId });
          const info = await page.send('Runtime.callFunctionOn', {
            objectId: resolvedBar.object.objectId,
            functionDeclaration: 'function () { const r = this.getBoundingClientRect(); const cs = getComputedStyle(this); let el = this.parentElement; const chain = []; let card = null; while (el) { const cls = typeof el.className === "string" ? el.className : ""; chain.push({ cls: cls, scale: getComputedStyle(el).transform, zoom: getComputedStyle(el).zoom }); if (cls.indexOf("summary-answer-card") >= 0) card = el; el = el.parentElement; } const cr = card ? card.getBoundingClientRect() : null; const ccs = card ? getComputedStyle(card) : null; let scale = 1; let winEl = this; while (winEl) { const t = getComputedStyle(winEl).transform; if (t && t !== "none") { const m = t.match(/matrix\\(([\\d.]+)/); if (m) scale = Number(m[1]); break; } winEl = winEl.parentElement; } return { scale: scale, bar: { t: r.top, l: r.left, w: r.width, h: r.height }, html: this.outerHTML.slice(0, 140), font: cs.fontSize, line: cs.lineHeight, pad: cs.padding, pos: cs.position, transform: cs.transform, chain: chain.slice(0, 6), card: cr ? { t: cr.top, l: cr.left, w: cr.width, pad: ccs.padding, transform: ccs.transform } : null }; }',
            returnByValue: true
          }).then(result => result.result && result.result.value);
          const cardRect = info && info.card ? { left: info.card.l, top: info.card.t, width: info.card.w } : null;
          const barRect = info && info.bar ? { left: info.bar.l, top: info.bar.t, width: info.bar.w } : null;
          if (cardRect && barRect) {
            const right = cardRect.left + cardRect.width;
            const scale = Number(info && info.scale) || 1;
            const flushTop = Math.abs(barRect.top - cardRect.top) <= 2;
            const inside = barRect.left >= cardRect.left - 1 && barRect.left + barRect.width <= right + 1;
            check(inside, 'the chapter bar stays inside the answer card', {
              bar: { left: Math.round(barRect.left), right: Math.round(barRect.left + barRect.width) },
              card: { left: Math.round(cardRect.left), right: Math.round(right) }
            });
            // The docked summary can be scaled down to an edge tab; sticky pixel
            // offsets are distorted there, so the flush check only makes sense
            // at full size.
            if (scale >= 0.9) {
              check(flushTop, 'the chapter bar is flush with the answer card top', {
                bar: { top: Math.round(barRect.top), left: Math.round(barRect.left), right: Math.round(barRect.left + barRect.width) },
                card: { top: Math.round(cardRect.top), left: Math.round(cardRect.left), right: Math.round(cardRect.left + cardRect.width) }
              });
            }
          }
        }
        // Re-snapshot after the card probe: every DOM.getDocument invalidates
        // the node ids taken before it.
        const fresh = await findNodesFor(page, ['toc-inline-trigger', 'toc-sticky']);
        const freshTrigger = fresh.find(item => item.className === 'toc-inline-trigger');
        const freshSticky = fresh.find(item => item.className === 'toc-sticky');
        const iconRect = await nodeRect(page, freshTrigger.nodeId);
        const headingRect = await nodeRect(page, freshSticky.nodeId);
        const centered = Math.abs((iconRect.top + iconRect.height / 2) - (headingRect.top + headingRect.height / 2)) <= 3;
        const leftGap = iconRect.left - headingRect.left;
        check(centered, 'the outline icon is vertically centered in the chapter bar', {
          iconCenter: Math.round(iconRect.top + iconRect.height / 2),
          barCenter: Math.round(headingRect.top + headingRect.height / 2)
        });
        check(leftGap >= 0 && leftGap <= 14, 'the outline icon sits on the bar\'s left edge', {
          gap: Math.round(leftGap)
        });
        await clickAt(page, iconRect.cx, iconRect.cy);
        await sleep(500);
      } else {
        check(false, 'the inline outline icon is present');
      }
      const lists = await findNodes(page, 'summary-toc-list');
      const items = await findNodes(page, 'summary-toc-item');
      const open = items.length >= 3 && lists.some(node => !('hidden' in node.attributes));
      check(open, 'clicking the inline outline icon opens the chapter list', {
        items: items.length,
        hidden: lists.map(node => node.attributes.hidden)
      });
      if (open) {
        try {
          const shot = await page.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(ROOT, 'test', 'summary-toc-list.png'), Buffer.from(shot.data, 'base64'));
        } catch (e) { /* screenshots are best-effort */ }
        const third = items[2];
        const thirdBox = await nodeBox(page, third.nodeId);
        await clickAt(page, thirdBox.x, thirdBox.y);
        await sleep(800);
        const sticky = await findNodes(page, 'toc-sticky');
        check(sticky.length === 1, 'clicking a chapter pins that heading', { sticky: sticky.length });
        // Switching chapters must move the same single icon, never clone it.
        const afterSwitch = await findNodesFor(page, ['toc-inline-trigger', 'toc-sticky']);
        const icons = afterSwitch.filter(item => item.className === 'toc-inline-trigger');
        const pinned = afterSwitch.find(item => item.className === 'toc-sticky');
        let relation = null;
        if (icons.length && pinned) {
          const resolvedIcon = await page.send('DOM.resolveNode', { nodeId: icons[0].nodeId });
          relation = await page.send('Runtime.callFunctionOn', {
            objectId: resolvedIcon.object.objectId,
            functionDeclaration: 'function () { const p = this.parentElement; return { parentClass: p ? String(p.className) : "", first: p ? p.firstElementChild === this : false, hidden: !!this.hidden }; }',
            returnByValue: true
          }).then(result => result.result && result.result.value);
        }
        check(icons.length === 1 && relation && relation.first && /toc-sticky/.test(relation.parentClass),
          'exactly one outline icon, inside the newly pinned chapter', { icons: icons.length, relation });

        // Scroll a bit further while a chapter is pinned: the bar must sit
        // flush on the scrollport's top edge (no strip showing text above it).
        const scrollerNow = await findNodes(page, 'summary-scroll');
        if (scrollerNow.length) {
          const rs = await page.send('DOM.resolveNode', { nodeId: scrollerNow[0].nodeId });
          await page.send('Runtime.callFunctionOn', {
            objectId: rs.object.objectId,
            functionDeclaration: 'function () { this.scrollTop = Math.min(this.scrollHeight, this.scrollTop + 160); return this.scrollTop; }',
            returnByValue: true
          });
          await sleep(500);
          const pair = await findNodesFor(page, ['toc-sticky', 'summary-scroll']);
          const bar = pair.find(item => item.className === 'toc-sticky');
          const scroller = pair.find(item => item.className === 'summary-scroll');
          if (bar && scroller) {
            const barRect = await nodeRect(page, bar.nodeId);
            const scrollerRect = await nodeRect(page, scroller.nodeId);
            const gap = barRect.top - scrollerRect.top;
            check(gap >= -1 && gap <= 1, 'the pinned chapter bar touches the top edge of the scroller', {
              gap: Math.round(gap * 10) / 10
            });
          }
        }
      }
      const shot = await page.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ROOT, 'test', 'summary-toc-restored.png'), Buffer.from(shot.data, 'base64'));
    }

    console.log('\n' + passed + ' checks passed');
    if (passed < 4) process.exitCode = 1;
  } catch (error) {
    console.error('TOC E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

main();
