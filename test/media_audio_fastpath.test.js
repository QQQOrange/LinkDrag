'use strict';
/**
 * Douyin/MediaSource summaries used to record the player at 4x.  The fast path
 * asks the site hook for a direct MP4 (smallest rendition) and transcribes its
 * audio in the offscreen decoder, with the page's Referer and a size preflight.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');

test('the summary asks the site descriptor before recording the player', () => {
  assert.match(content, /async function requestDescriptorTranscript\(item, expectedDuration(?:, maxAttempts(?:, options)?)?\)/);
  assert.match(content, /sources\.sort\(\(a, b\) => a\.priority - b\.priority \|\| a\.height - b\.height\)/);
  assert.match(content, /const direct = await requestDescriptorTranscript\(item, expectedDuration(?:, \d+(?:, \{[\s\S]*?\})?)?\);/);
  const directPos = content.indexOf('const direct = await requestDescriptorTranscript');
  const capturePos = content.indexOf('const captureSpeed = Math.max(2, Math.min(8, Number(settings.captureRate) || 4));', directPos);
  assert.ok(capturePos > directPos, 'direct download path must run before the 4x capture');
});

test('the transcript request carries the media referer and a size cap', () => {
  assert.match(content, /referer: candidate\.referer \|\| location\.href,/);
  assert.match(content, /maxBytes: 110 \* 1024 \* 1024,/);
});

test('offscreen derives Referer/Origin for signed CDN hosts', () => {
  assert.match(offscreen, /let mediaOrigin = '';/);
  assert.match(offscreen, /headers\.Referer = mediaOrigin;/);
  assert.match(offscreen, /headers\.Origin = mediaOrigin\.replace/);
  assert.match(offscreen, /douyin\|iesdouyin\|tiktok\|kuaishou\|ixigua/);
});

test('an oversized media file is rejected before downloading it', () => {
  assert.match(offscreen, /Range: 'bytes=0-0'/);
  assert.match(offscreen, /reason: 'too-large'/);
});
