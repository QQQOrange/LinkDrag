'use strict';
/**
 * Legacy HLS playlist parser snapshot (test/helpers/hls_legacy.js) and the
 * download-channel wiring.  The shipped downloader plans playlists with
 * extension/engines/hlsplan.js, which is covered by hls_plan.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const hls = require(path.join(__dirname, 'helpers', 'hls_legacy.js'));

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720
high/index.m3u8
`;

const MEDIA = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
seg1.ts
#EXTINF:2.5,
seg2.ts
#EXT-X-ENDLIST
`;

const LIVE = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
live1.ts
#EXTINF:4.0,
live2.ts
`;

test('parses a media playlist into absolute segment URLs', () => {
  const parsed = hls.parse(MEDIA, 'https://cdn.example.com/vod/index.m3u8');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, 'media');
  assert.deepEqual(parsed.segments, [
    'https://cdn.example.com/vod/seg1.ts',
    'https://cdn.example.com/vod/seg2.ts'
  ]);
  assert.equal(parsed.duration, 6.5);
  assert.equal(parsed.live, false);
});

test('parses a master playlist and picks the highest resolution variant', () => {
  const parsed = hls.parse(MASTER, 'https://cdn.example.com/vod/master.m3u8');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, 'master');
  assert.equal(parsed.variants.length, 2);
  // Highest bandwidth first.
  assert.equal(parsed.variants[0].bandwidth, 900000);
  assert.equal(hls.bestVariant(parsed), 'https://cdn.example.com/vod/high/index.m3u8');
});

test('detects live playlists and AES encryption', () => {
  assert.equal(hls.parse(LIVE, 'https://x.test/live.m3u8').live, true);
  const encrypted = hls.parse(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:4,\na.ts\n',
    'https://x.test/e.m3u8'
  );
  assert.equal(encrypted.encrypted, true);
  assert.equal(encrypted.keyMethod, 'AES-128');
});

test('METHOD=NONE is not treated as encrypted', () => {
  const parsed = hls.parse('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n', 'https://x.test/a.m3u8');
  assert.equal(parsed.encrypted, false);
});

test('rejects documents that are not playlists', () => {
  const parsed = hls.parse('<html>nope</html>', 'https://x.test/a.m3u8');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'invalid-hls');
});

test('rejects an empty media playlist', () => {
  const parsed = hls.parse('#EXTM3U\n#EXT-X-ENDLIST\n', 'https://x.test/a.m3u8');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, 'empty-hls');
});

test('resolves relative and absolute segment URIs against the playlist', () => {
  const parsed = hls.parse(
    '#EXTM3U\n#EXTINF:1,\n/root/abs.ts\n#EXTINF:1,\nsub/rel.ts\n#EXTINF:1,\nhttps://other.test/full.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.example.com/a/b/index.m3u8'
  );
  assert.deepEqual(parsed.segments, [
    'https://cdn.example.com/root/abs.ts',
    'https://cdn.example.com/a/b/sub/rel.ts',
    'https://other.test/full.ts'
  ]);
});

test('the offscreen engine loads the shared playlist parsers', () => {
  const fs = require('node:fs');
  const root = path.join(__dirname, '..', 'extension');
  const html = fs.readFileSync(path.join(root, 'offscreen.html'), 'utf8');
  assert.match(html, /engines\/hlsplan\.js/);
  assert.match(html, /engines\/dash\.js/);
  assert.match(html, /engines\/mp2t\.js/);
  assert.match(html, /engines\/downloader\.js/);
  const engine = fs.readFileSync(path.join(root, 'engines', 'downloader.js'), 'utf8');
  assert.match(engine, /async function downloadHls\(env, playlistUrl, source, options\)/);
  assert.match(engine, /HlsPlan\(\)/);
  // The service worker no longer parses playlists itself; it only classifies
  // sniffed requests so the panel can offer the right download.
  const background = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(background, /function classifyCapturedMedia/);
  assert.match(background, /onHeadersReceived/);
  assert.doesNotMatch(background, /importScripts\('hls\.js'\)/);
  assert.doesNotMatch(background, /ldp:hlsPlaylist/);
  assert.doesNotMatch(background, /ldp:hlsSegment/);
});

test('the manifest ships the parser with the extension', () => {
  const fs = require('node:fs');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  // The offscreen document loads the real HLS planner before the downloader.
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'extension', 'engines', 'hlsplan.js')));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'extension', 'offscreen.html'), 'utf8'), /engines\/hlsplan\.js/);
  // The obsolete standalone extension/hls.js must not come back.
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'extension', 'hls.js')));
  assert.ok(manifest.background && manifest.background.service_worker === 'background.js');
});

test('the content script downloads HLS through the offscreen engine', () => {
  const source = require('node:fs').readFileSync(path.join(__dirname, '..', 'src', 'extension.content.js'), 'utf8');
  assert.match(source, /async function downloadHlsStream\(item, playlistUrl, options\)/);
  assert.match(source, /async function runEngineSourceJob\(item, source, options\)/);
  // HLS is handed to the engine as a typed source; the engine resolves the
  // playlist, decrypts AES-128, fetches segments and remuxes TS to MP4.
  assert.match(source, /runEngineSourceJob\(item, \{ url: playlistUrl, srcKind: opts\.srcKind \|\| 'hls' \}/);
  assert.match(source, /type: 'ldp:downloadJob'/);
  // The old per-segment bridge helpers are gone.
  assert.doesNotMatch(source, /ldp:hlsPlaylist/);
  assert.doesNotMatch(source, /ldp:hlsSegment/);
  // A blob: player with no direct URL falls back to the network sniffer.
  assert.match(source, /ldp:getCapturedMedia/);
  assert.match(source, /srcKind === 'hls'/);
});
