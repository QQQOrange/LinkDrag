'use strict';
/**
 * Regression coverage for the "没有拿到可用音轨" failure on the Douyin
 * /jingxuan recommendation feed and for the MSE recovery paths.
 *
 * On /jingxuan the address bar has no aweme id and the SSR HTML contains no
 * feed items, so the summary used to skip or lose the detail lookup, fall back
 * to the MSE blob, and fail because the blob URL could not be mapped back to
 * the player's SourceBuffer.  These tests exercise the real hook and content
 * helpers in sandboxes:
 *  - the MAIN-world hook answers id requests and reads card /video/<id> links;
 *  - MSE captures keep the fMP4 init segment and map unknown blob URLs to the
 *    active audio SourceBuffer owner;
 *  - extractAudioFromMseChunks tries every SourceBuffer group until one
 *    decodes to audible audio;
 *  - the background resolver fallback normalises seconds to milliseconds and
 *    filters unsafe / duplicate URLs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'douyin_hook.js'), 'utf8');

const AWEME = '7705023120167456035';

function loadHook(options) {
  const opts = options || {};
  const posted = [];
  const listeners = [];
  class FakeSourceBuffer { appendBuffer() {} }
  class FakeMediaSource {
    addSourceBuffer() { return new FakeSourceBuffer(); }
    endOfStream() {}
  }
  class FakeXHR {
    open() {}
    send() {}
    addEventListener() {}
    getResponseHeader() { return ''; }
  }
  let blobSeq = 0;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    ArrayBuffer,
    Uint8Array,
    document: {
      title: '抖音',
      cookie: '',
      querySelector: sel => (sel === '[data-lps-current-video]' ? (opts.marked || null) : null),
      querySelectorAll: sel => (sel === 'video' ? (opts.videos || []) : [])
    },
    location: {
      pathname: opts.pathname || '/jingxuan',
      search: opts.search || '',
      href: 'https://www.douyin.com/jingxuan',
      hostname: 'www.douyin.com'
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    performance: { getEntriesByType: () => [] },
    PerformanceObserver: class { observe() {} },
    XMLHttpRequest: FakeXHR,
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    URL: { createObjectURL() { blobSeq += 1; return 'blob:https://www.douyin.com/' + blobSeq; } },
    URLSearchParams,
    fetch: () => Promise.resolve({
      clone: () => ({ text: () => Promise.resolve('') }),
      headers: { get: () => '' },
      text: () => Promise.resolve('')
    })
  };
  sandbox.window = sandbox;
  sandbox.__lpsListeners = listeners;
  sandbox.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
  sandbox.postMessage = message => { posted.push(message); };
  vm.createContext(sandbox);
  vm.runInContext(HOOK, sandbox);
  // The listener compares event.source with the realm's own `window`
  // (globalThis), so events must be constructed inside the sandbox realm.
  vm.runInContext(
    'globalThis.__lpsDeliver = function (data) {'
    + ' for (var i = 0; i < __lpsListeners.length; i++) __lpsListeners[i]({ source: globalThis, data: data });'
    + ' };',
    sandbox
  );
  const deliver = data => { sandbox.__lpsDeliver(data); };
  return { sandbox, posted, deliver };
}

test('hook answers id requests from the marked player card link on /jingxuan', () => {
  const link = {
    getAttribute: name => (name === 'href' ? '/video/' + AWEME : null),
    href: 'https://www.douyin.com/video/' + AWEME
  };
  const video = {
    tagName: 'VIDEO',
    getAttribute: () => null,
    attributes: [],
    className: '',
    outerHTML: '<video></video>',
    parentElement: null,
    querySelectorAll: () => []
  };
  const card = {
    tagName: 'DIV',
    getAttribute: () => null,
    attributes: [],
    className: '',
    outerHTML: '<div></div>',
    parentElement: null,
    querySelectorAll: sel => (sel === 'video' ? [video] : [link])
  };
  video.parentElement = card;

  const { posted, deliver } = loadHook({ marked: video, videos: [video] });
  // HELLO broadcasts the session token the hook must echo back.
  deliver({ source: 'LPS_HOOK_HELLO', token: 'tok-1' });
  deliver({ source: 'LPS_DOUYIN_ID_REQUEST', id: 'req-1', token: 'tok-1' });
  const reply = posted.find(message => message.source === 'LPS_DOUYIN_ID_RESULT' && message.id === 'req-1');
  assert.ok(reply, 'hook must answer LPS_DOUYIN_ID_REQUEST');
  assert.equal(reply.awemeId, AWEME);
  assert.equal(reply.token, 'tok-1');
});

test('hook prefers marked player attributes over card links', () => {
  const video = {
    tagName: 'VIDEO',
    getAttribute: name => (name === 'data-e2e-vid' ? AWEME : null),
    attributes: [],
    className: '',
    outerHTML: '<video></video>',
    parentElement: null,
    querySelectorAll: () => []
  };
  const { posted, deliver } = loadHook({ marked: video, videos: [video] });
  deliver({ source: 'LPS_DOUYIN_ID_REQUEST', id: 'req-2', token: 'tok-2' });
  const reply = posted.find(message => message.source === 'LPS_DOUYIN_ID_RESULT' && message.id === 'req-2');
  assert.ok(reply);
  assert.equal(reply.awemeId, AWEME);
});

test('MSE capture keeps the init segment and recovers chunks for an unmapped blob URL', () => {
  const { sandbox, posted, deliver } = loadHook();
  const mediaSource = new sandbox.MediaSource();
  const blobUrl = sandbox.URL.createObjectURL(mediaSource);
  assert.match(blobUrl, /^blob:/);
  const audio = mediaSource.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const video = mediaSource.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');

  // fMP4 init segment, followed by more than the 24 MB audio budget.
  audio.appendBuffer(new Uint8Array([1, 2, 3]).buffer);
  const megabyte = new Uint8Array(1024 * 1024);
  megabyte[0] = 7;
  for (let i = 0; i < 26; i++) audio.appendBuffer(megabyte.buffer.slice(0));
  video.appendBuffer(new Uint8Array([9, 9, 9, 9]).buffer);

  deliver({ source: 'LPS_DOUYIN_MSE_REQUEST', id: 'mse-1', blobUrl, token: 'tok' });
  const reply = posted.find(message => message.source === 'LPS_DOUYIN_MSE_RESULT' && message.id === 'mse-1');
  assert.ok(reply);
  assert.ok(reply.chunks.length > 0, 'audio chunks must survive video/large appends');
  assert.ok(reply.chunks.every(chunk => /audio/i.test(chunk.mime)));
  const init = reply.chunks.find(chunk => chunk.data.byteLength === 3);
  assert.ok(init, 'the fMP4 init segment must never be evicted');
  assert.equal(new Uint8Array(init.data)[2], 3);

  // A blob URL unknown to createObjectURL (old hook build / wrapper class)
  // still resolves through the single active audio owner.
  deliver({ source: 'LPS_DOUYIN_MSE_REQUEST', id: 'mse-2', blobUrl: 'blob:unmapped', token: 'tok' });
  const fallback = posted.find(message => message.source === 'LPS_DOUYIN_MSE_RESULT' && message.id === 'mse-2');
  assert.ok(fallback);
  assert.equal(fallback.chunks.length, reply.chunks.length);

  // Once a second audio owner exists, an unmapped blob URL is ambiguous:
  // returning either player's SourceBuffer could voice another clip.
  const other = new sandbox.MediaSource();
  const otherBlob = sandbox.URL.createObjectURL(other);
  assert.match(otherBlob, /^blob:/);
  other.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"').appendBuffer(new Uint8Array([4, 5, 6]).buffer);
  deliver({ source: 'LPS_DOUYIN_MSE_REQUEST', id: 'mse-3', blobUrl: 'blob:still-unmapped', token: 'tok' });
  const ambiguous = posted.find(message => message.source === 'LPS_DOUYIN_MSE_RESULT' && message.id === 'mse-3');
  assert.ok(ambiguous);
  assert.equal(ambiguous.chunks.length, 0, 'ambiguous blob URLs must not borrow a neighbour audio track');
});

test('the ?modal_id parameter outranks DOM ids for the opened clip', () => {
  const video = {
    tagName: 'VIDEO',
    getAttribute: name => (name === 'data-e2e-vid' ? '1111111111111111111' : null),
    attributes: [],
    className: '',
    outerHTML: '<video></video>',
    parentElement: null,
    querySelectorAll: () => []
  };
  const { posted, deliver } = loadHook({ marked: video, videos: [video], search: '?modal_id=' + AWEME });
  deliver({ source: 'LPS_DOUYIN_ID_REQUEST', id: 'req-modal', token: 'tok-modal' });
  const reply = posted.find(message => message.source === 'LPS_DOUYIN_ID_RESULT' && message.id === 'req-modal');
  assert.ok(reply);
  assert.equal(reply.awemeId, AWEME);
});

test('extractAudioFromMseChunks tries every audio group until one decodes', async () => {
  const body = functionSlice(CONTENT, 'extractAudioFromMseChunks');
  const decodeCalls = [];
  let contexts = 0;
  let closed = 0;
  class FakeAudioContext {
    constructor() { contexts += 1; }
    decodeAudioData(buffer) {
      const view = new Uint8Array(buffer);
      decodeCalls.push(view[0]);
      if (view[0] === 0) {
        return Promise.resolve({
          duration: 1,
          sampleRate: 16000,
          length: 16000,
          getChannelData: () => new Float32Array(16000)
        });
      }
      return Promise.resolve({
        duration: 12,
        sampleRate: 16000,
        length: 192000,
        getChannelData: () => { const data = new Float32Array(16000); data[0] = 0.5; return data; }
      });
    }
    close() { closed += 1; }
  }
  const run = new Function('window', 'MEDIA_MAX_BYTES', 'audioBufferToWavChunks', 'audioBufferToWav',
    body + '\nreturn extractAudioFromMseChunks;')(
    { AudioContext: FakeAudioContext },
    120 * 1024 * 1024,
    async () => ['data:audio/wav;base64,AAAA'],
    () => ({ size: 1 })
  );
  const silent = new Uint8Array([0, 1]).buffer;
  const loud = new Uint8Array([5, 6]).buffer;
  const chunks = [
    // Larger silent audio buffer is tried first, fails, then the smaller
    // loud buffer succeeds.
    { id: 2, mime: 'audio/mp4', data: silent },
    { id: 2, mime: 'audio/mp4', data: silent },
    { id: 3, mime: 'audio/mp4', data: loud },
    { id: 1, mime: 'video/mp4', data: loud }
  ];
  const result = await run(chunks);
  assert.ok(result, 'a later SourceBuffer group must still decode');
  assert.equal(result.source, 'mse');
  assert.equal(result.duration, 12);
  assert.deepEqual(decodeCalls, [0, 5]);
  assert.equal(contexts, 2);
  assert.equal(closed, 2, 'every AudioContext must be closed');
});

test('background detail fallback normalises seconds, dedupes and filters unsafe URLs', async () => {
  const body = functionSlice(CONTENT, 'requestDouyinBackgroundDetail');
  const resolved = [];
  const run = new Function('location', 'requestDouyinResolve', 'hookCleanText', 'isSafeRemoteUrl',
    body + '\nreturn requestDouyinBackgroundDetail;')(
    { hostname: 'www.douyin.com' },
    async url => {
      resolved.push(url);
      return {
        ok: true,
        url: 'https://v.cdn.test/video.mp4',
        urls: ['https://v.cdn.test/video.mp4', 'http://127.0.0.1/private.mp4', ''],
        video: ['https://v.cdn.test/video.mp4'],
        audio: ['https://a.cdn.test/audio.m4a'],
        audioUrls: ['https://a.cdn.test/audio.m4a', 'javascript:alert(1)'],
        title: '  测试标题  ',
        videoId: AWEME,
        duration: 61.5
      };
    },
    (value, max) => String(value == null ? '' : value).trim().slice(0, max || 4096),
    url => /^https?:\/\//i.test(url) && !/127\.0\.0\.1|localhost/i.test(url)
  );
  const detail = await run(AWEME);
  assert.ok(detail);
  assert.deepEqual(resolved, ['https://www.douyin.com/video/' + AWEME]);
  assert.equal(detail.awemeId, AWEME);
  assert.equal(detail.duration, 61500, 'background seconds must become milliseconds');
  assert.equal(detail.title, '测试标题');
  assert.deepEqual(detail.audio, ['https://a.cdn.test/audio.m4a']);
  assert.deepEqual(detail.video, ['https://v.cdn.test/video.mp4']);
  // Invalid ids never reach the background resolver.
  assert.equal(await run('short'), null);
  assert.equal(resolved.length, 1);
});

test('requestDouyinAwemeId accepts only a matching id token reply and cleans the mark', async () => {
  const body = functionSlice(CONTENT, 'requestDouyinAwemeId');
  const attrs = {};
  const anchor = {
    setAttribute: (key, value) => { attrs[key] = String(value); },
    removeAttribute: key => { delete attrs[key]; }
  };
  const listeners = [];
  const posted = [];
  const fakeWindow = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    postMessage: message => {
      posted.push(message);
      const fire = data => listeners.slice().forEach(fn => fn({ source: fakeWindow, data }));
      // Wrong token and wrong request id must be ignored first.
      fire({ source: 'LPS_DOUYIN_ID_RESULT', id: message.id, token: 'bad-token', awemeId: AWEME + '9' });
      fire({ source: 'LPS_DOUYIN_ID_RESULT', id: 'other', token: 'tok-9', awemeId: AWEME + '8' });
      fire({ source: 'LPS_DOUYIN_ID_RESULT', id: message.id, token: 'tok-9', awemeId: AWEME });
    }
  };
  const run = new Function('window', 'location', 'HOOK_TOKEN', 'setTimeout', 'clearTimeout',
    body + '\nreturn requestDouyinAwemeId;')(
    fakeWindow,
    { hostname: 'www.douyin.com' },
    'tok-9',
    () => 0,
    () => {}
  );
  const id = await run(anchor);
  assert.equal(id, AWEME);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].source, 'LPS_DOUYIN_ID_REQUEST');
  assert.equal(posted[0].token, 'tok-9');
  assert.equal(attrs['data-lps-current-video'], undefined, 'the player mark must be removed');
  assert.equal(listeners.length, 0, 'the message listener must be removed');
});

test('content wires the new Douyin recovery hooks into the summary', () => {
  assert.match(CONTENT, /function requestDouyinAwemeId\(anchorVideo\)/);
  assert.match(CONTENT, /function requestDouyinBackgroundDetail\(awemeId\)/);
  assert.match(CONTENT, /currentId = await requestDouyinAwemeId\(anchorVideo\) \|\| '';/);
  assert.match(CONTENT, /candidate\.referer = 'https:\/\/www\.douyin\.com\/';/);
  assert.match(CONTENT, /source: 'LPS_DOUYIN_ID_REQUEST'/);
  assert.match(HOOK, /source === 'LPS_DOUYIN_ID_REQUEST'/);
  assert.match(HOOK, /function idFromLinks\(video\)/);
  assert.match(HOOK, /function isMediaSourceLike\(object\)/);
  assert.match(HOOK, /function fallbackMseOwner\(\)/);
  assert.match(HOOK, /if \(!requestedOwner\) requestedOwner = fallbackMseOwner\(\);/);
});
