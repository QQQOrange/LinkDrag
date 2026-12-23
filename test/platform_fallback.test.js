'use strict';
/**
 * Platform fallbacks inspired by the extractor strategy used by Videdown:
 * public X syndication metadata for tweet videos, and YouTube's Android
 * player response when the web player only exposes ciphered URLs.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const hook = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

test('X/Twitter falls back to public syndication video variants', () => {
  assert.match(hook, /async function readTwitter\(request\)/);
  assert.match(hook, /cdn\.syndication\.twimg\.com\/tweet-result/);
  assert.match(hook, /video_info/);
  assert.match(hook, /request\.candidates/);
});

test('YouTube falls back to the Android player and manifests', () => {
  assert.match(hook, /async function youtubeAndroidFormats\(videoId\)/);
  assert.match(hook, /youtubei\/v1\/player/);
  assert.match(hook, /clientName: 'ANDROID'/);
  assert.match(hook, /hlsManifestUrl/);
  assert.match(hook, /dashManifestUrl/);
  assert.match(hook, /yt-android-audio-/);
});

test('sniffed media is used when the site hook returns no options', () => {
  assert.match(source, /const hasOptions = !!\(descriptor && descriptor\.ok/);
  assert.match(source, /const fallback = buildFallbackDescriptor\(\)/);
  assert.match(source, /if \(fallback\) finalDescriptor = fallback/);
});

test('long videos transcribe the small audio track before giving up', () => {
  assert.match(source, /option\.kind === 'audio' && option\.audio && option\.audio\.url/);
  assert.match(source, /sources\.sort\(\(a, b\) => a\.priority - b\.priority/);
  assert.match(source, /const directAudio = await requestDescriptorTranscript\(item, expectedDuration, 1\)/);
  assert.match(source, /远程转写未成功：/);
});

test('Infinity media durations are normalized before long-video checks', () => {
  assert.match(source, /function finiteDuration\(value\)/);
  assert.match(source, /Number\.isFinite\(number\) && number > 0 \? number : 0/);
  assert.match(source, /const expectedDuration = finiteDuration\(candidate\.duration\)/);
  assert.match(source, /finiteDuration\(value\.candidate\.duration\)/);
});

test('streaming summaries build the TOC before the answer is finished', () => {
  assert.match(source, /function refreshStreamingSummaryToc\(item, out\)/);
  assert.match(source, /refreshStreamingSummaryToc\(item, out\)/);
  assert.match(source, /item\._streamTocCount/);
  assert.match(source, /refreshSummaryToc\(item\)/);
});

test('streaming TOC avoids rebuilding while the reader is scrolling', () => {
  assert.match(source, /_lastSummaryScrollAt/);
  assert.match(source, /Date\.now\(\) - \(item\._lastSummaryScrollAt \|\| 0\) < 300/);
});
