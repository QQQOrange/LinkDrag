'use strict';
/**
 * P2 regressions:
 *   - the streaming summary renderer appends stable markdown blocks once and
 *     only rebuilds the short in-progress tail (no more per-tick full innerHTML),
 *   - store writes observe both the MV3 Promise rejection and the callback
 *     `runtime.lastError` path instead of silently swallowing failures.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { functionSlice } = require('./source_slice.js');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* Minimal DOM that understands the tiny <p> HTML our stub produces.   */
/* ------------------------------------------------------------------ */
function makeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    childNodes: [],
    parentNode: null,
    _text: '',
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; },
    get textContent() { return this._text; },
    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      this._text = String(value);
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      const index = this.childNodes.indexOf(child);
      if (index >= 0) this.childNodes.splice(index, 1);
      child.parentNode = null;
      return child;
    },
  };
  if (tag === 'div') {
    Object.defineProperty(node, 'innerHTML', {
      set(html) {
        for (const child of this.childNodes) child.parentNode = null;
        node.childNodes = [];
        const pattern = /<p[^>]*>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = pattern.exec(String(html)))) {
          const child = makeNode('p');
          child._text = match[1];
          child.parentNode = node;
          node.childNodes.push(child);
        }
      },
    });
  }
  return node;
}

function makeRenderer() {
  const calls = [];
  const document = { createElement: tag => makeNode(tag) };
  const renderSummaryMarkdown = chunk => {
    calls.push(chunk);
    return '<p>' + String(chunk).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</p>';
  };
  const factory = vm.runInNewContext(
    '(' + functionSlice(source, 'createStreamingMarkdownRenderer').trim() + ')',
    { document, renderSummaryMarkdown }
  );
  const target = makeNode('div');
  return { render: factory(target), target, calls };
}

test('streaming markdown appends stable blocks once and rebuilds only the tail', () => {
  const { render, target, calls } = makeRenderer();

  assert.equal(render('## 一\n\n'), true);
  const heading = target.childNodes[0];
  assert.equal(target.childNodes.length, 1);
  assert.equal(calls[0], '## 一\n\n');

  // Same length again: nothing is re-rendered.
  assert.equal(render('## 一\n\n'), false);
  assert.equal(calls.length, 1);

  // The first paragraph is not finished yet, so it lives in the tail.
  assert.equal(render('## 一\n\n第一段'), true);
  assert.equal(target.childNodes[0], heading, 'stable heading node must be reused');
  assert.equal(target.childNodes.length, 2);
  assert.equal(target.childNodes[1].textContent, '第一段');

  // Once the paragraph ends with a blank line it becomes stable and is
  // appended once; only the new tail replaces the old in-progress node.
  const firstTail = target.childNodes[1];
  assert.equal(render('## 一\n\n第一段\n\n第二段'), true);
  assert.equal(target.childNodes[0], heading);
  assert.equal(target.childNodes[1].textContent, '第一段\n\n');
  assert.notEqual(target.childNodes[1], firstTail, 'finished tail is replaced by the stable block');
  assert.equal(target.childNodes[1].parentNode, target);
  assert.equal(firstTail.parentNode, null);
  assert.equal(target.childNodes[2].textContent, '第二段');
  assert.deepEqual(calls, ['## 一\n\n', '第一段', '第一段\n\n', '第二段']);
  assert.equal(calls.includes('## 一\n\n第一段'), false, 'never re-renders the accumulated prefix');
  assert.equal(calls[calls.length - 1], '第二段');
});

test('fenced code blocks are never split on their inner blank lines', () => {
  const { render, calls } = makeRenderer();
  render('前\n\n```\na\n\nb');
  assert.deepEqual(calls, ['前\n\n', '```\na\n\nb']);
});

test('a blank line right before --- or === is not treated as a block boundary', () => {
  const { render, calls } = makeRenderer();
  render('段落\n\n---\n\n后');
  assert.equal(calls[0], '段落\n\n---\n\n');
  assert.equal(calls[1], '后');
});

test('a shorter answer restarts the stream on the same node', () => {
  const { render, target, calls } = makeRenderer();
  render('第一段\n\n第二段\n\n');
  const firstHeading = target.childNodes[0];
  assert.equal(render('新'), true);
  assert.notEqual(target.childNodes[0], firstHeading);
  assert.equal(target.childNodes.length, 1);
  assert.equal(calls[calls.length - 1], '新');
});

test('resetStreamingMarkdownRenderer caches per item and target', () => {
  const factory = vm.runInNewContext(
    '(' + functionSlice(source, 'resetStreamingMarkdownRenderer').trim() + ')',
    { createStreamingMarkdownRenderer: target => ({ target }) }
  );
  assert.equal(factory(null, {}), null);
  const item = {};
  const a = factory(item, 'target-a');
  assert.equal(factory(item, 'target-a'), a);
  const b = factory(item, 'target-b');
  assert.notEqual(a, b);
  assert.equal(factory(item, 'target-b'), b);
});

/* ------------------------------------------------------------------ */
/* Store write persistence failure reporting                          */
/* ------------------------------------------------------------------ */
const START = '  let lastStoreWriteErrorAt = 0;';
const END = '  /** v12 / v13 → 现有存储键的一次性搬运 */';
function storeEnv(options) {
  const start = source.indexOf(START);
  const end = source.indexOf(END, start);
  assert.ok(start >= 0 && end > start, 'writeStore block must exist');
  const block = source.slice(start, end);
  const warnings = [];
  const toasts = [];
  const gm = {};
  const clock = { now: options.now == null ? 100000 : options.now };
  let timerSeq = 0;
  const timers = new Map();
  const listeners = { window: {}, document: {} };
  const env = {
    EXT: options.EXT,
    HAS: { extStore: options.extStore !== false },
    extCache: {},
    GM_setValue: (key, value) => { gm[key] = value; },
    GM_getValue: (key, fallback) => (key in gm ? gm[key] : fallback),
    toastStandalone: text => toasts.push(text),
    console: { warn: (...args) => warnings.push(args.join(' ')) },
    Date: { now: () => clock.now },
    setTimeout: (fn, delay) => { timerSeq += 1; timers.set(timerSeq, { fn, at: clock.now + Math.max(0, Number(delay) || 0) }); return timerSeq; },
    clearTimeout: id => { timers.delete(id); },
  };
  if (options.withWindow) {
    env.window = { addEventListener: (type, fn) => { (listeners.window[type] = listeners.window[type] || []).push(fn); } };
    env.document = {
      visibilityState: 'visible',
      addEventListener: (type, fn) => { (listeners.document[type] = listeners.document[type] || []).push(fn); }
    };
  }
  const api = vm.runInNewContext(
    block + '\n;({ writeStore, writeRaw, persistLocal, persistLocalMap, flushStoreWrites, reportStoreWriteFailure });',
    env
  );
  const advance = ms => {
    const target = clock.now + ms;
    for (;;) {
      let nextId = 0;
      let nextAt = Infinity;
      for (const [id, timer] of timers) {
        if (timer.at <= target && timer.at < nextAt) { nextId = id; nextAt = timer.at; }
      }
      if (!nextId) break;
      const timer = timers.get(nextId);
      timers.delete(nextId);
      clock.now = timer.at;
      timer.fn();
    }
    clock.now = target;
  };
  const fire = (scope, type) => {
    for (const fn of (listeners[scope][type] || [])) fn({ type });
  };
  return { api, env, warnings, toasts, gm, clock, advance, timers, fire, listeners };
}

test('writeStore persists through chrome.storage.local and caches the value', () => {
  const calls = [];
  const { api, env, advance } = storeEnv({
    EXT: {
      storage: {
        local: {
          set: (payload, callback) => {
            calls.push(payload);
            if (typeof callback === 'function') callback();
            return Promise.resolve();
          },
        },
      },
      runtime: {},
    },
  });
  assert.equal(api.writeStore('ldp_settings', { a: 1 }), true);
  assert.deepEqual(env.extCache.ldp_settings, { a: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ldp_settings.a, 1);
  // A second write landing inside the coalesce window is buffered in extCache
  // and flushed once the window closes.
  assert.equal(api.writeRaw('ldp_version', 21), true);
  assert.equal(env.extCache.ldp_version, 21);
  assert.equal(calls.length, 1);
  advance(250);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].ldp_version, 21);
});

test('writeStore falls back to GM_setValue outside the extension', () => {
  const { api, gm } = storeEnv({ extStore: false, EXT: null });
  assert.equal(api.writeStore('k', 'v'), true);
  assert.equal(gm.k, 'v');
  assert.equal(api.writeRaw('r', 7), true);
  assert.equal(gm.r, 7);
});

test('a callback runtime.lastError is surfaced as a warning and a toast', () => {
  const { api, env, warnings, toasts } = storeEnv({
    EXT: {
      storage: {
        local: {
          set: (payload, callback) => {
            env.EXT.runtime.lastError = { message: 'QUOTA_BYTES quota exceeded' };
            callback();
            env.EXT.runtime.lastError = null;
            return Promise.resolve();
          },
        },
      },
      runtime: { lastError: null },
    },
  });
  assert.equal(api.writeStore('a', 1), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\[LinkDrag\] storage write failed: QUOTA_BYTES quota exceeded/);
  assert.deepEqual(toasts, ['设置保存失败：QUOTA_BYTES quota exceeded']);
  // The in-memory cache still reflects the latest value so the UI stays usable.
  assert.equal(env.extCache.a, 1);
});

test('a rejected MV3 set() promise is handled and reported, throttled for 5s', async () => {
  let rejections = 0;
  const { api, warnings, toasts, advance } = storeEnv({
    EXT: {
      storage: {
        local: {
          set: () => { rejections += 1; return Promise.reject(new Error('io error')); },
        },
      },
      runtime: {},
    },
  });
  assert.equal(api.writeStore('a', 1), true);
  assert.equal(api.writeStore('b', 2), true);
  // The second write sits in the coalesce buffer until the window closes.
  assert.equal(rejections, 1);
  advance(250);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rejections, 2);
  // Unhandled rejections would crash the test runner; the single throttled
  // warning/toast proves both rejections were observed.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /io error/);
  assert.deepEqual(toasts, ['设置保存失败：io error']);
});

test('rapid writes coalesce into one batched set() with the latest value per key', () => {
  const calls = [];
  const env = storeEnv({
    EXT: {
      storage: {
        local: {
          set: (payload, callback) => {
            calls.push(payload);
            if (typeof callback === 'function') callback();
            return Promise.resolve();
          },
        },
      },
      runtime: {},
    },
  });
  const { api, advance, timers } = env;
  // Leading edge: an isolated write goes straight to storage.
  assert.equal(api.writeStore('settings', { v: 1 }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].settings.v, 1);

  // A burst inside the 250ms window keeps only the latest value per key.
  advance(10);
  assert.equal(api.writeStore('settings', { v: 2 }), true);
  assert.equal(api.writeStore('sessions', { s: 1 }), true);
  advance(20);
  assert.equal(api.writeStore('settings', { v: 3 }), true);
  assert.equal(calls.length, 1, 'burst writes must not hit storage yet');
  assert.equal(timers.size, 1, 'a single trailing timer is shared by the burst');
  assert.equal(env.env.extCache.settings.v, 3, 'extCache is updated synchronously');
  assert.equal(env.env.extCache.sessions.s, 1);

  // Trailing edge: one batched set() carrying both keys, latest values only.
  advance(250);
  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(calls[1]).sort(), ['sessions', 'settings']);
  assert.equal(calls[1].settings.v, 3);
  assert.equal(calls[1].sessions.s, 1);
  assert.equal(timers.size, 0);

  // Still inside the next window right after the flush -> buffered again,
  // then written once more once the quiet period passes.
  advance(10);
  api.writeStore('settings', { v: 4 });
  assert.equal(calls.length, 2);
  advance(250);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].settings.v, 4);

  // After a quiet 250ms the leading edge is immediate again.
  advance(300);
  api.writeStore('settings', { v: 5 });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].settings.v, 5);
});

test('pending writes are flushed on pagehide and when the page turns hidden', () => {
  const calls = [];
  const env = storeEnv({
    withWindow: true,
    EXT: {
      storage: {
        local: {
          set: (payload, callback) => {
            calls.push(payload);
            if (typeof callback === 'function') callback();
            return Promise.resolve();
          },
        },
      },
      runtime: {},
    },
  });
  const { api, advance, fire, timers } = env;
  assert.equal((env.listeners.window.pagehide || []).length, 1);
  assert.equal((env.listeners.document.visibilitychange || []).length, 1);

  api.writeStore('settings', { v: 1 });
  api.writeStore('history', ['a']);
  assert.equal(calls.length, 1);
  fire('window', 'pagehide');
  assert.equal(calls.length, 2, 'pagehide must flush pending keys immediately');
  assert.equal(calls[1].history[0], 'a');
  assert.equal(timers.size, 0, 'the trailing timer is cancelled after flushing');

  api.writeStore('settings', { v: 2 });
  env.env.document.visibilityState = 'visible';
  fire('document', 'visibilitychange');
  assert.equal(calls.length, 2, 'becoming visible does nothing');
  env.env.document.visibilityState = 'hidden';
  fire('document', 'visibilitychange');
  assert.equal(calls.length, 3, 'hiding the page flushes pending keys');
  assert.equal(calls[2].settings.v, 2);
  advance(1000);
  assert.equal(calls.length, 3, 'no duplicate flush after the timer window passes');
});

test('a callback-overload throw falls back to the promise form and reports total failure', async () => {
  const modes = [];
  const { api, warnings, toasts } = storeEnv({
    EXT: {
      storage: {
        local: {
          set: () => {
            modes.push('call');
            if (modes.length === 1) throw new TypeError('callback overload unsupported');
            return Promise.resolve();
          },
        },
      },
      runtime: {},
    },
  });
  assert.equal(api.persistLocal('x', 1), true);
  assert.equal(modes.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 0);

  const failing = storeEnv({
    EXT: {
      storage: {
        local: { set: () => { throw new Error('storage unavailable'); } },
      },
      runtime: {},
    },
  });
  assert.equal(failing.api.persistLocal('x', 1), false);
  assert.equal(failing.warnings.length, 1);
  assert.match(failing.warnings[0], /storage unavailable/);
  assert.deepEqual(failing.toasts, ['设置保存失败：storage unavailable']);
});
