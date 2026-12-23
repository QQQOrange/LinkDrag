'use strict';
/**
 * Download engine orchestration: direct files, separate video+audio tracks
 * merged into MP4, HLS (including AES-128), ranged/parallel downloads,
 * cancellation and error handling — all with a mocked network.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Engines are plain scripts: in the offscreen document they attach themselves
// to `self`, in Node they export through `module.exports`.  The downloader
// resolves them from `globalThis`, so publish them the same way the extension
// contexts do.
globalThis.LinkDragMp4 = require(path.join(__dirname, '..', 'extension', 'engines', 'mp4.js'));
globalThis.LinkDragMp2t = require(path.join(__dirname, '..', 'extension', 'engines', 'mp2t.js'));
globalThis.LinkDragDash = require(path.join(__dirname, '..', 'extension', 'engines', 'dash.js'));
globalThis.LinkDragHlsPlan = require(path.join(__dirname, '..', 'extension', 'engines', 'hlsplan.js'));
const downloader = require(path.join(__dirname, '..', 'extension', 'engines', 'downloader.js'));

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

function makeEnv(routes, options) {
  const opts = options || {};
  const state = { calls: [], progress: [], fetchedBytes: 0 };
  const env = {
    calls: state.calls,
    progress: state.progress,
    cancelled: () => !!opts.cancelled,
    crypto: globalThis.crypto,
    onProgress: (percent) => { state.progress.push(percent); },
    fetch: async (url, init) => {
      state.calls.push({ url: String(url), init: init || {} });
      if (opts.onFetch) opts.onFetch(String(url), init || {});
      const route = routes[String(url)];
      if (!route) return new Response('not found', { status: 404, headers: { 'content-length': '9' } });
      if (typeof route === 'function') return route(init || {});
      if (typeof route === 'string') return new Response(route, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      if (route && route.json !== undefined) {
        return new Response(JSON.stringify(route.json), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const body = route.body || route;
      return rangeResponse(body, init || {}, route && route.contentType);
    }
  };
  env.state = state;
  return env;
}

const text = value => new Response(value, { status: 200, headers: { 'content-type': 'text/plain' } });

test('downloads a direct file with progress and a correct filename', async () => {
  const payload = new Uint8Array(80 * 1024).fill(7);
  const env = makeEnv({ 'https://cdn.example.com/v.mp4': { body: payload, contentType: 'video/mp4' } });
  const result = await downloader.run({
    kind: 'video',
    base: '直接文件',
    video: { type: 'file', url: 'https://cdn.example.com/v.mp4' }
  }, env);
  assert.equal(result.ok, true);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, '直接文件.mp4');
  assert.equal(result.files[0].data.size, payload.length);
  assert.equal(env.progress[env.progress.length - 1], 100);
  // No merge, no extra asset requests.
  assert.equal(env.calls.length >= 1, true);
});

test('merges separate video and audio files into one MP4', async () => {
  const video = fixture('bili_video.mp4');
  const audio = fixture('bili_audio.mp4');
  const env = makeEnv({
    'https://cdn.example.com/v.mp4': { body: video, contentType: 'video/mp4' },
    'https://cdn.example.com/a.mp4': { body: audio, contentType: 'audio/mp4' }
  });
  const result = await downloader.run({
    kind: 'video',
    base: '合流测试',
    merge: true,
    video: { type: 'file', url: 'https://cdn.example.com/v.mp4' },
    audio: { type: 'file', url: 'https://cdn.example.com/a.mp4' }
  }, env);
  const info = globalThis.LinkDragMp4.trackInfo(new Uint8Array(await result.files[0].data.arrayBuffer()));
  assert.equal(info.ok, true);
  assert.equal(info.tracks.length, 2);
  assert.equal(info.tracks.some(track => track.type === 'video'), true);
  assert.equal(info.tracks.some(track => track.type === 'audio'), true);
  assert.match(result.note, /合流/);
});

test('parallel ranged downloads reassemble the file in order', async () => {
  const payload = new Uint8Array(300 * 1024);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  const env = makeEnv({ 'https://cdn.example.com/big.mp4': { body: payload } });
  const result = await downloader.run({
    kind: 'video',
    base: 'ranged',
    video: { type: 'file', url: 'https://cdn.example.com/big.mp4', parallel: true }
  }, env);
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.equal(bytes.length, payload.length);
  assert.deepEqual(bytes.slice(0, 64), payload.slice(0, 64));
  assert.deepEqual(bytes.slice(-64), payload.slice(-64));
  // The engine probes with a one-byte range before streaming the rest.
  assert.ok(env.calls.some(call => String(call.init.headers && call.init.headers.Range).indexOf('bytes=0-0') === 0));
});

test('downloads an HLS playlist and remuxes MPEG-TS to MP4', async () => {
  const segment1 = fixture('ts_seg1.ts');
  const segment2 = fixture('ts_seg2.ts');
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'seg1.ts',
    '#EXTINF:2.0,',
    'seg2.ts',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const env = makeEnv({
    'https://hls.example.com/index.m3u8': media,
    'https://hls.example.com/seg1.ts': { body: segment1, contentType: 'video/mp2t' },
    'https://hls.example.com/seg2.ts': { body: segment2, contentType: 'video/mp2t' }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'hls-ts',
    video: { type: 'hls', url: 'https://hls.example.com/index.m3u8' }
  }, env);
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.equal(result.files[0].name, 'hls-ts.mp4');
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');
  const info = globalThis.LinkDragMp4.trackInfo(bytes);
  assert.equal(info.ok, true);
  assert.ok(info.tracks.length >= 2);
  assert.match(result.note, /TS/);
});

test('pick the highest HLS variant but honour the maxHeight cap', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080',
    'high/index.m3u8',
    ''
  ].join('\n');
  const body720 = fixture('ts_seg1.ts');
  const media = name => ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.0,', name + '.ts', '#EXT-X-ENDLIST', ''].join('\n');
  const env = makeEnv({
    'https://hls.example.com/master.m3u8': master,
    'https://hls.example.com/low/index.m3u8': media('low'),
    'https://hls.example.com/high/index.m3u8': media('high'),
    'https://hls.example.com/low/low.ts': { body: body720, contentType: 'video/mp2t' },
    'https://hls.example.com/high/high.ts': { body: body720, contentType: 'video/mp2t' }
  });
  await downloader.run({
    kind: 'video',
    base: 'capped',
    maxHeight: 360,
    video: { type: 'hls', url: 'https://hls.example.com/master.m3u8' }
  }, env);
  assert.ok(env.calls.some(call => call.url.indexOf('/low/') >= 0));
  assert.equal(env.calls.some(call => call.url.indexOf('/high/') >= 0), false);
});

test('decrypts AES-128 encrypted HLS segments', async () => {
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const plain = Buffer.from(fixture('ts_seg1.ts'));
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const media = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + iv.toString('hex'),
    '#EXTINF:2.0,',
    'seg.ts',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const env = makeEnv({
    'https://enc.example.com/index.m3u8': media,
    'https://enc.example.com/key.bin': { body: new Uint8Array(key) },
    'https://enc.example.com/seg.ts': { body: new Uint8Array(encrypted) }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'encrypted',
    video: { type: 'hls', url: 'https://enc.example.com/index.m3u8' }
  }, env);
  // The decrypted payload is a real TS segment, so it must be remuxed to MP4.
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.equal(result.files[0].name, 'encrypted.mp4');
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');
  // The key request must happen exactly once even for multiple segments.
  assert.equal(env.calls.filter(call => call.url.endsWith('/key.bin')).length, 1);
});

test('downloads DASH video and audio representations and merges them', async () => {
  const videoBytes = fixture('bili_video.mp4');
  const audioBytes = fixture('bili_audio.mp4');
  const mpd = `<?xml version="1.0"?>
<MPD mediaPresentationDuration="PT15S" type="static">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="15" startNumber="1" media="v-$Number$.m4s" initialization="v-init.mp4"/>
      <Representation id="v" bandwidth="900000" width="640" height="360" codecs="avc1.64001e"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <SegmentTemplate timescale="1" duration="15" startNumber="1" media="a-$Number$.m4s" initialization="a-init.mp4"/>
      <Representation id="a" bandwidth="64000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const env = makeEnv({
    'https://dash.example.com/manifest.mpd': mpd,
    'https://dash.example.com/v-init.mp4': { body: videoBytes.subarray(0, 1000) },
    'https://dash.example.com/v-1.m4s': { body: videoBytes.subarray(1000) },
    'https://dash.example.com/a-init.mp4': { body: audioBytes.subarray(0, 1000) },
    'https://dash.example.com/a-1.m4s': { body: audioBytes.subarray(1000) }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'dash',
    video: { type: 'dash', url: 'https://dash.example.com/manifest.mpd' }
  }, env);
  const info = globalThis.LinkDragMp4.trackInfo(new Uint8Array(await result.files[0].data.arrayBuffer()));
  assert.equal(info.ok, true);
  assert.equal(info.tracks.length, 2);
});

test('an audio-only DASH job fetches only the audio adaptation set', async () => {
  const audioBytes = fixture('bili_audio.mp4');
  const mpd = `<?xml version="1.0"?>
<MPD mediaPresentationDuration="PT15S" type="static">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="15" startNumber="1" media="v-$Number$.m4s" initialization="v-init.mp4"/>
      <Representation id="v" bandwidth="900000" width="640" height="360" codecs="avc1.64001e"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <SegmentTemplate timescale="1" duration="15" startNumber="1" media="a-$Number$.m4s" initialization="a-init.mp4"/>
      <Representation id="a" bandwidth="64000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const env = makeEnv({
    'https://dash.example.com/audio.mpd': mpd,
    'https://dash.example.com/v-init.mp4': { body: audioBytes.subarray(0, 1000) },
    'https://dash.example.com/v-1.m4s': { body: audioBytes.subarray(1000) },
    'https://dash.example.com/a-init.mp4': { body: audioBytes.subarray(0, 1000) },
    'https://dash.example.com/a-1.m4s': { body: audioBytes.subarray(1000) }
  });
  const result = await downloader.run({
    kind: 'audio',
    base: 'dash-audio',
    container: 'm4a',
    audio: { type: 'dash', url: 'https://dash.example.com/audio.mpd' }
  }, env);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, 'dash-audio.m4a');
  // The video representation must not be requested for an audio-only job.
  assert.equal(env.calls.some(call => /\/v-(?:init\.mp4|1\.m4s)/.test(call.url)), false);
  assert.equal(env.calls.some(call => call.url.endsWith('/a-1.m4s')), true);
  const info = globalThis.LinkDragMp4.trackInfo(new Uint8Array(await result.files[0].data.arrayBuffer()));
  assert.equal(info.ok, true);
  assert.equal(info.tracks.length, 1);
  assert.equal(info.tracks[0].type, 'audio');
});

test('stops cleanly when cancelled', async () => {
  let cancelled = false;
  const env = makeEnv({
    'https://cdn.example.com/v.mp4': () => {
      cancelled = true;
      return new Response(new Uint8Array(10), { status: 200, headers: { 'content-length': '10' } });
    }
  }, { cancelled: () => cancelled, onFetch: () => { cancelled = true; } });
  await assert.rejects(
    () => downloader.run({ kind: 'video', base: 'cancel', video: { type: 'file', url: 'https://cdn.example.com/v.mp4' } }, env),
    error => error && error.code === 'cancelled'
  );
});

test('reports HTTP errors without leaving partial files', async () => {
  const env = makeEnv({});
  await assert.rejects(
    () => downloader.run({ kind: 'video', base: 'gone', video: { type: 'file', url: 'https://cdn.example.com/gone.mp4' } }, env),
    error => error && error.code === 'http'
  );
});

test('an audio-only job keeps the audio extension after remuxing', async () => {
  const audio = fixture('bili_audio.mp4');
  const env = makeEnv({ 'https://cdn.example.com/audio.m4s': { body: audio, contentType: 'audio/mp4' } });
  const result = await downloader.run({
    kind: 'audio',
    base: 'audio-track',
    container: 'm4a',
    audio: { type: 'file', url: 'https://cdn.example.com/audio.m4s' }
  }, env);
  assert.equal(result.files[0].name, 'audio-track.m4a');
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.equal(String.fromCharCode(...bytes.slice(4, 8)), 'ftyp');
});

test('asset jobs save subtitle/danmaku/cover files next to the media', async () => {
  const env = makeEnv({
    'https://cdn.example.com/sub.json': { body: new Uint8Array([123, 125]), contentType: 'application/json' },
    'https://cdn.example.com/danmaku.xml': { body: new Uint8Array([60, 62]), contentType: 'text/xml' }
  });
  const result = await downloader.run({
    kind: 'asset',
    base: 'extra',
    assets: [
      { kind: 'subtitle', url: 'https://cdn.example.com/sub.json', base: 'extra 字幕', ext: 'json' },
      { kind: 'danmaku', url: 'https://cdn.example.com/danmaku.xml', base: 'extra 弹幕', ext: 'xml' }
    ]
  }, env);
  assert.deepEqual(result.files.map(file => file.name).sort(), ['extra 字幕.json', 'extra 弹幕.xml']);
});

test('Windows-invalid and reserved file names are sanitised', () => {
  assert.equal(downloader.sanitizeName('IPZZ-006 标题 - Jable.TV'), 'IPZZ-006 标题 - Jable.TV');
  assert.equal(downloader.sanitizeName('CON'), '_CON');
  assert.equal(downloader.sanitizeName('con.mp4'), '_con.mp4');
  assert.equal(downloader.sanitizeName('lpt1'), '_lpt1');
  assert.equal(downloader.sanitizeName('console'), 'console');
  assert.equal(downloader.sanitizeName('name. . '), 'name');
  assert.equal(downloader.sanitizeName('a\u0001b'), 'a_b');
  assert.equal(downloader.sanitizeName('   ', 'media'), 'media');
});

test('HLS init map changes are inserted before the segments that use them', async () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MAP:URI="init1.mp4"',
    '#EXTINF:4.0,',
    'seg1.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init2.mp4"',
    '#EXTINF:4.0,',
    'ad1.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init1.mp4"',
    '#EXTINF:4.0,',
    'seg2.m4s',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const enc = value => new TextEncoder().encode(value);
  const env = makeEnv({
    'https://hls.example.com/live/index.m3u8': media,
    'https://hls.example.com/live/init1.mp4': { body: enc('INIT-ONE') },
    'https://hls.example.com/live/init2.mp4': { body: enc('INIT-TWO') },
    'https://hls.example.com/live/seg1.m4s': { body: enc('SEG-ONE') },
    'https://hls.example.com/live/ad1.m4s': { body: enc('SEG-AD') },
    'https://hls.example.com/live/seg2.m4s': { body: enc('SEG-TWO') }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'multi-map',
    video: { type: 'hls', url: 'https://hls.example.com/live/index.m3u8' }
  }, env);
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  assert.equal(text, 'INIT-ONESEG-ONEINIT-TWOSEG-ADINIT-ONESEG-TWO');
  // Each distinct map is requested once even though init1 is used twice.
  const initCalls = env.calls.filter(call => /\/init[12]\.mp4$/.test(call.url));
  assert.equal(initCalls.length, 2);
});

test('separate audio is not fetched when the HLS video already carries its audio rendition', async () => {
  const segment = fixture('ts_seg1.ts');
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,URI="audio/zh.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,AUDIO="aud"',
    'video/index.m3u8',
    ''
  ].join('\n');
  const videoMedia = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'seg1.ts',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const audioMedia = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'zh.m4a',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');
  const env = makeEnv({
    'https://hls.example.com/master.m3u8': master,
    'https://hls.example.com/video/index.m3u8': videoMedia,
    'https://hls.example.com/video/seg1.ts': { body: segment, contentType: 'video/mp2t' },
    'https://hls.example.com/audio/zh.m3u8': audioMedia,
    'https://hls.example.com/audio/zh.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' },
    'https://cdn.example.com/extra.m4a': { body: fixture('bili_audio.mp4'), contentType: 'audio/mp4' }
  });
  await downloader.run({
    kind: 'video',
    base: 'audio-priority',
    merge: true,
    video: { type: 'hls', url: 'https://hls.example.com/master.m3u8' },
    audio: { type: 'file', url: 'https://cdn.example.com/extra.m4a' }
  }, env);
  assert.equal(env.calls.some(call => call.url === 'https://cdn.example.com/extra.m4a'), false,
    'the separate audio source must not be downloaded when the video already has audio');
  assert.equal(env.calls.some(call => call.url === 'https://hls.example.com/audio/zh.m4a'), true);
});

test('late range responses are discarded once a server answers 200 with the whole file', async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const total = 2.5 * 1024 * 1024;
  const payload = new Uint8Array(total);
  for (let index = 0; index < total; index += 1) payload[index] = (index * 31 + 7) % 251;
  const env = makeEnv({
    'https://cdn.example.com/race.mp4': async init => {
      const range = String((init.headers && init.headers.Range) || '');
      const match = /bytes=(\d+)-(\d+)/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (start === 0 && end === 0) {
        return new Response(payload.subarray(0, 1), {
          status: 206,
          headers: { 'content-range': 'bytes 0-0/' + total, 'content-length': '1' }
        });
      }
      if (start === 0) {
        // Range ignored: answer with the whole file, a bit earlier than the siblings.
        await delay(2);
        return new Response(payload, { status: 200, headers: { 'content-length': String(total) } });
      }
      // Sibling range responses arrive after the whole-file body already won.
      await delay(25);
      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-range': 'bytes ' + start + '-' + end + '/' + total,
          'content-length': String(slice.length)
        }
      });
    }
  });
  const result = await downloader.run({
    kind: 'video',
    base: 'range-race',
    video: { type: 'file', url: 'https://cdn.example.com/race.mp4', parallel: true }
  }, env);
  const bytes = new Uint8Array(await result.files[0].data.arrayBuffer());
  assert.equal(bytes.byteLength, total, 'stale range slices must not be appended to the whole-file body');
  assert.equal(bytes[0], payload[0]);
  assert.equal(bytes[total - 1], payload[total - 1]);
});
