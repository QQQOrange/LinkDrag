'use strict';
/**
 * Runtime-overhead regressions:
 *  - header sniffing is attached per tab on demand and removed on navigation;
 *  - capture persistence only writes tabs that changed in the batch;
 *  - the content script asks for sniffing when media appears / download opens.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { scriptOf, functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

function backgroundSnifferEnv() {
  const listeners = [];
  const removed = [];
  const writes = [];
  const timers = [];
  let timerSeq = 0;
  const storage = {
    set(payload) { writes.push(payload); return Promise.resolve(); },
    remove() { return Promise.resolve(); }
  };
  const chrome = {
    webRequest: {
      onHeadersReceived: {
        addListener(listener, filter, extra) { listeners.push({ listener, filter, extra }); },
        removeListener(listener) { removed.push(listener); }
      }
    },
    storage: { session: storage }
  };
  const prelude = [
    'const HLS_REQUEST_RE = /\\.m3u8(?:$|\\?)|[?&](?:format|type)=m3u8/i;',
    "const DASH_REQUEST_RE = /\\.mpd(?:$|\\?)/i;",
    "const CAPTURE_STORE_PREFIX = 'ldp:capturedMedia:';",
    'const capturedMediaByTab = new Map();',
    'let capturePersistTimer = 0;',
    'const dirtyCaptureTabs = new Set();',
    'const headerSniffers = new Map();'
  ].join('\n');
  const body = scriptOf(BACKGROUND, [
    'classifyCapturedMedia', 'scheduleCapturePersist', 'rememberCapturedMedia',
    'clearCapturedMedia', 'enableHeaderSniffing', 'disableHeaderSniffing'
  ]);
  void storage;
  const env = new Function('chrome', 'setTimeout', 'timers',
    prelude + '\n' + body + '\nreturn { capturedMediaByTab, scheduleCapturePersist, '
    + 'rememberCapturedMedia, clearCapturedMedia, enableHeaderSniffing, disableHeaderSniffing };'
  )(chrome, (fn) => { timers.push(fn); timerSeq += 1; return timerSeq; }, timers);
  return { env, chrome, listeners, removed, writes, timers };
}

test('header sniffing is attached per tab only on request and removed on release', () => {
  const { env, listeners, removed, timers, writes } = backgroundSnifferEnv();

  assert.equal(env.enableHeaderSniffing(7), true);
  assert.equal(listeners.length, 1);
  assert.deepEqual(listeners[0].filter, {
    tabId: 7, urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other']
  });
  assert.deepEqual(listeners[0].extra, ['responseHeaders']);
  // Repeating the request for the same tab must not stack listeners.
  assert.equal(env.enableHeaderSniffing(7), true);
  assert.equal(listeners.length, 1);

  const listener = listeners[0].listener;
  // Events from another tab are ignored even if the filter were bypassed.
  listener({
    tabId: 8, url: 'https://cdn.example.com/stream', type: 'xmlhttprequest',
    responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }]
  });
  assert.equal(env.capturedMediaByTab.size, 0);
  // Non-media response types are ignored.
  listener({
    tabId: 7, url: 'https://cdn.jable.tv/api/data', type: 'xmlhttprequest',
    responseHeaders: [{ name: 'content-type', value: 'application/json' }]
  });
  assert.equal(env.capturedMediaByTab.size, 0);
  // Extensionless HLS manifests are classified by Content-Type.
  listener({
    tabId: 7, url: 'https://cdn.jable.tv/media/playlist', type: 'xmlhttprequest',
    responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl' }]
  });
  assert.equal(env.capturedMediaByTab.get(7)[0].kind, 'hls');
  assert.equal(timers.length, 1);

  env.disableHeaderSniffing(7);
  assert.deepEqual(removed, [listener]);
  // Re-enabling after a release attaches a fresh listener.
  assert.equal(env.enableHeaderSniffing(7), true);
  assert.equal(listeners.length, 2);

  // The dirty-tab batch only writes tabs that changed since the last flush.
  env.rememberCapturedMedia(9, 'https://cdn.jable.tv/video.mp4', 'media', 'video/mp4');
  assert.equal(timers.length, 1);
  timers.splice(0).forEach(fn => fn());
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0]).sort(), ['ldp:capturedMedia:7', 'ldp:capturedMedia:9']);
  assert.equal(writes[0]['ldp:capturedMedia:7'][0].kind, 'hls');
  // Updating only tab 9 writes only tab 9; the untouched tab 7 is not rewritten.
  env.rememberCapturedMedia(9, 'https://cdn.jable.tv/video.mp4', 'media', 'video/mp4');
  const batch = timers.splice(0);
  assert.equal(batch.length, 1);
  batch[0]();
  assert.equal(writes.length, 2);
  assert.deepEqual(Object.keys(writes[1]), ['ldp:capturedMedia:9']);
  assert.equal(writes[1]['ldp:capturedMedia:9'][0].contentType, 'video/mp4');
  // A flush with nothing dirty does not touch session storage.
  env.scheduleCapturePersist(9);
  env.clearCapturedMedia(9);
  timers.splice(0).forEach(fn => fn());
  assert.equal(writes.length, 2);
});

test('content arms background sniffing on media, summary and dialog entry points', () => {
  assert.match(CONTENT, /type: 'ldp:enableSniffing'/);
  assert.match(CONTENT, /function ensureBackgroundSniffing\(\)/);
  assert.match(CONTENT, /function armBackgroundSniffingForMedia\(\)/);
  assert.match(functionSlice(CONTENT, 'ensureGenericMediaHook'), /ensureBackgroundSniffing\(\);/);
  assert.match(functionSlice(CONTENT, 'detectDownloadCapability'), /ensureBackgroundSniffing\(\);/);
  assert.match(functionSlice(CONTENT, 'requestSiteDescriptor'), /ensureBackgroundSniffing\(\);/);
  assert.match(functionSlice(CONTENT, 'openDownloadDialog'), /ensureBackgroundSniffing\(\);/);
  assert.match(CONTENT, /installArticleHeadingLink\(\);\s*\/\/ Arm per-tab header sniffing[\s\S]{0,300}armBackgroundSniffingForMedia\(\);/);
  // Background releases sniffing on navigation and tab close.
  assert.match(BACKGROUND, /changeInfo\.url[\s\S]{0,200}disableHeaderSniffing\(tabId\)/);
  assert.match(BACKGROUND, /chrome\.tabs\.onRemoved\.addListener\(tabId => \{[\s\S]{0,200}disableHeaderSniffing\(tabId\)/);
});

function contentSnifferEnv() {
  const start = CONTENT.indexOf('let backgroundSniffingRequested = false;');
  assert.ok(start >= 0, 'sniffer state declaration expected');
  const arm = functionSlice(CONTENT, 'armBackgroundSniffingForMedia');
  const end = CONTENT.indexOf(arm, start);
  assert.ok(end >= 0, 'sniffer functions expected before arm helper');
  const block = CONTENT.slice(start, end + arm.length);
  return new Function(
    'TOP', 'EXT', 'EXT_NS', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout',
    block + '\nreturn { ensureBackgroundSniffing, armBackgroundSniffingForMedia };'
  );
}

test('content arms sniffing once when a media element appears', () => {
  const sent = [];
  let hasVideo = false;
  const observers = [];
  const timers = [];
  const cleared = [];
  const EXT = {
    runtime: {
      lastError: null,
      sendMessage(message, callback) {
        sent.push(message);
        if (callback) callback({ ok: true });
      }
    }
  };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  const doc = {
    documentElement: {},
    readyState: 'complete',
    querySelector(selector) {
      assert.equal(selector, 'video, audio');
      return hasVideo ? {} : null;
    }
  };
  const build = contentSnifferEnv();
  const helpers = build(
    true, EXT, 'LPS_EXT', doc, FakeMutationObserver,
    (fn) => { timers.push(fn); return timers.length; },
    (id) => { cleared.push(id); }
  );

  helpers.armBackgroundSniffingForMedia();
  assert.equal(sent.length, 0);
  assert.equal(observers.length, 1);
  assert.equal(timers.length, 1);
  // No media yet: observer callback leaves everything armed.
  observers[0].callback();
  assert.equal(sent.length, 0);

  hasVideo = true;
  observers[0].callback();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { namespace: 'LPS_EXT', type: 'ldp:enableSniffing' });
  assert.equal(observers[0].disconnected, true);
  assert.equal(cleared.length, 1);
  // A second media insertion / user action must not re-send the request.
  helpers.armBackgroundSniffingForMedia();
  helpers.ensureBackgroundSniffing();
  assert.equal(sent.length, 1);
});

test('periodic session and summary timers only exist while their windows are open', () => {
  // No unconditional background intervals left at top level.
  assert.doesNotMatch(CONTENT, /^\s*setInterval\(\(\) => \{\s*if \(!settings\.sessionMemory/m);
  assert.doesNotMatch(CONTENT, /^\s*setInterval\(syncSummaryBackdrop, 700\);/m);
  assert.match(CONTENT, /function ensureSessionPersistTimer\(\)/);
  assert.match(CONTENT, /function ensureSummaryBackdropTimer\(\)/);
  assert.match(functionSlice(CONTENT, 'scheduleSessionSave'), /ensureSessionPersistTimer\(\);/);
  assert.match(functionSlice(CONTENT, 'flushSessionNow'), /stopSessionPersistTimer\(\);/);
  assert.match(functionSlice(CONTENT, 'applySummaryWindow'), /ensureSummaryBackdropTimer\(\);/);
  assert.match(functionSlice(CONTENT, 'closeWindow'), /stopSummaryBackdropTimer\(\)/);
});

test('session persist timer starts on demand, ticks while open and stops when empty', () => {
  const start = CONTENT.indexOf('let sessionPersistTimer = 0;');
  const fn = functionSlice(CONTENT, 'ensureSessionPersistTimer');
  const end = CONTENT.indexOf(fn, start) + fn.length;
  assert.ok(start >= 0 && end > start);
  const block = CONTENT.slice(start, end);
  const intervals = [];
  const cleared = [];
  // `restoringSession` is a script-local let in the bundle; the wrapper supplies it.
  const build = new Function('setInterval', 'clearInterval', 'settings', 'windows', 'rememberSession',
    'let restoringSession = false;\n' + block
    + '\nreturn { ensureSessionPersistTimer, stopSessionPersistTimer, '
    + 'setRestoring: v => { restoringSession = v; } };'
  );
  const windows = [];
  let saved = 0;
  const helpers = build(
    (cb, ms) => { intervals.push({ cb, ms, active: true }); return intervals.length; },
    (id) => { cleared.push(id); if (intervals[id - 1]) intervals[id - 1].active = false; },
    { sessionMemory: true }, windows, () => { saved += 1; }
  );
  // No preview window: nothing is scheduled.
  helpers.ensureSessionPersistTimer();
  assert.equal(intervals.length, 0);
  // Opening a preview starts exactly one 20s interval.
  windows.push({ closed: false, bare: false, url: 'https://example.com/a' });
  helpers.ensureSessionPersistTimer();
  helpers.ensureSessionPersistTimer();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 20000);
  intervals[0].cb();
  assert.equal(saved, 1);
  // Once the window is closed the next tick stops the interval.
  windows.length = 0;
  intervals[0].cb();
  assert.equal(saved, 1);
  assert.deepEqual(cleared, [1]);
  assert.equal(intervals[0].active, false);
  // A restoring session must not start the timer either.
  windows.push({ closed: false, bare: true, url: '' });
  helpers.setRestoring(true);
  helpers.ensureSessionPersistTimer();
  assert.equal(intervals.length, 1);
  // Explicit stop is idempotent.
  helpers.setRestoring(false);
  windows[0] = { closed: false, bare: false, url: 'https://example.com/b' };
  helpers.ensureSessionPersistTimer();
  assert.equal(intervals.length, 2);
  helpers.stopSessionPersistTimer();
  helpers.stopSessionPersistTimer();
  assert.equal(cleared.length, 2);
});

test('summary backdrop timer starts on first apply and stops after the last close', () => {
  const start = CONTENT.indexOf('let summaryBackdropTimer = 0;');
  const fn = functionSlice(CONTENT, 'ensureSummaryBackdropTimer');
  const end = CONTENT.indexOf(fn, start) + fn.length;
  assert.ok(start >= 0 && end > start);
  const block = CONTENT.slice(start, end);
  const intervals = [];
  const cleared = [];
  let syncs = 0;
  const windows = [{ closed: false, ui: { win: { classList: { contains: name => name === 'summary-window' } } } }];
  const helpers = new Function('setInterval', 'clearInterval', 'windows', 'syncSummaryBackdrop',
    block + '\nreturn { ensureSummaryBackdropTimer, stopSummaryBackdropTimer, hasSummaryWindows };'
  )(
    (cb, ms) => { intervals.push({ cb, ms, active: true }); return intervals.length; },
    (id) => { cleared.push(id); if (intervals[id - 1]) intervals[id - 1].active = false; },
    windows, () => { syncs += 1; }
  );
  helpers.ensureSummaryBackdropTimer();
  helpers.ensureSummaryBackdropTimer();
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 700);
  intervals[0].cb();
  assert.equal(syncs, 1);
  // Closing the summary window makes the next tick stop polling and sync once
  // more to restore the page backdrop.
  windows.length = 0;
  intervals[0].cb();
  assert.equal(syncs, 2);
  assert.deepEqual(cleared, [1]);
  // With no summary window present, ensure is a no-op.
  helpers.ensureSummaryBackdropTimer();
  assert.equal(intervals.length, 1);
});

test('content retries sniffing when the worker was unavailable', () => {
  const sent = [];
  let allow = false;
  const EXT = {
    runtime: {
      lastError: null,
      sendMessage(message, callback) {
        sent.push(message);
        if (callback) callback({ ok: allow });
      }
    }
  };
  const doc = {
    documentElement: {},
    readyState: 'complete',
    querySelector() { return {}; }
  };
  const helpers = contentSnifferEnv()(
    true, EXT, 'LPS_EXT', doc, class {}, () => 1, () => {}
  );
  helpers.armBackgroundSniffingForMedia();
  assert.equal(sent.length, 1);
  // Worker refused (e.g. not ready yet): the next trigger retries.
  allow = true;
  helpers.armBackgroundSniffingForMedia();
  assert.equal(sent.length, 2);
  helpers.armBackgroundSniffingForMedia();
  assert.equal(sent.length, 2);
});
