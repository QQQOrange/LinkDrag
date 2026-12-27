/**
 * HLS playlist planning — pure functions, no browser APIs.
 *
 * A playlist carries more than a list of URIs: byte ranges
 * (`EXT-X-BYTERANGE`), fMP4 init maps (`EXT-X-MAP`), AES-128 keys
 * (`EXT-X-KEY`) and audio renditions (`EXT-X-MEDIA`).  This module turns a
 * playlist into a concrete download plan, and is shared by the service
 * worker, the offscreen downloader and the Node tests.
 */
(function (root) {
  'use strict';

  function absolute(uri, base) {
    const raw = String(uri || '').trim();
    if (!raw) return '';
    try { return new URL(raw, base || undefined).toString(); } catch (e) { return raw; }
  }

  /** Parse `#EXT-X-KEY`-style attribute lists: A=B,C="D,E",F=0x1F */
  function attributes(text) {
    const out = {};
    const source = String(text || '');
    let index = 0;
    while (index < source.length) {
      const equals = source.indexOf('=', index);
      if (equals < 0) break;
      const key = source.slice(index, equals).trim();
      let value = '';
      let cursor = equals + 1;
      if (source[cursor] === '"') {
        const end = source.indexOf('"', cursor + 1);
        value = end < 0 ? source.slice(cursor + 1) : source.slice(cursor + 1, end);
        cursor = end < 0 ? source.length : end + 1;
      } else {
        const comma = source.indexOf(',', cursor);
        value = comma < 0 ? source.slice(cursor) : source.slice(cursor, comma);
        cursor = comma < 0 ? source.length : comma + 1;
      }
      out[key] = value.trim();
      // skip the separating comma
      if (source[cursor] === ',') cursor += 1;
      index = cursor;
    }
    return out;
  }

  /** "length@offset" (offset optional, defaults to the previous range end). */
  function byteRange(text, previousEnd) {
    const source = String(text || '').trim();
    if (!source) return null;
    const match = /^(\d+)(?:@(\d+))?$/.exec(source);
    if (!match) return null;
    const length = Number(match[1]);
    const start = match[2] !== undefined ? Number(match[2]) : Number(previousEnd || 0);
    return { start, end: start + length - 1, length };
  }

  function parseKey(line, base) {
    const attrs = attributes(String(line || '').split(':').slice(1).join(':'));
    const method = String(attrs.METHOD || '').toUpperCase();
    if (!method || method === 'NONE') return null;
    const key = { method, uri: attrs.URI ? absolute(attrs.URI, base) : '', iv: attrs.IV || '' };
    return key;
  }

  /** 16-byte IV for media sequence `sequence`: big-endian 128-bit number. */
  function sequenceIv(sequence) {
    const bytes = new Uint8Array(16);
    let value = Math.max(0, Number(sequence) || 0);
    for (let index = 15; index >= 0 && value > 0; index--) {
      bytes[index] = value & 0xff;
      value = Math.floor(value / 256);
    }
    return bytes;
  }

  function hexToBytes(hex) {
    const clean = String(hex || '').replace(/^0x/i, '').replace(/[^0-9a-f]/gi, '');
    if (clean.length !== 32) return null;
    const out = new Uint8Array(16);
    for (let index = 0; index < 16; index++) out[index] = parseInt(clean.slice(index * 2, index * 2 + 2), 16);
    return out;
  }

  /**
   * Heuristic: does this media-playlist URL point at audio only?
   * X/Twitter and most packagers put separate audio renditions on `.aac` /
   * `.m4a` / `/aud/` paths.  Treating such a playlist as the video stream is
   * what makes a download end up with sound only.
   */
  function looksLikeAudioUrl(url) {
    const clean = String(url || '').toLowerCase().split('#')[0].split('?')[0];
    if (!clean) return false;
    if (/\.(?:aac|mp3|m4a|ac3|ec3|opus|oga|ogg|flac|wav)$/.test(clean)) return true;
    if (/(?:^|[/._-])(?:aud|audio|audio[-_]?only)(?:[/._-]|$)/.test(clean)) return true;
    if (/(?:^|[/._-])(?:mp4a|opus|vorbis|ac3|ec3)(?:[/._-]|$)/.test(clean)) return true;
    return false;
  }

  /**
   * Plan a playlist.
   * `audioOnly` is true for a media playlist whose segments are all audio;
   * masters and unknown media playlists report false so they are never
   * mistaken for a video stream.
   * @returns {{
   *   ok: boolean, reason?: string, kind: 'master'|'media'|'',
   *   variants: Array, renditions: Array, segments: Array,
   *   duration: number, live: boolean, endList: boolean, audioOnly: boolean
   * }}
   */
  function plan(text, baseUrl) {
    const source = String(text || '');
    if (!/#EXTM3U/i.test(source)) {
      return { ok: false, reason: 'invalid-hls', kind: '', variants: [], renditions: [], segments: [], duration: 0, live: false, endList: false, audioOnly: false };
    }
    const base = String(baseUrl || '');
    const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const variants = [];
    const renditions = [];
    const segments = [];
    let duration = 0;
    let live = true;
    let endList = /#EXT-X-ENDLIST/i.test(source);
    let pendingKey = null;
    let pendingMap = null;
    let pendingDuration = 0;
    let pendingRange = '';
    let mediaSequence = 0;
    let rangeEnd = 0;
    let variantTag = null;
    let pendingStreamProgram = '';
    let pendingDiscontinuity = false;
    let invalidMap = false;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.split(':')[1]) || 0;
        continue;
      }
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        variantTag = attributes(line.slice('#EXT-X-STREAM-INF:'.length));
        continue;
      }
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = attributes(line.slice('#EXT-X-MEDIA:'.length));
        if (attrs.URI) {
          renditions.push({
            type: (attrs.TYPE || '').toUpperCase(),
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || '',
            language: attrs.LANGUAGE || '',
            isDefault: String(attrs.DEFAULT || '').toUpperCase() === 'YES',
            url: absolute(attrs.URI, base)
          });
        }
        continue;
      }
      if (line.startsWith('#EXT-X-KEY:')) {
        pendingKey = parseKey(line, base);
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = attributes(line.slice('#EXT-X-MAP:'.length));
        const mapUrl = attrs.URI ? absolute(attrs.URI, base) : '';
        const range = attrs.BYTERANGE ? byteRange(attrs.BYTERANGE, 0) : null;
        // EXT-X-MAP without a usable URI cannot be resolved; fail the plan
        // instead of silently dropping the initialisation section.
        if (!mapUrl || (attrs.BYTERANGE && !range)) invalidMap = true;
        pendingMap = mapUrl ? { url: mapUrl, range } : null;
        continue;
      }
      if (line === '#EXT-X-DISCONTINUITY' || line.startsWith('#EXT-X-DISCONTINUITY:')) {
        pendingDiscontinuity = true;
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        pendingDuration = Number(line.slice('#EXTINF:'.length).split(',')[0]) || 0;
        continue;
      }
      if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
        pendingStreamProgram = line;
        continue;
      }
      if (line.startsWith('#')) continue;

      const url = absolute(line, base);
      if (variantTag) {
        const resolution = /(\d+)x(\d+)/.exec(String(variantTag.RESOLUTION || ''));
        variants.push({
          url,
          bandwidth: Number(variantTag.BANDWIDTH) || 0,
          averageBandwidth: Number(variantTag['AVERAGE-BANDWIDTH']) || 0,
          width: resolution ? Number(resolution[1]) : 0,
          height: resolution ? Number(resolution[2]) : 0,
          frameRate: Number(variantTag['FRAME-RATE']) || 0,
          codecs: variantTag.CODECS || '',
          audioGroup: variantTag.AUDIO || '',
          subtitleGroup: variantTag.SUBTITLES || ''
        });
        variantTag = null;
        continue;
      }
      if (invalidMap) {
        return { ok: false, reason: 'invalid-map', kind: '', variants: [], renditions, segments: [], duration: 0, live: false, endList, audioOnly: false };
      }
      const range = pendingRange ? byteRange(pendingRange, rangeEnd) : null;
      if (range) rangeEnd = range.end + 1;
      else rangeEnd = 0;
      const sequence = mediaSequence + segments.length;
      const key = pendingKey
        ? { method: pendingKey.method, uri: pendingKey.uri, iv: pendingKey.iv ? hexToBytes(pendingKey.iv) : sequenceIv(sequence) }
        : null;
      segments.push({
        url,
        range,
        key,
        // Each segment keeps the init map that was in effect when it was
        // listed: EXT-X-MAP may change mid-playlist (ad breaks, codec switch).
        map: pendingMap ? { url: pendingMap.url, range: pendingMap.range } : null,
        discontinuity: pendingDiscontinuity,
        duration: pendingDuration,
        programDateTime: pendingStreamProgram
      });
      pendingRange = '';
      pendingStreamProgram = '';
      pendingDiscontinuity = false;
      duration += pendingDuration;
      pendingDuration = 0;
    }

    if (variants.length) {
      return { ok: true, kind: 'master', variants, renditions, segments: [], duration: 0, live: false, endList, audioOnly: false };
    }
    if (!segments.length) {
      return { ok: false, reason: /#EXT-X-STREAM-INF/i.test(source) ? 'master-no-uri' : 'empty-hls', kind: '', variants: [], renditions, segments: [], duration: 0, live, endList, audioOnly: false };
    }
    // A playlist with no ENDLIST and no VOD markers is live.
    live = !endList && !/#EXT-X-PLAYLIST-TYPE:VOD/i.test(source);
    const audioOnly = segments.every(segment => looksLikeAudioUrl(segment.url));
    return { ok: true, kind: 'media', variants: [], renditions, segments, duration, live, endList, audioOnly };
  }

  /**
   * Pick the best variant for a download.
   * options.maxHeight > 0 caps the resolution (quality picker); when every
   * variant is above the cap the smallest one is used rather than nothing.
   * options.variantUrl selects one exact rendition (per-variant quality cards
   * built from the master playlist).  If the playlist no longer lists that
   * URL the normal height/bandwidth choice below is used instead.
   */
  function pickVariant(planResult, options) {
    const variants = planResult && Array.isArray(planResult.variants) ? planResult.variants.slice() : [];
    if (!variants.length) return null;
    const variantUrl = String((options && options.variantUrl) || '');
    if (variantUrl) {
      const exact = variants.find(item => item && item.url === variantUrl);
      if (exact) return exact;
    }
    const hasResolution = variants.some(item => item.height > 0);
    const maxHeight = Number(options && options.maxHeight) || 0;
    if (hasResolution && maxHeight > 0) {
      const under = variants.filter(item => item.height > 0 && item.height <= maxHeight);
      if (under.length) return under.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
      return variants.filter(item => item.height > 0).sort((a, b) => a.height - b.height)[0];
    }
    return variants.slice().sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
  }

  /** Audio rendition for a variant (or the first default one). */
  function pickAudioRendition(planResult, variant) {
    const all = planResult && Array.isArray(planResult.renditions) ? planResult.renditions : [];
    const audio = all.filter(item => item.type === 'AUDIO');
    if (!audio.length) return null;
    if (variant && variant.audioGroup) {
      const grouped = audio.filter(item => item.groupId === variant.audioGroup);
      if (grouped.length) return grouped.find(item => item.isDefault) || grouped[0];
    }
    return audio.find(item => item.isDefault) || audio[0];
  }

  const api = { plan, pickVariant, pickAudioRendition, attributes, byteRange, sequenceIv, hexToBytes, absolute, looksLikeAudioUrl };
  root.LinkDragHlsPlan = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
