'use strict';
/**
 * Regression checks for the generic-site / X download fixes:
 *  - dynamic per-tab Referer DNR rules for arbitrary CDN hosts,
 *  - segment vs. stream classification in the network sniffer,
 *  - X syndication retries / quoted-tweet variants,
 *  - extensionless HLS playlists detected by the download engine,
 *  - generic page scan picking up inline scripts & background captures.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { scriptOf, functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const OFFSCREEN = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const TWEET = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'x_tweet_result.json'), 'utf8'));

globalThis.LinkDragMp4 = require(path.join(ROOT, 'extension', 'engines', 'mp4.js'));
globalThis.LinkDragMp2t = require(path.join(ROOT, 'extension', 'engines', 'mp2t.js'));
globalThis.LinkDragDash = require(path.join(ROOT, 'extension', 'engines', 'dash.js'));
globalThis.LinkDragHlsPlan = require(path.join(ROOT, 'extension', 'engines', 'hlsplan.js'));
const downloader = require(path.join(ROOT, 'extension', 'engines', 'downloader.js'));

test('dynamic Referer rules are scoped to the page and discovered CDN domains', () => {
  const helpers = new Function(scriptOf(BACKGROUND, ['siteDomain', 'buildRefererRule', 'collectJobUrls']) + '\nreturn { siteDomain, buildRefererRule, collectJobUrls };')();
  assert.equal(helpers.siteDomain('cdn.jable.tv'), 'jable.tv');
  assert.equal(helpers.siteDomain('video.twimg.com'), 'twimg.com');
  assert.equal(helpers.siteDomain('a.b.co.uk'), 'b.co.uk');
  assert.equal(helpers.siteDomain('127.0.0.1'), '127.0.0.1');
  // Two-label public suffixes keep unrelated sites in separate buckets.
  assert.equal(helpers.siteDomain('shop.example.com.cn'), 'example.com.cn');
  assert.equal(helpers.siteDomain('cdn.example.co.jp'), 'example.co.jp');
  assert.equal(helpers.siteDomain('player.cdn.example.com.au'), 'example.com.au');
  assert.equal(helpers.siteDomain('video.example.co.kr'), 'example.co.kr');
  assert.equal(helpers.siteDomain('img.example.com.tw'), 'example.com.tw');
  assert.equal(helpers.siteDomain('api.example.co.in'), 'example.co.in');
  assert.equal(helpers.siteDomain('static.example.com.br'), 'example.com.br');
  assert.equal(helpers.siteDomain('cdn.example.com.mx'), 'example.com.mx');
  assert.equal(helpers.siteDomain('a.example.com.hk'), 'example.com.hk');
  assert.equal(helpers.siteDomain('x.example.co.za'), 'example.co.za');
  assert.equal(helpers.siteDomain('www.example.com'), 'example.com');
  assert.equal(helpers.siteDomain('example.com.cn'), 'example.com.cn');
  const rule = helpers.buildRefererRule(8000, 'https://jable.tv', ['jable.tv', 'example-cdn.net'], 'ext-id');
  assert.equal(rule.action.type, 'modifyHeaders');
  assert.deepEqual(rule.action.requestHeaders, [{ header: 'Referer', operation: 'set', value: 'https://jable.tv/' }]);
  assert.deepEqual(rule.condition.requestDomains, ['jable.tv', 'example-cdn.net']);
  assert.deepEqual(rule.condition.resourceTypes, ['xmlhttprequest', 'other', 'media']);
  assert.match(BACKGROUND, /updateSessionRules/);
  assert.match(BACKGROUND, /type === 'prepareMediaRequest'/);
  assert.match(BACKGROUND, /function clearCapturedMedia/);
  // Navigation clears both the capture list and the tab's dynamic rule.
  assert.match(BACKGROUND, /changeInfo\.status === 'loading'[\s\S]{0,400}clearCapturedMedia\(tabId\)/);
  assert.match(BACKGROUND, /changeInfo\.status === 'loading'[\s\S]{0,500}removeTabRefererRule\(tabId\)/);
});

test('stream segments are classified separately from complete media', () => {
  const prelude = "const HLS_REQUEST_RE = /\\.m3u8(?:$|\\?)|[?&](?:format|type)=m3u8/i;\n"
    + "const DASH_REQUEST_RE = /\\.mpd(?:$|\\?)/i;\n";
  const classify = new Function(prelude + functionSlice(BACKGROUND, 'classifyCapturedMedia') + '\nreturn classifyCapturedMedia;')();
  assert.equal(classify('https://cdn.jable.tv/2024/seg-1.ts', 'video/mp2t'), 'segment');
  assert.equal(classify('https://cdn.jable.tv/2024/chunk.m4s', 'video/iso.segment'), 'segment');
  assert.equal(classify('https://cdn.jable.tv/2024/enc.key', 'application/octet-stream'), 'segment');
  assert.equal(classify('https://cdn.jable.tv/2024/init.mp4', 'video/mp4'), 'segment');
  assert.equal(classify('https://cdn.jable.tv/hls/master.m3u8?token=1', ''), 'hls');
  assert.equal(classify('https://cdn.jable.tv/hls/playlist?token=1', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(classify('https://cdn.example.com/manifest', 'application/dash+xml'), 'dash');
  assert.equal(classify('https://cdn.example.com/movie.mp4', 'video/mp4'), 'video');
  assert.match(BACKGROUND, /if \(kind === 'segment'\) return;/);
});

function twitterResolver(fakeFetch) {
  // eslint-disable-next-line no-new-func
  return new Function('fetch', scriptOf(BACKGROUND, ['twitterSyndicationToken', 'resolveTwitter']) + '\nreturn resolveTwitter;')(fakeFetch);
}

test('the worker retries an empty X syndication reply instead of giving up', async () => {
  const seen = [];
  let call = 0;
  const resolve = twitterResolver(async (url, init) => {
    seen.push({ url, init });
    call += 1;
    if (call === 1) return { ok: true, status: 200, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => TWEET };
  });
  const statusId = '2119833829389041111';
  const reply = await resolve('https://x.com/NASA/status/' + statusId);
  assert.equal(reply.ok, true);
  assert.equal(reply.id, statusId);
  assert.equal(reply.variants.length, 6);
  assert.equal(call, 2);
  assert.match(seen[0].url, new RegExp('id=' + statusId));
  assert.equal(seen[0].init.credentials, 'omit');
});

test('the worker collects video variants from a quoted tweet as well', async () => {
  const statusId = '2119833829389042222';
  const quoted = {
    text: 'quoted video',
    user: { name: 'Quoted' },
    mediaDetails: [{
      video_info: {
        variants: [
          { url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/q.mp4', content_type: 'video/mp4', bitrate: 2176000 },
          { url: 'https://video.twimg.com/ext_tw_video/1/pl/quoted.m3u8', content_type: 'application/x-mpegURL' }
        ]
      }
    }]
  };
  const resolve = twitterResolver(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ text: 'look at this quote', user: { name: 'Outer' }, mediaDetails: [], quoted_tweet: quoted })
  }));
  const reply = await resolve('https://x.com/someone/status/' + statusId);
  assert.equal(reply.ok, true);
  assert.equal(reply.id, statusId);
  assert.deepEqual(reply.variants.map(v => v.type), ['video/mp4', 'application/x-mpegURL']);
  assert.equal(reply.variants[0].bitrate, 2176000);
});

test('an extensionless HLS manifest is probed and downloaded, not saved verbatim', async () => {
  const ts = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'ts_seg1.ts')));
  const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg-1.ts\n#EXT-X-ENDLIST\n';
  const playlistUrl = 'https://cdn.jable.tv/media/playlist';
  const calls = [];
  const env = {
    crypto: globalThis.crypto,
    onProgress: () => {},
    fetch: async (url, init) => {
      const target = String(url);
      calls.push({ url: target, range: init && init.headers && (init.headers.Range || init.headers.range) || '' });
      if (target === playlistUrl) {
        if (init && init.headers && (init.headers.Range || init.headers.range)) {
          return new Response('', { status: 206, headers: { 'content-type': 'application/vnd.apple.mpegurl', 'content-range': 'bytes 0-1/100', 'content-length': '2' } });
        }
        return new Response(playlist, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      if (target === 'https://cdn.jable.tv/media/seg-1.ts') {
        return new Response(ts, { status: 200, headers: { 'content-type': 'video/mp2t', 'content-length': String(ts.length) } });
      }
      return new Response('not found', { status: 404, headers: { 'content-length': '9' } });
    }
  };
  const result = await downloader.run({
    kind: 'video',
    base: 'jable-test',
    video: { type: 'file', url: playlistUrl }
  }, env);
  assert.ok(calls.some(call => call.url === playlistUrl && /^bytes=0-1/.test(call.range)), 'probe request expected');
  assert.equal(result.files.length, 1);
  assert.match(result.files[0].name, /\.mp4$/);
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.ok(bytes.length > playlist.length);
  assert.notEqual(Buffer.from(bytes.slice(0, 7)).toString('ascii'), '#EXTM3U');
});

test('generic pages scan inline scripts and keep background-sniffed streams', () => {
  assert.match(HOOK, /function inlineMediaUrls\(\)/);
  assert.match(HOOK, /for \(const url of inlineMediaUrls\(\)\) add\(url, ''\)/);
  assert.match(HOOK, /function readGeneric\(request\)[\s\S]{0,2600}inlineMediaUrls\(\)/);
  assert.ok(HOOK.includes("if (hint === 'hls')") || HOOK.includes("hint === 'hls' ? 'hls'"));
  assert.match(HOOK, /const hint = String\(item && \(item\.srcKind \|\| item\.mediaKind \|\| ''\)\)\.toLowerCase\(\)/);
  assert.match(CONTENT, /function capturedMediaCandidates\(\)/);
  assert.match(CONTENT, /await refreshBackgroundCaptured\(\)/);
  assert.equal(CONTENT.includes("if (!list.some(candidate => candidate.url && !/^blob:/i.test(candidate.url)))"), false);
  // Complete HLS/DASH streams must be picked before a lone progressive file.
  assert.match(CONTENT, /if \(hls\) \{[\s\S]{0,500}\} else if \(dash\) \{[\s\S]{0,500}\} else if \(video\) \{/);
  assert.match(CONTENT, /ensureGenericMediaHook\(\);/);
  assert.match(OFFSCREEN, /type: 'prepareMediaRequest'/);
});

test('inline script scanning extracts escaped and protocol-relative m3u8 URLs', () => {
  const body = scriptOf(HOOK, ['absolute', 'httpUrl', 'inlineMediaUrls']) + '\nreturn inlineMediaUrls;';
  const scriptText = 'var video_url = "https:\\/\\/cdn.jable.tv\\/2024\\/abc\\/master.m3u8?token=1\\u0026sign=2";'
    + ' var cover = "https:\\/\\/cdn.jable.tv\\/img\\/cover.jpg";';
  const fakeDocument = {
    querySelectorAll: () => [{ getAttribute: () => '', textContent: scriptText }],
    documentElement: { innerHTML: '<script>var alt = "//cdn2.jable.tv/hls/backup.m3u8";</script>' }
  };
  const fakeLocation = new URL('https://jable.tv/videos/ipzz-006/');
  const inlineMediaUrls = new Function('document', 'location', body)(fakeDocument, fakeLocation);
  const urls = inlineMediaUrls();
  assert.ok(urls.includes('https://cdn.jable.tv/2024/abc/master.m3u8?token=1&sign=2'), JSON.stringify(urls));
  assert.ok(urls.includes('https://cdn2.jable.tv/hls/backup.m3u8'), JSON.stringify(urls));
  assert.ok(!urls.some(url => /\.jpg(?:$|\?)/.test(url)));
});
