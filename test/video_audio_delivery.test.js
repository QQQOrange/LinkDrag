'use strict';
/**
 * "Downloaded videos have no sound" regression suite.
 *
 * The engine used to drop the audio track silently whenever it could not be
 * muxed into the video container, and several site descriptors pointed at the
 * wrong playlist or the wrong audio stream.  These tests pin the contract:
 * a saved video must contain sound, or the audio must be saved next to it, or
 * the job must fail loudly — never a silent file handed over as success.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scriptOf, functionSlice, constBlockSlice } = require('./source_slice');

globalThis.LinkDragMp4 = require(path.join(__dirname, '..', 'extension', 'engines', 'mp4.js'));
globalThis.LinkDragMp2t = require(path.join(__dirname, '..', 'extension', 'engines', 'mp2t.js'));
globalThis.LinkDragDash = require(path.join(__dirname, '..', 'extension', 'engines', 'dash.js'));
globalThis.LinkDragHlsPlan = require(path.join(__dirname, '..', 'extension', 'engines', 'hlsplan.js'));
const downloader = require(path.join(__dirname, '..', 'extension', 'engines', 'downloader.js'));
const mp4 = globalThis.LinkDragMp4;

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const fixture = name => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));

function rangeResponse(body, init, contentType) {
  const headers = { 'content-type': contentType || 'application/octet-stream' };
  const range = init && init.headers && (init.headers.Range || init.headers.range);
  if (range) {
    const match = /bytes=(\d+)-(\d+)/.exec(String(range));
    if (match) {
      const start = Number(match[1]);
      const end = Math.min(body.length - 1, Number(match[2]));
      const slice = body.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: Object.assign({}, headers, {
          'content-range': 'bytes ' + start + '-' + end + '/' + body.length,
          'content-length': String(slice.length)
        })
      });
    }
  }
  return new Response(body, { status: 200, headers: Object.assign({}, headers, { 'content-length': String(body.length) }) });
}

function makeEnv(routes) {
  const calls = [];
  return {
    calls,
    cancelled: () => false,
    crypto: globalThis.crypto,
    onProgress: () => {},
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init || {} });
      const route = routes[String(url)];
      if (!route) return new Response('not found', { status: 404, headers: { 'content-length': '9' } });
      if (typeof route === 'string') return new Response(route, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      return rangeResponse(route.body || route, init || {}, route.contentType);
    }
  };
}

const bytesOfBlob = async blob => new Uint8Array(await blob.arrayBuffer());
const tracksOf = async blob => mp4.trackInfo(await bytesOfBlob(blob));

const MASTER_WITH_AUDIO = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,URI="audio/zh.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,AUDIO="aud"',
  'video/index.m3u8',
  ''
].join('\n');

const TS_VIDEO_MEDIA = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:2',
  '#EXTINF:2.0,',
  'seg1.ts',
  '#EXT-X-ENDLIST',
  ''
].join('\n');

const AUDIO_RENDITION_MEDIA = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-TARGETDURATION:2',
  '#EXTINF:2.0,',
  'zh.m4a',
  '#EXT-X-ENDLIST',
  ''
].join('\n');

function hlsRoutes() {
  return {
    'https://hls.example.com/master.m3u8': MASTER_WITH_AUDIO,
    'https://hls.example.com/video/index.m3u8': TS_VIDEO_MEDIA,
    'https://hls.example.com/video/seg1.ts': { body: fixture('ts_seg1.ts'), contentType: 'video/mp2t' },
    'https://hls.example.com/audio/zh.m3u8': AUDIO_RENDITION_MEDIA,
    'https://hls.example.com/audio/zh.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' }
  };
}

test('an HLS master playlist with an audio rendition is muxed into a sounding MP4', async () => {
  const env = makeEnv(hlsRoutes());
  const result = await downloader.run({
    kind: 'video',
    base: 'hls-sound',
    video: { type: 'hls', url: 'https://hls.example.com/master.m3u8' }
  }, env);
  assert.equal(result.files.length, 1, 'the audio rendition must be muxed, not saved as a second file');
  const videoFile = result.files.find(file => file.kind === 'video');
  assert.equal(videoFile.name, 'hls-sound.mp4');
  assert.match(result.note, /已合流/);
  assert.equal(env.calls.some(call => call.url === 'https://hls.example.com/audio/zh.m4a'), true,
    'the audio rendition must actually be requested');

  const info = await tracksOf(videoFile.data);
  assert.equal(info.ok, true);
  const audio = info.tracks.filter(track => track.type === 'audio');
  assert.equal(audio.length, 1, 'the saved MP4 must carry an audio track');
  // bili_audio.mp4 is AAC-LC (mp4a.40.5), while the TS fixture carries
  // mp4a.40.2: seeing mp4a.40.5 proves the rendition was merged in.
  assert.equal(audio[0].codec, 'mp4a.40.5');
});

test('merge:false with separate video and audio sources still downloads both tracks', async () => {
  const env = makeEnv({
    'https://cdn.example.com/v.mp4': { body: fixture('bili_video.mp4'), contentType: 'video/mp4' },
    'https://cdn.example.com/a.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'merge-off',
    merge: false,
    video: { type: 'file', url: 'https://cdn.example.com/v.mp4' },
    audio: { type: 'file', url: 'https://cdn.example.com/a.m4a' }
  }, env);
  assert.equal(env.calls.some(call => call.url === 'https://cdn.example.com/a.m4a'), true,
    'the audio source must be fetched even when merging is disabled');
  assert.equal(result.files.length, 2);
  const names = result.files.map(file => file.name).sort();
  assert.deepEqual(names, ['merge-off.mp4', 'merge-off_audio.m4a']);
  const audioFile = result.files.find(file => file.kind === 'audio');
  assert.ok(audioFile, 'the audio track must be saved as its own file');
  assert.equal(audioFile.data.type, 'audio/mp4');
  assert.deepEqual(await bytesOfBlob(audioFile.data), fixture('bili_audio.mp4'));
  assert.match(result.note, /另存/);
});

test('an unmergeable audio track is saved next to the video with a sniffed extension', async () => {
  const id3Audio = new Uint8Array(2048);
  id3Audio.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]); // "ID3" header
  for (let index = 10; index < id3Audio.length; index++) id3Audio[index] = index % 251;
  const env = makeEnv({
    'https://cdn.example.com/v.mp4': { body: fixture('bili_video.mp4'), contentType: 'video/mp4' },
    // No extension in the URL: the extension has to come from the magic bytes.
    'https://cdn.example.com/track': { body: id3Audio, contentType: 'application/octet-stream' }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'raw-audio',
    merge: true,
    video: { type: 'file', url: 'https://cdn.example.com/v.mp4' },
    audio: { type: 'file', url: 'https://cdn.example.com/track' }
  }, env);
  assert.equal(result.files.length, 2, 'the audio track must never be dropped');
  const audioFile = result.files.find(file => file.kind === 'audio');
  assert.ok(audioFile);
  assert.equal(audioFile.name, 'raw-audio_audio.mp3');
  assert.equal(audioFile.data.type, 'audio/mpeg');
  assert.deepEqual(await bytesOfBlob(audioFile.data), id3Audio);
  assert.match(result.note, /另存/);
  const videoFile = result.files.find(file => file.kind === 'video');
  const info = await tracksOf(videoFile.data);
  assert.equal(info.tracks.some(track => track.type === 'audio'), false);
});

test('the master playlist is chosen from several captured m3u8 URLs even when it is not first', async () => {
  const routes = hlsRoutes();
  const env = makeEnv(routes);
  const result = await downloader.run({
    kind: 'video',
    base: 'multi-url',
    video: {
      type: 'hls',
      url: 'https://hls.example.com/video/index.m3u8',
      urls: [
        'https://hls.example.com/video/index.m3u8',
        'https://hls.example.com/master.m3u8'
      ]
    }
  }, env);
  assert.equal(env.calls.some(call => call.url === 'https://hls.example.com/audio/zh.m4a'), true,
    'the audio rendition of the master must be discovered');
  const videoFile = result.files.find(file => file.kind === 'video');
  const info = await tracksOf(videoFile.data);
  const audio = info.tracks.filter(track => track.type === 'audio');
  assert.equal(audio.length, 1);
  assert.equal(audio[0].codec, 'mp4a.40.5');
});

test('a failed audio rendition download fails the job instead of saving a silent video', async () => {
  const routes = hlsRoutes();
  // Video stream without any audio track: fMP4 video-only fixture.
  routes['https://hls.example.com/master.m3u8'] = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,URI="audio/zh.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,AUDIO="aud"',
    'video/only.m3u8',
    ''
  ].join('\n');
  routes['https://hls.example.com/video/only.m3u8'] = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:3',
    '#EXTINF:2.0,',
    'only.m4s',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  routes['https://hls.example.com/video/only.m4s'] = { body: fixture('bili_video.mp4'), contentType: 'video/mp4' };
  delete routes['https://hls.example.com/audio/zh.m4a'];
  const env = makeEnv(routes);
  await assert.rejects(
    () => downloader.run({
      kind: 'video',
      base: 'broken-audio',
      video: { type: 'hls', url: 'https://hls.example.com/master.m3u8' }
    }, env),
    error => error && error.code === 'audio' && /音频流下载失败/.test(error.message)
  );
});

test('the Bilibili descriptor merges the standard AAC track, not Dolby or FLAC', () => {
  const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  const body = [
    constBlockSlice(HOOK, 'BILI_QUALITY'),
    functionSlice(HOOK, 'text'),
    functionSlice(HOOK, 'absolute'),
    functionSlice(HOOK, 'httpUrl'),
    functionSlice(HOOK, 'firstHttp'),
    functionSlice(HOOK, 'allHttp'),
    functionSlice(HOOK, 'pickHeightLabel'),
    functionSlice(HOOK, 'codecName'),
    functionSlice(HOOK, 'biliCodecRank'),
    functionSlice(HOOK, 'biliAudioLabel'),
    functionSlice(HOOK, 'biliBvid'),
    functionSlice(HOOK, 'biliDescriptorFromPlay')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  const { biliDescriptorFromPlay } = new Function('location', 'document', body + '\nreturn { biliDescriptorFromPlay };')(
    { href: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    { title: 'B站示例_哔哩哔哩_bilibili' }
  );
  const play = {
    data: {
      dash: {
        video: [
          { id: 80, codecs: 'avc1.640032', width: 1920, height: 1080, bandwidth: 3000000, baseUrl: 'https://upos.example.com/v1080.m4s' }
        ],
        audio: [
          { id: 30280, bandwidth: 192000, baseUrl: 'https://upos.example.com/aac.m4s', backupUrl: [] }
        ],
        // Shape returned by the live playurl API (objects, not arrays).
        dolby: {
          type: 1,
          audio: [{ id: 30250, bandwidth: 448000, baseUrl: 'https://upos.example.com/dolby.m4s' }]
        },
        flac: {
          display: true,
          audio: { id: 30251, bandwidth: 900000, baseUrl: 'https://upos.example.com/flac.m4s' }
        }
      }
    }
  };
  const descriptor = biliDescriptorFromPlay(play, { data: { title: '测试视频', owner: { name: 'UP' }, pages: [] } }, 'https://www.bilibili.com/video/BV1xx411c7mD', { pageNo: 1 });
  assert.equal(descriptor.ok, true);
  const videoOption = descriptor.options.find(option => option.kind === 'video');
  assert.ok(videoOption && videoOption.audio, 'the video option must carry a merge audio source');
  assert.equal(videoOption.merge, true);
  assert.equal(videoOption.audio.url, 'https://upos.example.com/aac.m4s',
    'merging Dolby or FLAC made desktop players play the video silently');
  // Dolby and FLAC stay available as stand-alone audio downloads.
  const ids = descriptor.options.filter(option => option.kind === 'audio').map(option => option.id);
  assert.ok(ids.includes('bili-flac-audio'));
  assert.ok(ids.includes('bili-dolby-audio'));
  assert.ok(ids.includes('bili-audio-30280'));
  const flac = descriptor.options.find(option => option.id === 'bili-flac-audio');
  assert.equal(flac.ext, 'flac');
  assert.equal(flac.audio.url, 'https://upos.example.com/flac.m4s');
  assert.equal(descriptor.options.find(option => option.id === 'bili-dolby-audio').audio.url, 'https://upos.example.com/dolby.m4s');
  // The FLAC option is listed first, yet the video must not merge it.
  assert.notEqual(videoOption.audio.url, 'https://upos.example.com/flac.m4s');
  assert.notEqual(videoOption.audio.url, 'https://upos.example.com/dolby.m4s');

  // `dolby: { audio: null }` and `flac: null` are the common no-premium shape.
  const plain = biliDescriptorFromPlay({
    data: {
      dash: {
        video: [{ id: 32, codecs: 'avc1.64001F', width: 640, height: 360, bandwidth: 500000, baseUrl: 'https://upos.example.com/v360.m4s' }],
        audio: [{ id: 30216, bandwidth: 43962, baseUrl: 'https://upos.example.com/aac-low.m4s', backupUrl: [] }],
        dolby: { type: 0, audio: null },
        flac: null
      }
    }
  }, { data: { title: '普通视频', pages: [] } }, 'https://www.bilibili.com/video/BV1xx411c7mD', { pageNo: 1 });
  assert.equal(plain.options.filter(option => option.kind === 'audio').length, 1);
  assert.equal(plain.options.find(option => option.kind === 'video').audio.url, 'https://upos.example.com/aac-low.m4s');
});

test('the Twitter descriptor hands every captured m3u8 URL to the engine', () => {
  const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
  const body = [
    functionSlice(CONTENT, 'twitterTitleFromText'),
    functionSlice(CONTENT, 'twitterResolutionOf'),
    functionSlice(CONTENT, 'twitterQualityLabel'),
    functionSlice(CONTENT, 'twitterDescriptorFromResult')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  const { twitterDescriptorFromResult } = new Function('location', 'document', body + '\nreturn { twitterDescriptorFromResult };')(
    { hostname: 'x.com', href: 'https://x.com/someone/status/123' },
    { title: 'someone on X: "hi"' }
  );
  const descriptor = twitterDescriptorFromResult({
    ok: true,
    id: '123',
    title: 'hi',
    author: 'someone',
    variants: [
      { url: 'https://video.twimg.com/ext_tw_video/1/pl/variant1.m3u8', type: 'application/x-mpegURL' },
      { url: 'https://video.twimg.com/ext_tw_video/1/pl/master.m3u8?tag=12', type: 'application/x-mpegURL' },
      { url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/abc.mp4', type: 'video/mp4', bitrate: 2176000 }
    ]
  });
  const hls = descriptor.options.find(option => option.id === 'x-hls');
  assert.ok(hls);
  assert.equal(hls.video.type, 'hls');
  assert.equal(hls.video.urls.length, 2, 'all m3u8 URLs must reach the engine so it can pick the master');
  assert.equal(hls.video.urls[0], 'https://video.twimg.com/ext_tw_video/1/pl/variant1.m3u8');
  assert.equal(hls.video.urls[1], 'https://video.twimg.com/ext_tw_video/1/pl/master.m3u8?tag=12');
  assert.equal(hls.video.url, hls.video.urls[0]);
  assert.equal(hls.video.referer, 'https://x.com/');
});

test('the generic descriptor groups every captured HLS playlist into one option', () => {
  const hook = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  // All .m3u8 candidates belong to one stream; the engine ranks them to find
  // the master that links the audio rendition.
  assert.match(hook, /const hlsUrls = \[\];/);
  assert.match(hook, /if \(item\.type === 'hls' && hlsUrls\.indexOf\(item\.url\) < 0\) hlsUrls\.push\(item\.url\);/);
  assert.match(hook, /video: \{ type: item\.type, url: item\.url, urls: item\.type === 'hls' \? hlsUrls : \[item\.url\]/);
});

test('engine source keeps the audio safeguards in place', () => {
  const source = fs.readFileSync(path.join(ROOT, 'extension', 'engines', 'downloader.js'), 'utf8');
  const script = scriptOf(source, ['hlsPlanRank']);
  // eslint-disable-next-line no-new-func
  const { hlsPlanRank } = new Function(script + '\nreturn { hlsPlanRank };')();
  assert.equal(hlsPlanRank({ ok: true, kind: 'master', renditions: [{ type: 'AUDIO', url: 'https://x/a.m3u8' }] }), 3);
  assert.equal(hlsPlanRank({ ok: true, kind: 'master', renditions: [] }), 2);
  assert.equal(hlsPlanRank({ ok: true, kind: 'media', segments: [] }), 1);
  assert.equal(hlsPlanRank({ ok: false }), -1);
  assert.match(source, /音频流下载失败，未保存无声视频/);
  assert.match(source, /音频已另存为/);
});

test('hls planning flags audio-only media playlists and never flags video ones', () => {
  const hls = globalThis.LinkDragHlsPlan;
  const audio = hls.plan([
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'seg.m4s',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n'), 'https://video.twimg.com/amplify_video/1/pl/aud/128000.m3u8');
  assert.equal(audio.ok, true);
  assert.equal(audio.kind, 'media');
  assert.equal(audio.audioOnly, true);
  const video = hls.plan([
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'seg.m4s',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n'), 'https://video.twimg.com/amplify_video/1/pl/vid/1280x720/index.m3u8');
  assert.equal(video.audioOnly, false);
  const master = hls.plan(MASTER_WITH_AUDIO, 'https://hls.example.com/master.m3u8');
  assert.equal(master.kind, 'master');
  assert.equal(master.audioOnly, false);
});

test('an audio-only playlist is rejected for a video job instead of saving sound as the video', async () => {
  const env = makeEnv({
    'https://cdn.example.com/aud/only.m3u8': AUDIO_RENDITION_MEDIA,
    'https://cdn.example.com/aud/zh.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' }
  });
  await assert.rejects(
    () => downloader.run({
      kind: 'video',
      base: 'audio-only',
      video: { type: 'hls', url: 'https://cdn.example.com/aud/only.m3u8' }
    }, env),
    error => error && error.code === 'audio-only' && /只找到音频播放列表/.test(error.message)
  );
});

test('captured video and audio playlists without a master are paired into one sounding video', async () => {
  const env = makeEnv({
    'https://cdn.example.com/aud/only.m3u8': AUDIO_RENDITION_MEDIA,
    'https://cdn.example.com/aud/zh.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' },
    'https://cdn.example.com/vid/index.m3u8': [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:2',
      '#EXTINF:2.0,',
      'seg.m4s',
      '#EXT-X-ENDLIST',
      ''
    ].join('\n'),
    'https://cdn.example.com/vid/seg.m4s': { body: fixture('bili_video.mp4'), contentType: 'video/mp4' }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'paired',
    video: {
      type: 'hls',
      url: 'https://cdn.example.com/aud/only.m3u8',
      urls: ['https://cdn.example.com/aud/only.m3u8', 'https://cdn.example.com/vid/index.m3u8']
    }
  }, env);
  assert.equal(env.calls.some(call => call.url === 'https://cdn.example.com/vid/seg.m4s'), true,
    'the video playlist must be downloaded, not the audio one');
  assert.equal(env.calls.some(call => call.url === 'https://cdn.example.com/aud/zh.m4a'), true,
    'the separate audio playlist must be merged back as the audio track');
  const videoFile = result.files.find(file => file.kind === 'video');
  assert.equal(videoFile.name, 'paired.mp4');
  const info = await tracksOf(videoFile.data);
  assert.ok(info.tracks.some(track => track.type === 'video'));
  const audio = info.tracks.filter(track => track.type === 'audio');
  assert.equal(audio.length, 1);
  assert.equal(audio[0].codec, 'mp4a.40.5');
  assert.match(result.note, /已合流/);
});

test('the Twitter descriptor lists audio m3u8 renditions after video ones', () => {
  const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
  const body = [
    functionSlice(CONTENT, 'twitterTitleFromText'),
    functionSlice(CONTENT, 'twitterResolutionOf'),
    functionSlice(CONTENT, 'twitterQualityLabel'),
    functionSlice(CONTENT, 'twitterDescriptorFromResult')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  const { twitterDescriptorFromResult } = new Function('location', 'document', body + '\nreturn { twitterDescriptorFromResult };')(
    { hostname: 'x.com', href: 'https://x.com/someone/status/123' },
    { title: 'someone on X: "hi"' }
  );
  const descriptor = twitterDescriptorFromResult({
    ok: true,
    id: '123',
    title: 'hi',
    author: 'someone',
    variants: [
      { url: 'https://video.twimg.com/amplify_video/1/pl/aud/128000.m3u8', type: 'application/x-mpegURL' },
      { url: 'https://video.twimg.com/amplify_video/1/pl/master.m3u8', type: 'application/x-mpegURL' },
      { url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/abc.mp4', type: 'video/mp4', bitrate: 5000000 }
    ]
  });
  const hls = descriptor.options.find(option => option.id === 'x-hls');
  assert.ok(hls);
  assert.equal(hls.video.urls[0], 'https://video.twimg.com/amplify_video/1/pl/master.m3u8');
  assert.equal(hls.video.urls[1], 'https://video.twimg.com/amplify_video/1/pl/aud/128000.m3u8');
  assert.equal(hls.video.url, hls.video.urls[0]);
});
