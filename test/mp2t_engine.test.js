'use strict';

/**
 * Unit tests for extension/engines/mp2t.js.
 *
 * Run from the repository root with:
 *   node --test test/mp2t_engine.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ENGINE_PATH = path.join(__dirname, '..', 'extension', 'engines', 'mp2t.js');
const FIXTURE_DIR = path.join(__dirname, 'fixtures');
const mp2t = require(ENGINE_PATH);

const seg1 = new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, 'ts_seg1.ts')));
const seg2 = new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, 'ts_seg2.ts')));

function readU32(bytes, offset) {
  return (((bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]) >>> 0);
}

function boxType(bytes, offset) {
  return String.fromCharCode(
    bytes[offset + 4],
    bytes[offset + 5],
    bytes[offset + 6],
    bytes[offset + 7]
  );
}

function trackOf(result, type) {
  assert.ok(result && Array.isArray(result.tracks), 'result.tracks must be an array');
  return result.tracks.find((track) => track && track.type === type);
}

function decodeTimeAt(samples, limit) {
  let ticks = 0;
  for (let i = 0; i < limit; i += 1) ticks += samples[i].duration;
  return ticks;
}

test('probe() recognizes MPEG-TS sync bytes and rejects non-TS data', () => {
  assert.equal(mp2t.probe(seg1), true);
  assert.equal(mp2t.probe(seg2), true);

  assert.equal(mp2t.probe(new Uint8Array(400)), false);

  const jpegLike = new Uint8Array(400);
  jpegLike.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  assert.equal(mp2t.probe(jpegLike), false);
});

test('demux() extracts an AVC video track and an AAC audio track from one segment', () => {
  const result = mp2t.demux(seg1);
  assert.equal(result.ok, true, result.reason || result.error || 'demux failed');
  assert.ok(result.durationSeconds > 0);

  const video = trackOf(result, 'video');
  assert.ok(video, 'missing video track');
  assert.match(video.codec, /^avc1\./);
  assert.equal(video.timescale, 90000);
  assert.ok(video.width > 0, 'video width must be parsed from the SPS');
  assert.ok(video.height > 0, 'video height must be parsed from the SPS');
  assert.ok(video.samples.length > 0, 'video track has no samples');
  assert.ok(video.samples[0].duration > 0);
  assert.equal(video.samples[0].cts, 0);
  for (let i = 0; i < video.samples.length; i += 1) {
    assert.ok(video.samples[i].cts >= 0, 'video composition offset must not be negative');
  }

  const audio = trackOf(result, 'audio');
  assert.ok(audio, 'missing audio track');
  assert.match(audio.codec, /^mp4a\.40\./);
  assert.ok([22050, 44100, 48000].includes(audio.sampleRate), 'unexpected AAC sample rate');
  assert.equal(audio.timescale, audio.sampleRate);
  assert.ok(audio.channels >= 1);
  assert.ok(audio.samples.length > 0, 'audio track has no samples');
  assert.equal(audio.samples[0].duration, 1024);
  assert.equal(audio.samples[0].cts, 0);
  assert.equal(audio.samples[0].sync, true);
});

test('demux([seg1, seg2]) joins segments onto one continuous timeline', () => {
  const single = mp2t.demux(seg1);
  const joined = mp2t.demux([seg1, seg2]);
  assert.equal(single.ok, true);
  assert.equal(joined.ok, true);

  const singleVideo = trackOf(single, 'video');
  const joinedVideo = trackOf(joined, 'video');
  assert.ok(singleVideo && joinedVideo);

  assert.ok(joinedVideo.samples.length > singleVideo.samples.length,
    'joined playlist must contain more video samples');
  assert.ok(joined.durationSeconds > single.durationSeconds,
    'joined playlist must be longer than a single segment');

  const boundary = singleVideo.samples.length;
  assert.ok(joinedVideo.samples.length > boundary);

  const previous = decodeTimeAt(joinedVideo.samples, boundary - 1);
  const boundaryTime = decodeTimeAt(joinedVideo.samples, boundary);
  const singleEnd = decodeTimeAt(singleVideo.samples, singleVideo.samples.length);

  assert.ok(boundaryTime > previous, 'decode time must advance at the segment boundary');
  assert.ok(boundaryTime >= singleEnd - 1,
    'segment 2 must not jump backwards in decode time');

  const joinedAudio = trackOf(joined, 'audio');
  const singleAudio = trackOf(single, 'audio');
  assert.ok(joinedAudio.samples.length > singleAudio.samples.length,
    'joined playlist must contain more audio samples');
});

test('every video sample is AVCC: each NAL length fits inside the sample', () => {
  const results = [mp2t.demux(seg1), mp2t.demux([seg1, seg2])];
  for (let r = 0; r < results.length; r += 1) {
    assert.equal(results[r].ok, true);
    const video = trackOf(results[r], 'video');
    assert.ok(video);
    for (let i = 0; i < video.samples.length; i += 1) {
      const data = video.samples[i].data;
      assert.ok(data.length >= 5, 'sample is too small to hold a length and a NAL');

      const firstLength = readU32(data, 0);
      assert.ok(firstLength > 0, 'first NAL length must be positive');
      assert.ok(firstLength + 4 <= data.length, 'first NAL length must fit inside the sample');

      let offset = 0;
      while (offset < data.length) {
        assert.ok(offset + 4 <= data.length, 'truncated NAL length field');
        const length = readU32(data, offset);
        assert.ok(length > 0, 'NAL length must be positive');
        assert.ok(offset + 4 + length <= data.length, 'NAL length exceeds sample size');
        offset += 4 + length;
      }
      assert.equal(offset, data.length, 'sample contains trailing bytes after the NALs');
    }
  }
});

test('stsd payloads are complete boxes with avc1/mp4a sample entries', () => {
  const result = mp2t.demux(seg1);
  assert.equal(result.ok, true);
  const video = trackOf(result, 'video');
  const audio = trackOf(result, 'audio');
  assert.ok(video && audio);

  const entries = [[video, 'avc1'], [audio, 'mp4a']];
  for (let i = 0; i < entries.length; i += 1) {
    const track = entries[i][0];
    const expectedEntry = entries[i][1];
    const stsd = track.stsd;
    assert.ok(stsd instanceof Uint8Array, 'stsd must be a Uint8Array');
    assert.ok(stsd.length >= 24, 'stsd is too small');

    const boxSize = readU32(stsd, 0);
    assert.equal(boxSize, stsd.length, 'stsd box size must match its byte length');
    assert.equal(boxType(stsd, 0), 'stsd');

    assert.equal(readU32(stsd, 8), 0, 'stsd version/flags must be zero');
    assert.equal(readU32(stsd, 12), 1, 'stsd must declare one sample entry');

    const entryOffset = 16;
    const entrySize = readU32(stsd, entryOffset);
    assert.equal(entrySize, stsd.length - entryOffset);
    assert.equal(boxType(stsd, entryOffset), expectedEntry);
  }
});

test('garbage input fails with ok:false instead of throwing', () => {
  const inputs = [
    new Uint8Array(400),
    new Uint8Array(188),
    new Uint8Array([0x47, 0x00, 0x00, 0x00, 0x00]),
    'not a transport stream',
    null,
    []
  ];

  for (let i = 0; i < inputs.length; i += 1) {
    let result = null;
    assert.doesNotThrow(() => {
      result = mp2t.demux(inputs[i]);
    }, 'demux must not throw for garbage input');
    assert.ok(result, 'demux must return a result object');
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.tracks));
    assert.equal(result.tracks.length, 0);
    assert.equal(typeof result.reason, 'string');
  }
});
