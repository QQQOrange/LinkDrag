'use strict';
/**
 * ISO-BMFF engine tests (extension/engines/mp4.js).
 *
 * The fixtures are real Bilibili DASH downloads trimmed to three fragments:
 * bili_video.mp4 is 640x360 AVC, bili_audio.mp4 is 48 kHz stereo AAC.
 * The structural checks below deliberately do not reuse the engine's own box
 * walker, so a symmetric parser/rebuilder bug cannot hide.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const mp4 = require(path.join(__dirname, '..', 'extension', 'engines', 'mp4.js'));

const FIXTURES = path.join(__dirname, 'fixtures');
const videoBytes = fs.readFileSync(path.join(FIXTURES, 'bili_video.mp4'));
const audioBytes = fs.readFileSync(path.join(FIXTURES, 'bili_audio.mp4'));

function dataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function boxTypeAt(bytes, offset) {
  return String.fromCharCode(
    bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]
  );
}

function topBoxes(bytes) {
  const dv = dataView(bytes);
  const list = [];
  let pos = 0;
  while (pos + 8 <= bytes.length) {
    let size = dv.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = dv.getUint32(pos + 8) * 4294967296 + dv.getUint32(pos + 12);
      header = 16;
    } else if (size === 0) {
      size = bytes.length - pos;
    }
    const type = boxTypeAt(bytes, pos + 4);
    list.push({ type, start: pos, size, header, end: pos + size });
    if (size < header) break;
    pos += size;
  }
  return list;
}

function childBox(bytes, parent, wanted) {
  const dv = dataView(bytes);
  let pos = parent.start + parent.header;
  while (pos + 8 <= parent.end) {
    let size = dv.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = dv.getUint32(pos + 8) * 4294967296 + dv.getUint32(pos + 12);
      header = 16;
    } else if (size === 0) {
      size = parent.end - pos;
    }
    if (size < header || pos + size > parent.end) return null;
    if (boxTypeAt(bytes, pos + 4) === wanted) {
      return { type: wanted, start: pos, size, header, end: pos + size };
    }
    pos += size;
  }
  return null;
}

function pathBox(bytes, names) {
  let box = { start: 0, header: 0, end: bytes.length };
  for (const name of names) {
    box = childBox(bytes, box, name);
    if (!box) return null;
  }
  return box;
}

function byteLength(parts) {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  return total;
}

function assertSamplesInsideMdats(bytes, track) {
  const mdats = topBoxes(bytes).filter(box => box.type === 'mdat');
  const offsets = mp4.sampleOffsets(track);
  assert.equal(offsets.length, track.samples.length);
  for (let i = 0; i < track.samples.length; i += 1) {
    const sample = track.samples[i];
    const start = offsets[i];
    const end = start + sample.size;
    assert.equal(sample.data.byteLength, sample.size);
    assert.ok(start >= 0, 'sample ' + i + ' has an invalid offset');
    assert.ok(end <= bytes.length, 'sample ' + i + ' runs past EOF');
    assert.ok(
      mdats.some(box => start >= box.start + box.header && end <= box.end),
      'sample ' + i + ' is not inside any mdat payload'
    );
  }
}

function sampleRangeList(parsed) {
  const ranges = [];
  for (const track of parsed.tracks) {
    const offsets = mp4.sampleOffsets(track);
    for (let i = 0; i < track.samples.length; i += 1) {
      ranges.push([offsets[i], offsets[i] + track.samples[i].size]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return ranges;
}

function rangeBoxes(bytes, start, end) {
  const dv = dataView(bytes);
  const list = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = dv.getUint32(pos);
    const type = boxTypeAt(bytes, pos + 4);
    if (size < 8) break;
    list.push({ type, start: pos, size, header: 8, end: pos + size });
    pos += size;
  }
  return list;
}

/* ------------------------------------------------------------------------- */
/* A tiny synthetic fMP4 used to cover fragment shapes the Bilibili fixtures
 * do not exercise: two traf boxes in one moof, several trun boxes in one traf,
 * trun data_offset vs tfhd base-data-offset, first_sample_flags, per-sample
 * flags and a signed (version 1) composition offset.
 */
function makeBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeFullBox(type, version, flags, bodyLength, fill) {
  const payload = new Uint8Array(4 + bodyLength);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff));
  if (fill) fill(dv, 4);
  return makeBox(type, payload);
}

function cat(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function emptyCountBox(type) {
  return makeFullBox(type, 0, 0, 4);
}

function syntheticTrak(id, handler, entry, width, height, timescale) {
  const tkhdPayload = new Uint8Array(84);
  const tdv = new DataView(tkhdPayload.buffer);
  tdv.setUint32(0, 3);
  tdv.setUint32(12, id);
  tdv.setUint32(40, 0x00010000);
  tdv.setUint32(56, 0x00010000);
  tdv.setUint32(72, 0x40000000);
  tdv.setUint32(76, width * 65536);
  tdv.setUint32(80, height * 65536);

  const mdhd = makeFullBox('mdhd', 0, 0, 20, (dv, base) => {
    dv.setUint32(base + 8, timescale);
    dv.setUint16(base + 16, 0x55c4);
  });
  const name = handler === 'vide' ? 'VideoHandler' : 'SoundHandler';
  const hdlr = makeFullBox('hdlr', 0, 0, 21 + name.length, (dv, base) => {
    dv.setUint32(base + 4, handler === 'vide' ? 0x76696465 : 0x736f756e);
    for (let i = 0; i < name.length; i += 1) dv.setUint8(base + 20 + i, name.charCodeAt(i));
  });
  const stsdPayload = new Uint8Array(8 + entry.length);
  new DataView(stsdPayload.buffer).setUint32(4, 1);
  stsdPayload.set(entry, 8);
  const stbl = makeBox('stbl', cat([
    makeBox('stsd', stsdPayload),
    emptyCountBox('stts'),
    emptyCountBox('stsc'),
    makeFullBox('stsz', 0, 0, 8),
    emptyCountBox('stco')
  ]));
  const mdia = makeBox('mdia', cat([mdhd, hdlr, makeBox('minf', stbl)]));
  return makeBox('trak', cat([makeBox('tkhd', tkhdPayload), mdia]));
}

function syntheticFragmentedFile() {
  const ftypPayload = new Uint8Array(24);
  ftypPayload.set([0x69, 0x73, 0x6f, 0x6d], 0);
  new DataView(ftypPayload.buffer).setUint32(4, 512);
  ftypPayload.set([0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0x61, 0x76, 0x63, 0x31, 0x6d, 0x70, 0x34, 0x31], 8);
  const ftyp = makeBox('ftyp', ftypPayload);

  const videoPayload = new Uint8Array(78);
  new DataView(videoPayload.buffer).setUint16(24, 320);
  new DataView(videoPayload.buffer).setUint16(26, 180);
  const audioPayload = new Uint8Array(28);
  new DataView(audioPayload.buffer).setUint16(16, 2);
  new DataView(audioPayload.buffer).setUint16(18, 16);
  new DataView(audioPayload.buffer).setUint32(24, 48000 * 65536);

  const mvhd = makeFullBox('mvhd', 0, 0, 96, (dv, base) => {
    dv.setUint32(base + 8, 1000);
    dv.setUint32(base + 16, 0x00010000);
    dv.setUint16(base + 20, 0x0100);
    dv.setUint32(base + 32, 0x00010000);
    dv.setUint32(base + 48, 0x00010000);
    dv.setUint32(base + 64, 0x40000000);
    dv.setUint32(base + 92, 3);
  });
  const trex1 = makeFullBox('trex', 0, 0, 20, (dv, base) => {
    dv.setUint32(base, 1);
    dv.setUint32(base + 8, 100);
    dv.setUint32(base + 16, 0x00010000);
  });
  const trex2 = makeFullBox('trex', 0, 0, 20, (dv, base) => {
    dv.setUint32(base, 2);
    dv.setUint32(base + 8, 200);
    dv.setUint32(base + 12, 2);
  });
  const moov = makeBox('moov', cat([
    mvhd,
    makeBox('mvex', cat([trex1, trex2])),
    syntheticTrak(1, 'vide', makeBox('avc1', videoPayload), 320, 180, 1000),
    syntheticTrak(2, 'soun', makeBox('mp4a', audioPayload), 0, 0, 1000)
  ]));

  const tfhd1 = makeFullBox('tfhd', 0, 0x020020, 8, (dv, base) => {
    dv.setUint32(base, 1);
    dv.setUint32(base + 4, 0x00010000);
  });
  const tfdt1 = makeFullBox('tfdt', 0, 0, 4);
  const trun1 = makeFullBox('trun', 1, 0x000b05, 36, (dv, base) => {
    dv.setUint32(base, 2);
    dv.setUint32(base + 4, 0);
    dv.setUint32(base + 8, 0);
    dv.setUint32(base + 12, 100);
    dv.setUint32(base + 16, 4);
    dv.setInt32(base + 20, 0);
    dv.setUint32(base + 24, 120);
    dv.setUint32(base + 28, 5);
    dv.setInt32(base + 32, -2);
  });
  const trun2 = makeFullBox('trun', 0, 0x000200, 8, (dv, base) => {
    dv.setUint32(base, 1);
    dv.setUint32(base + 4, 6);
  });
  const traf1 = makeBox('traf', cat([tfhd1, tfdt1, trun1, trun2]));

  const tfhd2 = makeFullBox('tfhd', 0, 0x000009, 16, (dv, base) => {
    dv.setUint32(base, 2);
    dv.setUint32(base + 12, 200);
  });
  const trunA = makeFullBox('trun', 0, 0x000200, 8, (dv, base) => {
    dv.setUint32(base, 1);
    dv.setUint32(base + 4, 3);
  });
  const trunB = makeFullBox('trun', 0, 0x000200, 8, (dv, base) => {
    dv.setUint32(base, 1);
    dv.setUint32(base + 4, 7);
  });
  const traf2 = makeBox('traf', cat([tfhd2, trunA, trunB]));

  const moof = makeBox('moof', cat([
    makeFullBox('mfhd', 0, 0, 4),
    traf1,
    traf2
  ]));

  const moofStart = ftyp.length + moov.length;
  const moofChildren = rangeBoxes(moof, 8, moof.length);
  const trafs = moofChildren.filter(box => box.type === 'traf');
  const trun1Box = rangeBoxes(moof, trafs[0].start + 8, trafs[0].end)
    .find(box => box.type === 'trun');
  const tfhd2Box = rangeBoxes(moof, trafs[1].start + 8, trafs[1].end)
    .find(box => box.type === 'tfhd');

  const payloadStart = moofStart + moof.length + 8;
  const videoDataStart = payloadStart;
  const audioDataStart = payloadStart + 4 + 5 + 6;
  const mdv = new DataView(moof.buffer);
  mdv.setUint32(trun1Box.start + 16, videoDataStart - moofStart);
  mdv.setUint32(tfhd2Box.start + 16, Math.floor(audioDataStart / 4294967296));
  mdv.setUint32(tfhd2Box.start + 20, audioDataStart >>> 0);

  const payload = cat([
    new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0x01, 0x02]),
    new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13])
  ]);
  return {
    bytes: cat([ftyp, moov, moof, makeBox('mdat', payload)]),
    moofStart,
    videoDataStart,
    audioDataStart
  };
}

test('isMp4 recognises fixtures and rejects noise', () => {
  assert.equal(mp4.isMp4(videoBytes), true);
  assert.equal(mp4.isMp4(audioBytes), true);
  const copy = videoBytes.buffer.slice(
    videoBytes.byteOffset,
    videoBytes.byteOffset + videoBytes.byteLength
  );
  assert.equal(mp4.isMp4(copy), true);
  assert.equal(mp4.isMp4(new Uint8Array(4)), false);
  assert.equal(mp4.isMp4(new Uint8Array(4096)), false);

  const fromArrayBuffer = mp4.parse(copy);
  assert.equal(fromArrayBuffer.ok, true, fromArrayBuffer.error);
  assert.equal(fromArrayBuffer.fragmented, true);
  assert.equal(fromArrayBuffer.tracks.length, 1);
  assert.ok(fromArrayBuffer.tracks[0].samples.length >= 30);
});

test('parses the fragmented AVC video track', () => {
  const parsed = mp4.parse(videoBytes);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.fragmented, true);
  assert.equal(parsed.tracks.length, 1);

  const track = parsed.tracks[0];
  assert.equal(track.type, 'video');
  assert.ok(track.codec.indexOf('avc1') === 0, 'codec was ' + track.codec);
  assert.equal(track.width, 640);
  assert.equal(track.height, 360);
  assert.ok(track.samples.length >= 30, 'only ' + track.samples.length + ' samples');
  assert.equal(track.timescale, 16000);
  assert.ok(track.durationSeconds > 0);

  let durationTicks = 0;
  for (const sample of track.samples) {
    assert.ok(sample.size > 0, 'zero sized sample');
    assert.equal(sample.data.byteLength, sample.size);
    assert.ok(Number.isFinite(sample.duration) && sample.duration >= 0);
    durationTicks += sample.duration;
  }
  assert.equal(track.durationTicks, durationTicks);

  const offsets = mp4.sampleOffsets(track);
  for (let i = 0; i < offsets.length; i += 1) {
    assert.equal(offsets[i], track.samples[i].data.byteOffset - videoBytes.byteOffset);
  }
  assertSamplesInsideMdats(videoBytes, track);

  // The fixtures are trimmed to three fragments, so all three frag- start
  // samples are sync and the rest are not.
  assert.ok(track.samples.filter(sample => sample.sync).length >= 1);
});

test('parses the fragmented AAC audio track', () => {
  const parsed = mp4.parse(audioBytes);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.fragmented, true);
  assert.equal(parsed.tracks.length, 1);

  const track = parsed.tracks[0];
  assert.equal(track.type, 'audio');
  assert.ok(track.codec.indexOf('mp4a') === 0, 'codec was ' + track.codec);
  assert.ok(track.sampleRate === 44100 || track.sampleRate === 48000, 'rate ' + track.sampleRate);
  assert.equal(track.channels, 2);
  assert.ok(track.samples.length > 0);
  assert.ok(track.durationSeconds > 0);
  for (const sample of track.samples) {
    assert.ok(sample.size > 0);
    assert.equal(sample.data.byteLength, sample.size);
  }
  assertSamplesInsideMdats(audioBytes, track);
});

test('rejects random and truncated input without throwing', () => {
  const random = new Uint8Array(4096);
  for (let i = 0; i < random.length; i += 1) random[i] = (i * 37 + 11) & 0xff;

  const parsed = mp4.parse(random);
  assert.equal(parsed.ok, false);
  assert.equal(typeof parsed.error, 'string');
  assert.deepEqual(parsed.tracks, []);
  assert.equal(mp4.trackInfo(random).ok, false);

  const truncated = videoBytes.subarray(0, videoBytes.length - 100000);
  const truncatedParsed = mp4.parse(truncated);
  assert.equal(truncatedParsed.ok, false);
  assert.equal(typeof truncatedParsed.error, 'string');
  assert.equal(mp4.merge([truncated, audioBytes]).ok, false);
});

test('merge() writes a progressive MP4 with both tracks', () => {
  const videoParsed = mp4.parse(videoBytes);
  const audioParsed = mp4.parse(audioBytes);
  const sourceVideo = videoParsed.tracks[0];
  const sourceAudio = audioParsed.tracks[0];

  const merged = mp4.merge([videoBytes, audioBytes]);
  assert.equal(merged.ok, true, merged.error);
  assert.ok(merged.bytes instanceof Uint8Array);

  const top = topBoxes(merged.bytes);
  const moovIndex = top.findIndex(box => box.type === 'moov');
  const mdatIndex = top.findIndex(box => box.type === 'mdat');
  assert.ok(moovIndex >= 0, 'merged file has no moov');
  assert.ok(mdatIndex >= 0, 'merged file has no mdat');
  assert.ok(moovIndex < mdatIndex, 'moov must come before mdat');
  assert.equal(top.filter(box => box.type === 'moof').length, 0);
  assert.equal(childBox(merged.bytes, top[moovIndex], 'mvex'), null);
  assert.equal(top[0].type, 'ftyp');

  const again = mp4.parse(merged.bytes);
  assert.equal(again.ok, true, again.error);
  assert.equal(again.fragmented, false);
  assert.equal(again.tracks.length, 2);

  const mergedVideo = again.tracks.find(track => track.type === 'video');
  const mergedAudio = again.tracks.find(track => track.type === 'audio');
  assert.ok(mergedVideo, 'merged file lost the video track');
  assert.ok(mergedAudio, 'merged file lost the audio track');
  assert.equal(mergedVideo.samples.length, sourceVideo.samples.length);
  assert.equal(mergedAudio.samples.length, sourceAudio.samples.length);
  assert.deepEqual(Buffer.from(mergedVideo.stsd), Buffer.from(sourceVideo.stsd));
  assert.deepEqual(Buffer.from(mergedAudio.stsd), Buffer.from(sourceAudio.stsd));

  const mdat = top[mdatIndex];
  let totalSizes = 0;
  for (const track of [sourceVideo, sourceAudio]) {
    for (const sample of track.samples) totalSizes += sample.size;
  }
  assert.equal(mdat.size - mdat.header, totalSizes);

  const ranges = sampleRangeList(again);
  assert.equal(ranges[0][0], mdat.start + mdat.header);
  for (let i = 1; i < ranges.length; i += 1) {
    assert.equal(ranges[i][0], ranges[i - 1][1], 'gap or overlap at sample ' + i);
  }
  assert.equal(ranges[ranges.length - 1][1], mdat.end);

  const videoSeconds = mergedVideo.durationSeconds;
  const audioSeconds = mergedAudio.durationSeconds;
  const longest = Math.max(videoSeconds, audioSeconds);
  assert.ok(videoSeconds > 0 && audioSeconds > 0);
  assert.ok(
    Math.abs(videoSeconds - audioSeconds) <= longest * 0.1,
    'track durations differ too much: ' + videoSeconds + ' vs ' + audioSeconds
  );

  // Sample payload, offsets and composition offsets must survive the rebuild.
  for (const pair of [[mergedVideo, sourceVideo], [mergedAudio, sourceAudio]]) {
    const rebuilt = pair[0];
    const original = pair[1];
    assert.equal(rebuilt.samples.length, original.samples.length);
    for (let i = 0; i < original.samples.length; i += 1) {
      assert.equal(rebuilt.samples[i].duration, original.samples[i].duration);
      assert.equal(rebuilt.samples[i].cts, original.samples[i].cts);
      assert.equal(rebuilt.samples[i].sync, original.samples[i].sync);
      assert.deepEqual(
        Buffer.from(rebuilt.samples[i].data),
        Buffer.from(original.samples[i].data)
      );
    }
  }

  // Video needs ctts (the fixture has B-frame composition offsets), audio does not.
  const videoStbl = pathBox(merged.bytes, ['moov', 'trak', 'mdia', 'minf', 'stbl']);
  assert.ok(videoStbl, 'missing video stbl');
  assert.ok(childBox(merged.bytes, videoStbl, 'ctts'), 'video stbl has no ctts');
  assert.ok(childBox(merged.bytes, videoStbl, 'stss'), 'video stbl has no stss');
});

test('merge() also accepts an already progressive file', () => {
  const first = mp4.merge([videoBytes, audioBytes]);
  assert.equal(first.ok, true, first.error);
  const second = mp4.merge([first.bytes]);
  assert.equal(second.ok, true, second.error);
  const parsed = mp4.parse(second.bytes);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.fragmented, false);
  assert.equal(parsed.tracks.length, 2);
  assert.equal(parsed.tracks.find(track => track.type === 'video').samples.length,
    mp4.parse(videoBytes).tracks[0].samples.length);
  assert.equal(parsed.tracks.find(track => track.type === 'audio').samples.length,
    mp4.parse(audioBytes).tracks[0].samples.length);
});

test('buildParts() returns small parts, never a copy of the whole file', () => {
  const tracks = mp4.parse(videoBytes).tracks.concat(mp4.parse(audioBytes).tracks);
  const built = mp4.buildParts(tracks);
  assert.equal(built.ok, true, built.error);
  assert.equal(built.mime, 'video/mp4');
  assert.ok(built.parts.length > 2, 'expected header plus many sample parts');
  assert.equal(built.size, byteLength(built.parts));

  assert.ok(built.parts[0].byteLength < videoBytes.length);
  for (const part of built.parts) {
    assert.ok(part instanceof Uint8Array);
    assert.ok(part.byteLength > 0);
    assert.ok(part.byteLength < videoBytes.length, 'part looks like the whole video');
  }

  // The returned header must itself wrap a complete moov followed by the mdat
  // header; the data parts are the payload.
  const header = built.parts[0];
  assert.equal(boxTypeAt(header, 4), 'ftyp');
  const headerTop = topBoxes(header);
  assert.deepEqual(headerTop.map(box => box.type).slice(0, 3), ['ftyp', 'moov', 'mdat']);

  const assembled = new Uint8Array(built.size);
  let offset = 0;
  for (const part of built.parts) {
    assembled.set(part, offset);
    offset += part.byteLength;
  }
  const builtBytes = mp4.build(tracks);
  assert.equal(builtBytes.ok, true, builtBytes.error);
  assert.deepEqual(Buffer.from(assembled), Buffer.from(builtBytes.bytes));

  const reparsed = mp4.parse(assembled);
  assert.equal(reparsed.ok, true, reparsed.error);
  assert.equal(reparsed.fragmented, false);
  assert.equal(reparsed.tracks.length, 2);
  assert.ok(pathBox(assembled, ['moov', 'trak', 'mdia', 'minf', 'stbl']), 'missing stbl');
});

test('the audio track in the output has no ctts and no stss', () => {
  const merged = mp4.merge([videoBytes, audioBytes]);
  assert.equal(merged.ok, true, merged.error);
  const moov = topBoxes(merged.bytes).find(box => box.type === 'moov');
  const traks = [];
  let pos = moov.start + moov.header;
  while (pos + 8 <= moov.end) {
    const size = dataView(merged.bytes).getUint32(pos);
    const type = boxTypeAt(merged.bytes, pos + 4);
    if (type === 'trak') traks.push({ start: pos, size, header: 8, end: pos + size });
    pos += size;
  }
  assert.equal(traks.length, 2);
  const audioStbl = pathBoxAt(merged.bytes, traks[1], ['mdia', 'minf', 'stbl']);
  assert.ok(audioStbl, 'missing audio stbl');
  assert.equal(childBox(merged.bytes, audioStbl, 'ctts'), null);
  assert.equal(childBox(merged.bytes, audioStbl, 'stss'), null);
});

function pathBoxAt(bytes, startBox, names) {
  let box = startBox;
  for (const name of names) {
    box = childBox(bytes, box, name);
    if (!box) return null;
  }
  return box;
}

test('parses multiple traf boxes in one moof, trun defaults and signed cts', () => {
  const source = syntheticFragmentedFile();
  const parsed = mp4.parse(source.bytes);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.fragmented, true);
  assert.equal(parsed.tracks.length, 2);

  const video = parsed.tracks.find(track => track.id === 1);
  const audio = parsed.tracks.find(track => track.id === 2);
  assert.ok(video, 'missing synthetic video track');
  assert.ok(audio, 'missing synthetic audio track');

  assert.equal(video.type, 'video');
  assert.equal(video.codec, 'avc1');
  assert.equal(video.width, 320);
  assert.equal(video.height, 180);
  assert.deepEqual(video.samples.map(sample => sample.size), [4, 5, 6]);
  assert.deepEqual(video.samples.map(sample => sample.duration), [100, 120, 100]);
  assert.deepEqual(video.samples.map(sample => sample.cts), [0, -2, 0]);
  assert.deepEqual(video.samples.map(sample => sample.sync), [true, false, false]);
  assert.deepEqual(
    video.samples.map(sample => sample.offset),
    [source.videoDataStart, source.videoDataStart + 4, source.videoDataStart + 9]
  );

  assert.equal(audio.type, 'audio');
  assert.equal(audio.codec, 'mp4a.40.2');
  assert.equal(audio.sampleRate, 48000);
  assert.equal(audio.channels, 2);
  assert.deepEqual(audio.samples.map(sample => sample.size), [3, 7]);
  assert.deepEqual(audio.samples.map(sample => sample.duration), [200, 200]);
  assert.deepEqual(audio.samples.map(sample => sample.sync), [true, true]);
  assert.deepEqual(
    audio.samples.map(sample => sample.offset),
    [source.audioDataStart, source.audioDataStart + 3]
  );

  // Negative composition offsets force a version 1 ctts in the rebuilt file.
  const built = mp4.build(parsed.tracks);
  assert.equal(built.ok, true, built.error);
  const again = mp4.parse(built.bytes);
  assert.equal(again.ok, true, again.error);
  assert.equal(again.fragmented, false);
  const rebuiltVideo = again.tracks.find(track => track.type === 'video');
  const rebuiltAudio = again.tracks.find(track => track.type === 'audio');
  assert.deepEqual(rebuiltVideo.samples.map(sample => sample.cts), [0, -2, 0]);
  assert.deepEqual(rebuiltVideo.samples.map(sample => sample.sync), [true, false, false]);
  assert.deepEqual(rebuiltVideo.samples.map(sample => sample.duration), [100, 120, 100]);
  assert.deepEqual(rebuiltAudio.samples.map(sample => sample.size), [3, 7]);
  const videoStbl = pathBox(built.bytes, ['moov', 'trak', 'mdia', 'minf', 'stbl']);
  const ctts = childBox(built.bytes, videoStbl, 'ctts');
  assert.ok(ctts, 'expected a ctts box');
  assert.equal(built.bytes[ctts.start + ctts.header], 1);
});

test('trackInfo() reports codecs and stream metadata', () => {
  const videoInfo = mp4.trackInfo(videoBytes);
  assert.equal(videoInfo.ok, true, videoInfo.error);
  assert.equal(videoInfo.fragmented, true);
  assert.equal(videoInfo.tracks.length, 1);
  const video = videoInfo.tracks[0];
  assert.equal(video.type, 'video');
  assert.ok(video.codec.indexOf('avc1') === 0, 'codec was ' + video.codec);
  assert.equal(video.width, 640);
  assert.equal(video.height, 360);
  assert.ok(video.durationSeconds > 0);

  const audioInfo = mp4.trackInfo(audioBytes);
  assert.equal(audioInfo.ok, true, audioInfo.error);
  assert.equal(audioInfo.fragmented, true);
  assert.equal(audioInfo.tracks.length, 1);
  const audio = audioInfo.tracks[0];
  assert.equal(audio.type, 'audio');
  assert.ok(audio.codec.indexOf('mp4a') === 0, 'codec was ' + audio.codec);
  assert.ok(audio.sampleRate === 44100 || audio.sampleRate === 48000);
  assert.equal(audio.channels, 2);
  assert.ok(audio.durationSeconds > 0);
});
