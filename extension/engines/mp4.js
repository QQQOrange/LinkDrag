/**
 * ISO-BMFF (MP4) parsing and remuxing for the video download engine.
 *
 * Dependency-free and browser/Node neutral (only Uint8Array, DataView and
 * String.fromCharCode).  The module understands the two shapes sites actually
 * serve:
 *
 *   1. fragmented MP4 (fMP4 / DASH):  moov with mvex/trex plus moof/traf/
 *      tfhd/tfdt/trun fragments and their mdat payloads;
 *   2. progressive MP4:  moov with a classic stbl (stsd/stts/ctts/stsc/stsz/
 *      stco/co64/stss).
 *
 * It also rebuilds any number of parsed tracks into one playable progressive
 * MP4, which is what makes Bilibili/YouTube style separate video and audio
 * downloads useful to the user.
 *
 * Design notes:
 *   - parse() never throws; failures come back as { ok:false, error }.
 *   - sample.data is a zero-copy Uint8Array view into the input buffer.
 *   - buildParts() returns [header, ...sample views]; it never copies the
 *     media payload into one giant buffer.  build() concatenates for tests and
 *     small files.
 */
(function (root) {
  'use strict';

  const EMPTY = new Uint8Array(0);

  const FTYP_SIZE = 32;
  const MVHD_SIZE = 108;
  const TKHD_SIZE = 92;
  const MDHD_SIZE = 32;
  const HDLR_SIZE = 45;
  const VMHD_SIZE = 20;
  const SMHD_SIZE = 16;
  const DINF_SIZE = 36;
  const U32_MAX = 4294967295;

  const DEFAULT_CHUNK_SECONDS = 1.5;
  const MAX_CHUNK_SAMPLES = 8192;
  const MOVIE_TIMESCALE = 1000;

  const TOP_LEVEL_TYPES = {
    ftyp: 1, styp: 1, moov: 1, mdat: 1, moof: 1, free: 1, skip: 1,
    wide: 1, sidx: 1, pdin: 1, uuid: 1
  };

  const VIDEO_ENTRIES = {
    avc1: 1, avc3: 1, hvc1: 1, hev1: 1, vp08: 1, vp09: 1, av01: 1, mp4v: 1,
    dvh1: 1, dvhe: 1
  };

  const AUDIO_ENTRIES = {
    mp4a: 1, 'ac-3': 1, 'ec-3': 1, opus: 1, fLaC: 1, alac: 1, ulaw: 1,
    alaw: 1, mp3: 1, enca: 1
  };

  // ---------------------------------------------------------------- bytes

  /** Normalise the accepted input shapes to a Uint8Array (no copy when possible). */
  function toBytes(input) {
    if (!input) return null;
    if (input instanceof Uint8Array) return input;
    if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    if (typeof ArrayBuffer !== 'undefined' && input.buffer instanceof ArrayBuffer) {
      const offset = typeof input.byteOffset === 'number' ? input.byteOffset : 0;
      const length = typeof input.byteLength === 'number' ? input.byteLength : input.buffer.byteLength;
      return new Uint8Array(input.buffer, offset, length);
    }
    return null;
  }

  function viewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function boxType(bytes, offset) {
    return String.fromCharCode(
      bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]
    );
  }

  function readU64(dv, offset) {
    return dv.getUint32(offset) * 4294967296 + dv.getUint32(offset + 4);
  }

  function setU32(dv, offset, value) {
    dv.setUint32(offset, value >>> 0);
  }

  function setU64(dv, offset, value) {
    dv.setUint32(offset, Math.floor(value / 4294967296) >>> 0);
    dv.setUint32(offset + 4, value >>> 0);
  }

  function writeType(bytes, offset, type) {
    bytes[offset] = type.charCodeAt(0) & 0xff;
    bytes[offset + 1] = type.charCodeAt(1) & 0xff;
    bytes[offset + 2] = type.charCodeAt(2) & 0xff;
    bytes[offset + 3] = type.charCodeAt(3) & 0xff;
  }

  function asciiBytes(text) {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  }

  function hex2(value) {
    return (value < 16 ? '0' : '') + (value & 0xff).toString(16);
  }

  function round6(value) {
    return Math.round(value * 1000000) / 1000000;
  }

  function messageOf(error) {
    if (!error) return 'unknown-error';
    if (error.message) return String(error.message);
    return String(error);
  }

  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i += 1) total += parts[i].length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < parts.length; i += 1) {
      out.set(parts[i], offset);
      offset += parts[i].length;
    }
    return out;
  }

  // ------------------------------------------------------------ box walker

  /**
   * List the direct child boxes of [start, end).
   * Throws on a structurally broken box; ignores a < 8 byte trailing pad.
   */
  function subBoxes(bytes, dv, start, end) {
    const list = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = dv.getUint32(pos);
      const type = boxType(bytes, pos + 4);
      let header = 8;
      if (size === 1) {
        if (pos + 16 > end) throw new Error('invalid-box');
        size = readU64(dv, pos + 8);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) throw new Error('invalid-box');
      list.push({ type, start: pos, size, header, end: pos + size });
      pos += size;
    }
    return list;
  }

  function findChild(list, type) {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].type === type) return list[i];
    }
    return null;
  }

  /** Tolerant child search used for optional codec config boxes. */
  function findEntryChild(bytes, dv, start, end, wanted) {
    let pos = start;
    while (pos + 8 <= end) {
      let size = dv.getUint32(pos);
      let header = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readU64(dv, pos + 8);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      const type = boxType(bytes, pos + 4);
      if (type === wanted) return { type, start: pos, size, header, end: pos + size };
      pos += size;
    }
    return null;
  }

  // -------------------------------------------------------- header parsing

  function readMvhd(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 4 > box.end) throw new Error('invalid-mvhd');
    const version = bytes[p];
    if (version === 1) {
      if (p + 32 > box.end) throw new Error('invalid-mvhd');
      return { timescale: dv.getUint32(p + 20), duration: readU64(dv, p + 24) };
    }
    if (p + 20 > box.end) throw new Error('invalid-mvhd');
    return { timescale: dv.getUint32(p + 12), duration: dv.getUint32(p + 16) };
  }

  function readTkhd(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 4 > box.end) throw new Error('invalid-tkhd');
    const version = bytes[p];
    const flags = dv.getUint32(p) & 0xffffff;
    if (version === 1) {
      if (p + 96 > box.end) throw new Error('invalid-tkhd');
      return {
        flags,
        trackId: dv.getUint32(p + 20),
        duration: readU64(dv, p + 28),
        width: dv.getUint32(p + 88) / 65536,
        height: dv.getUint32(p + 92) / 65536
      };
    }
    if (p + 84 > box.end) throw new Error('invalid-tkhd');
    return {
      flags,
      trackId: dv.getUint32(p + 12),
      duration: dv.getUint32(p + 20),
      width: dv.getUint32(p + 76) / 65536,
      height: dv.getUint32(p + 80) / 65536
    };
  }

  function decodeLanguage(packed) {
    const a = ((packed >> 10) & 0x1f) + 0x60;
    const b = ((packed >> 5) & 0x1f) + 0x60;
    const c = (packed & 0x1f) + 0x60;
    if (a < 0x61 || a > 0x7a || b < 0x61 || b > 0x7a || c < 0x61 || c > 0x7a) return 'und';
    return String.fromCharCode(a, b, c);
  }

  function readMdhd(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 4 > box.end) throw new Error('invalid-mdhd');
    const version = bytes[p];
    if (version === 1) {
      if (p + 36 > box.end) throw new Error('invalid-mdhd');
      return {
        timescale: dv.getUint32(p + 20),
        duration: readU64(dv, p + 24),
        language: decodeLanguage(dv.getUint16(p + 32))
      };
    }
    if (p + 24 > box.end) throw new Error('invalid-mdhd');
    return {
      timescale: dv.getUint32(p + 12),
      duration: dv.getUint32(p + 16),
      language: decodeLanguage(dv.getUint16(p + 20))
    };
  }

  function readHdlr(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 12 > box.end) return '';
    return boxType(bytes, p + 8);
  }

  // ------------------------------------------------------------ stbl parse

  function readStts(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-stts');
    const count = dv.getUint32(p + 4);
    if (p + 8 + count * 8 > box.end) throw new Error('invalid-stts');
    const runs = new Array(count);
    for (let i = 0; i < count; i += 1) {
      runs[i] = {
        count: dv.getUint32(p + 8 + i * 8),
        delta: dv.getUint32(p + 12 + i * 8)
      };
    }
    return runs;
  }

  function readCtts(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-ctts');
    const version = bytes[p];
    const count = dv.getUint32(p + 4);
    if (p + 8 + count * 8 > box.end) throw new Error('invalid-ctts');
    const runs = new Array(count);
    for (let i = 0; i < count; i += 1) {
      runs[i] = {
        count: dv.getUint32(p + 8 + i * 8),
        offset: version === 1 ? dv.getInt32(p + 12 + i * 8) : dv.getUint32(p + 12 + i * 8)
      };
    }
    return runs;
  }

  function readStsc(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-stsc');
    const count = dv.getUint32(p + 4);
    if (p + 8 + count * 12 > box.end) throw new Error('invalid-stsc');
    const runs = new Array(count);
    for (let i = 0; i < count; i += 1) {
      runs[i] = {
        firstChunk: dv.getUint32(p + 8 + i * 12),
        samplesPerChunk: dv.getUint32(p + 12 + i * 12),
        sampleDescriptionIndex: dv.getUint32(p + 16 + i * 12)
      };
    }
    return runs;
  }

  function readStsz(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 12 > box.end) throw new Error('invalid-stsz');
    const sampleSize = dv.getUint32(p + 4);
    const count = dv.getUint32(p + 8);
    if (sampleSize !== 0) return { sampleSize, count, sizes: null };
    if (p + 12 + count * 4 > box.end) throw new Error('invalid-stsz');
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) sizes[i] = dv.getUint32(p + 12 + i * 4);
    return { sampleSize: 0, count, sizes };
  }

  function readChunkOffsets(bytes, dv, box, is64) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-stco');
    const count = dv.getUint32(p + 4);
    const step = is64 ? 8 : 4;
    if (p + 8 + count * step > box.end) throw new Error('invalid-stco');
    const offsets = new Array(count);
    for (let i = 0; i < count; i += 1) {
      offsets[i] = is64
        ? readU64(dv, p + 8 + i * 8)
        : dv.getUint32(p + 8 + i * 4);
    }
    return offsets;
  }

  function readStss(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-stss');
    const count = dv.getUint32(p + 4);
    if (p + 8 + count * 4 > box.end) throw new Error('invalid-stss');
    const numbers = new Uint32Array(count);
    for (let i = 0; i < count; i += 1) numbers[i] = dv.getUint32(p + 8 + i * 4);
    return numbers;
  }

  /** Find the DecoderSpecificInfo payload inside an esds box. */
  function findAudioSpecificConfig(bytes, dv, box) {
    const p = box.start + box.header + 4;
    const end = box.end;
    const stack = [[p, end]];
    let guard = 0;
    while (stack.length && guard < 64) {
      guard += 1;
      const range = stack.pop();
      let pos = range[0];
      const stop = range[1];
      while (pos + 2 <= stop) {
        const tag = bytes[pos];
        pos += 1;
        let length = 0;
        let continued = true;
        let bytesUsed = 0;
        while (pos < stop && continued && bytesUsed < 4) {
          const value = bytes[pos];
          pos += 1;
          length = (length * 128) + (value & 0x7f);
          continued = (value & 0x80) !== 0;
          bytesUsed += 1;
        }
        const bodyStart = pos;
        const bodyEnd = Math.min(stop, pos + length);
        if (tag === 0x05) {
          return { start: bodyStart, end: bodyEnd };
        }
        let nested = bodyStart;
        if (tag === 0x03) nested = bodyStart + 3;
        else if (tag === 0x04) nested = bodyStart + 13;
        else nested = bodyEnd;
        if ((tag === 0x03 || tag === 0x04) && nested < bodyEnd) {
          stack.push([nested, bodyEnd]);
        }
        pos = bodyEnd;
      }
    }
    return null;
  }

  function readAudioObjectType(bytes, range) {
    if (!range || range.start >= range.end) return 0;
    const first = bytes[range.start];
    let aot = first >> 3;
    if (aot === 31 && range.start + 1 < range.end) {
      aot = 32 + (((first & 0x07) << 3) | (bytes[range.start + 1] >> 5));
    }
    return aot;
  }

  function readStsd(bytes, dv, box) {
    const p = box.start + box.header;
    const result = {
      raw: bytes.subarray(box.start, box.end),
      entryType: '',
      codec: '',
      width: 0,
      height: 0,
      sampleRate: 0,
      channels: 0,
      kind: ''
    };
    if (p + 8 > box.end) throw new Error('invalid-stsd');
    const entryCount = dv.getUint32(p + 4);
    if (entryCount < 1) return result;
    const entryStart = p + 8;
    if (entryStart + 8 > box.end) throw new Error('invalid-stsd');
    let entrySize = dv.getUint32(entryStart);
    let entryHeader = 8;
    if (entrySize === 1) {
      if (entryStart + 16 > box.end) throw new Error('invalid-stsd');
      entrySize = readU64(dv, entryStart + 8);
      entryHeader = 16;
    }
    if (entrySize < entryHeader || entryStart + entrySize > box.end) throw new Error('invalid-stsd');
    const entryEnd = entryStart + entrySize;
    const entryType = boxType(bytes, entryStart + 4);
    const payload = entryStart + entryHeader;
    result.entryType = entryType;

    if (VIDEO_ENTRIES[entryType]) {
      result.kind = 'video';
      if (payload + 78 <= entryEnd) {
        result.width = dv.getUint16(payload + 24);
        result.height = dv.getUint16(payload + 26);
        if (entryType === 'avc1' || entryType === 'avc3') {
          const avcc = findEntryChild(bytes, dv, payload + 78, entryEnd, 'avcC');
          if (avcc && avcc.size >= avcc.header + 4) {
            const q = avcc.start + avcc.header;
            result.codec = entryType + '.' + hex2(bytes[q + 1]) + hex2(bytes[q + 2]) + hex2(bytes[q + 3]);
          } else {
            result.codec = entryType;
          }
        } else {
          // HEVC/VP9/AV1 codec strings need extra profile parsing; the sample
          // entry type is still useful and is what trackInfo() reports.
          result.codec = entryType;
        }
      } else {
        result.codec = entryType;
      }
      return result;
    }

    if (AUDIO_ENTRIES[entryType]) {
      result.kind = 'audio';
      if (payload + 28 <= entryEnd) {
        result.channels = dv.getUint16(payload + 16);
        result.sampleRate = Math.round(dv.getUint32(payload + 24) / 65536);
        if (entryType === 'mp4a') {
          const esds = findEntryChild(bytes, dv, payload + 28, entryEnd, 'esds');
          let oti = 0x40;
          let aot = 2;
          if (esds) {
            const asc = findAudioSpecificConfig(bytes, dv, esds);
            if (asc) {
              const parsedAot = readAudioObjectType(bytes, asc);
              if (parsedAot > 0) aot = parsedAot;
            }
            const bodyStart = esds.start + esds.header + 4;
            // Find the DecoderConfigDescriptor to learn the object type.
            const stack = [[bodyStart, esds.end]];
            let guard = 0;
            while (stack.length && guard < 64 && oti === 0x40) {
              guard += 1;
              const range = stack.pop();
              let pos = range[0];
              const stop = range[1];
              while (pos + 2 <= stop) {
                const tag = bytes[pos];
                pos += 1;
                let length = 0;
                let continued = true;
                let used = 0;
                while (pos < stop && continued && used < 4) {
                  const value = bytes[pos];
                  pos += 1;
                  length = (length * 128) + (value & 0x7f);
                  continued = (value & 0x80) !== 0;
                  used += 1;
                }
                const bodyStart2 = pos;
                const bodyEnd = Math.min(stop, pos + length);
                if (tag === 0x04 && bodyStart2 < bodyEnd) {
                  oti = bytes[bodyStart2];
                  break;
                }
                if (tag === 0x03 && bodyStart2 + 3 < bodyEnd) {
                  stack.push([bodyStart2 + 3, bodyEnd]);
                }
                pos = bodyEnd;
              }
            }
          }
          result.codec = oti === 0x40
            ? 'mp4a.40.' + String(aot)
            : 'mp4a.' + oti.toString(16);
        } else {
          result.codec = entryType;
        }
      } else {
        result.codec = entryType;
      }
      return result;
    }

    result.codec = entryType;
    return result;
  }

  function readTrex(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 24 > box.end) throw new Error('invalid-trex');
    return {
      trackId: dv.getUint32(p + 4),
      defaultDuration: dv.getUint32(p + 12),
      defaultSize: dv.getUint32(p + 16),
      defaultFlags: dv.getUint32(p + 20)
    };
  }

  // --------------------------------------------------------- trak/moov read

  function classifyHandler(handler) {
    if (handler === 'vide') return 'video';
    if (handler === 'soun') return 'audio';
    return '';
  }

  function readTrak(bytes, dv, trak, index) {
    const children = subBoxes(bytes, dv, trak.start + trak.header, trak.end);
    const tkhdBox = findChild(children, 'tkhd');
    const mdiaBox = findChild(children, 'mdia');
    if (!mdiaBox) return null;
    const mdiaChildren = subBoxes(bytes, dv, mdiaBox.start + mdiaBox.header, mdiaBox.end);
    const mdhdBox = findChild(mdiaChildren, 'mdhd');
    const hdlrBox = findChild(mdiaChildren, 'hdlr');
    const minfBox = findChild(mdiaChildren, 'minf');

    const tkhd = tkhdBox ? readTkhd(bytes, dv, tkhdBox) : null;
    const mdhd = mdhdBox ? readMdhd(bytes, dv, mdhdBox) : null;
    const handler = hdlrBox ? readHdlr(bytes, dv, hdlrBox) : '';

    let stsd = null;
    let stblChildren = [];
    if (minfBox) {
      const minfChildren = subBoxes(bytes, dv, minfBox.start + minfBox.header, minfBox.end);
      const stblBox = findChild(minfChildren, 'stbl');
      if (stblBox) stblChildren = subBoxes(bytes, dv, stblBox.start + stblBox.header, stblBox.end);
    }
    const stsdBox = findChild(stblChildren, 'stsd');
    if (stsdBox) stsd = readStsd(bytes, dv, stsdBox);

    let type = classifyHandler(handler);
    if (!type && stsd) type = stsd.kind;
    if (!type) return null;

    const rec = {
      id: tkhd && tkhd.trackId ? tkhd.trackId : index + 1,
      type,
      codec: stsd ? stsd.codec : '',
      timescale: mdhd && mdhd.timescale > 0 ? mdhd.timescale : 0,
      durationTicks: mdhd ? mdhd.duration : 0,
      language: mdhd ? mdhd.language : 'und',
      width: stsd ? stsd.width : 0,
      height: stsd ? stsd.height : 0,
      sampleRate: stsd ? stsd.sampleRate : 0,
      channels: stsd ? stsd.channels : 0,
      stsd: stsd ? stsd.raw : EMPTY,
      samples: null,
      // progressive tables, ignored for fragmented files
      stts: null,
      ctts: null,
      stsc: null,
      stsz: null,
      chunkOffsets: null,
      stss: null
    };

    if (tkhd && tkhd.width > 0 && tkhd.height > 0) {
      rec.width = tkhd.width;
      rec.height = tkhd.height;
    }
    if (rec.type === 'audio') {
      rec.width = 0;
      rec.height = 0;
      if (!rec.sampleRate && rec.timescale) rec.sampleRate = rec.timescale;
    } else {
      rec.sampleRate = 0;
      rec.channels = 0;
    }
    if (!rec.timescale) {
      rec.timescale = rec.type === 'audio' && rec.sampleRate ? rec.sampleRate : MOVIE_TIMESCALE;
    }

    const sttsBox = findChild(stblChildren, 'stts');
    const cttsBox = findChild(stblChildren, 'ctts');
    const stscBox = findChild(stblChildren, 'stsc');
    const stszBox = findChild(stblChildren, 'stsz');
    const stcoBox = findChild(stblChildren, 'stco');
    const co64Box = findChild(stblChildren, 'co64');
    const stssBox = findChild(stblChildren, 'stss');

    rec.stts = sttsBox ? readStts(bytes, dv, sttsBox) : null;
    rec.ctts = cttsBox ? readCtts(bytes, dv, cttsBox) : null;
    rec.stsc = stscBox ? readStsc(bytes, dv, stscBox) : null;
    rec.stsz = stszBox ? readStsz(bytes, dv, stszBox) : null;
    rec.chunkOffsets = co64Box
      ? readChunkOffsets(bytes, dv, co64Box, true)
      : (stcoBox ? readChunkOffsets(bytes, dv, stcoBox, false) : null);
    rec.stss = stssBox ? readStss(bytes, dv, stssBox) : null;
    return rec;
  }

  function readMoov(bytes, dv, moov) {
    const children = subBoxes(bytes, dv, moov.start + moov.header, moov.end);
    const result = {
      timescale: MOVIE_TIMESCALE,
      duration: 0,
      hasMvex: false,
      trex: Object.create(null),
      recs: []
    };
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child.type === 'mvhd') {
        const mvhd = readMvhd(bytes, dv, child);
        if (mvhd.timescale > 0) result.timescale = mvhd.timescale;
        result.duration = mvhd.duration;
      } else if (child.type === 'trak') {
        const rec = readTrak(bytes, dv, child, result.recs.length);
        if (rec) result.recs.push(rec);
      } else if (child.type === 'mvex') {
        result.hasMvex = true;
        const mvexChildren = subBoxes(bytes, dv, child.start + child.header, child.end);
        for (let k = 0; k < mvexChildren.length; k += 1) {
          if (mvexChildren[k].type === 'trex') {
            const trex = readTrex(bytes, dv, mvexChildren[k]);
            result.trex[trex.trackId] = trex;
          }
        }
      }
    }
    return result;
  }

  // ----------------------------------------------------- progressive samples

  function materializeProgressive(rec, bytes, infoOnly) {
    const stsz = rec.stsz;
    const count = stsz ? stsz.count : 0;
    const chunkOffsets = rec.chunkOffsets || [];
    const stsc = rec.stsc || [];
    const stts = rec.stts || [];
    const ctts = rec.ctts || [];

    let syncMap = null;
    if (rec.stss && rec.stss.length) {
      syncMap = new Uint8Array(count + 1);
      for (let i = 0; i < rec.stss.length; i += 1) {
        const number = rec.stss[i];
        if (number >= 1 && number <= count) syncMap[number] = 1;
      }
    }

    // stts/ctts runs are expanded on demand so huge tables stay O(n).
    let sttsIndex = 0;
    let sttsLeft = 0;
    let delta = 0;
    let cttsIndex = 0;
    let cttsLeft = 0;
    let cts = 0;

    let durationSum = 0;
    let sampleIndex = 0;
    const samples = infoOnly ? null : new Array(count);

    if (infoOnly) {
      let remaining = count;
      for (let i = 0; i < stts.length && remaining > 0; i += 1) {
        const take = Math.min(stts[i].count, remaining);
        durationSum += stts[i].delta * take;
        remaining -= take;
      }
      return { samples: null, sampleCount: count, durationSum };
    }

    let stscIndex = 0;
    for (let chunk = 0; chunk < chunkOffsets.length && sampleIndex < count; chunk += 1) {
      while (stscIndex + 1 < stsc.length && stsc[stscIndex + 1].firstChunk <= chunk + 1) {
        stscIndex += 1;
      }
      const perChunk = stsc.length && chunk + 1 >= stsc[0].firstChunk
        ? stsc[stscIndex].samplesPerChunk
        : 0;
      let offset = chunkOffsets[chunk];
      for (let k = 0; k < perChunk && sampleIndex < count; k += 1) {
        if (sttsLeft === 0) {
          while (sttsIndex < stts.length && stts[sttsIndex].count === 0) sttsIndex += 1;
          if (sttsIndex < stts.length) {
            sttsLeft = stts[sttsIndex].count;
            delta = stts[sttsIndex].delta;
            sttsIndex += 1;
          }
        }
        const duration = sttsLeft > 0 ? delta : 0;
        if (sttsLeft > 0) sttsLeft -= 1;

        if (cttsLeft === 0) {
          while (cttsIndex < ctts.length && ctts[cttsIndex].count === 0) cttsIndex += 1;
          if (cttsIndex < ctts.length) {
            cttsLeft = ctts[cttsIndex].count;
            cts = ctts[cttsIndex].offset;
            cttsIndex += 1;
          }
        }
        const composition = cttsLeft > 0 ? cts : 0;
        if (cttsLeft > 0) cttsLeft -= 1;

        const size = stsz.sampleSize !== 0
          ? stsz.sampleSize
          : (stsz.sizes ? stsz.sizes[sampleIndex] : 0);
        if (offset < 0 || offset + size > bytes.length) {
          throw new Error('truncated-sample-data');
        }
        samples[sampleIndex] = {
          data: bytes.subarray(offset, offset + size),
          size,
          duration,
          cts: composition,
          sync: syncMap ? syncMap[sampleIndex + 1] === 1 : true,
          offset
        };
        durationSum += duration;
        offset += size;
        sampleIndex += 1;
      }
    }
    if (sampleIndex < count) samples.length = sampleIndex;
    return { samples, sampleCount: sampleIndex, durationSum };
  }

  // ------------------------------------------------------ fragmented samples

  function readTfhd(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-tfhd');
    const flags = dv.getUint32(p) & 0xffffff;
    let q = p + 4;
    const out = {
      flags,
      trackId: dv.getUint32(q),
      baseDataOffset: -1,
      defaultDuration: -1,
      defaultSize: -1,
      defaultFlags: -1
    };
    q += 4;
    if (flags & 0x1) {
      if (q + 8 > box.end) throw new Error('invalid-tfhd');
      out.baseDataOffset = readU64(dv, q);
      q += 8;
    }
    if (flags & 0x2) q += 4;
    if (flags & 0x8) {
      if (q + 4 > box.end) throw new Error('invalid-tfhd');
      out.defaultDuration = dv.getUint32(q);
      q += 4;
    }
    if (flags & 0x10) {
      if (q + 4 > box.end) throw new Error('invalid-tfhd');
      out.defaultSize = dv.getUint32(q);
      q += 4;
    }
    if (flags & 0x20) {
      if (q + 4 > box.end) throw new Error('invalid-tfhd');
      out.defaultFlags = dv.getUint32(q);
      q += 4;
    }
    return out;
  }

  function readTrunHeader(bytes, dv, box) {
    const p = box.start + box.header;
    if (p + 8 > box.end) throw new Error('invalid-trun');
    const version = bytes[p];
    const flags = dv.getUint32(p) & 0xffffff;
    let q = p + 4;
    const sampleCount = dv.getUint32(q);
    q += 4;
    let dataOffset = null;
    if (flags & 0x1) {
      if (q + 4 > box.end) throw new Error('invalid-trun');
      dataOffset = dv.getInt32(q);
      q += 4;
    }
    let firstSampleFlags = null;
    if (flags & 0x4) {
      if (q + 4 > box.end) throw new Error('invalid-trun');
      firstSampleFlags = dv.getUint32(q);
      q += 4;
    }
    let perSample = 0;
    if (flags & 0x100) perSample += 4;
    if (flags & 0x200) perSample += 4;
    if (flags & 0x400) perSample += 4;
    if (flags & 0x800) perSample += 4;
    const remaining = box.end - q;
    if (perSample > 0 && sampleCount > Math.floor(remaining / perSample)) {
      throw new Error('invalid-trun');
    }
    return {
      version,
      flags,
      sampleCount,
      dataOffset,
      firstSampleFlags,
      perSample,
      sampleStart: q
    };
  }

  function buildFragmentPlans(bytes, dv, moofBoxes, recsById) {
    const plans = [];
    for (let m = 0; m < moofBoxes.length; m += 1) {
      const moof = moofBoxes[m];
      const moofChildren = subBoxes(bytes, dv, moof.start + moof.header, moof.end);
      for (let c = 0; c < moofChildren.length; c += 1) {
        const child = moofChildren[c];
        if (child.type !== 'traf') continue;
        const trafChildren = subBoxes(bytes, dv, child.start + child.header, child.end);
        const tfhdBox = findChild(trafChildren, 'tfhd');
        if (!tfhdBox) continue;
        const tfhd = readTfhd(bytes, dv, tfhdBox);
        if (!recsById[tfhd.trackId]) continue;
        const truns = [];
        let total = 0;
        for (let t = 0; t < trafChildren.length; t += 1) {
          if (trafChildren[t].type !== 'trun') continue;
          const trun = readTrunHeader(bytes, dv, trafChildren[t]);
          total += trun.sampleCount;
          truns.push(trun);
        }
        if (!truns.length) continue;
        plans.push({ moofStart: moof.start, trackId: tfhd.trackId, tfhd, truns, total });
      }
    }
    return plans;
  }

  function materializeFragments(plans, recsById, trexById, bytes, dv, infoOnly) {
    const counts = Object.create(null);
    for (let i = 0; i < plans.length; i += 1) {
      const id = plans[i].trackId;
      counts[id] = (counts[id] || 0) + plans[i].total;
    }

    const positions = Object.create(null);
    const durationSums = Object.create(null);
    const ids = Object.keys(recsById);
    for (let i = 0; i < ids.length; i += 1) {
      const rec = recsById[ids[i]];
      positions[rec.id] = 0;
      durationSums[rec.id] = 0;
      rec.samples = infoOnly ? null : new Array(counts[rec.id] || 0);
    }

    let currentMoof = -1;
    let previousTrafEnd = 0;

    for (let i = 0; i < plans.length; i += 1) {
      const plan = plans[i];
      const rec = recsById[plan.trackId];
      const trex = trexById[plan.trackId] || null;
      const tfhd = plan.tfhd;
      const defaultDuration = tfhd.defaultDuration >= 0
        ? tfhd.defaultDuration
        : (trex ? trex.defaultDuration : -1);
      const defaultSize = tfhd.defaultSize >= 0
        ? tfhd.defaultSize
        : (trex ? trex.defaultSize : -1);
      const defaultFlags = tfhd.defaultFlags >= 0
        ? tfhd.defaultFlags
        : (trex ? trex.defaultFlags : -1);

      if (plan.moofStart !== currentMoof) {
        currentMoof = plan.moofStart;
        previousTrafEnd = plan.moofStart;
      }
      // ISO 14496-12 8.8.7.1: explicit base-data-offset wins, then
      // default-base-is-moof, then the end of the previous track fragment.
      let base;
      if (tfhd.baseDataOffset >= 0) base = tfhd.baseDataOffset;
      else if (tfhd.flags & 0x020000) base = plan.moofStart;
      else base = previousTrafEnd;
      let cursor = base;

      for (let t = 0; t < plan.truns.length; t += 1) {
        const trun = plan.truns[t];
        let offset = trun.dataOffset !== null ? base + trun.dataOffset : cursor;
        let pos = trun.sampleStart;
        for (let s = 0; s < trun.sampleCount; s += 1) {
          let duration = defaultDuration >= 0 ? defaultDuration : 0;
          let size = defaultSize >= 0 ? defaultSize : 0;
          let flags = defaultFlags >= 0 ? defaultFlags : 0;
          let cts = 0;
          if (trun.flags & 0x100) {
            duration = dv.getUint32(pos);
            pos += 4;
          }
          if (trun.flags & 0x200) {
            size = dv.getUint32(pos);
            pos += 4;
          }
          if (trun.flags & 0x400) {
            flags = dv.getUint32(pos);
            pos += 4;
          }
          if (trun.flags & 0x800) {
            cts = trun.version === 1 ? dv.getInt32(pos) : dv.getUint32(pos);
            pos += 4;
          }
          if (s === 0 && trun.firstSampleFlags !== null) flags = trun.firstSampleFlags;
          if (offset < 0 || offset + size > bytes.length) {
            throw new Error('truncated-sample-data');
          }
          const index = positions[rec.id];
          if (!infoOnly) {
            rec.samples[index] = {
              data: bytes.subarray(offset, offset + size),
              size,
              duration,
              cts,
              sync: (flags & 0x00010000) === 0,
              offset
            };
          }
          positions[rec.id] = index + 1;
          durationSums[rec.id] += duration;
          offset += size;
        }
        cursor = offset;
      }
      previousTrafEnd = cursor;
    }

    for (let i = 0; i < ids.length; i += 1) {
      const rec = recsById[ids[i]];
      if (!infoOnly) rec.samples.length = positions[rec.id];
      rec.fragmentSampleCount = positions[rec.id];
      rec.fragmentDuration = durationSums[rec.id];
    }
  }

  // --------------------------------------------------------------- parsing

  function parseInternal(input, infoOnly) {
    const bytes = toBytes(input);
    if (!bytes || bytes.length < 8) throw new Error('not-mp4');
    const dv = viewOf(bytes);
    const fileEnd = bytes.length;

    let moov = null;
    const moofs = [];
    let pos = 0;
    while (pos + 8 <= fileEnd) {
      let size = dv.getUint32(pos);
      const type = boxType(bytes, pos + 4);
      let header = 8;
      if (size === 1) {
        if (pos + 16 > fileEnd) throw new Error('truncated');
        size = readU64(dv, pos + 8);
        header = 16;
      } else if (size === 0) {
        size = fileEnd - pos;
      }
      if (size < header || pos + size > fileEnd) throw new Error('truncated');
      if (type === 'moov' && !moov) {
        moov = { type, start: pos, size, header, end: pos + size };
      } else if (type === 'moof') {
        moofs.push({ type, start: pos, size, header, end: pos + size });
      }
      pos += size;
    }
    if (!moov) throw new Error('missing-moov');

    const movie = readMoov(bytes, dv, moov);
    const recsById = Object.create(null);
    for (let i = 0; i < movie.recs.length; i += 1) {
      recsById[movie.recs[i].id] = movie.recs[i];
    }

    const fragmented = movie.hasMvex || moofs.length > 0;

    if (fragmented) {
      const plans = buildFragmentPlans(bytes, dv, moofs, recsById);
      materializeFragments(plans, recsById, movie.trex, bytes, dv, infoOnly);
    }

    const tracks = [];
    for (let i = 0; i < movie.recs.length; i += 1) {
      const rec = movie.recs[i];
      let durationSum = 0;
      let sampleCount = 0;
      if (fragmented) {
        sampleCount = rec.fragmentSampleCount || 0;
        durationSum = rec.fragmentDuration || 0;
        if (sampleCount === 0) {
          // moov-only init segment: keep the declared duration when present.
          durationSum = rec.durationTicks || 0;
        }
      } else {
        const materialized = materializeProgressive(rec, bytes, infoOnly);
        rec.samples = materialized.samples;
        sampleCount = materialized.sampleCount;
        durationSum = materialized.durationSum;
        if (sampleCount === 0 && rec.durationTicks > 0) durationSum = rec.durationTicks;
      }
      const seconds = rec.timescale > 0 ? durationSum / rec.timescale : 0;
      tracks.push({
        id: rec.id,
        type: rec.type,
        codec: rec.codec,
        timescale: rec.timescale,
        durationTicks: durationSum,
        language: rec.language,
        width: rec.width,
        height: rec.height,
        sampleRate: rec.sampleRate,
        channels: rec.channels,
        stsd: rec.stsd,
        samples: rec.samples || [],
        durationSeconds: round6(seconds)
      });
    }

    let movieSeconds = 0;
    if (movie.timescale > 0 && movie.duration > 0) {
      movieSeconds = movie.duration / movie.timescale;
    }
    for (let i = 0; i < tracks.length; i += 1) {
      if (tracks[i].durationSeconds > movieSeconds) movieSeconds = tracks[i].durationSeconds;
    }

    return {
      ok: true,
      fragmented,
      timescale: movie.timescale,
      durationSeconds: round6(movieSeconds),
      tracks
    };
  }

  function failure(error) {
    return {
      ok: false,
      error: messageOf(error),
      fragmented: false,
      timescale: 0,
      durationSeconds: 0,
      tracks: []
    };
  }

  function parse(input) {
    try {
      return parseInternal(input, false);
    } catch (error) {
      return failure(error);
    }
  }

  function isMp4(input) {
    try {
      const bytes = toBytes(input);
      if (!bytes || bytes.length < 8) return false;
      const dv = viewOf(bytes);
      let size = dv.getUint32(0);
      const type = boxType(bytes, 4);
      if (!TOP_LEVEL_TYPES[type]) return false;
      if (size === 1) {
        if (bytes.length < 16) return false;
        return readU64(dv, 8) >= 16;
      }
      if (size === 0) return true;
      return size >= 8;
    } catch (error) {
      return false;
    }
  }

  function trackInfo(input) {
    try {
      const parsed = parseInternal(input, true);
      return {
        ok: true,
        fragmented: parsed.fragmented,
        tracks: parsed.tracks.map(function (track) {
          return {
            type: track.type,
            codec: track.codec,
            width: track.width,
            height: track.height,
            sampleRate: track.sampleRate,
            channels: track.channels,
            durationSeconds: track.durationSeconds
          };
        })
      };
    } catch (error) {
      return { ok: false, error: messageOf(error), fragmented: false, tracks: [] };
    }
  }

  /** Convenience helper: absolute offsets of the parsed samples in the input. */
  function sampleOffsets(track) {
    const out = [];
    if (!track || !track.samples) return out;
    for (let i = 0; i < track.samples.length; i += 1) {
      const sample = track.samples[i];
      out.push(sample && typeof sample.offset === 'number' ? sample.offset : -1);
    }
    return out;
  }

  // --------------------------------------------------------------- building

  function normalizeTracks(tracks) {
    if (!Array.isArray(tracks)) throw new Error('invalid-tracks');
    const layouts = [];
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      if (!track || (track.type !== 'video' && track.type !== 'audio')) continue;
      if (!Array.isArray(track.samples) || !track.samples.length) continue;
      const stsdBytes = toBytes(track.stsd);
      if (!stsdBytes || !stsdBytes.length) throw new Error('missing-stsd');

      let timescale = Number(track.timescale);
      if (!isFinite(timescale) || timescale <= 0) {
        timescale = track.type === 'audio' && track.sampleRate ? track.sampleRate : MOVIE_TIMESCALE;
      }
      timescale = Math.max(1, Math.round(timescale));

      let durationTicks = 0;
      for (let s = 0; s < track.samples.length; s += 1) {
        const sample = track.samples[s];
        if (!sample) throw new Error('invalid-sample');
        if (!(sample.data instanceof Uint8Array)) {
          const data = toBytes(sample.data);
          if (!data) throw new Error('invalid-sample-data');
          sample.data = data;
        }
        const duration = Number(sample.duration);
        if (isFinite(duration) && duration > 0) durationTicks += Math.round(duration);
      }
      if (durationTicks <= 0) durationTicks = 0;

      layouts.push({
        source: track,
        type: track.type,
        codec: track.codec || '',
        timescale,
        durationTicks,
        durationSeconds: durationTicks / timescale,
        width: track.type === 'video' ? Math.max(0, Math.round(Number(track.width) || 0)) : 0,
        height: track.type === 'video' ? Math.max(0, Math.round(Number(track.height) || 0)) : 0,
        stsd: stsdBytes,
        samples: track.samples,
        chunks: [],
        chunkOffsets: [],
        stts: [],
        ctts: null,
        cttsVersion: 0,
        stsc: [],
        stss: null,
        uniform: false,
        uniformSize: 0
      });
    }
    if (!layouts.length) throw new Error('no-samples');
    return layouts;
  }

  function chunkTrack(layout, chunkSeconds) {
    const samples = layout.samples;
    const count = samples.length;
    const timescale = layout.timescale;
    const chunks = [];
    let index = 0;
    let clock = 0;

    if (layout.durationTicks <= 0) {
      while (index < count) {
        const take = Math.min(128, count - index);
        chunks.push({ start: index, count: take, time: 0 });
        index += take;
      }
      layout.chunks = chunks;
      return;
    }

    while (index < count) {
      const start = index;
      const startTime = clock;
      let elapsed = 0;
      while (index < count) {
        const duration = Number(samples[index].duration);
        const seconds = isFinite(duration) && duration > 0 ? duration / timescale : 0;
        elapsed += seconds;
        clock += seconds;
        index += 1;
        if (elapsed >= chunkSeconds) break;
        if (index - start >= MAX_CHUNK_SAMPLES) break;
      }
      chunks.push({ start, count: index - start, time: startTime });
    }
    layout.chunks = chunks;
  }

  function mergeChunks(layouts) {
    const cursors = new Array(layouts.length);
    const totalChunks = [];
    let remaining = 0;
    for (let i = 0; i < layouts.length; i += 1) {
      cursors[i] = 0;
      totalChunks.push(layouts[i].chunks.length);
      remaining += layouts[i].chunks.length;
    }
    const merged = [];
    while (merged.length < remaining) {
      let best = -1;
      let bestTime = Infinity;
      for (let i = 0; i < layouts.length; i += 1) {
        if (cursors[i] >= totalChunks[i]) continue;
        const chunk = layouts[i].chunks[cursors[i]];
        if (chunk.time < bestTime) {
          bestTime = chunk.time;
          best = i;
        }
      }
      if (best < 0) break;
      const chunk = layouts[best].chunks[cursors[best]];
      cursors[best] += 1;
      merged.push({ layout: best, chunk });
    }
    return merged;
  }

  function buildTables(layout) {
    const samples = layout.samples;
    const count = samples.length;

    // stts runs
    const stts = [];
    for (let i = 0; i < count; i += 1) {
      const duration = Number(samples[i].duration);
      const delta = isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
      const last = stts.length ? stts[stts.length - 1] : null;
      if (last && last.delta === delta) last.count += 1;
      else stts.push({ count: 1, delta });
    }
    layout.stts = stts;

    // ctts runs, only when a non-zero composition offset exists
    let hasCts = false;
    let hasNegativeCts = false;
    for (let i = 0; i < count; i += 1) {
      const cts = Number(samples[i].cts);
      const value = isFinite(cts) ? Math.round(cts) : 0;
      if (value !== 0) hasCts = true;
      if (value < 0) hasNegativeCts = true;
    }
    if (hasCts) {
      const ctts = [];
      for (let i = 0; i < count; i += 1) {
        const cts = Number(samples[i].cts);
        const offset = isFinite(cts) ? Math.round(cts) : 0;
        const last = ctts.length ? ctts[ctts.length - 1] : null;
        if (last && last.offset === offset) last.count += 1;
        else ctts.push({ count: 1, offset });
      }
      layout.ctts = ctts;
      layout.cttsVersion = hasNegativeCts ? 1 : 0;
    } else {
      layout.ctts = null;
      layout.cttsVersion = 0;
    }

    // stsc runs from the per-track chunk sample counts
    const stsc = [];
    for (let c = 0; c < layout.chunks.length; c += 1) {
      const perChunk = layout.chunks[c].count;
      const last = stsc.length ? stsc[stsc.length - 1] : null;
      if (!last || last.samplesPerChunk !== perChunk) {
        stsc.push({ firstChunk: c + 1, samplesPerChunk: perChunk, sampleDescriptionIndex: 1 });
      }
    }
    layout.stsc = stsc;

    // stsz: uniform only when every sample has the same non-zero size
    let uniform = count > 0;
    const firstSize = count ? layout.samples[0].data.length : 0;
    for (let i = 1; i < count; i += 1) {
      if (layout.samples[i].data.length !== firstSize) {
        uniform = false;
        break;
      }
    }
    if (uniform && firstSize === 0 && count > 0) uniform = false;
    layout.uniform = uniform;
    layout.uniformSize = uniform ? firstSize : 0;

    // stss only when some sample is not a sync sample
    let allSync = true;
    const sync = [];
    for (let i = 0; i < count; i += 1) {
      if (layout.samples[i].sync !== false) {
        sync.push(i + 1);
      } else {
        allSync = false;
      }
    }
    layout.stss = allSync ? null : sync;
  }

  function sttsSize(layout) {
    return 16 + layout.stts.length * 8;
  }

  function cttsSize(layout) {
    return layout.ctts ? 16 + layout.ctts.length * 8 : 0;
  }

  function stscSize(layout) {
    return 16 + layout.stsc.length * 12;
  }

  function stszSize(layout) {
    return layout.uniform ? 20 : 20 + layout.samples.length * 4;
  }

  function stcoSize(layout, use64) {
    return use64
      ? 16 + layout.chunks.length * 8
      : 16 + layout.chunks.length * 4;
  }

  function stssSize(layout) {
    return layout.stss ? 16 + layout.stss.length * 4 : 0;
  }

  function stblSize(layout, use64) {
    return 8 + layout.stsd.length + sttsSize(layout) + cttsSize(layout) +
      stscSize(layout) + stszSize(layout) + stcoSize(layout, use64) + stssSize(layout);
  }

  function trakSize(layout, use64) {
    const minf = 8 + (layout.type === 'video' ? VMHD_SIZE : SMHD_SIZE) +
      DINF_SIZE + stblSize(layout, use64);
    const mdia = 8 + MDHD_SIZE + HDLR_SIZE + minf;
    return 8 + TKHD_SIZE + mdia;
  }

  function moovSize(layouts, use64) {
    let size = 8 + MVHD_SIZE;
    for (let i = 0; i < layouts.length; i += 1) size += trakSize(layouts[i], use64);
    return size;
  }

  // --------------------------------------------------------- box construction

  function makeBox(type, payload) {
    const out = new Uint8Array(8 + payload.length);
    writeType(out, 4, type);
    viewOf(out).setUint32(0, out.length);
    out.set(payload, 8);
    return out;
  }

  function fullBoxPayload(version, flags, bodyLength) {
    const payload = new Uint8Array(4 + bodyLength);
    viewOf(payload).setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff));
    return payload;
  }

  function writeMatrix(dv, offset) {
    dv.setUint32(offset, 0x00010000);
    dv.setUint32(offset + 16, 0x00010000);
    dv.setUint32(offset + 32, 0x40000000);
  }

  function buildFtyp() {
    const payload = new Uint8Array(24);
    const dv = viewOf(payload);
    payload.set(asciiBytes('isom'), 0);
    dv.setUint32(4, 512);
    payload.set(asciiBytes('isom'), 8);
    payload.set(asciiBytes('iso2'), 12);
    payload.set(asciiBytes('avc1'), 16);
    payload.set(asciiBytes('mp41'), 20);
    return makeBox('ftyp', payload);
  }

  function buildMvhd(timescale, duration, nextTrackId) {
    const payload = fullBoxPayload(0, 0, 96);
    const dv = viewOf(payload);
    dv.setUint32(12, timescale >>> 0);
    dv.setUint32(16, duration >>> 0);
    dv.setUint32(20, 0x00010000);
    dv.setUint16(24, 0x0100);
    writeMatrix(dv, 36);
    dv.setUint32(96, nextTrackId >>> 0);
    return makeBox('mvhd', payload);
  }

  function buildTkhd(layout, trackId, movieDuration) {
    const payload = fullBoxPayload(0, 3, 80);
    const dv = viewOf(payload);
    dv.setUint32(12, trackId >>> 0);
    dv.setUint32(20, Math.min(U32_MAX, Math.max(0, Math.round(movieDuration))) >>> 0);
    dv.setUint16(36, layout.type === 'audio' ? 0x0100 : 0);
    writeMatrix(dv, 40);
    if (layout.type === 'video') {
      dv.setUint32(76, Math.min(U32_MAX, Math.round(layout.width * 65536)) >>> 0);
      dv.setUint32(80, Math.min(U32_MAX, Math.round(layout.height * 65536)) >>> 0);
    }
    return makeBox('tkhd', payload);
  }

  function buildMdhd(layout) {
    const payload = fullBoxPayload(0, 0, 20);
    const dv = viewOf(payload);
    dv.setUint32(12, layout.timescale >>> 0);
    dv.setUint32(16, Math.min(U32_MAX, layout.durationTicks) >>> 0);
    dv.setUint16(20, 0x55c4); // 'und'
    dv.setUint16(22, 0);
    return makeBox('mdhd', payload);
  }

  function buildHdlr(type) {
    const isVideo = type === 'video';
    const name = asciiBytes((isVideo ? 'VideoHandler' : 'SoundHandler') + '\u0000');
    const payload = fullBoxPayload(0, 0, 20 + name.length);
    const dv = viewOf(payload);
    dv.setUint32(8, isVideo ? 0x76696465 : 0x736f756e); // 'vide' / 'soun'
    payload.set(name, 24);
    return makeBox('hdlr', payload);
  }

  function buildVmhd() {
    return makeBox('vmhd', fullBoxPayload(0, 1, 8));
  }

  function buildSmhd() {
    return makeBox('smhd', fullBoxPayload(0, 0, 4));
  }

  function buildDinf() {
    const url = makeBox('url ', fullBoxPayload(0, 1, 0));
    const payload = fullBoxPayload(0, 0, 4 + url.length);
    const dv = viewOf(payload);
    dv.setUint32(4, 1);
    payload.set(url, 8);
    return makeBox('dinf', makeBox('dref', payload));
  }

  function buildStts(layout) {
    const runs = layout.stts;
    const payload = fullBoxPayload(0, 0, 4 + runs.length * 8);
    const dv = viewOf(payload);
    dv.setUint32(4, runs.length >>> 0);
    for (let i = 0; i < runs.length; i += 1) {
      dv.setUint32(8 + i * 8, runs[i].count >>> 0);
      dv.setUint32(12 + i * 8, runs[i].delta >>> 0);
    }
    return makeBox('stts', payload);
  }

  function buildCtts(layout) {
    const runs = layout.ctts;
    const version = layout.cttsVersion;
    const payload = fullBoxPayload(version, 0, 4 + runs.length * 8);
    const dv = viewOf(payload);
    dv.setUint32(4, runs.length >>> 0);
    for (let i = 0; i < runs.length; i += 1) {
      dv.setUint32(8 + i * 8, runs[i].count >>> 0);
      if (version === 1) dv.setInt32(12 + i * 8, runs[i].offset);
      else dv.setUint32(12 + i * 8, runs[i].offset >>> 0);
    }
    return makeBox('ctts', payload);
  }

  function buildStsc(layout) {
    const runs = layout.stsc;
    const payload = fullBoxPayload(0, 0, 4 + runs.length * 12);
    const dv = viewOf(payload);
    dv.setUint32(4, runs.length >>> 0);
    for (let i = 0; i < runs.length; i += 1) {
      dv.setUint32(8 + i * 12, runs[i].firstChunk >>> 0);
      dv.setUint32(12 + i * 12, runs[i].samplesPerChunk >>> 0);
      dv.setUint32(16 + i * 12, 1);
    }
    return makeBox('stsc', payload);
  }

  function buildStsz(layout) {
    const count = layout.samples.length;
    if (layout.uniform) {
      const payload = fullBoxPayload(0, 0, 8);
      const dv = viewOf(payload);
      dv.setUint32(4, layout.uniformSize >>> 0);
      dv.setUint32(8, count >>> 0);
      return makeBox('stsz', payload);
    }
    const payload = fullBoxPayload(0, 0, 8 + count * 4);
    const dv = viewOf(payload);
    dv.setUint32(4, 0);
    dv.setUint32(8, count >>> 0);
    for (let i = 0; i < count; i += 1) {
      dv.setUint32(12 + i * 4, layout.samples[i].data.length >>> 0);
    }
    return makeBox('stsz', payload);
  }

  function buildStco(layout, use64) {
    const chunks = layout.chunks;
    if (use64) {
      const payload = fullBoxPayload(0, 0, 4 + chunks.length * 8);
      const dv = viewOf(payload);
      dv.setUint32(4, chunks.length >>> 0);
      for (let i = 0; i < chunks.length; i += 1) {
        setU64(dv, 8 + i * 8, layout.chunkOffsets[i]);
      }
      return makeBox('co64', payload);
    }
    const payload = fullBoxPayload(0, 0, 4 + chunks.length * 4);
    const dv = viewOf(payload);
    dv.setUint32(4, chunks.length >>> 0);
    for (let i = 0; i < chunks.length; i += 1) {
      dv.setUint32(8 + i * 4, layout.chunkOffsets[i] >>> 0);
    }
    return makeBox('stco', payload);
  }

  function buildStss(layout) {
    const numbers = layout.stss;
    const payload = fullBoxPayload(0, 0, 4 + numbers.length * 4);
    const dv = viewOf(payload);
    dv.setUint32(4, numbers.length >>> 0);
    for (let i = 0; i < numbers.length; i += 1) dv.setUint32(8 + i * 4, numbers[i] >>> 0);
    return makeBox('stss', payload);
  }

  function buildStbl(layout, use64) {
    const parts = [layout.stsd];
    parts.push(buildStts(layout));
    if (layout.ctts) parts.push(buildCtts(layout));
    parts.push(buildStsc(layout));
    parts.push(buildStsz(layout));
    parts.push(buildStco(layout, use64));
    if (layout.stss) parts.push(buildStss(layout));
    return makeBox('stbl', concatBytes(parts));
  }

  function buildTrak(layout, use64, trackId, movieDuration) {
    const dinf = buildDinf();
    const mediaHeader = layout.type === 'video' ? buildVmhd() : buildSmhd();
    const minf = makeBox('minf', concatBytes([mediaHeader, dinf, buildStbl(layout, use64)]));
    const mdia = makeBox('mdia', concatBytes([
      buildMdhd(layout),
      buildHdlr(layout.type),
      minf
    ]));
    return makeBox('trak', concatBytes([
      buildTkhd(layout, trackId, movieDuration),
      mdia
    ]));
  }

  function buildMdatHeader(payloadSize, use64) {
    if (use64) {
      const header = new Uint8Array(16);
      writeType(header, 4, 'mdat');
      const dv = viewOf(header);
      dv.setUint32(0, 1);
      setU64(dv, 8, payloadSize + 16);
      return header;
    }
    const header = new Uint8Array(8);
    writeType(header, 4, 'mdat');
    viewOf(header).setUint32(0, payloadSize + 8);
    return header;
  }

  function buildParts(tracks, opts) {
    try {
      const options = opts || {};
      const chunkSeconds = Number(options.chunkSeconds) > 0
        ? Number(options.chunkSeconds)
        : DEFAULT_CHUNK_SECONDS;
      const layouts = normalizeTracks(tracks);

      let payloadSize = 0;
      for (let i = 0; i < layouts.length; i += 1) {
        chunkTrack(layouts[i], chunkSeconds);
        buildTables(layouts[i]);
        const samples = layouts[i].samples;
        for (let s = 0; s < samples.length; s += 1) payloadSize += samples[s].data.length;
      }

      const merged = mergeChunks(layouts);

      let use64 = false;
      let moovBytes = moovSize(layouts, false);
      let payloadStart = FTYP_SIZE + moovBytes + 8;
      if (payloadSize + 8 > U32_MAX || payloadStart + payloadSize > U32_MAX) {
        use64 = true;
        moovBytes = moovSize(layouts, true);
        payloadStart = FTYP_SIZE + moovBytes + 16;
      }

      let cursor = payloadStart;
      for (let i = 0; i < merged.length; i += 1) {
        const entry = merged[i];
        const layout = layouts[entry.layout];
        const chunk = entry.chunk;
        chunk.offset = cursor;
        layout.chunkOffsets.push(cursor);
        for (let s = chunk.start; s < chunk.start + chunk.count; s += 1) {
          cursor += layout.samples[s].data.length;
        }
      }
      if (cursor !== payloadStart + payloadSize) throw new Error('invalid-layout');

      let movieDuration = 0;
      for (let i = 0; i < layouts.length; i += 1) {
        const seconds = layouts[i].durationSeconds;
        if (seconds > movieDuration) movieDuration = seconds;
      }
      const movieDurationTicks = Math.min(U32_MAX, Math.max(0, Math.round(movieDuration * MOVIE_TIMESCALE)));

      const parts = [];
      const ftyp = buildFtyp();
      const moovParts = [buildMvhd(MOVIE_TIMESCALE, movieDurationTicks, layouts.length + 1)];
      for (let i = 0; i < layouts.length; i += 1) {
        const seconds = layouts[i].durationSeconds;
        const tkhdDuration = Math.min(U32_MAX, Math.max(0, Math.round(seconds * MOVIE_TIMESCALE)));
        moovParts.push(buildTrak(layouts[i], use64, i + 1, tkhdDuration));
      }
      const moov = makeBox('moov', concatBytes(moovParts));
      if (ftyp.length !== FTYP_SIZE || moov.length !== moovBytes) {
        throw new Error('invalid-layout');
      }
      parts.push(concatBytes([ftyp, moov, buildMdatHeader(payloadSize, use64)]));

      for (let i = 0; i < merged.length; i += 1) {
        const entry = merged[i];
        const layout = layouts[entry.layout];
        const chunk = entry.chunk;
        for (let s = chunk.start; s < chunk.start + chunk.count; s += 1) {
          parts.push(layout.samples[s].data);
        }
      }

      let total = 0;
      for (let i = 0; i < parts.length; i += 1) total += parts[i].length;
      return { ok: true, parts, size: total, mime: 'video/mp4' };
    } catch (error) {
      return { ok: false, error: messageOf(error), parts: [], size: 0, mime: 'video/mp4' };
    }
  }

  function build(tracks, opts) {
    const built = buildParts(tracks, opts);
    if (!built.ok) return { ok: false, error: built.error };
    const out = new Uint8Array(built.size);
    let offset = 0;
    for (let i = 0; i < built.parts.length; i += 1) {
      out.set(built.parts[i], offset);
      offset += built.parts[i].length;
    }
    if (offset !== built.size) return { ok: false, error: 'invalid-layout' };
    return { ok: true, bytes: out };
  }

  function merge(inputs, opts) {
    try {
      if (!Array.isArray(inputs) || !inputs.length) return { ok: false, error: 'no-inputs' };
      const tracks = [];
      for (let i = 0; i < inputs.length; i += 1) {
        const parsed = parse(inputs[i]);
        if (!parsed.ok) {
          return { ok: false, error: 'input-' + (i + 1) + '-' + parsed.error };
        }
        for (let t = 0; t < parsed.tracks.length; t += 1) tracks.push(parsed.tracks[t]);
      }
      if (!tracks.length) return { ok: false, error: 'no-tracks' };
      return build(tracks, opts);
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  const api = {
    isMp4,
    parse,
    trackInfo,
    build,
    buildParts,
    merge,
    sampleOffsets
  };
  root.LinkDragMp4 = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
