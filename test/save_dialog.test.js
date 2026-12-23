'use strict';
/**
 * Native folder-picker save hand-off + persistent download history:
 *  - the in-page download dialog opens the Windows folder picker inside the
 *    click handler and tags the job with `saveMode: 'picker'`;
 *  - finalizeDownload parks a finished picker job in session storage and tells
 *    the page its files are ready instead of dropping them in Downloads;
 *  - handleSaveFinished records the final names / folder in chrome.storage.local
 *    history, emits `done` and releases the offscreen result;
 *  - cancel / write failure emit `cancelled` / `error` and do not record history;
 *  - jobs without a folder handle (picker unavailable / programmatic) still
 *    save through the offscreen anchor and are recorded under Downloads;
 *  - history entries dedupe by jobId, cap at DOWNLOAD_HISTORY_LIMIT, survive
 *    malformed jobs, and power re-download / reveal;
 *  - stale native hand-offs are pruned and released with their blob URLs;
 *  - history re-download opens the source page and delivers the pending
 *    request to the page once it is ready.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { functionSlice, constSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const OFFSCREEN = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
const DOWNLOAD_CENTER = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');

const EXT_BASE = 'chrome-extension://ldtest/';

function createStorage(store) {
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

function registrationOf(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start > 0, marker + ' registration expected');
  const end = source.indexOf('\n}', start) + '\n}'.length;
  return source.slice(start, end);
}

function backgroundEnv(shared, options) {
  const sessionStore = shared ? shared.session : new Map();
  const localStore = shared ? shared.local : new Map();
  const opts = options || {};
  const sent = [];
  const tabMessages = [];
  const createdTabs = [];
  const onChanged = [];
  const onCreated = [];
  const onDetermining = [];
  const downloadCalls = [];
  const state = { nextId: 500, nextTabId: 4242 };
  const chrome = {
    runtime: {
      id: 'ldtest',
      get lastError() { return null; },
      getURL(target) { return EXT_BASE + String(target || ''); },
      sendMessage(message, callback) {
        sent.push(message);
        let reply = typeof opts.reply === 'function' ? opts.reply(message) : undefined;
        if (reply === undefined && message && message.target === 'ldp-offscreen') {
          if (message.type === 'anchorDownload') reply = { ok: true };
          else if (message.type === 'downloadChunk') reply = { ok: true, base64: '', offset: 0, next: 0, eof: true, size: 0 };
          else if (message.type === 'releaseDownloadResult') reply = { ok: true };
        }
        if (typeof callback === 'function') callback(reply);
      }
    },
    tabs: {
      sendMessage(tabId, message, optionsOrCallback, callback) {
        tabMessages.push({ tabId, message });
        const done = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
        let reply = typeof opts.tabReply === 'function' ? opts.tabReply(tabId, message) : undefined;
        if (reply === undefined && message && message.type === 'ldp:historyAutoRedownload') reply = { ok: true };
        if (typeof done === 'function') done(reply);
      },
      create(createOptions, callback) {
        createdTabs.push(createOptions);
        const tab = { id: state.nextTabId++, url: createOptions && createOptions.url };
        if (typeof callback === 'function') callback(tab);
        return Promise.resolve(tab);
      }
    },
    downloads: {
      download(downloadOptions, callback) {
        downloadCalls.push(downloadOptions);
        callback(state.nextId++);
      },
      onChanged: { addListener(listener) { onChanged.push(listener); } },
      onCreated: { addListener(listener) { onCreated.push(listener); } },
      onDeterminingFilename: { addListener(listener) { onDetermining.push(listener); } }
    },
    storage: {
      session: opts.noSession ? undefined : createStorage(sessionStore),
      local: opts.noLocal ? undefined : createStorage(localStore)
    }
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
    'const nativeSavePending = new Map();',
    'const pendingHistoryDelivery = new Set();',
    constSlice(BACKGROUND, 'downloadObjectUrls'),
    constSlice(BACKGROUND, 'pendingDownloadNames'),
    constSlice(BACKGROUND, 'PENDING_DOWNLOAD_NAME_TTL'),
    constSlice(BACKGROUND, 'DOWNLOAD_HISTORY_KEY'),
    constSlice(BACKGROUND, 'DOWNLOAD_HISTORY_LIMIT'),
    constSlice(BACKGROUND, 'NATIVE_SAVE_PREFIX')
  ].join('\n');
  const body = [
    'downloadEvent', 'offscreenRequest', 'releaseObjectUrl', 'rememberDownloadObjectUrl',
    'takeDownloadObjectUrl', 'rememberDownloadName', 'saveDownloadUrl', 'normalizeDownloadMeta',
    'sanitizeHistoryJob', 'historyFilesMeta', 'loadDownloadHistory', 'saveDownloadHistory',
    'appendDownloadHistory', 'historyRecordFrom', 'beginNativePickerSave', 'handleSaveFinished',
    'recordAutoSaveHistory', 'requestHistoryRedownload', 'maybeDeliverPendingHistoryRedownload',
    'finalizeDownload', 'pruneDownloadMarkers'
  ].map(name => functionSlice(BACKGROUND, name)).join('\n');

  const build = new Function('chrome', 'setTimeout', 'clearTimeout',
    prelude + '\n' + body + '\n' + registrations
    + '\nreturn { downloadObjectUrls, pendingDownloadNames, nativeSavePending, pendingHistoryDelivery, '
    + 'downloadJobs, releaseObjectUrl, rememberDownloadObjectUrl, rememberDownloadName, takeDownloadObjectUrl, '
    + 'saveDownloadUrl, normalizeDownloadMeta, sanitizeHistoryJob, historyFilesMeta, loadDownloadHistory, '
    + 'saveDownloadHistory, appendDownloadHistory, historyRecordFrom, beginNativePickerSave, '
    + 'handleSaveFinished, recordAutoSaveHistory, requestHistoryRedownload, '
    + 'maybeDeliverPendingHistoryRedownload, finalizeDownload, pruneDownloadMarkers };'
  );
  const env = build(chrome, opts.setTimeout || setTimeout, opts.clearTimeout || clearTimeout);
  const settle = () => new Promise(resolve => setTimeout(resolve, 15));
  return {
    env, chrome, sent, tabMessages, createdTabs, onChanged, onCreated, onDetermining,
    downloadCalls, state, sessionStore, localStore, settle
  };
}

const revokes = sent => sent.filter(msg => msg && msg.target === 'ldp-offscreen' && msg.type === 'revoke');
const eventsOf = tabMessages => tabMessages.map(item => item.message).filter(msg => msg && msg.jobId);
const historyOf = localStore => localStore.get('ldp:downloadHistory') || [];

const SAMPLE_BLOB = 'blob:chrome-extension://ldtest/5b1d9f55-uuid';
const SAMPLE_FILES = [{
  name: 'IPZZ-006 测试标题.mp4', objectUrl: SAMPLE_BLOB, size: 4096, sha256: 'ab12', kind: 'video'
}];

const QUALITY_META = {
  title: 'The weekend ends.',
  qualityId: 'x-mp4-1',
  qualityLabel: '1080P · 10368K',
  pageUrl: 'https://x.com/dayao520/status/2131651432428216437',
  qualities: [
    { id: 'x-mp4-0', label: '4K · 25128K', kind: 'video', height: 2160, codec: 'MP4', ext: 'mp4' },
    { id: 'x-mp4-1', label: '1080P · 10368K', kind: 'video', height: 1080, codec: 'MP4', ext: 'mp4' }
  ]
};
const SAMPLE_JOB = { base: 'IPZZ-006 测试标题', container: 'mp4', kind: 'video' };

function seedPickerJob(sessionStore, jobId, tabId) {
  sessionStore.set('ldp:dljob:' + jobId, {
    tabId: tabId, meta: QUALITY_META, saveMode: 'picker', job: SAMPLE_JOB
  });
}

test('finalizeDownload in picker mode parks the save and tells the page files are ready', async () => {
  const { env, sent, tabMessages, downloadCalls, sessionStore } = backgroundEnv();
  seedPickerJob(sessionStore, 'job-pick', 11);

  const done = await env.finalizeDownload('job-pick', SAMPLE_FILES, 'TS 转封装', undefined);
  assert.equal(done, true);
  assert.equal(downloadCalls.length, 0, 'nothing goes through chrome.downloads before the page saves');
  assert.equal(sent.filter(msg => msg && msg.type === 'anchorDownload').length, 0, 'picker save never uses the anchor fallback');
  assert.equal(revokes(sent).length, 0, 'blob URL stays alive while the page streams it');

  const parked = sessionStore.get('ldp:native:job-pick');
  assert.ok(parked, 'pending save persisted for a possible worker restart');
  assert.equal(parked.tabId, 11);
  assert.equal(parked.meta.title, QUALITY_META.title);
  assert.equal(parked.meta.qualityId, 'x-mp4-1');
  assert.deepEqual(parked.files, [{
    index: 0, name: 'IPZZ-006 测试标题.mp4', size: 4096, kind: 'video', sha256: 'ab12'
  }]);
  assert.deepEqual(parked.job, SAMPLE_JOB);
  assert.equal(parked.note, 'TS 转封装');

  const events = eventsOf(tabMessages);
  const ready = events.find(msg => msg.event === 'ready');
  assert.ok(ready, 'page receives the ready event');
  assert.equal(ready.jobId, 'job-pick');
  assert.equal(ready.note, 'TS 转封装');
  assert.equal(ready.title, QUALITY_META.title);
  assert.deepEqual(ready.files, [{
    index: 0, name: 'IPZZ-006 测试标题.mp4', size: 4096, kind: 'video', sha256: 'ab12'
  }]);
  assert.equal(events.filter(msg => msg.event === 'done').length, 0);

  // Duplicate finalize (RPC response + downloadFilesReady) is ignored.
  assert.equal(await env.finalizeDownload('job-pick', SAMPLE_FILES, 'TS 转封装', 11), false);
  assert.equal(eventsOf(tabMessages).filter(msg => msg.event === 'ready').length, 1);
});

test('handleSaveFinished records history, emits done with the final names and frees the offscreen result', async () => {
  const { env, sent, tabMessages, localStore, sessionStore } = backgroundEnv();
  seedPickerJob(sessionStore, 'job-pick', 11);
  await env.finalizeDownload('job-pick', SAMPLE_FILES, 'TS 转封装', undefined);

  const handled = await env.handleSaveFinished({
    jobId: 'job-pick',
    ok: true,
    files: [{ index: 0, name: '改名后的标题 1080p.mp4', size: 8192 }],
    folder: { kind: 'custom', name: '我的视频' }
  }, { tab: { id: 11 } });
  assert.deepEqual(handled, { ok: true });

  const done = eventsOf(tabMessages).filter(msg => msg.event === 'done').pop();
  assert.ok(done, 'done event emitted');
  assert.equal(done.jobId, 'job-pick');
  assert.equal(done.percent, 100);
  assert.equal(done.note, 'TS 转封装');
  assert.deepEqual(done.files, [{ name: '改名后的标题 1080p.mp4', id: null, kind: 'video', size: 8192, sha256: 'ab12' }]);
  assert.deepEqual(done.folder, { kind: 'custom', name: '我的视频' });

  const history = historyOf(localStore);
  assert.equal(history.length, 1);
  assert.equal(history[0].jobId, 'job-pick');
  assert.equal(history[0].title, QUALITY_META.title);
  assert.equal(history[0].qualityId, 'x-mp4-1');
  assert.equal(history[0].qualityLabel, '1080P · 10368K');
  assert.equal(history[0].pageUrl, QUALITY_META.pageUrl);
  assert.equal(history[0].note, 'TS 转封装');
  assert.deepEqual(history[0].files, [{
    name: '改名后的标题 1080p.mp4', size: 8192, kind: 'video', sha256: 'ab12'
  }]);
  assert.deepEqual(history[0].folder, { kind: 'custom', name: '我的视频' });
  assert.deepEqual(history[0].job, SAMPLE_JOB);
  assert.ok(history[0].id.startsWith('dlh-'));

  const release = sent.find(msg => msg && msg.target === 'ldp-offscreen' && msg.type === 'releaseDownloadResult');
  assert.ok(release, 'offscreen blobs are released after the page wrote them');
  assert.equal(release.jobId, 'job-pick');
  assert.equal(sessionStore.has('ldp:native:job-pick'), false, 'pending save dropped');

  // Repeated report (window close / duplicate RPC) is a no-op.
  assert.deepEqual(await env.handleSaveFinished({ jobId: 'job-pick', ok: true }, { tab: { id: 11 } }), { ok: false, reason: 'not-found' });
  assert.equal(historyOf(localStore).length, 1);
});

test('cancelled or failed saves emit the matching event and never enter history', async () => {
  const cancelledEnv = backgroundEnv();
  seedPickerJob(cancelledEnv.sessionStore, 'job-cancel', 4);
  await cancelledEnv.env.finalizeDownload('job-cancel', SAMPLE_FILES, '', undefined);
  await cancelledEnv.env.handleSaveFinished({ jobId: 'job-cancel', ok: false, cancelled: true }, { tab: { id: 4 } });
  const cancelled = eventsOf(cancelledEnv.tabMessages).filter(msg => msg.event === 'cancelled').pop();
  assert.ok(cancelled, 'cancelled event emitted');
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(cancelled.message, '已取消保存');
  assert.equal(historyOf(cancelledEnv.localStore).length, 0);
  assert.ok(cancelledEnv.sent.some(msg => msg && msg.type === 'releaseDownloadResult' && msg.jobId === 'job-cancel'));
  assert.equal(eventsOf(cancelledEnv.tabMessages).filter(msg => msg.event === 'done').length, 0);

  const failedEnv = backgroundEnv();
  seedPickerJob(failedEnv.sessionStore, 'job-fail', 4);
  await failedEnv.env.finalizeDownload('job-fail', SAMPLE_FILES, '', undefined);
  await failedEnv.env.handleSaveFinished({
    jobId: 'job-fail', ok: false, reason: 'write-failed', message: '磁盘空间不足'
  }, { tab: { id: 4 } });
  const error = eventsOf(failedEnv.tabMessages).filter(msg => msg.event === 'error').pop();
  assert.ok(error, 'error event emitted');
  assert.equal(error.reason, 'write-failed');
  assert.equal(error.message, '磁盘空间不足');
  assert.equal(historyOf(failedEnv.localStore).length, 0);
  assert.ok(failedEnv.sent.some(msg => msg && msg.type === 'releaseDownloadResult' && msg.jobId === 'job-fail'));
});

test('a restarted worker still finishes the hand-off from session storage', async () => {
  const shared = { session: new Map(), local: new Map() };
  const first = backgroundEnv(shared);
  seedPickerJob(first.sessionStore, 'job-restart', 6);
  await first.env.finalizeDownload('job-restart', SAMPLE_FILES, '', undefined);
  await first.settle();
  assert.equal(first.env.nativeSavePending.size, 1);

  // Fresh worker: empty memory maps, same session/local storage.
  const second = backgroundEnv(shared);
  assert.equal(second.env.nativeSavePending.size, 0);
  const handled = await second.env.handleSaveFinished({
    jobId: 'job-restart', ok: true,
    files: [{ index: 0, name: '重启后保存.mp4' }],
    folder: { kind: 'downloads', name: 'Downloads' }
  }, { tab: { id: 6 } });
  assert.deepEqual(handled, { ok: true });
  const done = eventsOf(second.tabMessages).filter(msg => msg.event === 'done').pop();
  assert.ok(done, 'fresh worker emits done');
  assert.equal(done.files[0].name, '重启后保存.mp4');
  assert.equal(done.files[0].id, null);
  assert.equal(shared.local.get('ldp:downloadHistory').length, 1);
  assert.equal(shared.local.get('ldp:downloadHistory')[0].jobId, 'job-restart');
  assert.equal(shared.session.has('ldp:native:job-restart'), false);
  const release = second.sent.find(msg => msg && msg.type === 'releaseDownloadResult');
  assert.equal(release.jobId, 'job-restart');
});

test('jobs without a picker handle fall back to the anchor save and still record history', async () => {
  const { env, sent, tabMessages, localStore, sessionStore, downloadCalls } = backgroundEnv();
  const done = await env.finalizeDownload('job-anchor', SAMPLE_FILES, 'note', 3);
  assert.equal(done, true);
  const anchor = sent.find(msg => msg && msg.type === 'anchorDownload');
  assert.ok(anchor, 'anchor path is preferred over chrome.downloads');
  assert.equal(anchor.url, SAMPLE_BLOB);
  assert.equal(anchor.filename, 'IPZZ-006 测试标题.mp4');
  assert.equal(downloadCalls.length, 0);
  assert.equal(revokes(sent).length, 0, 'anchor download owns the URL');
  assert.equal(sessionStore.has('ldp:native:job-anchor'), false);

  const doneEvent = eventsOf(tabMessages).filter(msg => msg.event === 'done').pop();
  assert.equal(doneEvent.jobId, 'job-anchor');
  assert.deepEqual(doneEvent.files, [{ name: 'IPZZ-006 测试标题.mp4', id: null, error: undefined, sha256: 'ab12' }]);
  const history = historyOf(localStore);
  assert.equal(history.length, 1);
  assert.equal(history[0].jobId, 'job-anchor');
  assert.equal(history[0].title, 'IPZZ-006 测试标题');
  assert.equal(history[0].note, 'note');
  assert.deepEqual(history[0].folder, { kind: 'downloads', name: '下载文件夹' });
  assert.deepEqual(history[0].files, [{
    name: 'IPZZ-006 测试标题.mp4', size: 4096, kind: 'video', sha256: 'ab12'
  }]);
  assert.equal(history[0].job, undefined, 'downloads mode does not keep a picker job snapshot');
});

test('a racing second completion still resolves the picker hand-off from the in-memory snapshot', async () => {
  const { env, tabMessages, sessionStore, settle } = backgroundEnv();
  env.downloadJobs.set('job-race', {
    tabId: 9, startedAt: Date.now(), cancelled: false,
    pageUrl: QUALITY_META.pageUrl, meta: QUALITY_META, saveMode: 'picker', job: SAMPLE_JOB
  });
  const winner = env.finalizeDownload('job-race', SAMPLE_FILES, '', -1);
  env.downloadJobs.delete('job-race');
  sessionStore.delete('ldp:dljob:job-race');
  const loser = await env.finalizeDownload('job-race', SAMPLE_FILES, '', 9);
  assert.equal(loser, false, 'duplicate completion ignored');
  assert.equal(await winner, true);
  assert.equal(eventsOf(tabMessages).filter(msg => msg.event === 'ready').length, 1);
  const parked = sessionStore.get('ldp:native:job-race');
  assert.equal(parked.tabId, 9, 'tab id comes from the in-memory snapshot');
  assert.equal(parked.meta.title, QUALITY_META.title);
  assert.equal(parked.meta.qualityId, 'x-mp4-1');
  assert.equal(parked.meta.qualities.length, 2);
  await settle();
});

test('history entries dedupe by jobId, move newest first and cap at the limit', async () => {
  const { env, localStore } = backgroundEnv();
  const base = { title: '第一版', files: [{ name: 'a.mp4', size: 10, kind: 'video', sha256: 'aa' }] };
  const first = await env.appendDownloadHistory(Object.assign({}, base, { jobId: 'same', id: 'dlh-1' }));
  assert.ok(first && first.id);
  await env.appendDownloadHistory(Object.assign({}, base, { jobId: 'other', title: '另一个', id: 'dlh-2' }));
  await env.appendDownloadHistory(Object.assign({}, base, { jobId: 'same', title: '更新后的标题' }));
  let list = await env.loadDownloadHistory();
  assert.deepEqual(list.map(entry => entry.jobId), ['same', 'other']);
  assert.equal(list[0].title, '更新后的标题');

  for (let index = 0; index < 205; index += 1) {
    await env.appendDownloadHistory({
      jobId: 'bulk-' + index, title: '批量 ' + index,
      files: [{ name: 'f' + index + '.mp4', size: index, kind: 'video' }]
    });
  }
  list = await env.loadDownloadHistory();
  assert.equal(list.length, 200, 'history is capped');
  assert.equal(list[0].jobId, 'bulk-204');
  assert.equal(localStore.get('ldp:downloadHistory').length, 200);

  // Rows without files are ignored; load survives a storage-less worker.
  assert.equal(await env.appendDownloadHistory({ jobId: 'empty', files: [] }), null);
  const noLocal = backgroundEnv(null, { noLocal: true });
  assert.deepEqual(await noLocal.env.loadDownloadHistory(), []);
  assert.equal(await noLocal.env.saveDownloadHistory([{ id: 'x' }]), false);

  // Malformed or oversized job snapshots are dropped rather than stored.
  assert.equal(env.sanitizeHistoryJob(null), null);
  assert.equal(env.sanitizeHistoryJob({ base: 'ok' }).base, 'ok');
  const huge = { base: 'big', pad: 'x'.repeat(70000) };
  assert.equal(env.sanitizeHistoryJob(huge), null);
  const filesMeta = env.historyFilesMeta(Array.from({ length: 40 }, (_, index) => ({
    name: 'n' + index + '.mp4', size: -3, kind: 'video', sha256: 'h' + index
  })));
  assert.equal(filesMeta.length, 32);
  assert.equal(filesMeta[0].size, 0);
});

test('pruneDownloadMarkers releases stale native hand-offs and history tickets', async () => {
  const { env, sent, sessionStore } = backgroundEnv();
  const old = Date.now() - 25 * 60 * 60 * 1000;
  const fresh = Date.now();
  sessionStore.set('ldp:native:old-job', { createdAt: old, files: [{ name: 'a.mp4' }] });
  sessionStore.set('ldp:native:fresh-job', { createdAt: fresh, files: [{ name: 'b.mp4' }] });
  sessionStore.set('ldp:redl:5', { at: old, record: { id: 'dlh-old' } });
  sessionStore.set('ldp:redl:6', { at: fresh, record: { id: 'dlh-fresh' } });
  sessionStore.set('ldp:dldone:old', old);
  sessionStore.set('ldp:dldone:fresh', fresh);
  sessionStore.set('ldp:dlurl:10', { url: 'blob:https://example.com/old', at: old });

  await env.pruneDownloadMarkers();
  assert.equal(sessionStore.has('ldp:native:old-job'), false);
  assert.equal(sessionStore.has('ldp:native:fresh-job'), true);
  assert.equal(sessionStore.has('ldp:redl:5'), false);
  assert.equal(sessionStore.has('ldp:redl:6'), true);
  assert.equal(sessionStore.has('ldp:dldone:old'), false);
  assert.equal(sessionStore.has('ldp:dldone:fresh'), true);
  const released = sent.filter(msg => msg && msg.target === 'ldp-offscreen'
    && (msg.type === 'releaseDownloadResult' || msg.type === 'revoke'));
  assert.ok(released.some(msg => msg.type === 'releaseDownloadResult' && msg.jobId === 'old-job'));
  assert.ok(released.some(msg => msg.type === 'revoke' && msg.url === 'blob:https://example.com/old'));
  assert.equal(released.some(msg => msg.type === 'releaseDownloadResult' && msg.jobId === 'fresh-job'), false);
});

test('history re-download opens the source page and delivers the pending request to the page', async () => {
  const fastTimer = (fn, delay) => {
    if (Number(delay) <= 4000) { queueMicrotask(fn); return 0; }
    return setTimeout(fn, delay);
  };
  const { env, createdTabs, tabMessages, sessionStore } = backgroundEnv(null, { setTimeout: fastTimer });
  assert.deepEqual(await env.requestHistoryRedownload({ url: 'javascript:alert(1)', record: { id: 'x' } }), { ok: false, reason: 'invalid-url' });
  assert.deepEqual(await env.requestHistoryRedownload({ url: 'https://example.com/v', record: null }), { ok: false, reason: 'no-record' });

  const record = {
    id: 'dlh-9', jobId: 'job-9', title: '示例视频', qualityId: 'x-mp4-1',
    pageUrl: 'https://example.com/v', files: [{ name: 'v.mp4', size: 10 }]
  };
  const reply = await env.requestHistoryRedownload({ url: 'https://example.com/v', record: record });
  assert.deepEqual(reply, { ok: true, tabId: 4242 });
  assert.deepEqual(createdTabs, [{ url: 'https://example.com/v', active: true }]);
  const ticket = sessionStore.get('ldp:redl:4242');
  assert.ok(ticket && typeof ticket.at === 'number');
  assert.equal(ticket.record.id, 'dlh-9');

  env.maybeDeliverPendingHistoryRedownload(4242);
  for (let attempt = 0; attempt < 20 && sessionStore.has('ldp:redl:4242'); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const delivered = tabMessages.find(item => item.tabId === 4242
    && item.message && item.message.type === 'ldp:historyAutoRedownload');
  assert.ok(delivered, 'page receives the pending history re-download');
  assert.equal(delivered.message.namespace, 'LPS_EXT');
  assert.equal(delivered.message.record.id, 'dlh-9');
  assert.equal(sessionStore.has('ldp:redl:4242'), false, 'ticket cleared after acknowledgement');

  // Stale tickets are dropped without messaging the page.
  const stale = backgroundEnv(null, { setTimeout: fastTimer });
  stale.sessionStore.set('ldp:redl:7', { at: Date.now() - 16 * 60 * 1000, record: { id: 'dlh-stale' } });
  stale.env.maybeDeliverPendingHistoryRedownload(7);
  for (let attempt = 0; attempt < 20 && stale.sessionStore.has('ldp:redl:7'); attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(stale.sessionStore.has('ldp:redl:7'), false);
  assert.equal(stale.tabMessages.length, 0);
});

test('background wires the new save/history messages and drops the old save popup protocol', () => {
  for (const type of ['ldp:saveFinished', 'ldp:downloadChunk', 'ldp:historyList', 'ldp:historyRemove', 'ldp:historyClear', 'ldp:historyRedownload']) {
    assert.match(BACKGROUND, new RegExp("type === '" + type + "'"), type + ' handler expected');
  }
  assert.match(BACKGROUND, /maybeDeliverPendingHistoryRedownload\(tabId\)/);
  assert.match(BACKGROUND, /chrome\.tabs\.onUpdated/);
  assert.doesNotMatch(BACKGROUND, /ldp:saveSessionGet|ldp:saveSessionResult|ldp:saveQuality/);
  assert.doesNotMatch(BACKGROUND, /save\.html/);
  assert.equal(fs.existsSync(path.join(ROOT, 'extension', 'save.html')), false, 'save popup page removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'extension', 'save.js')), false, 'save popup script removed');
  assert.equal(fs.existsSync(path.join(ROOT, 'extension', 'save.css')), false, 'save popup stylesheet removed');
  assert.match(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'), /downloads/);
});

test('offscreen exposes chunk reads and explicit release for the picker hand-off', () => {
  assert.match(OFFSCREEN, /function readDownloadChunk\(request\)/);
  assert.match(OFFSCREEN, /message\.type === 'downloadChunk'/);
  assert.match(OFFSCREEN, /message\.type === 'releaseDownloadResult'/);
  assert.match(OFFSCREEN, /completedDownloadResults\.set\(jobId/);
  assert.match(OFFSCREEN, /blob\.slice\(offset, end\)/);
  assert.match(OFFSCREEN, /message\.type === 'anchorDownload'/);
});

const PICKER_SOURCE = [
  'nativeFolderPickerAvailable', 'pickNativeSaveFolder'
].map(name => functionSlice(CONTENT, name)).join('\n');

test('the page uses the system folder picker and treats cancel as no download', async () => {
  let pickerCalls = 0;
  let nextBehavior = 'ok';
  const handle = { name: 'Videos', async getFileHandle() { return {}; } };
  const loadPicker = (picker, secure) => {
    const windowStub = { showDirectoryPicker: picker, isSecureContext: secure !== false };
    windowStub.top = windowStub;
    windowStub.self = windowStub;
    const factory = new Function('window',
      PICKER_SOURCE + '\nreturn { nativeFolderPickerAvailable, pickNativeSaveFolder };');
    return factory(windowStub);
  };
  const okApi = loadPicker(async options => {
    pickerCalls += 1;
    assert.deepEqual(options, { id: 'linkdrag-save-folder', mode: 'readwrite', startIn: 'downloads' });
    if (nextBehavior === 'abort') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (nextBehavior === 'error') throw new Error('not allowed');
    return handle;
  });
  assert.equal(okApi.nativeFolderPickerAvailable(), true);
  assert.deepEqual(await okApi.pickNativeSaveFolder(), { ok: true, handle: handle });
  nextBehavior = 'abort';
  assert.deepEqual(await okApi.pickNativeSaveFolder(), { ok: false, reason: 'cancelled' });
  nextBehavior = 'error';
  const denied = await okApi.pickNativeSaveFolder();
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'unavailable');
  assert.equal(pickerCalls, 3);

  const withoutPicker = loadPicker(undefined);
  assert.equal(withoutPicker.nativeFolderPickerAvailable(), false);
  assert.deepEqual(await withoutPicker.pickNativeSaveFolder(), { ok: false, reason: 'unavailable' });
  const insecure = loadPicker(async () => handle, false);
  assert.equal(insecure.nativeFolderPickerAvailable(), false);
});

test('the download click asks for the folder before starting the job and tags picker jobs', () => {
  assert.match(CONTENT, /showDirectoryPicker\(\{\s*id: 'linkdrag-save-folder',\s*mode: 'readwrite',\s*startIn: 'downloads'\s*\}\)/);
  assert.match(CONTENT, /if \(picked\.reason === 'cancelled'\) \{[\s\S]{0,220}已取消下载/);
  assert.match(CONTENT, /const picked = await pickNativeSaveFolder\(\);[\s\S]{0,2600}startDownloadJob\(item, job, ui, downloadMetaFor\(item, descriptor, allOptions, option, job\.base\), folderHandle \? \{ folderHandle: folderHandle \} : null\)/);
  assert.match(CONTENT, /if \(pickerHandle\) \{[\s\S]{0,420}saveMode: 'picker'/);
  assert.match(CONTENT, /if \(task\.folderHandle\) pickerSaveHandles\.set\(String\(reply\.jobId\), task\.folderHandle\)/);
  assert.match(CONTENT, /type: 'ldp:saveFinished'/);
  assert.match(CONTENT, /type: 'ldp:downloadChunk'/);
  assert.match(CONTENT, /async function handleDownloadReadyEvent\(/);
  assert.match(CONTENT, /async function writeJobFilesToHandle\(jobId, folderHandle, files, onProgress\)/);
  assert.match(CONTENT, /async function resolveAvailableFileName\(dirHandle, wanted\)/);
  assert.match(CONTENT, /function handleHistoryAutoRedownload\(record\)/);
  assert.match(CONTENT, /function redownloadFromHistory\(record\)/);
  assert.match(CONTENT, /function revealHistoryFolder\(record\)/);
  assert.match(CONTENT, /ldp:historyAutoRedownload/);
  assert.match(CONTENT, /if \(!handle\) \{[\s\S]{0,260}cancelled: true[\s\S]{0,120}picker-lost/);
  assert.doesNotMatch(CONTENT, /function startSavedQualityDownload/);
  assert.doesNotMatch(CONTENT, /function rememberDownloadChoice/);
  // The page no longer renders its own save dialog.
  assert.doesNotMatch(CONTENT, /save-\$\{|save\.html|openSaveDialogWindow/);
});

test('history re-download asks for the folder inside the click and falls back to reopening the page', async () => {
  const fn = functionSlice(CONTENT, 'redownloadFromHistory');
  const calls = [];
  const build = (overrides) => {
    const deps = Object.assign({
      pickNativeSaveFolder: async () => ({ ok: true, handle: { name: 'Clips' } }),
      downloadStandaloneItem: () => ({ title: '页面' }),
      startDownloadJob: async (item, job, ui, meta, options) => {
        calls.push({ kind: 'start', job, meta, options });
        return { ok: true, files: ['v.mp4'] };
      },
      requestHistoryReopen: async record => { calls.push({ kind: 'reopen', record }); return { ok: true }; },
      toastStandalone: message => { calls.push({ kind: 'toast', message }); }
    }, overrides || {});
    const factory = new Function(...Object.keys(deps),
      "const location = { href: 'https://example.com/current' };\n" + fn + '\nreturn redownloadFromHistory;');
    return factory(...Object.values(deps));
  };

  // No stored job: reopen the original page so it can rebuild the job.
  const reopenOnly = build();
  const noJob = await reopenOnly({ id: 'dlh-1', pageUrl: 'https://example.com/v', files: [] });
  assert.deepEqual(noJob, { ok: false, reason: 'reopened' });
  assert.equal(calls.filter(call => call.kind === 'reopen').length, 1);

  // Cancelling the system folder dialog aborts without starting a download.
  calls.length = 0;
  const cancelled = await build({ pickNativeSaveFolder: async () => ({ ok: false, reason: 'cancelled' }) })({
    id: 'dlh-2', jobId: 'job-2', pageUrl: 'https://example.com/v', title: '标题',
    qualityId: 'q-1', qualityLabel: '1080P', job: { base: '标题', container: 'mp4' }
  });
  assert.deepEqual(cancelled, { ok: false, reason: 'cancelled' });
  assert.equal(calls.filter(call => call.kind === 'start').length, 0);

  // With a job and a folder the saved job restarts directly.
  calls.length = 0;
  const record = {
    id: 'dlh-3', jobId: 'job-3', pageUrl: 'https://example.com/v', title: '标题',
    qualityId: 'q-1', qualityLabel: '1080P', job: { base: '标题', container: 'mp4' }
  };
  const ok = await build()(record);
  assert.deepEqual(ok, { ok: true, files: ['v.mp4'] });
  const start = calls.find(call => call.kind === 'start');
  assert.equal(start.meta.title, '标题');
  assert.equal(start.meta.qualityId, 'q-1');
  assert.equal(start.meta.qualityLabel, '1080P');
  assert.equal(start.options.folderHandle.name, 'Clips');
  assert.equal(start.options.pageUrl, 'https://example.com/v');
  assert.equal(calls.filter(call => call.kind === 'reopen').length, 0);

  // A failed direct restart falls back to reopening the page.
  calls.length = 0;
  const fallback = await build({
    startDownloadJob: async (item, job, ui, meta, options) => {
      calls.push({ kind: 'start', job, meta, options });
      return { ok: false, reason: 'expired' };
    }
  })(record);
  assert.deepEqual(fallback, { ok: false, reason: 'reopened', cause: 'expired' });
  assert.equal(calls.filter(call => call.kind === 'reopen').length, 1);
});

test('revealing a history entry explains custom folders and opens Downloads via the downloads API', () => {
  const fn = functionSlice(CONTENT, 'revealHistoryFolder');
  const calls = [];
  const factory = new Function('toastStandalone', 'revealDownloadFile',
    fn + '\nreturn revealHistoryFolder;');
  const reveal = factory(
    message => calls.push({ kind: 'toast', message }),
    (name, folder, extra) => calls.push({ kind: 'reveal', name, folder, extra })
  );
  reveal({
    files: [{ name: 'clip.mp4' }],
    folder: { kind: 'custom', name: '我的视频' }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'toast');
  assert.match(calls[0].message, /我的视频/);
  assert.match(calls[0].message, /资源管理器/);

  calls.length = 0;
  reveal({
    files: [{ name: 'clip.mp4' }],
    folder: { kind: 'downloads', name: '下载文件夹' }
  });
  assert.deepEqual(calls, [{
    kind: 'reveal', name: 'clip.mp4', folder: false, extra: { folderName: '下载文件夹', folderKind: 'downloads' }
  }]);
  calls.length = 0;
  reveal({ files: [], folder: { kind: 'downloads', name: '下载文件夹' } });
  assert.deepEqual(calls, [{
    kind: 'reveal', name: '', folder: false, extra: { folderName: '下载文件夹', folderKind: 'downloads' }
  }]);
});

test('the download center renders history with redownload, reveal and delete actions', () => {
  assert.match(DOWNLOAD_CENTER, /window\.__LPS_DC_DEPS__/);
  assert.match(DOWNLOAD_CENTER, /window\.__LPS_DC__\s*=/);
  assert.match(DOWNLOAD_CENTER, /function renderHistorySection\(\)/);
  assert.match(DOWNLOAD_CENTER, /下载历史/);
  assert.match(DOWNLOAD_CENTER, /还没有下载历史/);
  assert.match(DOWNLOAD_CENTER, /重新下载/);
  assert.match(DOWNLOAD_CENTER, /打开所在文件夹/);
  assert.match(DOWNLOAD_CENTER, /清空历史/);
  assert.match(DOWNLOAD_CENTER, /setAttribute\('role', 'listitem'\)/);
  assert.match(DOWNLOAD_CENTER, /SHA-256:/);
  assert.match(DOWNLOAD_CENTER, /redownloadHistory\(entry\)/);
  assert.match(DOWNLOAD_CENTER, /revealHistoryFolder\(entry\)/);
  assert.match(DOWNLOAD_CENTER, /removeHistory\(entry\.id\)/);
  assert.match(DOWNLOAD_CENTER, /deps\.loadHistory\(false\)/);
});

const POPUP_HTML = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
const I18N_JS = fs.readFileSync(path.join(ROOT, 'extension', 'i18n.js'), 'utf8');

test('the download dialog never auto-starts the audio preset outside a click gesture', () => {
  const fill = functionSlice(CONTENT, 'fillDownloadDialog');
  const mainAt = fill.indexOf('ui.mainBtn.onclick');
  const cancelAt = fill.indexOf('ui.cancelBtn.onclick');
  assert.ok(mainAt > 0 && cancelAt > mainAt, 'dialog wires the main and cancel buttons');
  assert.match(fill.slice(mainAt, mainAt + 80), /runSelected\(false\)/, 'main button starts the download');
  const tail = fill.slice(cancelAt);
  assert.match(tail, /setPressed\(\);\s*\/\/ Never auto-start here/, 'audio preset no longer calls runSelected() by itself');
  const afterButtons = tail.slice(tail.indexOf('ui.cancelBtn.onclick'));
  // The fallback branch inside runSelected() may still schedule runSelected(true);
  // nothing after the cancel handler may start a download on its own.
  assert.doesNotMatch(afterButtons.slice(afterButtons.indexOf('};\n    setPressed();')), /runSelected\s*\(/);
});

test('retrying a failed task from the download center asks for the folder first and keeps the metadata', async () => {
  const fn = functionSlice(CONTENT, 'retryDownloadRecord');
  const calls = [];
  const records = [];
  const build = (overrides) => {
    const deps = Object.assign({
      pickNativeSaveFolder: async () => { calls.push({ kind: 'pick' }); return { ok: true, handle: { name: 'Videos' } }; },
      toastStandalone: message => calls.push({ kind: 'toast', message }),
      downloadStandaloneItem: () => ({ title: '页面' }),
      startDownloadJob: async (item, job, ui, meta, options) => {
        calls.push({ kind: 'start', item, job, ui, meta, options });
        return { ok: true, files: [{ name: 'v.mp4', size: 10 }] };
      },
      refreshDownloadCenter: () => calls.push({ kind: 'refresh' }),
      downloadCenterRecords: records
    }, overrides || {});
    const factory = new Function(...Object.keys(deps),
      "const location = { href: 'https://example.com/current' };\n" + fn + '\nreturn retryDownloadRecord;');
    return factory(...Object.values(deps));
  };

  // Rows without a job snapshot cannot be retried.
  assert.deepEqual(await build({})({ jobId: 'x' }), { ok: false, reason: 'no-job' });
  assert.equal(calls.length, 0);

  // Cancelling the folder dialog aborts without starting a download.
  const record = {
    jobId: 'job-retry', title: '示例视频', base: '示例视频',
    qualityId: 'q-1080', qualityLabel: '1080P · 超清',
    qualities: [{ id: 'q-1080', label: '1080P · 超清', kind: 'video' }],
    job: { base: '示例视频', container: 'mp4', kind: 'video' }
  };
  records.push(record);
  const cancelled = await build({ pickNativeSaveFolder: async () => ({ ok: false, reason: 'cancelled' }) })(record);
  assert.deepEqual(cancelled, { ok: false, reason: 'cancelled' });
  assert.equal(calls.filter(call => call.kind === 'start').length, 0);
  assert.deepEqual(calls.filter(call => call.kind === 'toast').map(call => call.message), ['已取消下载']);
  assert.strictEqual(records[0], record, 'cancelled retry keeps the row');
  calls.length = 0;

  // The folder picker is requested synchronously, before the first await.
  const pending = build()(record);
  assert.deepEqual(calls.map(call => call.kind), ['pick'], 'picker runs inside the click gesture');
  const result = await pending;
  assert.deepEqual(result, { ok: true, files: [{ name: 'v.mp4', size: 10 }] });
  const started = calls.find(call => call.kind === 'start');
  assert.ok(started, 'job restarted');
  assert.equal(started.meta.title, '示例视频');
  assert.equal(started.meta.qualityId, 'q-1080');
  assert.equal(started.meta.qualityLabel, '1080P · 超清');
  assert.deepEqual(started.meta.qualities, [{ id: 'q-1080', label: '1080P · 超清', kind: 'video' }]);
  assert.equal(started.meta.pageUrl, 'https://example.com/current');
  assert.equal(started.options.folderHandle.name, 'Videos');
  assert.deepEqual(started.job, record.job);
  assert.equal(records.length, 0, 'old row removed before restarting');
  assert.equal(calls.filter(call => call.kind === 'refresh').length, 1);
  calls.length = 0;

  // Without a usable picker the job still restarts through the fallback path.
  records.push(record);
  await build({ pickNativeSaveFolder: async () => ({ ok: false, reason: 'unavailable' }) })(record);
  const fallback = calls.find(call => call.kind === 'start');
  assert.ok(fallback);
  assert.equal(fallback.options, null);
  assert.equal(records.length, 0);
});

test('the download center retry button and the popup entry wire the new save flow', () => {
  assert.match(DOWNLOAD_CENTER, /typeof deps\.retryRecord !== 'function'/);
  assert.match(DOWNLOAD_CENTER, /pending = deps\.retryRecord\(record\)/);
  assert.match(CONTENT, /retryRecord: retryDownloadRecord/);
  assert.match(CONTENT, /type === 'ldp:open-download-center'/);
  assert.match(POPUP_HTML, /id="openDownloadCenter"[^>]*title="查看下载任务与下载历史"/);
  assert.match(POPUP_JS, /ui\.openDownloadCenter = \$\('openDownloadCenter'\)/);
  assert.match(POPUP_JS, /ui\.openDownloadCenter\.addEventListener\('click', \(\) => openInPage\('ldp:open-download-center'\)\)/);
  assert.match(I18N_JS, /'下载任务': 'Download tasks'/);
  // Queued tasks keep their title / quality so history entries and retries stay complete.
  const start = functionSlice(CONTENT, 'startDownloadJob');
  assert.match(start, /title: String\(\(jobMeta && jobMeta\.title\) \|\| job\.base \|\| job\.title \|\| '下载任务'\)\.slice\(0, 200\)/);
  assert.match(start, /qualityId: String\(\(jobMeta && jobMeta\.qualityId\) \|\| ''\)\.slice\(0, 60\)/);
});
