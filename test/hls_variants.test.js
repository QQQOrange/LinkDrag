'use strict';
/**
 * HLS master playlists list several renditions.  The offscreen document probes
 * a playlist so the page can offer one quality card per rendition, and the
 * engine selects the exact variant URL when that card is downloaded.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const OFFSCREEN = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const hls = require(path.join(ROOT, 'extension', 'engines', 'hlsplan.js'));

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2600000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
720/index.m3u8
`;

const MEDIA = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST
`;

function probeWith(fetchImpl) {
  const source = functionSlice(OFFSCREEN, 'probeHlsVariants');
  // eslint-disable-next-line no-new-func
  const factory = new Function('window', 'fetch', 'setTimeout', 'clearTimeout', 'AbortController',
    source + '\nreturn probeHlsVariants;');
  return factory({ LinkDragHlsPlan: hls }, fetchImpl, setTimeout, clearTimeout, undefined);
}

test('an exact variantUrl wins over height selection and falls back when missing', () => {
  const planned = hls.plan(MASTER, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(planned.kind, 'master');
  const exact = hls.pickVariant(planned, { variantUrl: 'https://cdn.example.com/hls/720/index.m3u8' });
  assert.equal(exact.height, 720);
  // The cap is irrelevant once an exact rendition is requested.
  const forced = hls.pickVariant(planned, { maxHeight: 1080, variantUrl: 'https://cdn.example.com/hls/360/index.m3u8' });
  assert.equal(forced.height, 360);
  // Stale variant URL (playlist changed): normal height/bandwidth choice.
  const fallback = hls.pickVariant(planned, { variantUrl: 'https://cdn.example.com/hls/gone.m3u8', maxHeight: 720 });
  assert.equal(fallback.height, 720);
});

test('probeHlsVariants reports every rendition of a master playlist with a Referer', async () => {
  const calls = [];
  const probe = probeWith(async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => MASTER };
  });
  const reply = await probe({ url: 'https://video.twimg.com/ext_tw_video/1/video/avc1/master.m3u8' });
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, 'master');
  assert.equal(reply.variants.length, 3);
  const top = reply.variants.find(item => item.height === 1080);
  assert.equal(top.url, 'https://video.twimg.com/ext_tw_video/1/video/avc1/1080/index.m3u8');
  assert.equal(top.bandwidth, 5000000);
  assert.equal(top.width, 1920);
  assert.match(top.codecs, /avc1/);
  assert.equal(calls[0].init.headers.Referer, 'https://x.com/', 'X CDN default referer');
  assert.equal(calls[0].init.credentials, 'include');

  // An explicit referer from the page overrides the default.
  const calls2 = [];
  const probe2 = probeWith(async (url, init) => { calls2.push(init); return { ok: true, status: 200, text: async () => MASTER }; });
  await probe2({ url: 'https://cdn.example.com/master.m3u8', referer: 'https://example.com/watch' });
  assert.equal(calls2[0].headers.Referer, 'https://example.com/watch');
});

test('probeHlsVariants treats a media playlist as a single rendition', async () => {
  const probe = probeWith(async () => ({ ok: true, status: 200, text: async () => MEDIA }));
  const reply = await probe({ url: 'https://cdn.example.com/video/index.m3u8' });
  assert.deepEqual(reply, { ok: true, kind: 'media', variants: [] });
});

test('probeHlsVariants reports failures without throwing', async () => {
  const invalid = await probeWith(async () => { throw new Error('should not run'); })({ url: 'ftp://nope' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid-url');

  const http = await probeWith(async () => ({ ok: false, status: 404, text: async () => '' }))({ url: 'https://cdn.example.com/404.m3u8' });
  assert.deepEqual(http, { ok: false, reason: 'http', status: 404 });

  const network = await probeWith(async () => { throw new Error('offline'); })({ url: 'https://cdn.example.com/x.m3u8' });
  assert.equal(network.ok, false);
  assert.equal(network.reason, 'network');
  assert.match(network.detail, /offline/);

  const notHls = await probeWith(async () => ({ ok: true, status: 200, text: async () => '<html></html>' }))({ url: 'https://cdn.example.com/x.m3u8' });
  assert.equal(notHls.ok, false);
  assert.equal(notHls.reason, 'invalid-hls');
});

test('the offscreen listener and the worker bridge expose hlsVariants', () => {
  assert.match(OFFSCREEN, /if \(message\.type === 'hlsVariants'\)\s*\{\s*probeHlsVariants\(message\)/);
  assert.match(BACKGROUND, /type === 'ldp:hlsVariants'[\s\S]{0,600}offscreenRequest\(\{ type: 'hlsVariants', url, referer/);
});
