'use strict';
/**
 * P2 performance regressions:
 *   - the DOM-wide OCR MutationObserver is attached only while the OCR button
 *     is visible and disconnected as soon as it hides,
 *   - hover buttons and scroll-coupled UI share one document mousemove and one
 *     window scroll listener instead of registering their own copies.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { functionSlice } = require('./source_slice.js');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

function ocrObserverEnv() {
  const body = `
    let ocrButton = null;
    let ocrTarget = null;
    let ocrObserver = null;
    ${functionSlice(source, 'setOcrObserver')}
    return {
      setOcrObserver,
      setButton: value => { ocrButton = value; },
      setTarget: value => { ocrTarget = value; },
      getObserver: () => ocrObserver
    };
  `;
  const created = [];
  const hidden = [];
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.observed = null; this.disconnects = 0; created.push(this); }
    observe(target, options) { this.observed = { target, options }; }
    disconnect() { this.disconnects += 1; }
  }
  const documentElement = { tag: 'html' };
  const api = new Function('window', 'document', 'ocrTargetAlive', 'hideOcrButton', body)(
    { MutationObserver: FakeMutationObserver },
    { documentElement },
    target => target === 'alive',
    () => hidden.push('hidden')
  );
  return { api, created, hidden, documentElement };
}

test('the OCR mutation observer is only attached while the button is visible', () => {
  const { api, created, hidden, documentElement } = ocrObserverEnv();
  api.setButton({ style: { display: 'none' } });

  api.setOcrObserver(false);
  assert.equal(created.length, 0, 'hiding without an observer must not create one');

  api.setOcrObserver(true);
  assert.equal(created.length, 1);
  assert.equal(created[0].observed.target, documentElement);
  assert.equal(created[0].observed.options.subtree, true);
  assert.equal(created[0].observed.options.childList, true);
  assert.deepEqual(created[0].observed.options.attributeFilter, ['style', 'class', 'hidden']);

  // Calling it twice while visible must not stack observers.
  api.setOcrObserver(true);
  assert.equal(created.length, 1);

  // The button was hidden without going through hideOcrButton(): the next
  // mutation disconnects instead of watching the page forever.
  created[0].callback();
  assert.equal(created[0].disconnects, 1);
  assert.equal(api.getObserver(), null);
  assert.deepEqual(hidden, []);

  // Visible button + dead target → hideOcrButton() runs, which disconnects.
  api.setButton({ style: { display: 'inline-flex' } });
  api.setOcrObserver(true);
  assert.equal(created.length, 2);
  created[1].callback();
  assert.deepEqual(hidden, ['hidden']);

  // hideOcrButton() disconnects the active observer.
  created[1].disconnects = 0;
  api.setOcrObserver(false);
  assert.equal(created[1].disconnects, 1);
  assert.equal(api.getObserver(), null);
});

test('hideOcrButton disconnects the observer and positionOcrButton re-arms it', () => {
  assert.match(functionSlice(source, 'hideOcrButton'), /setOcrObserver\(false\);/);
  assert.match(functionSlice(source, 'positionOcrButton'), /setOcrObserver\(true\);/);
  // No second document-wide observer is registered inside installImageOcr.
  const install = functionSlice(source, 'installImageOcr');
  assert.doesNotMatch(install, /new (?:window\.)?MutationObserver/);
  assert.doesNotMatch(install, /window\.addEventListener\('scroll'/);
});

function dispatcherEnv(kind) {
  const startMarker = kind === 'mousemove'
    ? '  const globalMouseMoveHandlers = [];'
    : '  const globalScrollHandlers = [];';
  const endMarker = kind === 'mousemove'
    ? '  function installImageOcr() {'
    : '  /* ---- 同步滚动：主窗口滚动 → 其它窗口（rAF 合并 + 比例去重） ---- */';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, kind + ' dispatcher block must exist');
  const block = source.slice(start, end);
  const listeners = [];
  const document = { addEventListener: (type, fn, capture) => listeners.push({ target: 'document', type, fn, capture }) };
  const window = { addEventListener: (type, fn, capture) => listeners.push({ target: 'window', type, fn, capture }) };
  const api = new Function('document', 'window', block + '\nreturn { add: ' + (kind === 'mousemove' ? 'addGlobalMouseMove' : 'addGlobalScroll') + ' };')(document, window);
  return { api, listeners };
}

test('OCR and video hover share a single document mousemove listener', () => {
  const { api, listeners } = dispatcherEnv('mousemove');
  const seen = [];
  const first = event => seen.push('first:' + event.x);
  api.add(first);
  api.add(event => { seen.push('boom'); throw new Error('handler failed'); });
  api.add(event => seen.push('last:' + event.x));
  api.add(first);
  const added = listeners.filter(entry => entry.type === 'mousemove');
  assert.equal(added.length, 1, 'only one mousemove listener may be registered');
  assert.equal(added[0].target, 'document');
  assert.equal(added[0].capture, true);
  added[0].fn({ x: 7 });
  assert.deepEqual(seen, ['first:7', 'boom', 'last:7']);
  // A throwing handler never starves the ones registered after it.
  assert.equal((source.match(/document\.addEventListener\('mousemove'/g) || []).length, 1);
  assert.match(functionSlice(source, 'installImageOcr'), /addGlobalMouseMove\(event => \{/);
  assert.match(functionSlice(source, 'installVideoSummary'), /addGlobalMouseMove\(event => \{/);
});

test('scroll-coupled UI shares a single capture-phase window scroll listener', () => {
  const { api, listeners } = dispatcherEnv('scroll');
  const seen = [];
  const first = event => seen.push('sync:' + event.y);
  api.add(first);
  api.add(() => { seen.push('boom'); throw new Error('handler failed'); });
  api.add(event => seen.push('ocr:' + event.y));
  api.add(first);
  const added = listeners.filter(entry => entry.type === 'scroll');
  assert.equal(added.length, 1, 'only one scroll listener may be registered');
  assert.equal(added[0].target, 'window');
  assert.equal(added[0].capture, true);
  added[0].fn({ y: 3 });
  assert.deepEqual(seen, ['sync:3', 'boom', 'ocr:3']);
  // The only other window scroll listeners are the sub-frame bridge's two.
  assert.equal((source.match(/window\.addEventListener\('scroll'/g) || []).length, 3);
  assert.match(functionSlice(source, 'installVideoSummary'), /addGlobalScroll\(\(\) => \{ if \(videoAICurrent\) positionVideoAI\(videoAICurrent\); \}\);/);
});
