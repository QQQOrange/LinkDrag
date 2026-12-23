'use strict';
/**
 * Douyin search pages are SPAs: the address bar is the query list, not the
 * clicked clip, and SSR data either belongs to another card or is absent.
 * The dialog must still offer every resolution of the clicked clip, so:
 *  - content passes the clicked player's aweme id in LPS_SITE_EXTRACT;
 *  - site_hook resolves that exact id from the API responses captured into
 *    the shared aweme cache, else fetches the detail endpoint with a_bogus;
 *  - douyin_hook caches full aweme_info objects from search/feed responses.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const SITE_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const DOUYIN_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'douyin_hook.js'), 'utf8');

const SEARCH_URL = 'https://www.douyin.com/root/search/%E7%B3%97%E5%8D%83%E9%87%91?type=general';
const SEARCH_ID = '7696555682748796223';
const OTHER_ID = '7696555682748796999';

function aweme(id, bitrates) {
  return {
    aweme_id: id,
    desc: 'clip ' + id,
    video: {
      duration: 15000,
      bit_rate: bitrates.map((height, index) => ({
        gear_name: 'normal_' + height + '_' + index,
        bit_rate: 3000000 - index * 500000,
        width: Math.round(height * 16 / 9),
        height,
        play_addr: {
          width: Math.round(height * 16 / 9),
          height,
          url_list: ['https://v.douyin.com/' + id + '-' + height + '.mp4']
        }
      }))
    }
  };
}

/* -------------------------------------------------------------------------- */
/* content script: request carries videoId                                     */
/* -------------------------------------------------------------------------- */

test('site extraction requests carry the clicked Douyin aweme id', () => {
  const body = functionSlice(CONTENT, 'requestSiteDescriptor');
  const start = body.indexOf("source: 'LPS_SITE_EXTRACT'");
  assert.ok(start > 0, 'LPS_SITE_EXTRACT postMessage expected');
  const message = body.slice(start, body.indexOf('}, \'*\')', start));
  assert.match(message, /videoId: targetVideoId,/);
  assert.match(body, /currentDouyinAwemeId\(\)/);
  assert.match(body, /const cacheKey = location\.href \+ '\|' \+ partIndex \+ '\|' \+ targetVideoId;/);
  assert.match(body, /siteExtractPending\.set\(id, \{ resolve, timer, token: HOOK_TOKEN \}\);/);
  assert.match(body, /targetVideoId \? 6000 : 2600/);
});

/* -------------------------------------------------------------------------- */
/* site_hook: resolve exact aweme id                                           */
/* -------------------------------------------------------------------------- */

function siteHookEnv(options) {
  const opts = options || {};
  const body = [
    functionSlice(SITE_HOOK, 'readDouyin'),
    functionSlice(SITE_HOOK, 'douyinCachedAweme'),
    functionSlice(SITE_HOOK, 'douyinCookie'),
    functionSlice(SITE_HOOK, 'fetchDouyinDetail')
  ].join('\n');
  const win = { __LPS_DOUYIN_AWEME_CACHE__: opts.cache || {}, __LPS_GENERATE_A_BOGUS__: opts.aBogus };
  const calls = [];
  const fetchStub = async (url, init) => {
    calls.push({ url, init });
    if (!opts.responses) throw new Error('unexpected fetch');
    const next = opts.responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'string') return { text: async () => next };
    return { text: async () => JSON.stringify(next) };
  };
  // eslint-disable-next-line no-new-func
  const built = new Function(
    'window', 'location', 'document', 'navigator', 'fetch', 'URLSearchParams',
    'douyinAwemeId', 'douyinPageAweme', 'douyinDescriptor',
    body + '\nreturn { readDouyin };'
  )(
    win,
    { href: SEARCH_URL },
    { cookie: opts.cookie || 'webid=web-1; msToken=tok-1', title: '抖音搜索' },
    { userAgent: 'UA-Test/1.0' },
    fetchStub,
    URLSearchParams,
    () => '',
    opts.pageAweme || (() => null),
    (detail) => ({
      ok: !!detail,
      id: detail && detail.aweme_id,
      options: (detail && detail.video && Array.isArray(detail.video.bit_rate) ? detail.video.bit_rate : []).length
    })
  );
  return { readDouyin: built.readDouyin, calls };
}

test('search-page extraction prefers the cached aweme_info of the clicked clip', async () => {
  const cache = {};
  cache[SEARCH_ID] = aweme(SEARCH_ID, [1080, 720, 540]);
  const env = siteHookEnv({ cache });
  const result = await env.readDouyin({ videoId: SEARCH_ID, url: SEARCH_URL });
  assert.equal(env.calls.length, 0, 'a complete cached aweme needs no network request');
  assert.equal(result.ok, true);
  assert.equal(result.id, SEARCH_ID);
  assert.equal(result.options, 3);
});

test('a mismatched SSR aweme is ignored and the clicked clip is fetched with a_bogus', async () => {
  const env = siteHookEnv({
    aBogus: (query) => 'SIG(' + (/aweme_id=(\d+)/.exec(query) || [])[1] + ')',
    pageAweme: () => aweme(OTHER_ID, [1080]),
    responses: [{ aweme_detail: aweme(SEARCH_ID, [1080, 720]) }]
  });
  const result = await env.readDouyin({ videoId: SEARCH_ID, url: SEARCH_URL });
  assert.equal(env.calls.length, 1);
  const target = new URL(env.calls[0].url);
  assert.equal(target.origin + target.pathname, 'https://www.douyin.com/aweme/v1/web/aweme/detail/');
  assert.equal(target.searchParams.get('aweme_id'), SEARCH_ID);
  assert.equal(target.searchParams.get('a_bogus'), 'SIG(' + SEARCH_ID + ')');
  assert.equal(target.searchParams.get('webid'), 'web-1');
  assert.equal(target.searchParams.get('msToken'), 'tok-1');
  assert.equal(env.calls[0].init.credentials, 'include');
  assert.equal(result.ok, true);
  assert.equal(result.id, SEARCH_ID);
  assert.equal(result.options, 2);
});

test('a blocked signed request falls back to the minimal detail query', async () => {
  const env = siteHookEnv({
    aBogus: () => 'SIG',
    responses: ['Blocked by something', { aweme_detail: aweme(SEARCH_ID, [1080, 720, 540]) }]
  });
  const result = await env.readDouyin({ videoId: SEARCH_ID, url: SEARCH_URL });
  assert.equal(env.calls.length, 2);
  const first = new URL(env.calls[0].url);
  const second = new URL(env.calls[1].url);
  assert.equal(first.searchParams.get('a_bogus'), 'SIG');
  assert.equal(second.searchParams.get('a_bogus'), null);
  assert.equal(second.searchParams.get('aweme_id'), SEARCH_ID);
  assert.equal(result.ok, true);
  assert.equal(result.options, 3);
});

test('when the detail API cannot resolve the clicked id a mismatched SSR clip is not shown', async () => {
  const env = siteHookEnv({
    pageAweme: () => aweme(OTHER_ID, [1080, 720]),
    responses: [new Error('network'), { aweme_detail: aweme(OTHER_ID, [1080]) }]
  });
  const result = await env.readDouyin({ videoId: SEARCH_ID, url: SEARCH_URL });
  assert.equal(env.calls.length, 2);
  assert.equal(result.ok, false);
  assert.equal(result.id, null);
});

/* -------------------------------------------------------------------------- */
/* douyin_hook: capture full aweme_info from search/feed JSON                  */
/* -------------------------------------------------------------------------- */

function hookCaptureEnv() {
  const body = [
    'var awemeCache = Object.create(null);',
    'var awemeCacheIds = [];',
    functionSlice(DOUYIN_HOOK, 'storeAwemeDetail'),
    functionSlice(DOUYIN_HOOK, 'captureAwemeData'),
    functionSlice(DOUYIN_HOOK, 'captureAwemeJson')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(body + '\nreturn { awemeCache, awemeCacheIds, captureAwemeJson, captureAwemeData };')();
}

test('douyin_hook caches every aweme_info from a search response', () => {
  const env = hookCaptureEnv();
  const payload = {
    status_code: 0,
    data: [
      { type: 1, aweme_info: aweme(SEARCH_ID, [1080, 720, 540]) },
      { type: 4, aweme_info: aweme(OTHER_ID, [720]) }
    ],
    extra: { now: Date.now() }
  };
  env.captureAwemeJson(JSON.stringify(payload), 'https://www.douyin.com/aweme/v1/web/general/search/single/?keyword=x');
  assert.deepEqual(Object.keys(env.awemeCache).sort(), [SEARCH_ID, OTHER_ID].sort());
  assert.equal(env.awemeCache[SEARCH_ID].video.bit_rate.length, 3);
  assert.equal(env.awemeCache[OTHER_ID].video.bit_rate.length, 1);
});

test('a trimmed aweme_info never overwrites a complete cached rendition list', () => {
  const env = hookCaptureEnv();
  env.captureAwemeJson(JSON.stringify({ data: [{ aweme_info: aweme(SEARCH_ID, [1080, 720, 540]) }] }), 'https://www.douyin.com/aweme/v1/web/general/search/single/');
  env.captureAwemeJson(JSON.stringify({ data: [{ aweme_info: aweme(SEARCH_ID, []) }] }), 'https://www.douyin.com/aweme/v1/web/search/item/');
  assert.equal(env.awemeCache[SEARCH_ID].video.bit_rate.length, 3);
});

test('non-API text and non-JSON payloads are ignored by the capture', () => {
  const env = hookCaptureEnv();
  env.captureAwemeJson('<html>aweme_id</html>', 'https://www.douyin.com/');
  env.captureAwemeJson(JSON.stringify({ data: [{ aweme_info: aweme(SEARCH_ID, [720]) }] }), 'https://www.douyin.com/static/chunk.js');
  env.captureAwemeJson('not json aweme_id 7696555682748796223', 'https://www.douyin.com/aweme/v1/web/search/item/');
  assert.deepEqual(env.awemeCacheIds, []);
});

test('the shared cache is exposed on window and wired into fetch/XHR', () => {
  assert.match(DOUYIN_HOOK, /window\.__LPS_DOUYIN_AWEME_CACHE__ = awemeCache/);
  assert.match(DOUYIN_HOOK, /scanText\(text\);\s*\n\s*captureAwemeJson\(text, url\);/);
  assert.match(DOUYIN_HOOK, /scanText\(responseText\);\s*\n\s*captureAwemeJson\(responseText, this\.__lpsUrl \|\| ''\);/);
  assert.match(DOUYIN_HOOK, /storeAwemeDetail\(returnedId, detail\);/);
  assert.match(SITE_HOOK, /window\.__LPS_DOUYIN_AWEME_CACHE__/);
  assert.match(SITE_HOOK, /window\.__LPS_GENERATE_A_BOGUS__/);
});

/* -------------------------------------------------------------------------- */
/* douyin_hook: a_bogus generator must run under strict mode                   */
/* -------------------------------------------------------------------------- */

test('the a_bogus generator produces a signature under the hook strict mode', () => {
  // The hook file starts with 'use strict'; obfuscated helpers that assign to
  // undeclared names (temp_int, n) threw ReferenceError at call time, so
  // site_hook silently sent unsigned detail requests.  Run the real slice.
  const vm = require('node:vm');
  const marker = 'window.__LPS_GENERATE_A_BOGUS__ = generate_a_bogus;';
  const end = DOUYIN_HOOK.indexOf(marker);
  assert.ok(end > 0, 'a_bogus export expected');
  const slice = DOUYIN_HOOK.slice(0, end + marker.length)
    + '\n  window.__LPS_TEST_GEN__ = generate_a_bogus;\n})();';
  function XHR() {}
  XHR.prototype = { open() {}, send() {}, setRequestHeader() {} };
  const win = {
    addEventListener() {},
    postMessage() {},
    fetch: async () => ({ clone: () => ({ text: async () => '' }) })
  };
  const doc = { cookie: '', addEventListener() {}, querySelectorAll: () => [], querySelector: () => null };
  win.window = win;
  win.document = doc;
  const sandbox = {
    window: win,
    document: doc,
    location: { href: 'https://www.douyin.com/root/search/x?type=general', hostname: 'www.douyin.com' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
    URL,
    URLSearchParams,
    XMLHttpRequest: XHR,
    MutationObserver: function () { this.observe = function () {}; this.disconnect = function () {}; },
    performance: { now: () => Date.now() },
    crypto: require('node:crypto').webcrypto,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {}
  };
  vm.runInNewContext(slice, sandbox, { filename: 'douyin_hook_abogus.js' });
  const generate = win.__LPS_TEST_GEN__;
  assert.equal(typeof generate, 'function');
  const query = 'aweme_id=' + SEARCH_ID
    + '&device_platform=webapp&aid=6383&channel=channel_pc_web&update_version_code=170400&pc_client_type=1'
    + '&version_code=290100&version_name=29.1.0&cookie_enabled=true&screen_width=1536&screen_height=864'
    + '&browser_language=zh-CN&browser_platform=Win32&browser_name=Edge&browser_version=131.0.0.0'
    + '&browser_online=true&engine_name=Blink&engine_version=131.0.0.0&os_name=Windows&os_version=10'
    + '&cpu_core_num=16&device_memory=8&platform=PC&downlink=10&effective_type=4g&round_trip_time=200';
  const first = String(generate(query, sandbox.navigator.userAgent));
  const second = String(generate(query, sandbox.navigator.userAgent));
  for (const signature of [first, second]) {
    assert.ok(signature.length > 100, 'signature expected, got ' + JSON.stringify(signature.slice(0, 40)));
    assert.ok(/^[A-Za-z0-9+/%=_-]+$/.test(signature), 'unexpected characters in a_bogus');
    assert.ok(signature.endsWith('='), 'a_bogus ends with "="');
    assert.ok(!/undefined|NaN/.test(signature));
  }
  assert.match(DOUYIN_HOOK, /var n = encodeURIComponent\(e\)/);
  assert.match(DOUYIN_HOOK, /let temp_int = 0;/);
});
