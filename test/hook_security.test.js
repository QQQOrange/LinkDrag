'use strict';
/**
 * Hook-message hardening:
 *  - content generates a per-document token and only accepts hook replies /
 *    captured-media pushes that echo it, but treats the token as a noise
 *    filter only: URLs and descriptors are validated as untrusted input;
 *  - the MAIN-world hooks learn the token from LPS_HOOK_HELLO, echo the
 *    session token on every reply and announce READY so content re-sends HELLO
 *    when either side wins the document_start race;
 *  - requests never overwrite the HELLO session token.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { functionSlice, constBlockSlice, scriptOf } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const SITE_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const MEDIA_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'media_hook.js'), 'utf8');
const DOUYIN_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'douyin_hook.js'), 'utf8');

/* -------------------------------------------------------------------------- */
/* content: captured-media listener + token block                             */
/* -------------------------------------------------------------------------- */

function contentTokenSource() {
  const start = CONTENT.indexOf('const HOOK_TOKEN = (() => {');
  assert.ok(start > 0, 'HOOK_TOKEN declaration expected');
  const end = CONTENT.indexOf('})();', start) + '})();'.length;
  return CONTENT.slice(start, end) + '\n' + functionSlice(CONTENT, 'announceHookToken');
}

function capturedMediaEnv(top) {
  const tokenBlock = contentTokenSource();
  const marker = "window.addEventListener('message', event => {\n    if (event.source !== window || !event.data) return;\n    const source = event.data.source;";
  const listenerStart = CONTENT.indexOf(marker);
  assert.ok(listenerStart > 0, 'captured-media message listener expected');
  const listenerEnd = CONTENT.indexOf('\n  });', listenerStart) + '\n  });'.length;
  const listenerBlock = CONTENT.slice(listenerStart, listenerEnd);
  assert.ok(listenerBlock.includes('LPS_MEDIA_HOOK_READY') && listenerBlock.includes('LPS_DOUYIN_HOOK_READY'));

  const posted = [];
  let onMessage = null;
  const win = {
    addEventListener(type, fn) { if (type === 'message') onMessage = fn; },
    postMessage(message) { posted.push(message); }
  };
  const douyinCapturedUrls = [];
  const genericCapturedUrls = [];
  const isSafeRemoteUrl = value => /^https?:\/\//i.test(String(value || ''));
  const build = new Function(
    'window', 'TOP', 'douyinCapturedUrls', 'genericCapturedUrls', 'isSafeRemoteUrl',
    tokenBlock + '\n' + listenerBlock + '\nreturn { HOOK_TOKEN };'
  );
  const env = build(win, top, douyinCapturedUrls, genericCapturedUrls, isSafeRemoteUrl);
  assert.ok(onMessage, 'listener registered');
  return {
    env, posted, douyinCapturedUrls, genericCapturedUrls,
    fire(data) { onMessage({ source: win, data }); }
  };
}

test('content only accepts captured-media pushes carrying the document token', () => {
  const h = capturedMediaEnv(true);
  assert.match(h.env.HOOK_TOKEN, /^[0-9a-f]{32}$/);

  // Forged pushes without a token, or with a wrong token, are dropped.
  h.fire({ source: 'LPS_MEDIA_URL', url: 'https://cdn.example.com/a.mp4' });
  h.fire({ source: 'LPS_MEDIA_URL', url: 'https://cdn.example.com/b.mp4', token: '0'.repeat(32) });
  assert.deepEqual(h.genericCapturedUrls, []);
  h.fire({ source: 'LPS_DOUYIN_MEDIA', url: 'https://v.douyin.com/x.mp4' });
  assert.deepEqual(h.douyinCapturedUrls, []);

  // The real token is accepted and de-duplicated.
  h.fire({ source: 'LPS_MEDIA_URL', url: 'https://cdn.example.com/ok.mp4', token: h.env.HOOK_TOKEN });
  h.fire({ source: 'LPS_MEDIA_URL', url: 'https://cdn.example.com/ok.mp4', token: h.env.HOOK_TOKEN });
  assert.deepEqual(h.genericCapturedUrls, ['https://cdn.example.com/ok.mp4']);
  h.fire({ source: 'LPS_DOUYIN_MEDIA', url: 'https://v.douyin.com/x.mp4', token: h.env.HOOK_TOKEN });
  assert.deepEqual(h.douyinCapturedUrls, ['https://v.douyin.com/x.mp4']);

  // Even with the right token, non-http URLs are rejected.
  h.fire({ source: 'LPS_MEDIA_URL', url: 'javascript:alert(1)', token: h.env.HOOK_TOKEN });
  assert.equal(h.genericCapturedUrls.length, 1);
});

test('READY messages re-announce the token and sub-frames stay silent', () => {
  const top = capturedMediaEnv(true);
  assert.equal(top.posted.length, 0, 'nothing is posted before a hook announces READY');
  top.fire({ source: 'LPS_MEDIA_HOOK_READY' });
  assert.deepEqual(top.posted[0], { source: 'LPS_HOOK_HELLO', token: top.env.HOOK_TOKEN });
  top.fire({ source: 'LPS_DOUYIN_HOOK_READY' });
  assert.deepEqual(top.posted[1], { source: 'LPS_HOOK_HELLO', token: top.env.HOOK_TOKEN });
  // Unrelated messages do not trigger a HELLO on their own.
  top.fire({ source: 'LPS_SOMETHING_ELSE' });
  assert.equal(top.posted.length, 2);

  const frame = capturedMediaEnv(false);
  frame.fire({ source: 'LPS_MEDIA_HOOK_READY' });
  frame.fire({ source: 'LPS_DOUYIN_HOOK_READY' });
  assert.equal(frame.posted.length, 0, 'sub-frames never post HELLO');
  assert.notEqual(top.env.HOOK_TOKEN, frame.env.HOOK_TOKEN, 'token is per document');
});

/* -------------------------------------------------------------------------- */
/* content: site-hook listener + descriptor sanitizer                         */
/* -------------------------------------------------------------------------- */

function siteListenerEnv(locationOverride) {
  const consts = constBlockSlice(CONTENT, 'HOOK_SITE_MEDIA_HOSTS');
  const source = scriptOf(CONTENT, [
    'isSafeRemoteUrl', 'hookSiteKeyFromLocation', 'hookCleanText', 'isAllowedHookMediaUrl',
    'sanitizeHookSource', 'sanitizeHookOption', 'sanitizeHookDescriptor', 'installSiteHookListener'
  ]);
  const added = [];
  const cleared = [];
  const win = {
    addEventListener(type, fn) { if (type === 'message') added.push(fn); },
    URL
  };
  const location = locationOverride || { href: 'https://example.com/page', hostname: 'example.com' };
  const body = [
    'let siteHookListenerInstalled = false;',
    'const siteExtractPending = new Map();',
    'let announceCount = 0;',
    'function announceHookToken() { announceCount += 1; }',
    consts,
    source,
    'return { installSiteHookListener, siteExtractPending, readyCount: () => announceCount, sanitizeHookDescriptor };'
  ].join('\n');
  const hooks = new Function('window', 'clearTimeout', 'location', body)(win, id => { cleared.push(id); }, location);
  return { hooks, added, cleared, win };
}

function contentSanitize(raw, locationOverride) {
  const env = siteListenerEnv(locationOverride);
  return env.hooks.sanitizeHookDescriptor(raw);
}

test('site hook replies are accepted only with the pending request token', () => {
  const env = siteListenerEnv();
  env.hooks.installSiteHookListener();
  env.hooks.installSiteHookListener();
  assert.equal(env.added.length, 1, 'listener is installed at most once');
  const listener = env.added[0];
  const send = data => listener({ source: env.win, data });

  const resolved = [];
  env.hooks.siteExtractPending.set('req-1', {
    resolve: value => resolved.push(value), timer: 42, token: 'secret-token'
  });
  const descriptor = { ok: true, site: 'youtube', title: 'T', options: [] };

  // No token / wrong token: ignored, pending request stays open.
  send({ source: 'LPS_SITE_RESULT', id: 'req-1', descriptor });
  send({ source: 'LPS_SITE_RESULT', id: 'req-1', token: 'wrong-token', descriptor });
  assert.equal(resolved.length, 0);
  assert.ok(env.hooks.siteExtractPending.has('req-1'));

  // Matching token resolves once and clears the timeout.  The descriptor is
  // rebuilt from a whitelist: the claimed site is ignored in favour of the
  // current page's site.
  send({ source: 'LPS_SITE_RESULT', id: 'req-1', token: 'secret-token', descriptor });
  assert.equal(resolved.length, 1);
  assert.notEqual(resolved[0], descriptor, 'descriptor is rebuilt, never trusted by reference');
  assert.equal(resolved[0].ok, true);
  assert.equal(resolved[0].site, 'generic');
  assert.equal(resolved[0].title, 'T');
  assert.equal(resolved[0].pageUrl, 'https://example.com/page');
  assert.deepEqual(resolved[0].options, []);
  assert.equal(env.hooks.siteExtractPending.has('req-1'), false);
  assert.deepEqual(env.cleared, [42]);

  // A forged reply cannot resolve an unknown request either.
  send({ source: 'LPS_SITE_RESULT', id: 'unknown', token: 'secret-token', descriptor });
  assert.equal(resolved.length, 1);

  // READY re-announces the token so the hook always learns it.
  const before = env.hooks.readyCount();
  send({ source: 'LPS_SITE_HOOK_READY' });
  assert.equal(env.hooks.readyCount(), before + 1);
});

test('forged site descriptors lose unsafe schemes, hosts, headers and unknown fields', () => {
  const bili = { href: 'https://www.bilibili.com/video/BV1xx411c7mD', hostname: 'www.bilibili.com' };
  const raw = {
    ok: true,
    site: 'youtube',
    title: '  A\u0000B  ',
    cover: 'javascript:alert(1)',
    pageUrl: 'https://evil.example/x',
    defaultOption: 'missing',
    evil: 'x',
    options: [
      {
        id: 'good', kind: 'video', label: '1080P', height: '1080', width: 1920, ext: 'MP4',
        xss: '<img src=x onerror=alert(1)>',
        video: {
          type: 'file', url: 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s',
          urls: ['https://upos-sz-mirrorcos.bilivideo.com/a.m4s', 'javascript:alert(1)'],
          referer: 'https://www.bilibili.com/', headers: { Cookie: 'SESSDATA=1' }
        }
      },
      { id: 'bad-scheme', kind: 'video', video: { type: 'file', url: 'javascript:alert(1)' } },
      { id: 'bad-host', kind: 'video', video: { type: 'file', url: 'https://evil.example.com/a.mp4' } },
      { id: 'private', kind: 'video', video: { type: 'file', url: 'http://127.0.0.1:8080/a.mp4' } },
      { id: 'data', kind: 'audio', audio: { type: 'file', url: 'data:audio/mp4;base64,AAAA' } },
      { id: 'no-source', kind: 'video' }
    ],
    subtitles: [
      { lang: 'zh', label: '中文', url: 'https://aisubtitle.hdslb.com/x.json', ext: 'JSON', extra: 1 },
      { lang: 'x', label: 'evil', url: 'javascript:alert(1)' }
    ],
    danmaku: { url: 'javascript:alert(1)', label: 'x' },
    parts: [{ index: 1, title: 'P1', url: 'javascript:alert(1)' }, 'not-an-object']
  };
  const out = contentSanitize(raw, bili);
  assert.equal(out.ok, true);
  assert.equal(out.site, 'bilibili', 'claimed site cannot override the page site');
  assert.equal(out.pageUrl, bili.href);
  assert.equal(out.title, 'A B');
  assert.equal(out.cover, '');
  assert.equal(out.evil, undefined);
  assert.equal(out.options.length, 1, 'only options with allowed public media URLs survive');
  const option = out.options[0];
  assert.equal(option.id, 'good');
  assert.equal(option.ext, 'mp4');
  assert.equal(option.height, 1080);
  assert.equal(option.xss, undefined);
  assert.deepEqual(option.video, {
    url: 'https://upos-sz-mirrorcos.bilivideo.com/a.m4s',
    urls: ['https://upos-sz-mirrorcos.bilivideo.com/a.m4s'],
    type: 'file',
    referer: 'https://www.bilibili.com/'
  });
  assert.equal(option.video.headers, undefined, 'forged headers are dropped');
  assert.equal(out.defaultOption, 'good', 'default falls back to the first surviving option');
  assert.equal(out.subtitles.length, 1);
  assert.equal(out.subtitles[0].ext, 'json');
  assert.equal(out.subtitles[0].extra, undefined);
  assert.equal(out.danmaku, null);
  assert.deepEqual(out.parts, [{ index: 1, title: 'P1', duration: 0, videoId: '', cid: '' }]);

  // A known site keeps its CDN cover but still drops unsafe schemes.
  const withCover = contentSanitize({
    ok: true,
    cover: 'https://i0.hdslb.com/bfs/archive/cover.jpg',
    options: [{ id: 'a', kind: 'video', video: { type: 'file', url: 'https://upos-sz-mirrorcos.bilivideo.com/a.mp4' } }]
  }, bili);
  assert.equal(withCover.cover, 'https://i0.hdslb.com/bfs/archive/cover.jpg');
  assert.equal(contentSanitize({ ok: true, cover: 'https://evil.example.com/c.jpg', options: [] }, bili).cover, '');
});

test('generic pages may use any public media host but never private addresses', () => {
  const raw = {
    ok: true,
    options: [
      { id: 'pub', kind: 'video', video: { type: 'file', url: 'https://cdn.example.org/a.mp4' } },
      { id: 'loopback', kind: 'video', video: { type: 'file', url: 'http://127.0.0.1/a.mp4' } },
      { id: 'lan', kind: 'video', video: { type: 'file', url: 'http://192.168.1.5/a.mp4' } },
      { id: 'meta', kind: 'video', video: { type: 'file', url: 'http://169.254.169.254/latest/meta-data/' } },
      { id: 'local', kind: 'video', video: { type: 'file', url: 'http://printer.local/a.mp4' } }
    ]
  };
  const out = contentSanitize(raw);
  assert.deepEqual(out.options.map(option => option.id), ['pub']);
  // A fully malformed descriptor is rejected instead of throwing.
  assert.equal(contentSanitize(null), null);
  assert.equal(contentSanitize('x'), null);
  assert.equal(contentSanitize([]), null);
});

/* -------------------------------------------------------------------------- */
/* content: static checks on every hook channel                               */
/* -------------------------------------------------------------------------- */

test('content checks the token on every hook reply and sends it on every request', () => {
  const lines = CONTENT.split('\n');
  const resultSources = [
    'LPS_YT_AUDIO_RESULT', 'LPS_YT_SUBTITLE_RESULT', 'LPS_YT_TRANSCRIPT_RESULT',
    'LPS_BILI_SUBTITLE_RESULT', 'LPS_BILI_AUDIO_RESULT',
    'LPS_DOUYIN_DETAIL_RESULT', 'LPS_DOUYIN_MSE_RESULT'
  ];
  for (const source of resultSources) {
    const needle = "event.data.source !== '" + source + "'";
    const hits = lines.filter(line => line.includes(needle));
    assert.ok(hits.length > 0, source + ' listener expected');
    for (const line of hits) {
      assert.ok(line.includes('event.data.token !== HOOK_TOKEN'), source + ' listener must verify the token');
    }
  }

  const requestSources = [
    'LPS_SITE_EXTRACT', 'LPS_YT_AUDIO', 'LPS_YT_SUBTITLE', 'LPS_YT_TRANSCRIPT',
    'LPS_BILI_SUBTITLE', 'LPS_BILI_RESOLVE', 'LPS_DOUYIN_DETAIL', 'LPS_DOUYIN_MSE_REQUEST'
  ];
  for (const source of requestSources) {
    const pattern = new RegExp("window\\.postMessage\\(\\{\\s*source: '" + source + "'[\\s\\S]{0,260}?\\}");
    const match = pattern.exec(CONTENT);
    assert.ok(match, source + ' request expected');
    assert.match(match[0], /token:\s*HOOK_TOKEN/, source + ' request must carry the token');
  }

  assert.match(CONTENT, /siteExtractPending\.set\(id, \{ resolve, timer, token: HOOK_TOKEN \}\);/);
  const siteListener = functionSlice(CONTENT, 'installSiteHookListener');
  assert.match(siteListener, /data\.token !== pending\.token/);
  assert.match(siteListener, /sanitizeHookDescriptor\(data\.descriptor\)/);
  assert.match(siteListener, /LPS_SITE_HOOK_READY['"][\s\S]{0,40}announceHookToken\(\)/);
  // HELLO is re-sent both on top-level boot and when hooks are (re)injected.
  assert.match(CONTENT, /announceHookToken\(\);\s*\n\s*function ensureGenericMediaHook/);
  assert.match(functionSlice(CONTENT, 'ensureGenericMediaHook'), /announceHookToken\(\);/);
  assert.match(functionSlice(CONTENT, 'ensureSiteHookInjected'), /announceHookToken\(\);/);
  // Reply URLs from the legacy hook channels are validated as well.
  assert.match(functionSlice(CONTENT, 'youtubeAudioFromPage'), /isSafeRemoteUrl\(event\.data\.url\)/);
  assert.match(functionSlice(CONTENT, 'biliPageHookAudio'), /isSafeRemoteUrl\(event\.data\.url\)/);
  assert.match(functionSlice(CONTENT, 'biliPageHookSubtitles'), /isSafeRemoteUrl\(item\.subtitle_url \|\| item\.url \|\| ''\)/);
  assert.match(functionSlice(CONTENT, 'requestDouyinDetail'), /isSafeRemoteUrl\(item\)/);
});

/* -------------------------------------------------------------------------- */
/* MAIN-world hooks                                                           */
/* -------------------------------------------------------------------------- */

test('MAIN-world hooks learn the token from HELLO, echo it and announce READY', () => {
  const hooks = [['site_hook.js', SITE_HOOK], ['media_hook.js', MEDIA_HOOK], ['douyin_hook.js', DOUYIN_HOOK]];
  for (const [name, source] of hooks) {
    assert.match(source, /source === 'LPS_HOOK_HELLO'/, name + ' handles HELLO');
    assert.match(source, /hookToken\s*=\s*event\.data\.token/, name + ' stores the token');
    // The HELLO broadcast is public (page scripts can read it), so a request
    // carrying a token must never overwrite the session token used for pushes.
    const writes = source.match(/hookToken\s*=\s*event\.data\.token/g) || [];
    assert.equal(writes.length, 1, name + ' must only take the session token from HELLO');
    assert.doesNotMatch(source, /if \(event\.data\.token\) hookToken = /, name + ' must not overwrite hookToken from a request');
  }

  // READY must be posted after the message listener exists, otherwise a HELLO
  // answered by READY could arrive at a hook that cannot read it yet.
  const readies = [
    ['site_hook.js', SITE_HOOK, 'LPS_SITE_HOOK_READY'],
    ['media_hook.js', MEDIA_HOOK, 'LPS_MEDIA_HOOK_READY'],
    ['douyin_hook.js', DOUYIN_HOOK, 'LPS_DOUYIN_HOOK_READY']
  ];
  for (const [name, source, ready] of readies) {
    const listenAt = source.indexOf("addEventListener('message'");
    const readyAt = source.lastIndexOf("source: '" + ready + "'");
    assert.ok(listenAt > 0 && readyAt > listenAt, name + ' must announce READY after registering its listener');
  }

  // Captured pushes carry the session token.
  assert.match(MEDIA_HOOK, /source: 'LPS_MEDIA_URL', url: url, token: hookToken/);
  assert.match(DOUYIN_HOOK, /source: 'LPS_DOUYIN_MEDIA', url: url, token: hookToken/);

  // Every media_hook reply echoes the session token (request token fallback).
  const mediaReplies = (MEDIA_HOOK.match(/source: 'LPS_(?:YT|BILI)_[A-Z_]+_RESULT'/g) || []).length;
  const mediaTokens = (MEDIA_HOOK.match(/token: requestToken/g) || []).length;
  assert.ok(mediaReplies >= 12, 'media_hook replies expected (' + mediaReplies + ')');
  assert.equal(mediaTokens, mediaReplies, 'every media_hook reply must echo requestToken');
  assert.match(MEDIA_HOOK, /var requestToken = hookToken \|\| \(typeof event\.data\.token === 'string' \? event\.data\.token : ''\);/);

  // Every douyin_hook reply echoes the token of its branch.
  const douyinReplies = (DOUYIN_HOOK.match(/source: 'LPS_DOUYIN_(?:MSE|DETAIL)_RESULT'/g) || []).length;
  const douyinTokens = (DOUYIN_HOOK.match(/token: (?:mseToken|detailToken)/g) || []).length;
  assert.ok(douyinReplies >= 3, 'douyin_hook replies expected (' + douyinReplies + ')');
  assert.equal(douyinTokens, douyinReplies, 'every douyin_hook reply must echo its token');
  assert.match(DOUYIN_HOOK, /var mseToken = hookToken \|\| \(typeof event\.data\.token === 'string' \? event\.data\.token : ''\);/);
  assert.match(DOUYIN_HOOK, /var detailToken = hookToken \|\| \(typeof event\.data\.token === 'string' \? event\.data\.token : ''\);/);

  // site_hook echoes the remembered HELLO session token (request token only
  // as fallback for a hook that missed HELLO).
  assert.match(SITE_HOOK, /function respond\(id, token, descriptor\)/);
  assert.match(SITE_HOOK, /token: String\(token \|\| ''\)/);
  assert.match(SITE_HOOK, /const token = hookToken \|\| \(typeof event\.data\.token === 'string' \? event\.data\.token : ''\);/);
  assert.match(SITE_HOOK, /normalizeExtractRequest\(event\.data\)/);
  assert.match(SITE_HOOK, /sanitizeDescriptor\(descriptor, site\)/);
});

function siteHookListenerEnv(extract) {
  const start = SITE_HOOK.indexOf("  let hookToken = '';");
  assert.ok(start > 0, 'site_hook token state expected');
  const end = SITE_HOOK.indexOf('\n  });', start) + '\n  });'.length;
  const block = SITE_HOOK.slice(start, end);
  assert.ok(block.includes('LPS_SITE_EXTRACT') && block.includes('LPS_HOOK_HELLO'));
  // `block` already carries SITE_MEDIA_HOSTS and the message-hardening helpers
  // sitting between `let hookToken` and the listener; only the URL/text helpers
  // defined at the top of the hook need to be added.
  const helpers = scriptOf(SITE_HOOK, [
    'text', 'absolute', 'httpUrl'
  ]);
  const posted = [];
  let listener = null;
  const win = {
    addEventListener(type, fn) { if (type === 'message') listener = fn; },
    postMessage(message) { posted.push(message); }
  };
  new Function('window', 'extract', 'detectSite', 'location', 'document', 'URL', helpers + '\n' + block)(
    win, extract, () => 'generic', { href: 'https://example.com/page', hostname: 'example.com' }, { title: 'T' }, URL
  );
  assert.ok(listener, 'site_hook listener registered');
  return { posted, send: data => listener({ source: win, data }) };
}

test('site_hook echoes the session token, never overwrites it from a request, and keeps failures tokenized', async () => {
  const calls = [];
  let failNext = false;
  const extract = data => {
    calls.push(data);
    if (failNext) return Promise.reject(new Error('boom'));
    return Promise.resolve({
      ok: true,
      options: [
        { kind: 'video', id: 'evil', video: { url: 'javascript:alert(1)' } },
        { kind: 'video', id: 'good', xss: '<script>', video: { type: 'file', url: 'https://cdn.example.com/v.mp4', headers: { Cookie: 'a=1' } } }
      ],
      cover: 'javascript:alert(1)'
    });
  };
  const hook = siteHookListenerEnv(extract);
  const flush = () => new Promise(resolve => setImmediate(resolve));

  // Before any HELLO, a request without a token gets an empty-token reply.
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-0', url: 'https://example.com/page' });
  await flush();
  assert.equal(hook.posted[0].source, 'LPS_SITE_RESULT');
  assert.equal(hook.posted[0].id, 'req-0');
  assert.equal(hook.posted[0].token, '');

  // HELLO stores the session token.
  hook.send({ source: 'LPS_HOOK_HELLO', token: 'tok-A' });
  assert.equal(hook.posted.length, 1, 'HELLO itself posts nothing');
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-1', url: 'https://example.com/page' });
  await flush();
  assert.equal(hook.posted[1].token, 'tok-A');
  assert.equal(hook.posted[1].descriptor.site, 'generic');
  assert.equal(hook.posted[1].descriptor.pageUrl, 'https://example.com/page');
  // The reply is sanitized: unsafe URLs and unknown fields never leave the hook.
  const options = hook.posted[1].descriptor.options;
  assert.equal(options.length, 1);
  assert.equal(options[0].id, 'good');
  assert.equal(options[0].xss, undefined);
  assert.deepEqual(options[0].video, { url: 'https://cdn.example.com/v.mp4', type: 'file' });
  assert.equal(hook.posted[1].descriptor.cover, '');

  // A request-supplied token must NOT win or replace the session token.
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-2', url: 'https://example.com/page', token: 'tok-B' });
  await flush();
  assert.equal(hook.posted[2].token, 'tok-A');
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-3', url: 'https://example.com/page' });
  await flush();
  assert.equal(hook.posted[3].token, 'tok-A');
  // A request for another origin can only come from a page script: ignored.
  const before = calls.length;
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-x', url: 'https://evil.example/steal' });
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-y', url: 'javascript:alert(1)' });
  await flush();
  assert.equal(calls.length, before, 'cross-origin extract requests are rejected');
  assert.equal(hook.posted.length, 4);

  // Extraction failures still carry the session token so content can accept them.
  failNext = true;
  hook.send({ source: 'LPS_SITE_EXTRACT', id: 'req-4', url: 'https://example.com/page', token: 'tok-C' });
  await flush();
  assert.equal(hook.posted[4].source, 'LPS_SITE_RESULT');
  assert.equal(hook.posted[4].id, 'req-4');
  assert.equal(hook.posted[4].token, 'tok-A');
  assert.equal(hook.posted[4].ok, false);
  assert.match(hook.posted[4].descriptor.error, /boom/);
  assert.equal(calls.length, 5);
});
