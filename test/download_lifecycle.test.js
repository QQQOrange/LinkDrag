'use strict';
/**
 * Blob-URL lifecycle for downloads:
 *  - saveDownloadUrl saves through an anchor click in the offscreen document
 *    (whose download attribute survives filename-overriding extensions such as
 *    IDM) and only falls back to chrome.downloads.download when that channel is
 *    unavailable;
 *  - the owning download id is bound to the blob URL through onCreated /
 *    onDeterminingFilename (and the downloads API callback), and the
 *    hand-off survives a service-worker restart via session storage;
 *  - the URL is only revoked after chrome.downloads reports the download
 *    complete / interrupted, or immediately when the download could not start;
 *  - downloads.onDeterminingFilename answers competing extensions with our
 *    remembered title;
 *  - stale hand-offs are pruned after 24 hours;
 *  - the offscreen document triggers the anchor download and revokes blob URLs
 *    on request.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { functionSlice, constSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const OFFSCREEN = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');

function createSessionStorage(store) {
  return {
    async get(keys) {
      if (keys === null || keys === undefined) {
        const all = {};
        for (const [key, value] of store) all[key] = value;
        return all;
      }
      if (typeof keys === 'string') {
        const out = {};
        if (store.has(keys)) out[keys] = store.get(keys);
        return out;
      }
      const out = {};
      for (const key of keys || []) if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    async set(payload) {
      for (const [key, value] of Object.entries(payload || {})) store.set(key, value);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key);
    }
  };
}

/** Slice a top-level `if (...) { ... }` registration block out of background.js. */
function registrationOf(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start > 0, marker + ' registration expected');
  const end = source.indexOf('\n}', start) + '\n}'.length;
  return source.slice(start, end);
}

function backgroundEnv(shared, options) {
  const store = shared ? shared.store : new Map();
  const opts = options || {};
  const sent = [];
  const tabMessages = [];
  const onChanged = [];
  const onCreated = [];
  const onDetermining = [];
  const downloadCalls = [];
  const state = { nextId: 500, failNext: false, lastError: null };
  const chrome = {
    runtime: {
      get lastError() { return state.lastError; },
      sendMessage(message, callback) {
        sent.push(message);
        const reply = typeof opts.reply === 'function' ? opts.reply(message) : undefined;
        if (typeof callback === 'function') callback(reply);
      }
    },
    tabs: {
      sendMessage(tabId, message) { tabMessages.push({ tabId, message }); }
    },
    downloads: {
      download(options, callback) {
        downloadCalls.push(options);
        if (state.failNext) {
          state.failNext = false;
          state.lastError = { message: 'invalid filename' };
          callback(undefined);
          state.lastError = null;
          return;
        }
        callback(state.nextId++);
      },
      onChanged: {
        addListener(listener) { onChanged.push(listener); }
      },
      onCreated: {
        addListener(listener) { onCreated.push(listener); }
      },
      onDeterminingFilename: {
        addListener(listener) { onDetermining.push(listener); }
      }
    },
    storage: { session: createSessionStorage(store) }
  };

  const registrations = [
    registrationOf(BACKGROUND, 'if (chrome.downloads && chrome.downloads.onChanged'),
    registrationOf(BACKGROUND, 'if (chrome.downloads && chrome.downloads.onCreated'),
    registrationOf(BACKGROUND, 'if (chrome.downloads && chrome.downloads.onDeterminingFilename')
  ].join('\n');

  const prelude = [
    "const NAMESPACE = 'LPS_EXT';",
    'const downloadJobs = new Map();',
    'const finalizingDownloads = new Set();',
    constSlice(BACKGROUND, 'downloadObjectUrls'),
    constSlice(BACKGROUND, 'pendingDownloadNames'),
    constSlice(BACKGROUND, 'PENDING_DOWNLOAD_NAME_TTL'),
    constSlice(BACKGROUND, 'NATIVE_SAVE_PREFIX')
  ].join('\n');
  const body = [
    'downloadEvent', 'offscreenRequest', 'releaseObjectUrl', 'rememberDownloadObjectUrl',
    'takeDownloadObjectUrl', 'rememberDownloadName', 'saveDownloadUrl', 'finalizeDownload',
    'pruneDownloadMarkers'
  ].map(name => functionSlice(BACKGROUND, name)).join('\n');
  const build = new Function('chrome', 'setTimeout', 'clearTimeout',
    prelude + '\n' + body + '\n' + registrations
    + '\nreturn { downloadObjectUrls, pendingDownloadNames, releaseObjectUrl, rememberDownloadObjectUrl, '
    + 'rememberDownloadName, takeDownloadObjectUrl, saveDownloadUrl, finalizeDownload, pruneDownloadMarkers };'
  );
  const env = build(chrome, () => 1, () => {});
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return {
    env, chrome, sent, tabMessages, onChanged, onCreated, onDetermining,
    downloadCalls, state, store, flush
  };
}

const revokes = sent => sent.filter(msg => msg && msg.target === 'ldp-offscreen' && msg.type === 'revoke');

test('saveDownloadUrl records the owning download and the URL is revoked only when it finishes', async () => {
  const { env, sent, onChanged, store, flush, downloadCalls } = backgroundEnv();
  assert.equal(onChanged.length, 1, 'one downloads.onChanged listener');

  const saved = await env.saveDownloadUrl('blob:https://example.com/first', 'first.mp4');
  assert.deepEqual(saved, { ok: true, id: 500 });
  assert.equal(downloadCalls[0].url, 'blob:https://example.com/first');
  assert.equal(downloadCalls[0].saveAs, false);
  assert.equal(env.downloadObjectUrls.get(500), 'blob:https://example.com/first');
  // Hand-off persisted for a possible worker restart.
  const entry = store.get('ldp:dlurl:500');
  assert.equal(entry.url, 'blob:https://example.com/first');
  assert.ok(typeof entry.at === 'number' && entry.at > 0);
  // Starting the download must not revoke anything yet.
  assert.equal(revokes(sent).length, 0);

  const listener = onChanged[0];
  // Unrelated deltas are ignored.
  listener({ id: 500 });
  listener({ id: 501, state: { current: 'complete' } });
  listener({});
  // Still downloading: keep the URL alive.
  listener({ id: 500, state: { current: 'in_progress' } });
  await flush();
  assert.equal(revokes(sent).length, 0);
  assert.ok(store.has('ldp:dlurl:500'));

  // Finished: revoke exactly once and forget the mapping.
  listener({ id: 500, state: { current: 'complete' } });
  await flush();
  assert.deepEqual(revokes(sent), [{ target: 'ldp-offscreen', type: 'revoke', url: 'blob:https://example.com/first' }]);
  assert.equal(store.has('ldp:dlurl:500'), false);
  assert.equal(env.downloadObjectUrls.has(500), false);

  listener({ id: 500, state: { current: 'complete' } });
  await flush();
  assert.equal(revokes(sent).length, 1, 'a repeated completion event does not revoke twice');

  // Interrupted downloads release their URL as well.
  const second = await env.saveDownloadUrl('blob:https://example.com/second', 'second.mp4');
  assert.equal(second.id, 501);
  listener({ id: 501, state: { current: 'interrupted' } });
  await flush();
  assert.deepEqual(revokes(sent).map(msg => msg.url), [
    'blob:https://example.com/first', 'blob:https://example.com/second'
  ]);
  assert.equal(store.has('ldp:dlurl:501'), false);
});

test('a restarted worker still frees the blob URL from session storage', async () => {
  const shared = { store: new Map() };
  const first = backgroundEnv(shared);
  const saved = await first.env.saveDownloadUrl('blob:https://example.com/restart', 'restart.mp4');
  assert.deepEqual(saved, { ok: true, id: 500 });
  assert.ok(shared.store.has('ldp:dlurl:500'));

  // Worker restarted: fresh in-memory map, same session storage.
  const second = backgroundEnv(shared);
  assert.equal(second.env.downloadObjectUrls.size, 0);
  second.onChanged[0]({ id: 500, state: { current: 'complete' } });
  await second.flush();
  assert.deepEqual(revokes(second.sent), [
    { target: 'ldp-offscreen', type: 'revoke', url: 'blob:https://example.com/restart' }
  ]);
  assert.equal(shared.store.has('ldp:dlurl:500'), false);
});

test('finalizeDownload frees the URL immediately only when the download could not start', async () => {
  const { env, sent, state, store, flush, downloadCalls, tabMessages, onChanged } = backgroundEnv();

  // Save reports an error: nothing will consume the URL, so release it now.
  state.failNext = true;
  const failed = await env.finalizeDownload('job-fail', [{ name: 'fail.mp4', objectUrl: 'blob:https://example.com/fail' }], '', 3);
  assert.equal(failed, true);
  assert.deepEqual(revokes(sent), [{ target: 'ldp-offscreen', type: 'revoke', url: 'blob:https://example.com/fail' }]);
  const doneEvent = tabMessages.map(item => item.message).filter(msg => msg.event === 'done').pop();
  assert.equal(doneEvent.jobId, 'job-fail');
  assert.equal(doneEvent.files.length, 1);
  assert.equal(doneEvent.files[0].error, 'invalid filename');
  assert.equal(doneEvent.files[0].id, undefined);

  // Successful start: no immediate revoke, mapping stored for later release.
  const ok = await env.finalizeDownload('job-ok', [{ name: 'ok.mp4', objectUrl: 'blob:https://example.com/ok' }], '', 3);
  assert.equal(ok, true);
  const callsAfterOk = downloadCalls.length;
  assert.equal(revokes(sent).length, 1, 'successful save waits for the download to finish');
  assert.ok(store.has('ldp:dlurl:500'), 'download id 500 owns the blob URL');
  assert.equal(store.get('ldp:dlurl:500').url, 'blob:https://example.com/ok');

  // The same job reported twice (RPC response + downloadFilesReady) is ignored.
  const duplicate = await env.finalizeDownload('job-ok', [{ name: 'ok.mp4', objectUrl: 'blob:https://example.com/ok' }], '', 3);
  assert.equal(duplicate, false);
  assert.equal(downloadCalls.length, callsAfterOk);

  // The completion event releases it afterwards, exactly once.
  onChanged[0]({ id: 500, state: { current: 'complete' } });
  await flush();
  assert.deepEqual(revokes(sent).map(msg => msg.url), [
    'blob:https://example.com/fail', 'blob:https://example.com/ok'
  ]);
  assert.equal(store.has('ldp:dlurl:500'), false);
  assert.ok(store.has('ldp:dldone:job-ok'));
});

test('pruneDownloadMarkers drops stale done-markers and object-URL hand-offs only', async () => {
  const { env, sent, store } = backgroundEnv();
  const old = Date.now() - 25 * 60 * 60 * 1000;
  const fresh = Date.now();
  store.set('ldp:dldone:old', old);
  store.set('ldp:dldone:fresh', fresh);
  store.set('ldp:dlurl:10', { url: 'blob:https://example.com/old', at: old });
  store.set('ldp:dlurl:11', { url: 'blob:https://example.com/fresh', at: fresh });
  store.set('ldp:capturedMedia:3', [{ url: 'https://example.com/v.mp4' }]);

  await env.pruneDownloadMarkers();
  assert.deepEqual(revokes(sent), [{ target: 'ldp-offscreen', type: 'revoke', url: 'blob:https://example.com/old' }]);
  assert.equal(store.has('ldp:dldone:old'), false);
  assert.equal(store.has('ldp:dlurl:10'), false);
  assert.equal(store.has('ldp:dldone:fresh'), true);
  assert.equal(store.has('ldp:dlurl:11'), true);
  assert.equal(store.has('ldp:capturedMedia:3'), true, 'unrelated session keys are untouched');

  // Nothing stale: no revoke and no storage removal.
  const before = sent.length;
  await env.pruneDownloadMarkers();
  assert.equal(sent.length, before);
  assert.equal(store.has('ldp:dlurl:11'), true);
});

test('saveDownloadUrl saves through the offscreen anchor so competing extensions cannot rename the file', async () => {
  const { env, sent, store, flush, downloadCalls, onChanged, onCreated, onDetermining } = backgroundEnv(null, {
    reply(message) {
      if (message && message.target === 'ldp-offscreen' && message.type === 'anchorDownload') return { ok: true };
      return undefined;
    }
  });
  const blob = 'blob:chrome-extension://mlpcodauuid/5f0c6f5e-uuid';
  const saved = await env.saveDownloadUrl(blob, 'IPZZ-006 测试标题.mp4');
  assert.deepEqual(saved, { ok: true, id: null });
  assert.equal(downloadCalls.length, 0, 'anchor path must not call chrome.downloads.download');
  assert.deepEqual(
    sent.find(msg => msg && msg.type === 'anchorDownload'),
    { target: 'ldp-offscreen', type: 'anchorDownload', url: blob, filename: 'IPZZ-006 测试标题.mp4' }
  );

  // The bookmark download id is bound to the blob URL through onCreated, so
  // completion still revokes the URL even without a downloads.download() id.
  assert.equal(onCreated.length, 1, 'downloads.onCreated listener registered');
  assert.equal(onDetermining.length, 1, 'downloads.onDeterminingFilename listener registered');
  onCreated[0]({ id: 900, url: blob });
  assert.equal(env.downloadObjectUrls.get(900), blob);
  assert.equal(store.get('ldp:dlurl:900').url, blob);
  // Unrelated downloads are left alone.
  onCreated[0]({ id: 901, url: 'blob:https://example.com/other' });
  assert.equal(env.downloadObjectUrls.has(901), false);
  assert.equal(revokes(sent).length, 0, 'the URL stays alive while the save runs');

  // Our onDeterminingFilename answer repeats the remembered title in case a
  // competing extension's empty suggestion is not the last word.
  const suggestions = [];
  onDetermining[0]({ id: 900, url: blob }, suggestion => suggestions.push(suggestion));
  assert.deepEqual(suggestions, [{ filename: 'IPZZ-006 测试标题.mp4', conflictAction: 'uniquify' }]);
  assert.equal(env.pendingDownloadNames.has(blob), false);
  // Downloads LinkDrag did not start get no suggestion at all.
  const unrelated = [];
  onDetermining[0]({ id: 901, url: 'blob:https://example.com/other' }, suggestion => unrelated.push(suggestion));
  assert.equal(unrelated.length, 0);

  onChanged[0]({ id: 900, state: { current: 'complete' } });
  await flush();
  assert.deepEqual(revokes(sent), [{ target: 'ldp-offscreen', type: 'revoke', url: blob }]);
  assert.equal(store.has('ldp:dlurl:900'), false);
});

test('saveDownloadUrl falls back to chrome.downloads.download when the offscreen anchor fails', async () => {
  const { env, sent, downloadCalls, store } = backgroundEnv();
  const blob = 'blob:chrome-extension://x/fallback';
  const saved = await env.saveDownloadUrl(blob, 'fallback.mp4');
  assert.deepEqual(saved, { ok: true, id: 500 });
  assert.equal(downloadCalls.length, 1);
  assert.equal(downloadCalls[0].url, blob);
  assert.equal(downloadCalls[0].filename, 'fallback.mp4');
  assert.equal(store.get('ldp:dlurl:500').url, blob);
  assert.ok(sent.some(msg => msg && msg.type === 'anchorDownload'), 'anchor was attempted first');
});

test('the offscreen document saves through an <a download> click carrying the title', () => {
  const start = OFFSCREEN.indexOf("if (message.type === 'anchorDownload')");
  const end = OFFSCREEN.indexOf("if (message.type === 'downloadJob')", start);
  assert.ok(start > 0 && end > start, 'anchorDownload handler expected');
  const branch = OFFSCREEN.slice(start, end).trim();
  const releases = [];
  const handler = new Function('document', 'scheduleAnchorRelease', `return function(message, sendResponse) { ${branch} };`);

  const created = [];
  const appended = [];
  const fakeDocument = {
    body: { appendChild(el) { appended.push(el); } },
    createElement(tag) {
      const el = {
        tagName: String(tag).toUpperCase(), style: {},
        clicked: 0, removed: 0,
        click() { this.clicked++; },
        remove() { this.removed++; }
      };
      created.push(el);
      return el;
    }
  };
  const listener = handler(fakeDocument, (url, delay) => releases.push({ url, delay }));
  const responses = [];
  const handled = listener({
    target: 'ldp-offscreen', type: 'anchorDownload',
    url: 'blob:chrome-extension://abc/uuid', filename: 'IPZZ-006 测试标题.mp4'
  }, value => responses.push(value));
  assert.equal(handled, false);
  assert.equal(created.length, 1);
  assert.equal(created[0].tagName, 'A');
  assert.equal(created[0].href, 'blob:chrome-extension://abc/uuid');
  assert.equal(created[0].download, 'IPZZ-006 测试标题.mp4');
  assert.equal(created[0].clicked, 1);
  assert.equal(created[0].removed, 1);
  assert.deepEqual(appended, [created[0]]);
  assert.deepEqual(responses, [{ ok: true }]);
  // The anchor path has no completion event, so the blob is released on a timer.
  assert.deepEqual(releases, [{ url: 'blob:chrome-extension://abc/uuid', delay: undefined }]);

  // Missing arguments are rejected without touching the DOM.
  listener({ target: 'ldp-offscreen', type: 'anchorDownload', url: '', filename: '' }, value => responses.push(value));
  assert.equal(created.length, 1);
  assert.deepEqual(responses[1], { ok: false, reason: 'bad-args' });
  assert.equal(releases.length, 1, 'a rejected anchor request schedules no release');
});

test('the offscreen document revokes blob URLs immediately and no longer proxies downloads', () => {
  const anchor = OFFSCREEN.indexOf("message.type === 'revoke'");
  assert.ok(anchor > 0, 'revoke handler expected');
  const start = OFFSCREEN.lastIndexOf('chrome.runtime.onMessage.addListener', anchor);
  const end = OFFSCREEN.indexOf('\n});', anchor) + '\n});'.length;
  const registration = OFFSCREEN.slice(start, end);

  const revoked = [];
  const responses = [];
  let listener = null;
  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { listener = fn; } }
    }
  };
  const URLStub = { revokeObjectURL(url) { revoked.push(url); } };
  new Function('chrome', 'URL', 'completedDownloadResults', 'releaseCompletedResultByUrl', registration)(
    chrome, URLStub, new Map(), url => URLStub.revokeObjectURL(url));
  assert.ok(listener, 'offscreen message listener registered');

  const response = value => responses.push(value);
  // Unrelated messages are ignored.
  assert.equal(listener({ target: 'ldp-offscreen', type: 'something' }, {}, response), false);
  assert.equal(listener({ type: 'revoke', url: 'blob:https://example.com/x' }, {}, response), false);
  assert.deepEqual(revoked, []);

  // Revoke happens synchronously, before any timer could fire.
  const handled = listener({ target: 'ldp-offscreen', type: 'revoke', url: 'blob:https://example.com/abc' }, {}, response);
  assert.equal(handled, false);
  assert.deepEqual(revoked, ['blob:https://example.com/abc']);
  assert.deepEqual(responses, [{ ok: true }]);

  // An empty URL is harmless.
  listener({ target: 'ldp-offscreen', type: 'revoke', url: '' }, {}, response);
  assert.deepEqual(revoked, ['blob:https://example.com/abc']);

  // The legacy offscreen proxy download path is gone.
  assert.doesNotMatch(OFFSCREEN, /function proxyDownload/);
  // Successful saves never revoke inline in the background.
  const finalize = functionSlice(BACKGROUND, 'finalizeDownload');
  assert.match(finalize, /if \(!write\.ok\) releaseObjectUrl\(file\.objectUrl\);/);
});
