'use strict';
/**
 * HLS download planning: variants, byte ranges, fMP4 init maps, AES-128 keys
 * and audio renditions.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const hls = require(path.join(__dirname, '..', 'extension', 'engines', 'hlsplan.js'));

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="audio/zh.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2600000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"
720/index.m3u8
`;

const BYTERANGE_MEDIA = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4",BYTERANGE="800@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:100000@800
main.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:90000
main.mp4
#EXT-X-ENDLIST
`;

const ENCRYPTED_TS = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/k1",IV=0x0123456789abcdef0123456789abcdef
#EXTINF:6.0,
seg0.ts
#EXT-X-KEY:METHOD=AES-128,URI="k2"
#EXTINF:6.0,
seg1.ts
#EXT-X-ENDLIST
`;

const LIVE = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
a.ts
#EXTINF:4.0,
b.ts
`;

test('master playlist variants keep resolution and codecs', () => {
  const planned = hls.plan(MASTER, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(planned.ok, true);
  assert.equal(planned.kind, 'master');
  assert.equal(planned.variants.length, 3);
  const top = planned.variants.find(item => item.height === 1080);
  assert.ok(top);
  assert.equal(top.url, 'https://cdn.example.com/hls/1080/index.m3u8');
  assert.equal(top.audioGroup, 'aud');
  assert.equal(planned.renditions[0].url, 'https://cdn.example.com/hls/audio/zh.m3u8');
});

test('best variant is the highest resolution, or the closest below the cap', () => {
  const planned = hls.plan(MASTER, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(hls.pickVariant(planned).height, 1080);
  assert.equal(hls.pickVariant(planned, { maxHeight: 720 }).height, 720);
  assert.equal(hls.pickVariant(planned, { maxHeight: 480 }).height, 360);
});

test('byte ranges continue from the previous range when the offset is omitted', () => {
  const planned = hls.plan(BYTERANGE_MEDIA, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(planned.segments.length, 2);
  assert.deepEqual(planned.segments[0].range, { start: 800, end: 100799, length: 100000 });
  assert.deepEqual(planned.segments[1].range, { start: 100800, end: 190799, length: 90000 });
  assert.equal(planned.segments[0].map.url, 'https://cdn.example.com/v/init.mp4');
  assert.deepEqual(planned.segments[0].map.range, { start: 0, end: 799, length: 800 });
  assert.equal(planned.segments[0].url, 'https://cdn.example.com/v/main.mp4');
  assert.equal(planned.duration, 8);
});

test('AES-128 keys carry an explicit IV or derive one from the media sequence', () => {
  const planned = hls.plan(ENCRYPTED_TS, 'https://cdn.example.com/e/index.m3u8');
  assert.equal(planned.segments[0].key.method, 'AES-128');
  assert.equal(planned.segments[0].key.uri, 'https://keys.example.com/k1');
  assert.equal(Buffer.from(planned.segments[0].key.iv).toString('hex'), '0123456789abcdef0123456789abcdef');
  // Second key has no IV: sequence 7 + 1 segment = 8.
  assert.equal(planned.segments[1].key.uri, 'https://cdn.example.com/e/k2');
  assert.equal(planned.segments[1].key.iv[15], 8);
});

test('live playlists without ENDLIST are flagged as live', () => {
  const planned = hls.plan(LIVE, 'https://cdn.example.com/live.m3u8');
  assert.equal(planned.live, true);
  assert.equal(planned.segments.length, 2);
});

test('rejects non-playlist input', () => {
  assert.equal(hls.plan('<html>nope</html>', 'https://a.test/').ok, false);
  assert.equal(hls.plan('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1', 'https://a.test/x.m3u8').ok, false);
});

test('each segment keeps its own EXT-X-MAP and discontinuity flag', () => {
  const playlist = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init-main.mp4"
#EXTINF:4.0,
seg1.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init-ad.mp4"
#EXTINF:4.0,
ad1.m4s
#EXT-X-DISCONTINUITY
#EXT-X-MAP:URI="init-main.mp4"
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST
`;
  const planned = hls.plan(playlist, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(planned.ok, true);
  assert.equal(planned.segments.length, 3);
  assert.equal(planned.segments[0].map.url, 'https://cdn.example.com/v/init-main.mp4');
  assert.equal(planned.segments[0].discontinuity, false);
  assert.equal(planned.segments[1].map.url, 'https://cdn.example.com/v/init-ad.mp4');
  assert.equal(planned.segments[1].discontinuity, true);
  assert.equal(planned.segments[2].map.url, 'https://cdn.example.com/v/init-main.mp4');
  assert.equal(planned.segments[2].discontinuity, true);
});

test('EXT-X-MAP without a URI is rejected instead of silently dropped', () => {
  const playlist = `#EXTM3U
#EXT-X-MAP:
#EXTINF:4,
seg1.m4s
#EXT-X-ENDLIST
`;
  const planned = hls.plan(playlist, 'https://cdn.example.com/v/index.m3u8');
  assert.equal(planned.ok, false);
  assert.equal(planned.reason, 'invalid-map');
});
