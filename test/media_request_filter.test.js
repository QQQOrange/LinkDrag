'use strict';
/**
 * The per-request webRequest media filter used to run a regex over every URL.
 * The Set/substring pre-filter must accept exactly the same URLs as before.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

function loadFilter() {
  const start = BACKGROUND.indexOf('const MEDIA_URL_HINTS =');
  const end = BACKGROUND.indexOf('const HLS_REQUEST_RE =', start);
  assert.ok(start >= 0 && end > start, 'media filter block must exist');
  const block = BACKGROUND.slice(start, end);
  return new Function(block + '\nreturn looksLikeMediaRequest;')();
}

const OLD_RE = /(douyinvod|video\/tos|aweme\/v1\/play|mime_type=video|mime_type=audio|\.mp4(?:$|\?)|\.m4s(?:$|\?)|\.flv(?:$|\?)|\.mp3(?:$|\?)|\.m4a(?:$|\?)|\.webm(?:$|\?)|\.ts(?:$|\?)|\.aac(?:$|\?)|\.m3u8(?:$|\?)|\.mpd(?:$|\?))/i;

test('the media request pre-filter matches the old regex on all URL shapes', () => {
  const filter = loadFilter();
  const samples = [
    '',
    'https://example.com/',
    'https://example.com/app.js',
    'https://example.com/logo.png',
    'https://example.com/api/data?format=json',
    'https://example.com/video.mp4',
    'https://example.com/video.MP4',
    'https://example.com/video.mp4?token=abc',
    'https://example.com/video.mp4?',
    'https://example.com/video.mp4#frag',
    'https://example.com/video.mp4/extra',
    'https://example.com/a.b.c.WebM?x=1.ts',
    'https://example.com/clip.m4s?range=1',
    'https://example.com/live.flv',
    'https://example.com/song.mp3?x=1',
    'https://example.com/song.m4a',
    'https://example.com/song.aac',
    'https://example.com/stream.ts',
    'https://example.com/stream.TS?seek=1',
    'https://example.com/index.m3u8?sign=1',
    'https://example.com/manifest.mpd',
    'https://example.com/x.mp4.jpg',
    'https://example.com/playlist?format=m3u8',
    'https://v3.douyinvod.com/abc/media',
    'https://api.example.com/video/tos/useast/x',
    'https://www.douyin.com/aweme/v1/play/?video_id=1',
    'https://example.com/file?mime_type=video_mp4',
    'https://example.com/file?mime_type=audio%2Fmpeg',
    'https://example.com/file?mime_type=videox',
    'https://example.com/dir.mp4/file.bin',
    'https://cdn.mp4/',
    'https://cdn.example.com/no-extension'
  ];
  for (const sample of samples) {
    assert.equal(filter(sample), OLD_RE.test(sample), 'filter disagrees on: ' + JSON.stringify(sample));
  }
});

test('the webRequest listener uses the pre-filter instead of a per-request regex', () => {
  assert.match(BACKGROUND, /if \(!looksLikeMediaRequest\(details\.url\)\) return;/);
  assert.doesNotMatch(BACKGROUND, /MEDIA_REQUEST_RE/);
});
