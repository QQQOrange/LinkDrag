'use strict';
/**
 * YouTube: the web player now answers with SABR/UMP only (`streamingData`
 * carries `serverAbrStreamingUrl` and formats without a `url`), so the page
 * response can never produce a download link.  The dialog therefore uses the
 * VISIONOS innertube client, which still returns plain unsigned URLs.
 *
 * The fixture is a real VISIONOS response for a public video (URLs replaced),
 * so this test pins the shape YouTube actually returns.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scriptOf, functionSlice, constBlockSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'youtube_visionos.json'), 'utf8'));

const body = scriptOf(SOURCE, [
  'text',
  'absolute',
  'httpUrl',
  'pickHeightLabel',
  'codecName',
  'youtubeFormatCodec',
  'youtubeCodecRank',
  'youtubeVisionosOptions',
  'youtubeVisionosDescriptor'
]);
// eslint-disable-next-line no-new-func
const api = new Function('location', 'document', 'URL',
  body + '\nreturn { youtubeVisionosOptions, youtubeVisionosDescriptor };')(
  { href: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', hostname: 'www.youtube.com' },
  { title: 'Page title - YouTube' },
  URL
);

const built = api.youtubeVisionosOptions(FIXTURE.streamingData);
const videos = built.options.filter(option => option.kind === 'video' && option.video.type === 'file');
const hls = built.options.filter(option => option.video && option.video.type === 'hls');

test('the VISIONOS client request is the documented one', () => {
  const source = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  assert.match(source, /clientName: 'VISIONOS'/);
  assert.match(source, /clientVersion: '1\.02'/);
  assert.match(source, /'X-YouTube-Client-Name': YOUTUBE_VISIONOS_CLIENT\.name/);
  assert.match(source, /youtubei\/v1\/player\?prettyPrint=false/);
  // The client name must stay the numeric id YouTube expects.
  assert.match(source, /YOUTUBE_VISIONOS_CLIENT = \{\s+name: '101',/);
});

test('one card per height, highest first, H.264 preferred over AV1/VP9', () => {
  assert.deepEqual(videos.map(option => option.height), [2160, 1440, 1080, 720, 480, 360, 240, 144]);
  const byHeight = new Map(videos.map(option => [option.height, option]));
  assert.equal(byHeight.get(1080).codec, 'AVC/H.264');
  assert.match(byHeight.get(1080).video.url, /itag=299/);
  // No H.264 at 2160p in the fixture: AV1 (mp4) beats VP9 (webm, filtered out).
  assert.equal(byHeight.get(2160).codec, 'AV1');
  assert.equal(byHeight.get(2160).label, '4K60 · AV1');
});

test('every video card carries the best MP4 audio track for muxing', () => {
  for (const option of videos) {
    assert.ok(option.audio, option.label + ' must carry audio');
    assert.match(option.audio.url, /itag=140/);
    assert.equal(option.merge, true);
  }
});

test('audio-only cards list the highest bitrate first', () => {
  assert.equal(built.audioOptions.length, 2);
  assert.match(built.audioOptions[0].audio.url, /itag=140/);
  assert.equal(built.audioOptions[0].label, '音频 AAC 131K');
  assert.equal(built.audioOptions[0].kind, 'audio');
});

test('the HLS manifest is offered last as a fallback', () => {
  assert.equal(hls.length, 1);
  assert.equal(built.options[built.options.length - 1].id, 'yt-visionos-hls');
  assert.match(hls[0].video.url, /^https:\/\/manifest\.googlevideo\.com\//);
});

test('the descriptor uses the video title and the real duration', () => {
  const descriptor = api.youtubeVisionosDescriptor(FIXTURE, { playlist: [], partIndex: 0, currentId: 'aqz-KE-bpKQ' });
  assert.equal(descriptor.ok, true);
  assert.equal(descriptor.site, 'youtube');
  assert.equal(descriptor.title, 'Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film');
  assert.equal(descriptor.duration, 635);
  assert.equal(descriptor.author, 'Blender');
  assert.equal(descriptor.defaultOption, descriptor.options[0].id);
  assert.match(descriptor.cover, /^https:/);
});

test('a playlist part keeps its own title and part index', () => {
  const descriptor = api.youtubeVisionosDescriptor(FIXTURE, {
    playlist: [{ index: 1, videoId: 'aqz-KE-bpKQ', title: 'Part one' }, { index: 2, videoId: 'other', title: 'Part two' }],
    partIndex: 2,
    currentId: 'aqz-KE-bpKQ'
  });
  assert.equal(descriptor.title, 'Part two');
  assert.equal(descriptor.partIndex, 2);
  assert.equal(descriptor.parts.length, 2);
});

test('the page response is still the fallback when VISIONOS fails', () => {
  const source = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  assert.match(source, /const visionos = await youtubeVisionosResponse\(targetId\)/);
  assert.match(source, /return readYouTubeFromPage\(request\)/);
  assert.match(source, /if \(status && status !== 'OK'\) return null/);
});

test('a dubbed audio track never wins over the original', () => {
  const result = api.youtubeVisionosOptions({
    adaptiveFormats: [
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, url: 'https://example.test/dub', xtags: 'acont=1' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, url: 'https://example.test/original' }
    ]
  });
  assert.equal(result.audioOptions.length, 1);
  assert.match(result.audioOptions[0].audio.url, /original/);
});

test('readYouTube posts the VISIONOS player request and returns ready-to-download options', async () => {
  const requests = [];
  const sandboxBody = constBlockSlice(SOURCE, 'YOUTUBE_VISIONOS_CLIENT') + '\n' + scriptOf(SOURCE, [
    'text', 'absolute', 'httpUrl', 'pickHeightLabel', 'codecName',
    'youtubeVisitorData', 'youtubePlayerResponse', 'youtubeCurrentVideoId', 'youtubePlaylistItems',
    'youtubeFormatCodec', 'youtubeCodecRank', 'youtubeVisionosOptions',
    'youtubeCaptionTracks', 'youtubeVisionosDescriptor', 'youtubeVisionosResponse', 'readYouTube'
  ]) + '\nfunction readYouTubeFromPage() { throw new Error("legacy path must not run"); }'
    + '\nreturn { readYouTube };';
  const documentStub = {
    title: 'Big Buck Bunny - YouTube',
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const locationStub = {
    href: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
    hostname: 'www.youtube.com',
    pathname: '/watch'
  };
  const windowStub = {
    ytcfg: { get: key => (key === 'VISITOR_DATA' ? 'visitor-123' : '') }
  };
  const fetchStub = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => FIXTURE };
  };
  // eslint-disable-next-line no-new-func
  const runner = new Function('location', 'document', 'window', 'fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'URL',
    sandboxBody)(locationStub, documentStub, windowStub, fetchStub, AbortController, setTimeout, clearTimeout, URL);

  const descriptor = await runner.readYouTube({ url: locationStub.href });
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/www\.youtube\.com\/youtubei\/v1\/player\?prettyPrint=false$/);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.credentials, 'include');
  assert.equal(requests[0].init.headers['X-YouTube-Client-Name'], '101');
  assert.equal(requests[0].init.headers['X-YouTube-Client-Version'], '1.02');
  assert.equal(requests[0].body.videoId, 'aqz-KE-bpKQ');
  assert.equal(requests[0].body.context.client.clientName, 'VISIONOS');
  assert.equal(requests[0].body.context.client.visitorData, 'visitor-123');
  assert.equal(descriptor.ok, true);
  assert.equal(descriptor.title, 'Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film');
  assert.equal(descriptor.options.filter(option => option.kind === 'video').length, 9);
  assert.ok(descriptor.options[0].video.url.startsWith('https://rr1---sn-test.googlevideo.com/'));
});
