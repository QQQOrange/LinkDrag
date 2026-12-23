'use strict';
/**
 * Remux policy: a progressive MP4 that came straight from a CDN is already a
 * finished file and must be saved byte-for-byte.  The old code rebuilt any
 * multi-track MP4 through `mp4.build()`, which drops the edit list, udta
 * metadata and repacks the chunk table; Chrome still played the result but
 * stricter desktop players rejected X/Twitter downloads.  Fragmented (DASH /
 * HLS) input must still be rewritten into a progressive MP4.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scriptOf, functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const DOWNLOADER = fs.readFileSync(path.join(ROOT, 'extension', 'engines', 'downloader.js'), 'utf8');
const mp4 = require(path.join(ROOT, 'extension', 'engines', 'mp4.js'));

const FIXTURES = path.join(__dirname, 'fixtures');
const video = new Uint8Array(fs.readFileSync(path.join(FIXTURES, 'bili_video.mp4')));
const audio = new Uint8Array(fs.readFileSync(path.join(FIXTURES, 'bili_audio.mp4')));

// eslint-disable-next-line no-new-func
const remux = new Function('bytesOf', 'Mp4',
  scriptOf(DOWNLOADER, ['bytesOf', 'remux']) + '\nreturn remux;')(
  value => {
    if (!value) return new Uint8Array(0);
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(0);
  },
  () => mp4
);

test('a progressive multi-track MP4 is kept byte-for-byte', async () => {
  const merged = mp4.merge([Buffer.from(video), Buffer.from(audio)]);
  assert.equal(merged.ok, true);
  const parsed = mp4.parse(merged.bytes);
  assert.equal(parsed.fragmented, false);
  assert.equal(parsed.tracks.length, 2);

  const out = await remux({}, new Uint8Array(merged.bytes), null, 'mp4');
  assert.ok(out && out.bytes, 'remux must return the file');
  assert.equal(out.ext, 'mp4');
  assert.equal(Buffer.compare(Buffer.from(out.bytes), Buffer.from(merged.bytes)), 0,
    'a progressive file must not be rebuilt');
});

test('a fragmented input is still rewritten into a progressive MP4', async () => {
  const parsed = mp4.parse(video);
  assert.equal(parsed.fragmented, true);
  const out = await remux({}, video, null, 'mp4');
  assert.ok(out && out.bytes);
  const rewritten = mp4.parse(out.bytes);
  assert.equal(rewritten.ok, true);
  assert.equal(rewritten.fragmented, false);
  assert.equal(rewritten.tracks.length, 1);
  assert.equal(rewritten.tracks[0].samples.length, parsed.tracks[0].samples.length);
});

test('merging two sources still produces one muxed file', async () => {
  const out = await remux({}, video, audio, 'mp4');
  assert.ok(out && out.bytes);
  assert.match(out.note, /合流/);
  const merged = mp4.parse(out.bytes);
  assert.equal(merged.tracks.length, 2);
  assert.equal(merged.tracks.map(track => track.type).sort().join(','), 'audio,video');
});

test('the decision is based on `parsed.fragmented`, not the track count', () => {
  const body = functionSlice(DOWNLOADER, 'remux');
  assert.match(body, /if \(parsed\.fragmented\) \{/);
  assert.doesNotMatch(body, /parsed\.fragmented \|\| parsed\.tracks\.length > 1/);
});
