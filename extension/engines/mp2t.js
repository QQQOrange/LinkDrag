/**
 * MPEG-TS demuxer for HLS segments.
 *
 * Turns the contents of one or more MPEG-TS segments into AVC/AAC track data
 * that can be written into a progressive MP4 by extension/engines/mp4.js.
 * The code is dependency free and uses no browser APIs, so the same file runs
 * in a service worker through importScripts() and in Node through require().
 *
 * Supported elementary streams:
 *   - stream_type 0x1B: H.264/AVC (Annex-B converted to AVCC)
 *   - stream_type 0x0F: AAC in ADTS (headers stripped)
 * HEVC (0x24) is detected but not parsed; when a transport stream contains
 * only HEVC video the caller receives reason 'unsupported-codec'.
 */
(function (root) {
  'use strict';

  var TS_PACKET_SIZE = 188;
  var PTS_WRAP = 8589934592;
  var PTS_HALF = 4294967296;
  var MAX_SAMPLE_DURATION = 3000;
  var SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000, 7350
  ];

  // --------------------------------------------------------------- utilities

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function bytesFrom(value) {
    if (!value) return null;
    if (value instanceof Uint8Array) return value;
    if (typeof ArrayBuffer !== 'undefined') {
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
    }
    if (Object.prototype.toString.call(value) === '[object Uint8Array]') {
      return new Uint8Array(value);
    }
    return null;
  }

  function plainBytesFrom(values) {
    if (!values || !values.length) return null;
    var out = new Uint8Array(values.length);
    for (var i = 0; i < values.length; i += 1) {
      var value = values[i];
      if (typeof value !== 'number' || value < 0 || value > 255) return null;
      out[i] = value;
    }
    return out;
  }

  function normalizeSegments(input) {
    if (Array.isArray(input)) {
      if (!input.length) return [];
      if (typeof input[0] === 'number') {
        var single = plainBytesFrom(input);
        return single ? [single] : [];
      }
      var list = [];
      for (var i = 0; i < input.length; i += 1) {
        var bytes = bytesFrom(input[i]);
        if (bytes && bytes.length) list.push(bytes);
      }
      return list;
    }
    var one = bytesFrom(input);
    return one && one.length ? [one] : [];
  }

  function concatBytes(parts) {
    if (!parts || !parts.length) return new Uint8Array(0);
    if (parts.length === 1) return parts[0];
    var total = 0;
    for (var i = 0; i < parts.length; i += 1) total += parts[i].length;
    var out = new Uint8Array(total);
    var offset = 0;
    for (var j = 0; j < parts.length; j += 1) {
      out.set(parts[j], offset);
      offset += parts[j].length;
    }
    return out;
  }

  function writeU16(target, offset, value) {
    target[offset] = (value >>> 8) & 0xff;
    target[offset + 1] = value & 0xff;
  }

  function writeU32(target, offset, value) {
    target[offset] = (value >>> 24) & 0xff;
    target[offset + 1] = (value >>> 16) & 0xff;
    target[offset + 2] = (value >>> 8) & 0xff;
    target[offset + 3] = value & 0xff;
  }

  function u32Bytes(value) {
    var out = new Uint8Array(4);
    writeU32(out, 0, value);
    return out;
  }

  function hex2(value) {
    var text = (value & 0xff).toString(16);
    return text.length < 2 ? '0' + text : text;
  }

  function asciiBox(type, payload) {
    var size = 8 + payload.length;
    var out = new Uint8Array(size);
    writeU32(out, 0, size);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    out.set(payload, 8);
    return out;
  }

  // ------------------------------------------------------------ TS discovery

  /**
   * Detect the packet layout of one TS segment.
   * Supports classic 188-byte packets and 192-byte packets, including the
   * four-byte timestamp prefix used by M2TS files.
   */
  function detectLayout(bytes) {
    if (!bytes || bytes.length < TS_PACKET_SIZE) return null;
    var candidates = [
      { offset: 0, stride: 188 },
      { offset: 0, stride: 192 },
      { offset: 4, stride: 192 }
    ];
    var best = null;
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      if (candidate.offset + TS_PACKET_SIZE > bytes.length) continue;
      if (bytes[candidate.offset] !== 0x47) continue;
      var count = 0;
      var pos = candidate.offset;
      while (pos + TS_PACKET_SIZE <= bytes.length && count < 8) {
        if (bytes[pos] !== 0x47) break;
        count += 1;
        pos += candidate.stride;
      }
      var required = bytes.length >= candidate.offset + candidate.stride + TS_PACKET_SIZE ? 2 : 1;
      if (count < required) continue;
      if (!best || count > best.count) {
        best = { offset: candidate.offset, stride: candidate.stride, count: count };
      }
    }
    if (!best) return null;
    return { offset: best.offset, stride: best.stride };
  }

  /** probe(bytes) -> boolean. */
  function probe(input) {
    var segments = normalizeSegments(input);
    if (!segments.length) return false;
    var bytes = segments[0];
    if (!bytes || bytes.length < TS_PACKET_SIZE) return false;
    if (bytes[0] !== 0x47) return false;
    if (bytes.length >= TS_PACKET_SIZE * 2) {
      var stride = 0;
      if (bytes[188] === 0x47) stride = 188;
      else if (bytes.length > 192 && bytes[192] === 0x47) stride = 192;
      if (!stride) return false;
      if (bytes.length >= stride * 3 && bytes[stride * 2] !== 0x47) return false;
    }
    return true;
  }

  /**
   * Walk TS packets. The payload is passed as offsets into the original
   * segment so the hot path does not allocate sub-arrays.
   */
  function forEachPacket(bytes, layout, visit) {
    var lastStart = bytes.length - TS_PACKET_SIZE;
    var pos = layout.offset;
    while (pos <= lastStart) {
      if (bytes[pos] !== 0x47) {
        var found = -1;
        var stop = Math.min(pos + layout.stride, lastStart);
        for (var scan = pos + 1; scan <= stop; scan += 1) {
          if (bytes[scan] === 0x47) { found = scan; break; }
        }
        if (found < 0) { pos += layout.stride; continue; }
        pos = found;
        continue;
      }

      var flags1 = bytes[pos + 1];
      var pid = ((flags1 & 0x1f) << 8) | bytes[pos + 2];
      var pusi = (flags1 & 0x40) !== 0;
      var flags3 = bytes[pos + 3];
      var afc = (flags3 >> 4) & 3;
      if (afc !== 0) {
        var payloadStart = pos + 4;
        if (afc & 2) payloadStart = pos + 5 + bytes[pos + 4];
        var payloadEnd = pos + TS_PACKET_SIZE;
        if ((afc & 1) && payloadStart < payloadEnd) {
          visit(pid, pusi, flags3 & 0x0f, bytes, payloadStart, payloadEnd);
        }
      }
      pos += layout.stride;
    }
  }

  // --------------------------------------------------------------- PAT / PMT

  function splitPsiSections(payload) {
    var sections = [];
    if (!payload || payload.length < 4) return sections;
    var pointer = payload[0];
    var pos = 1 + pointer;
    while (pos + 3 <= payload.length) {
      var tableId = payload[pos];
      if (tableId === 0xff) break;
      var sectionLength = ((payload[pos + 1] & 0x0f) << 8) | payload[pos + 2];
      if (sectionLength < 9 || pos + 3 + sectionLength > payload.length) break;
      sections.push(payload.subarray(pos, pos + 3 + sectionLength));
      pos += 3 + sectionLength;
    }
    return sections;
  }

  function parsePatSection(section) {
    if (!section || section.length < 12 || section[0] !== 0x00) return -1;
    var sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    var end = Math.min(section.length, 3 + sectionLength) - 4;
    var pos = 8;
    while (pos + 4 <= end) {
      var programNumber = (section[pos] << 8) | section[pos + 1];
      var pid = ((section[pos + 2] & 0x1f) << 8) | section[pos + 3];
      if (programNumber !== 0) return pid;
      pos += 4;
    }
    return -1;
  }

  function parsePmtSection(section, info) {
    if (!section || section.length < 16 || section[0] !== 0x02) return false;
    var sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    var end = Math.min(section.length, 3 + sectionLength) - 4;
    if (end < 12) return false;
    var programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
    var pos = 12 + programInfoLength;
    var found = false;
    while (pos + 5 <= end) {
      var streamType = section[pos];
      var pid = ((section[pos + 1] & 0x1f) << 8) | section[pos + 2];
      var esInfoLength = ((section[pos + 3] & 0x0f) << 8) | section[pos + 4];
      if (streamType === 0x1b) {
        if (info.videoPid < 0) info.videoPid = pid;
        info.hasAvc = true;
        found = true;
      } else if (streamType === 0x0f) {
        if (info.audioPid < 0) info.audioPid = pid;
        info.hasAac = true;
        found = true;
      } else if (streamType === 0x24) {
        info.hasHevc = true;
        found = true;
      }
      pos += 5 + esInfoLength;
    }
    return found;
  }

  function sniffPesStreams(segments, layouts, info) {
    for (var i = 0; i < segments.length; i += 1) {
      var layout = layouts[i];
      if (!layout) continue;
      forEachPacket(segments[i], layout, function (pid, pusi, cc, bytes, start, end) {
        if (!pusi || end - start < 4) return;
        if (bytes[start] !== 0x00 || bytes[start + 1] !== 0x00 || bytes[start + 2] !== 0x01) return;
        var streamId = bytes[start + 3];
        if (streamId >= 0xe0 && streamId <= 0xef) {
          if (info.videoPid < 0) info.videoPid = pid;
          info.hasAvc = true;
        } else if (streamId >= 0xc0 && streamId <= 0xdf) {
          if (info.audioPid < 0) info.audioPid = pid;
          info.hasAac = true;
        }
      });
      if (info.videoPid >= 0 && info.audioPid >= 0) break;
    }
  }

  function findStreamInfo(segments, layouts) {
    var info = {
      pmtPid: -1,
      videoPid: -1,
      audioPid: -1,
      hasAvc: false,
      hasAac: false,
      hasHevc: false
    };

    // A PAT can appear anywhere in the playlist; the first program wins.
    for (var i = 0; i < segments.length && info.pmtPid < 0; i += 1) {
      var layout = layouts[i];
      if (!layout) continue;
      forEachPacket(segments[i], layout, function (pid, pusi, cc, bytes, start, end) {
        if (info.pmtPid >= 0 || pid !== 0 || !pusi) return;
        var sections = splitPsiSections(bytes.subarray(start, end));
        for (var s = 0; s < sections.length; s += 1) {
          var pmtPid = parsePatSection(sections[s]);
          if (pmtPid >= 0) { info.pmtPid = pmtPid; break; }
        }
      });
    }

    if (info.pmtPid >= 0) {
      var stop = false;
      for (var j = 0; j < segments.length && !stop; j += 1) {
        var pmtLayout = layouts[j];
        if (!pmtLayout) continue;
        forEachPacket(segments[j], pmtLayout, function (pid, pusi, cc, bytes, start, end) {
          if (stop || pid !== info.pmtPid || !pusi) return;
          var sections = splitPsiSections(bytes.subarray(start, end));
          for (var s = 0; s < sections.length; s += 1) {
            if (parsePmtSection(sections[s], info)) {
              stop = true;
              break;
            }
          }
        });
      }
    } else {
      // Without a PAT/PMT, identify the first video and audio PES streams by
      // their stream_id. This keeps simple transport streams demuxable.
      sniffPesStreams(segments, layouts, info);
    }

    return info;
  }

  // ------------------------------------------------------------------- PES

  function readTimestamp(bytes, offset) {
    if (offset + 5 > bytes.length) return null;
    var b0 = bytes[offset];
    var b2 = bytes[offset + 2];
    var b4 = bytes[offset + 4];
    if ((b0 & 1) === 0 || (b2 & 1) === 0 || (b4 & 1) === 0) return null;
    return ((b0 >> 1) & 7) * 1073741824 +
      bytes[offset + 1] * 4194304 +
      ((b2 >> 1) & 0x7f) * 32768 +
      bytes[offset + 3] * 128 +
      (b4 >> 1);
  }

  function createTimestampUnwrapper() {
    var offset = 0;
    var last = null;
    return function (raw) {
      var value = raw + offset;
      if (last !== null) {
        if (value < last - PTS_HALF) {
          offset += PTS_WRAP;
          value = raw + offset;
        } else if (value > last + PTS_HALF) {
          offset -= PTS_WRAP;
          value = raw + offset;
        }
      }
      last = value;
      return value;
    };
  }

  function parsePesPacket(packet, unwrap) {
    if (packet.length < 9) return null;
    if (packet[0] !== 0x00 || packet[1] !== 0x00 || packet[2] !== 0x01) return null;
    var streamId = packet[3];
    var isVideo = streamId >= 0xe0 && streamId <= 0xef;
    var isAudio = streamId >= 0xc0 && streamId <= 0xdf;
    if (!isVideo && !isAudio) return null;
    if ((packet[6] & 0xc0) !== 0x80) return null;

    var packetLength = (packet[4] << 8) | packet[5];
    var end = packet.length;
    if (packetLength > 0) end = Math.min(end, 6 + packetLength);
    var flags = packet[7];
    var headerLength = packet[8];
    var start = 9 + headerLength;
    if (start > end) return null;

    var rawPts = null;
    var rawDts = null;
    if (flags & 0x80) rawPts = readTimestamp(packet, 9);
    if (flags & 0x40) rawDts = readTimestamp(packet, 14);
    var pts = rawPts === null ? null : unwrap(rawPts);
    var dts = rawDts === null ? null : unwrap(rawDts);
    if (pts === null) pts = dts;
    if (dts === null) dts = pts;

    return {
      payload: packet.subarray(start, end),
      pts: pts,
      dts: dts
    };
  }

  function concatPesParts(parts) {
    if (!parts.length) return null;
    if (parts.length === 1) return parts[0];
    return concatBytes(parts);
  }

  /**
   * Reassemble PES packets for one PID across all segments.
   * Every returned chunk keeps its PTS/DTS; the payloads are concatenated
   * later into the continuous elementary stream.
   */
  function collectPesChunks(segments, layouts, pid) {
    var chunks = [];
    var unwrap = createTimestampUnwrapper();

    function flush(state) {
      if (!state.parts.length) {
        state.active = false;
        return;
      }
      var packet = concatPesParts(state.parts);
      state.parts = [];
      state.active = false;
      if (!packet || !packet.length) return;
      var parsed = parsePesPacket(packet, unwrap);
      if (parsed && parsed.payload.length) chunks.push(parsed);
    }

    for (var i = 0; i < segments.length; i += 1) {
      var layout = layouts[i];
      if (!layout) continue;
      var state = { parts: [], active: false, lastCC: null };
      forEachPacket(segments[i], layout, function (packetPid, pusi, cc, bytes, start, end) {
        if (packetPid !== pid) return;
        if (state.lastCC !== null) {
          if (cc === state.lastCC) return; // duplicate packet
          if (cc !== ((state.lastCC + 1) & 0x0f)) {
            // A lost packet would corrupt the current PES; start over at the
            // next payload unit start.
            state.parts = [];
            state.active = false;
          }
        }
        state.lastCC = cc;
        if (pusi) {
          flush(state);
          state.parts = [bytes.subarray(start, end)];
          state.active = true;
        } else if (state.active) {
          state.parts.push(bytes.subarray(start, end));
        }
      });
      flush(state);
    }
    return chunks;
  }

  function normalizeChunkTimes(chunks) {
    var lastDts = null;
    var delta = 0;
    for (var i = 0; i < chunks.length; i += 1) {
      var chunk = chunks[i];
      if (!isFiniteNumber(chunk.dts)) {
        chunk.dts = lastDts === null ? 0 : lastDts + (delta > 0 ? delta : MAX_SAMPLE_DURATION);
      }
      if (!isFiniteNumber(chunk.pts)) chunk.pts = chunk.dts;
      if (lastDts !== null) {
        var diff = chunk.dts - lastDts;
        if (diff > 0) delta = diff;
      }
      lastDts = chunk.dts;
    }
  }

  function joinTrackChunks(chunks) {
    var total = 0;
    for (var i = 0; i < chunks.length; i += 1) total += chunks[i].payload.length;
    var bytes = new Uint8Array(total);
    var offset = 0;
    for (var j = 0; j < chunks.length; j += 1) {
      var chunk = chunks[j];
      bytes.set(chunk.payload, offset);
      chunk.start = offset;
      chunk.end = offset + chunk.payload.length;
      offset += chunk.payload.length;
      chunk.payload = null;
    }
    return bytes;
  }

  function findChunkAt(chunks, offset) {
    if (!chunks.length) return null;
    var low = 0;
    var high = chunks.length - 1;
    while (low <= high) {
      var mid = (low + high) >> 1;
      if (offset < chunks[mid].start) high = mid - 1;
      else if (offset >= chunks[mid].end) low = mid + 1;
      else return chunks[mid];
    }
    if (offset < chunks[0].start) return chunks[0];
    return chunks[chunks.length - 1];
  }

  // -------------------------------------------------------------- H.264 NAL

  function removeEmulationPrevention(bytes) {
    var out = new Uint8Array(bytes.length);
    var length = 0;
    var zeros = 0;
    for (var i = 0; i < bytes.length; i += 1) {
      var value = bytes[i];
      if (zeros >= 2 && value === 3) {
        zeros = 0;
        continue;
      }
      out[length] = value;
      length += 1;
      if (value === 0) zeros += 1;
      else zeros = 0;
    }
    return out.subarray(0, length);
  }

  function pushNal(bytes, start, end, output) {
    while (end > start && bytes[end - 1] === 0) end -= 1;
    if (end <= start) return;
    var data = bytes.subarray(start, end);
    output.push({
      type: data[0] & 0x1f,
      start: start,
      end: end,
      data: data
    });
  }

  function scanNals(bytes) {
    var nals = [];
    var length = bytes.length;
    var firstStart = -1;
    var i = 0;
    while (i + 3 <= length) {
      if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
        firstStart = i + 3;
        break;
      }
      i += 1;
    }
    if (firstStart < 0) return nals;

    var nalStart = firstStart;
    var pos = firstStart;
    while (pos + 3 <= length) {
      if (bytes[pos] === 0 && bytes[pos + 1] === 0 && bytes[pos + 2] === 1) {
        pushNal(bytes, nalStart, pos, nals);
        nalStart = pos + 3;
        pos = nalStart;
      } else {
        pos += 1;
      }
    }
    if (nalStart < length) pushNal(bytes, nalStart, length, nals);
    return nals;
  }

  function BitReader(bytes) {
    this.bytes = bytes;
    this.position = 0;
    this.length = bytes.length * 8;
  }

  BitReader.prototype.readBit = function () {
    if (this.position >= this.length) throw new Error('bitstream-eof');
    var byteIndex = this.position >> 3;
    var shift = 7 - (this.position & 7);
    this.position += 1;
    return (this.bytes[byteIndex] >> shift) & 1;
  };

  BitReader.prototype.readBits = function (count) {
    var value = 0;
    for (var i = 0; i < count; i += 1) value = value * 2 + this.readBit();
    return value;
  };

  BitReader.prototype.readUe = function () {
    var zeros = 0;
    while (this.readBit() === 0) {
      zeros += 1;
      if (zeros > 31) throw new Error('invalid-exp-golomb');
    }
    var value = Math.pow(2, zeros) - 1;
    if (zeros > 0) value += this.readBits(zeros);
    return value;
  };

  BitReader.prototype.readSe = function () {
    var code = this.readUe();
    if (code & 1) return (code + 1) / 2;
    return -(code / 2);
  };

  function firstMbInSlice(data) {
    if (!data || data.length < 2) return 0;
    try {
      var reader = new BitReader(removeEmulationPrevention(data.subarray(1)));
      return reader.readUe();
    } catch (error) {
      return 0;
    }
  }

  function isHighProfile(profile) {
    return profile === 100 || profile === 110 || profile === 122 || profile === 244 ||
      profile === 44 || profile === 83 || profile === 86 || profile === 118 ||
      profile === 128 || profile === 138 || profile === 139 || profile === 134 ||
      profile === 135;
  }

  /**
   * Parse the geometry and codec parameters out of an SPS NAL unit
   * (including the one-byte NAL header). Cropping is applied because the tkhd
   * and the avc1 sample entry need the display size, not the macroblock size.
   */
  function parseSps(nal) {
    if (!nal || nal.length < 5) return null;
    var profile = nal[1];
    var constraints = nal[2];
    var level = nal[3];
    var rbsp = removeEmulationPrevention(nal.subarray(1));
    var reader = new BitReader(rbsp);
    try {
      reader.readBits(8); // profile_idc
      reader.readBits(8); // constraint flags
      reader.readBits(8); // level_idc
      var spsId = reader.readUe();
      var chromaFormatIdc = 1;
      var separateColourPlane = 0;

      if (isHighProfile(profile)) {
        chromaFormatIdc = reader.readUe();
        if (chromaFormatIdc === 3) separateColourPlane = reader.readBit();
        reader.readUe(); // bit_depth_luma_minus8
        reader.readUe(); // bit_depth_chroma_minus8
        reader.readBit(); // qpprime_y_zero_transform_bypass_flag
        if (reader.readBit()) {
          var lists = chromaFormatIdc !== 3 ? 8 : 12;
          for (var list = 0; list < lists; list += 1) {
            if (!reader.readBit()) continue;
            var size = list < 6 ? 16 : 64;
            var lastScale = 8;
            var nextScale = 8;
            for (var j = 0; j < size; j += 1) {
              if (nextScale !== 0) {
                var delta = reader.readSe();
                nextScale = (lastScale + delta + 256) % 256;
              }
              if (nextScale !== 0) lastScale = nextScale;
            }
          }
        }
      }

      reader.readUe(); // log2_max_frame_num_minus4
      var pocType = reader.readUe();
      if (pocType === 0) {
        reader.readUe();
      } else if (pocType === 1) {
        reader.readBit();
        reader.readSe();
        reader.readSe();
        var cycle = reader.readUe();
        for (var c = 0; c < cycle; c += 1) reader.readSe();
      }

      reader.readUe(); // max_num_ref_frames
      reader.readBit(); // gaps_in_frame_num_value_allowed_flag
      var widthMbs = reader.readUe() + 1;
      var heightMapUnits = reader.readUe() + 1;
      var frameMbsOnly = reader.readBit();
      if (!frameMbsOnly) reader.readBit(); // mb_adaptive_frame_field_flag
      reader.readBit(); // direct_8x8_inference_flag

      var cropLeft = 0;
      var cropRight = 0;
      var cropTop = 0;
      var cropBottom = 0;
      if (reader.readBit()) {
        cropLeft = reader.readUe();
        cropRight = reader.readUe();
        cropTop = reader.readUe();
        cropBottom = reader.readUe();
      }

      var chromaArrayType = separateColourPlane ? 0 : chromaFormatIdc;
      var subWidth = 1;
      var subHeight = 1;
      if (chromaArrayType === 1) {
        subWidth = 2;
        subHeight = 2;
      } else if (chromaArrayType === 2) {
        subWidth = 2;
        subHeight = 1;
      }
      var cropUnitX = subWidth;
      var cropUnitY = subHeight * (2 - frameMbsOnly);
      var width = widthMbs * 16 - cropUnitX * (cropLeft + cropRight);
      var height = (2 - frameMbsOnly) * heightMapUnits * 16 - cropUnitY * (cropTop + cropBottom);
      if (!(width > 0) || !(height > 0)) return null;

      return {
        profile: profile,
        constraints: constraints,
        level: level,
        spsId: spsId,
        width: width,
        height: height
      };
    } catch (error) {
      return null;
    }
  }

  // -------------------------------------------------------------- H.264 AUs

  function makeAccessUnit(nals) {
    if (!nals.length) return null;
    return { start: nals[0].start, nals: nals };
  }

  function groupByAud(nals) {
    var units = [];
    var current = null;
    for (var i = 0; i < nals.length; i += 1) {
      var nal = nals[i];
      if (nal.type === 9) {
        if (current) {
          var previous = makeAccessUnit(current);
          if (previous) units.push(previous);
        }
        current = [nal];
      } else {
        if (!current) current = [];
        current.push(nal);
      }
    }
    if (current) {
      var last = makeAccessUnit(current);
      if (last) units.push(last);
    }
    return units;
  }

  function groupBySlices(nals) {
    var units = [];
    var current = null;
    var currentHasVcl = false;
    var pending = [];
    for (var i = 0; i < nals.length; i += 1) {
      var nal = nals[i];
      var type = nal.type;
      var isVcl = type >= 1 && type <= 5;
      if (!isVcl) {
        if (!current) current = [];
        if (currentHasVcl) pending.push(nal);
        else current.push(nal);
        continue;
      }

      var startsNew = false;
      if (currentHasVcl && (type === 1 || type === 5)) {
        startsNew = firstMbInSlice(nal.data) === 0;
      }
      if (startsNew) {
        var previous = makeAccessUnit(current);
        if (previous) units.push(previous);
        current = pending.slice();
        pending = [];
        currentHasVcl = false;
      }
      if (!current) current = [];
      current.push(nal);
      currentHasVcl = true;
    }
    if (current) {
      var last = makeAccessUnit(current);
      if (last) units.push(last);
    }
    return units;
  }

  function groupAccessUnits(nals) {
    var hasAud = false;
    for (var i = 0; i < nals.length; i += 1) {
      if (nals[i].type === 9) { hasAud = true; break; }
    }
    return hasAud ? groupByAud(nals) : groupBySlices(nals);
  }

  function addUniqueNal(list, seen, nal) {
    var key = '';
    for (var i = 0; i < nal.data.length; i += 1) {
      key += (nal.data[i] < 16 ? '0' : '') + nal.data[i].toString(16);
    }
    if (seen[key]) return;
    seen[key] = true;
    list.push(nal);
  }

  function buildAvcC(spsList, ppsList) {
    if (!spsList.length || !ppsList.length) return null;
    if (spsList[0].data.length < 4) return null;
    var spsCount = Math.min(spsList.length, 31);
    var ppsCount = Math.min(ppsList.length, 255);
    var size = 6 + 1;
    for (var i = 0; i < spsCount; i += 1) size += 2 + spsList[i].data.length;
    for (var j = 0; j < ppsCount; j += 1) size += 2 + ppsList[j].data.length;

    var payload = new Uint8Array(size);
    var first = spsList[0].data;
    payload[0] = 1;
    payload[1] = first[1];
    payload[2] = first[2];
    payload[3] = first[3];
    payload[4] = 0xff; // reserved bits plus lengthSizeMinusOne = 3 (4 bytes)
    payload[5] = 0xe0 | spsCount;
    var offset = 6;
    for (var s = 0; s < spsCount; s += 1) {
      var sps = spsList[s].data;
      writeU16(payload, offset, sps.length);
      payload.set(sps, offset + 2);
      offset += 2 + sps.length;
    }
    payload[offset] = ppsCount;
    offset += 1;
    for (var p = 0; p < ppsCount; p += 1) {
      var pps = ppsList[p].data;
      writeU16(payload, offset, pps.length);
      payload.set(pps, offset + 2);
      offset += 2 + pps.length;
    }
    return asciiBox('avcC', payload);
  }

  function buildVideoStsd(width, height, avcC) {
    var payload = new Uint8Array(78);
    writeU16(payload, 6, 1); // data_reference_index
    writeU16(payload, 24, Math.max(0, Math.min(65535, Math.round(width))));
    writeU16(payload, 26, Math.max(0, Math.min(65535, Math.round(height))));
    writeU32(payload, 28, 0x00480000); // 72 dpi
    writeU32(payload, 32, 0x00480000);
    writeU16(payload, 40, 1); // frame_count
    writeU16(payload, 74, 0x0018); // depth
    writeU16(payload, 76, 0xffff); // pre_defined = -1
    var entry = asciiBox('avc1', concatBytes([payload, avcC]));
    var stsdPayload = concatBytes([new Uint8Array(4), u32Bytes(1), entry]);
    return asciiBox('stsd', stsdPayload);
  }

  function buildVideoTrack(bytes, chunks) {
    var nals = scanNals(bytes);
    if (!nals.length) return null;

    var spsList = [];
    var ppsList = [];
    var spsSeen = {};
    var ppsSeen = {};
    for (var i = 0; i < nals.length; i += 1) {
      if (nals[i].type === 7) addUniqueNal(spsList, spsSeen, nals[i]);
      else if (nals[i].type === 8) addUniqueNal(ppsList, ppsSeen, nals[i]);
    }
    if (!spsList.length || !ppsList.length) return null;
    var sps = parseSps(spsList[0].data);
    if (!sps) return null;

    var units = groupAccessUnits(nals);
    var frames = [];
    for (var u = 0; u < units.length; u += 1) {
      var unit = units[u];
      var pieces = [];
      var dataLength = 0;
      var hasVcl = false;
      var sync = false;
      for (var n = 0; n < unit.nals.length; n += 1) {
        var nal = unit.nals[n];
        var type = nal.type;
        if (type === 7 || type === 8 || type === 9) continue;
        if (type >= 1 && type <= 5) hasVcl = true;
        if (type === 5) sync = true;
        pieces.push(nal.data);
        dataLength += 4 + nal.data.length;
      }
      if (!hasVcl || !pieces.length) continue;
      var data = new Uint8Array(dataLength);
      var offset = 0;
      for (var p = 0; p < pieces.length; p += 1) {
        writeU32(data, offset, pieces[p].length);
        data.set(pieces[p], offset + 4);
        offset += 4 + pieces[p].length;
      }
      frames.push({
        data: data,
        sync: sync,
        chunk: findChunkAt(chunks, unit.start)
      });
    }
    if (!frames.length) return null;

    // Map every access unit to the timestamp of the PES chunk that contains
    // its first byte. A PES packet can start in the middle of an access unit,
    // so byte ranges are more reliable than a one-PES-per-frame assumption.
    var previousDts = null;
    var lastDelta = MAX_SAMPLE_DURATION;
    for (var f = 0; f < frames.length; f += 1) {
      var frame = frames[f];
      var chunk = frame.chunk;
      var dts = chunk && isFiniteNumber(chunk.dts) ? chunk.dts : null;
      var pts = chunk && isFiniteNumber(chunk.pts) ? chunk.pts : null;
      if (dts === null) dts = previousDts === null ? 0 : previousDts + lastDelta;
      if (pts === null) pts = dts;
      if (previousDts !== null && dts <= previousDts) {
        dts = previousDts + lastDelta;
        pts = dts;
      }
      if (previousDts !== null) {
        var step = dts - previousDts;
        if (step > 0) lastDelta = step;
      }
      frame.dts = dts;
      frame.pts = pts;
      previousDts = dts;
    }

    var rawCts = [];
    var samples = new Array(frames.length);
    var totalTicks = 0;
    for (var s = 0; s < frames.length; s += 1) {
      var current = frames[s];
      var duration;
      if (s + 1 < frames.length) {
        duration = frames[s + 1].dts - current.dts;
        if (!(duration > 0)) duration = lastDelta;
      } else {
        duration = lastDelta;
      }
      duration = Math.max(1, Math.round(duration));
      rawCts.push(current.pts - current.dts);
      samples[s] = {
        data: current.data,
        duration: duration,
        cts: 0,
        sync: current.sync
      };
      totalTicks += duration;
    }

    // Keep composition offsets non-negative for MP4 ctts version 0. B-frame
    // streams need a reorder delay; the first sample is pinned to zero so the
    // track's presentation starts at decode time zero.
    var base = rawCts[0];
    var minCts = 0;
    for (var c = 0; c < rawCts.length; c += 1) {
      rawCts[c] -= base;
      if (rawCts[c] < minCts) minCts = rawCts[c];
    }
    var shift = minCts < 0 ? -minCts : 0;
    for (var k = 0; k < rawCts.length; k += 1) {
      var value = k === 0 ? 0 : rawCts[k] + shift;
      samples[k].cts = Math.round(value);
    }

    var avcC = buildAvcC(spsList, ppsList);
    if (!avcC) return null;
    var stsd = buildVideoStsd(sps.width, sps.height, avcC);
    return {
      type: 'video',
      codec: 'avc1.' + hex2(sps.profile) + hex2(sps.constraints) + hex2(sps.level),
      timescale: 90000,
      width: sps.width,
      height: sps.height,
      stsd: stsd,
      samples: samples
    };
  }

  // ------------------------------------------------------------------- AAC

  function descriptor(tag, body) {
    var lengthBytes = [];
    var remaining = body.length;
    lengthBytes.unshift(remaining & 0x7f);
    remaining = Math.floor(remaining / 128);
    while (remaining > 0) {
      lengthBytes.unshift((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 128);
    }
    var out = new Uint8Array(1 + lengthBytes.length + body.length);
    out[0] = tag;
    out.set(Uint8Array.from(lengthBytes), 1);
    out.set(body, 1 + lengthBytes.length);
    return out;
  }

  function buildEsds(objectType, sampleRateIndex, channels) {
    var asc = new Uint8Array(2);
    asc[0] = ((objectType & 0x1f) << 3) | ((sampleRateIndex & 0x0f) >> 1);
    asc[1] = ((sampleRateIndex & 1) << 7) | ((channels & 0x0f) << 3);
    var dsi = descriptor(0x05, asc);

    var decoderBody = new Uint8Array(13 + dsi.length);
    decoderBody[0] = 0x40; // AAC objectTypeIndication
    decoderBody[1] = 0x15; // streamType 5 (audio), upstream 0, reserved 1
    decoderBody.set(dsi, 13);
    var decoder = descriptor(0x04, decoderBody);
    var sl = descriptor(0x06, new Uint8Array([0x02]));

    var esBody = new Uint8Array(3 + decoder.length + sl.length);
    esBody.set(decoder, 3);
    esBody.set(sl, 3 + decoder.length);
    var es = descriptor(0x03, esBody);
    var payload = new Uint8Array(4 + es.length);
    payload.set(es, 4);
    return asciiBox('esds', payload);
  }

  function buildAudioStsd(sampleRate, channels, objectType, sampleRateIndex) {
    var payload = new Uint8Array(28);
    writeU16(payload, 6, 1); // data_reference_index
    writeU16(payload, 16, Math.max(1, Math.min(65535, channels)));
    writeU16(payload, 18, 16); // samplesize
    writeU32(payload, 24, (Math.round(sampleRate * 65536)) >>> 0);
    var esds = buildEsds(objectType, sampleRateIndex, channels);
    var entry = asciiBox('mp4a', concatBytes([payload, esds]));
    var stsdPayload = concatBytes([new Uint8Array(4), u32Bytes(1), entry]);
    return asciiBox('stsd', stsdPayload);
  }

  function buildAudioTrack(bytes) {
    var frames = [];
    var sampleRate = 0;
    var channels = 0;
    var objectType = 0;
    var sampleRateIndex = 0;
    var pos = 0;
    var length = bytes.length;

    while (pos + 7 <= length) {
      if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xf6) !== 0xf0) {
        pos += 1;
        continue;
      }
      var profile = (bytes[pos + 2] >> 6) & 3;
      var sfi = (bytes[pos + 2] >> 2) & 0x0f;
      var channelConfig = ((bytes[pos + 2] & 1) << 2) | ((bytes[pos + 3] >> 6) & 3);
      var protectionAbsent = bytes[pos + 1] & 1;
      var headerLength = protectionAbsent ? 7 : 9;
      var frameLength = ((bytes[pos + 3] & 3) << 11) |
        (bytes[pos + 4] << 3) |
        (bytes[pos + 5] >> 5);
      var rate = SAMPLE_RATES[sfi];
      if (!rate || frameLength < headerLength || pos + frameLength > length) {
        pos += 1;
        continue;
      }
      if (!sampleRate) {
        sampleRate = rate;
        channels = channelConfig > 0 ? channelConfig : 2;
        objectType = profile + 1;
        sampleRateIndex = sfi;
      }
      frames.push(bytes.subarray(pos + headerLength, pos + frameLength));
      pos += frameLength;
    }

    if (!frames.length || !sampleRate) return null;
    var samples = new Array(frames.length);
    for (var i = 0; i < frames.length; i += 1) {
      samples[i] = {
        data: frames[i],
        duration: 1024,
        cts: 0,
        sync: true
      };
    }
    return {
      type: 'audio',
      codec: 'mp4a.40.' + objectType,
      timescale: sampleRate,
      sampleRate: sampleRate,
      channels: channels,
      stsd: buildAudioStsd(sampleRate, channels, objectType, sampleRateIndex),
      samples: samples
    };
  }

  // ---------------------------------------------------------------- demuxer

  function failure(reason, error) {
    var result = { ok: false, reason: reason, durationSeconds: 0, tracks: [] };
    if (error) {
      result.error = error && error.message ? error.message : String(error);
    }
    return result;
  }

  function demux(input, opts) {
    void opts;
    try {
      var segments = normalizeSegments(input);
      if (!segments.length) return failure('invalid-ts');

      var layouts = new Array(segments.length);
      var valid = 0;
      for (var i = 0; i < segments.length; i += 1) {
        layouts[i] = detectLayout(segments[i]);
        if (layouts[i]) valid += 1;
      }
      if (!valid) return failure('invalid-ts');

      var streams = findStreamInfo(segments, layouts);

      var videoTrack = null;
      if (streams.videoPid >= 0) {
        var videoChunks = collectPesChunks(segments, layouts, streams.videoPid);
        if (videoChunks.length) {
          normalizeChunkTimes(videoChunks);
          videoTrack = buildVideoTrack(joinTrackChunks(videoChunks), videoChunks);
        }
      }

      var audioTrack = null;
      if (streams.audioPid >= 0) {
        var audioChunks = collectPesChunks(segments, layouts, streams.audioPid);
        if (audioChunks.length) {
          normalizeChunkTimes(audioChunks);
          audioTrack = buildAudioTrack(joinTrackChunks(audioChunks));
        }
      }

      if (!videoTrack && streams.hasHevc && !streams.hasAvc) {
        return failure('unsupported-codec');
      }

      var tracks = [];
      if (videoTrack) tracks.push(videoTrack);
      if (audioTrack) tracks.push(audioTrack);
      if (!tracks.length) return failure('no-tracks');

      var durationSeconds = 0;
      if (videoTrack) {
        var videoTicks = 0;
        for (var v = 0; v < videoTrack.samples.length; v += 1) {
          videoTicks += videoTrack.samples[v].duration;
        }
        durationSeconds = Math.max(durationSeconds, videoTicks / videoTrack.timescale);
      }
      if (audioTrack) {
        var audioTicks = 0;
        for (var a = 0; a < audioTrack.samples.length; a += 1) {
          audioTicks += audioTrack.samples[a].duration;
        }
        durationSeconds = Math.max(durationSeconds, audioTicks / audioTrack.timescale);
      }

      return {
        ok: true,
        durationSeconds: Math.round(durationSeconds * 1000) / 1000,
        tracks: tracks
      };
    } catch (error) {
      return failure('invalid-ts', error);
    }
  }

  var api = { probe: probe, demux: demux };
  root.LinkDragMp2t = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
