/**
 * DASH (MPD) manifest planning — pure functions, no browser APIs.
 *
 * The extension cannot bundle ffmpeg, so a DASH download is assembled from the
 * individual segments the manifest describes.  This module turns a manifest
 * into concrete URLs (initialisation + media segments) for every video and
 * audio representation, which is what the download engine needs to fetch,
 * merge and save a file.
 *
 * Supported shapes:
 *   - SegmentTemplate with $RepresentationID$ / $Number$ / $Time$ / $Bandwidth$
 *     and an optional <SegmentTimeline> (S@t, S@d, S@r)
 *   - SegmentTemplate with @duration + @startNumber (no timeline)
 *   - SegmentList (SegmentURL@media, Initialization@sourceURL)
 *   - SegmentBase (single-file representation with indexRange/initialization)
 *   - Multi-period manifests (the first video/audio-bearing period is used)
 *
 * The parser is deliberately tolerant: real manifests contain unknown
 * elements and namespaces, and a hard failure would make sites undownloadable.
 */
(function (root) {
  'use strict';

  const VIDEO_TYPES = /(^|\/)(video|application\/dash\+xml)/i;
  const AUDIO_TYPES = /(^|\/)(audio)/i;

  function absolute(uri, base) {
    const raw = String(uri || '').trim();
    if (!raw) return '';
    try { return new URL(raw, base || undefined).toString(); } catch (e) { return raw; }
  }

  function attr(tag, name) {
    const match = new RegExp('(?:^|\\s)' + name + '="([^"]*)"', 'i').exec(String(tag || ''));
    return match ? decodeEntities(match[1]) : '';
  }

  function num(tag, name) {
    return Number(attr(tag, name)) || 0;
  }

  function decodeEntities(value) {
    return String(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  }

  /** ISO-8601 duration (PT1H2M3.5S) to seconds. */
  function parseDuration(value) {
    const text = String(value || '').trim();
    if (!text) return 0;
    const match = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(text);
    if (!match) return Number(text) || 0;
    const [, years, months, days, hours, minutes, seconds] = match;
    return (Number(years) || 0) * 31536000 + (Number(months) || 0) * 2592000 + (Number(days) || 0) * 86400
      + (Number(hours) || 0) * 3600 + (Number(minutes) || 0) * 60 + (Number(seconds) || 0);
  }

  function tagBody(source, startIndex, tagName) {
    if (startIndex < 0) return '';
    const close = source.indexOf('</' + tagName, startIndex);
    return close > startIndex ? source.slice(startIndex, close) : source.slice(startIndex);
  }

  /** Body of the FIRST occurrence of `tagName` inside `source`, or ''. */
  function firstBody(source, tagName) {
    const open = new RegExp('<' + tagName + '\\b[^>]*>', 'i').exec(String(source || ''));
    if (!open) return '';
    return tagBody(source, open.index + open[0].length, tagName);
  }

  function containers(source, tagName) {
    const out = [];
    const re = new RegExp('<' + tagName + '\\b[^>]*>', 'gi');
    let match;
    while ((match = re.exec(source))) out.push({ tag: match[0], index: match.index, body: tagBody(source, match.index + match[0].length, tagName) });
    return out;
  }

  function firstTag(source, tagName) {
    const match = new RegExp('<' + tagName + '\\b[^>]*>', 'i').exec(String(source || ''));
    return match ? match[0] : '';
  }

  function firstBaseUrl(block) {
    const match = /<BaseURL[^>]*>([^<]*)<\/BaseURL>/i.exec(String(block || ''));
    return match ? decodeEntities(match[1].trim()) : '';
  }

  /** Expand a DASH URL template. */
  function expandTemplate(template, values) {
    return String(template || '').replace(/\$(RepresentationID|Bandwidth|Number|Time|Segment|SubNumber)(?:%0(\d+)d)?\$/g, (full, key, width) => {
      const value = values[key];
      if (value == null) return full;
      if (key === 'RepresentationID' || key === 'Segment') return String(value);
      let text = String(value);
      if (width && /^\d+$/.test(text)) text = text.padStart(Number(width), '0');
      return text;
    }).replace(/\$\$/g, '$');
  }

  /** Split an XML fragment into <S> entries of a SegmentTimeline. */
  function parseTimeline(block, startNumber, timescale, periodDuration) {
    const entries = [];
    const re = /<S\b([^>]*)\/?>/gi;
    let match;
    let time = 0;
    let number = Math.max(1, Number(startNumber) || 1);
    while ((match = re.exec(block))) {
      const tag = match[0];
      const hasTime = /\st="/i.test(tag);
      // `time` already points at the end of the previous S run, so an S
      // without @t continues from there (do not add the last duration twice).
      const t = hasTime ? num(tag, 't') : time;
      const duration = num(tag, 'd');
      if (!duration) continue;
      let repeat = 1;
      if (/\sr="/i.test(tag)) repeat = num(tag, 'r') + 1;
      if (repeat < 1) {
        // r="-1" repeats until the end of the period.
        const remaining = periodDuration > 0 ? Math.max(0, periodDuration) * timescale - t : 0;
        repeat = remaining > 0 ? Math.max(1, Math.floor(remaining / duration)) : 1;
      }
      for (let index = 0; index < repeat; index++) {
        const start = t + index * duration;
        entries.push({ time: start, duration, number: number++ });
        if (periodDuration > 0 && start / timescale > periodDuration + 0.5) break;
      }
      time = t + repeat * duration;
    }
    return entries;
  }

  /**
   * Build a segment list for one representation.
   * Returns [{ url, time, duration }] plus the initialisation URL.
   */
  function buildSegments(options) {
    const {
      template, timeline, list, baseUrl, representationId, bandwidth, startNumber, timescale, periodDuration
    } = options;
    const initTemplate = options.initTemplate || '';
    const initUrl = initTemplate ? absolute(expandTemplate(initTemplate, { RepresentationID: representationId, Bandwidth: bandwidth }), baseUrl) : '';
    const scale = Number(timescale) || 1;
    const segments = [];
    if (timeline && template) {
      const entries = parseTimeline(timeline, startNumber, scale, periodDuration);
      for (const entry of entries) {
        segments.push({
          url: absolute(expandTemplate(template, {
            RepresentationID: representationId, Bandwidth: bandwidth, Number: entry.number, Time: entry.time
          }), baseUrl),
          time: entry.time / scale,
          duration: entry.duration / scale
        });
      }
      return { initUrl, segments };
    }
    if (template && !timeline) {
      const segmentDuration = Number(options.duration) || 0;
      if (!segmentDuration) return { initUrl, segments };
      const total = periodDuration > 0 ? periodDuration : (Number(options.mediaPresentationDuration) || 0);
      const count = total > 0 ? Math.max(1, Math.ceil((total * scale) / segmentDuration - 1e-6)) : 0;
      for (let index = 0; index < count; index++) {
        const number = Math.max(1, Number(startNumber) || 1) + index;
        segments.push({
          url: absolute(expandTemplate(template, {
            RepresentationID: representationId, Bandwidth: bandwidth, Number: number, Time: index * segmentDuration
          }), baseUrl),
          time: (index * segmentDuration) / scale,
          duration: segmentDuration / scale
        });
      }
      return { initUrl, segments };
    }
    if (list) {
      const initTag = firstTag(list.body || '', 'Initialization');
      const initSource = attr(initTag, 'sourceURL');
      const listInit = initSource ? absolute(initSource, baseUrl) : initUrl;
      const urls = [];
      const re = /<SegmentURL\b[^>]*>/gi;
      let match;
      while ((match = re.exec(list.body || ''))) {
        const media = attr(match[0], 'media');
        if (media) urls.push(absolute(media, baseUrl));
      }
      return { initUrl: listInit, segments: urls.map((url, index) => ({ url, time: index * (Number(options.duration) || 0) / scale, duration: (Number(options.duration) || 0) / scale })) };
    }
    return { initUrl, segments };
  }

  /** Parse a <Representation> block into a downloadable stream. */
  function readRepresentation(setInfo, repTag, repBody, base) {
    const mimeType = (attr(repTag, 'mimeType') || setInfo.mimeType || '').toLowerCase();
    const codecs = attr(repTag, 'codecs') || setInfo.codecs || '';
    const repBase = firstBaseUrl(repBody);
    const baseUrl = repBase ? absolute(repBase, base) : base;
    const templateTag = firstTag(repBody, 'SegmentTemplate') || setInfo.segmentTemplate || '';
    // A SegmentTemplate may live on the AdaptationSet (shared by every
    // representation) or on the Representation itself.  The element body has
    // to be read from whichever document the tag actually came from.
    const templateBody = !templateTag
      ? ''
      : firstBody(/<SegmentTemplate\b/i.test(repBody) ? repBody : String(setInfo.body || ''), 'SegmentTemplate');
    const listTag = firstTag(repBody, 'SegmentList') || setInfo.segmentList || '';
    const listBody = listTag
      ? { body: firstBody(/<SegmentList\b/i.test(repBody) ? repBody : String(setInfo.body || ''), 'SegmentList') }
      : null;
    const baseTag = firstTag(repBody, 'SegmentBase') || setInfo.segmentBase || '';
    const representationId = attr(repTag, 'id') || '';
    const bandwidth = num(repTag, 'bandwidth') || setInfo.bandwidth || 0;
    const timescale = num(templateTag, 'timescale') || num(listTag, 'timescale') || 1;
    const duration = num(templateTag, 'duration') || 0;
    const startNumber = num(templateTag, 'startNumber') || 1;
    const initTemplate = attr(templateTag, 'initialization') || '';
    const timelineMatch = /<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i.exec(templateBody || repBody);
    const timeline = timelineMatch ? timelineMatch[1] : '';
    const built = buildSegments({
      template: attr(templateTag, 'media'),
      initTemplate,
      timeline,
      list: listBody,
      baseUrl,
      representationId,
      bandwidth,
      startNumber,
      timescale,
      duration,
      periodDuration: setInfo.periodDuration,
      mediaPresentationDuration: setInfo.mediaPresentationDuration
    });
    const byteRangeBase = baseTag || '';
    const initRange = /\sinitializationRange="([^"]+)"/i.exec(baseTag) || [];
    const indexRange = /\sindexRange="([^"]+)"/i.exec(baseTag) || [];
    const stream = {
      id: representationId,
      type: /video/i.test(mimeType) || (setInfo.contentType === 'video') ? 'video' : (/audio/i.test(mimeType) || setInfo.contentType === 'audio' ? 'audio' : 'other'),
      mimeType,
      codecs,
      bandwidth,
      width: num(repTag, 'width') || setInfo.width || 0,
      height: num(repTag, 'height') || setInfo.height || 0,
      frameRate: attr(repTag, 'frameRate') || setInfo.frameRate || '',
      lang: attr(repTag, 'lang') || setInfo.lang || '',
      baseUrl,
      initUrl: built.initUrl,
      segments: built.segments,
      // SegmentBase: one file with byte ranges.  `range` describes init+media.
      single: built.segments.length ? '' : baseUrl,
      initRange: initRange[1] || '',
      indexRange: indexRange[1] || '',
      segmentBase: Boolean(byteRangeBase) && !built.segments.length
    };
    return stream;
  }

  /**
   * Parse a manifest.
   * @returns {{ok: boolean, reason?: string, type: string, duration: number, streams: Array}}
   */
  function parse(text, baseUrl) {
    const source = String(text || '');
    if (!/<MPD[\b\s>]/i.test(source)) return { ok: false, reason: 'invalid-mpd', type: '', duration: 0, streams: [] };
    const mpdTag = firstTag(source, 'MPD');
    const mediaPresentationDuration = parseDuration(attr(mpdTag, 'mediaPresentationDuration'));
    const mpdBase = firstBaseUrl(source);
    const base = mpdBase ? absolute(mpdBase, baseUrl) : String(baseUrl || '');
    const periodBlocks = containers(source, 'Period');
    const streams = [];
    const periods = periodBlocks.length ? periodBlocks : [{ tag: '', index: 0, body: source }];
    let periodStart = 0;
    for (const period of periods) {
      const start = num(period.tag, 'start') || periodStart;
      let periodDuration = parseDuration(attr(period.tag, 'duration'));
      if (!periodDuration && mediaPresentationDuration) periodDuration = Math.max(0, mediaPresentationDuration - start);
      periodStart = start + (periodDuration || 0);
      const periodBase = firstBaseUrl(period.body);
      const periodUrl = periodBase ? absolute(periodBase, base) : base;
      const adaptationSets = containers(period.body, 'AdaptationSet');
      for (const set of adaptationSets) {
        const setBase = firstBaseUrl(set.body);
        const setUrl = setBase ? absolute(setBase, periodUrl) : periodUrl;
        const setInfo = {
          body: set.body,
          mimeType: attr(set.tag, 'mimeType') || attr(set.tag, 'contentType') || '',
          contentType: (attr(set.tag, 'contentType') || '').toLowerCase(),
          codecs: attr(set.tag, 'codecs'),
          width: num(set.tag, 'width'),
          height: num(set.tag, 'height'),
          frameRate: attr(set.tag, 'frameRate'),
          lang: attr(set.tag, 'lang'),
          bandwidth: 0,
          segmentTemplate: firstTag(set.body, 'SegmentTemplate'),
          segmentList: firstTag(set.body, 'SegmentList'),
          segmentBase: firstTag(set.body, 'SegmentBase'),
          periodDuration,
          mediaPresentationDuration
        };
        const reps = containers(set.body, 'Representation');
        for (const rep of reps) {
          const stream = readRepresentation(setInfo, rep.tag, rep.body, setUrl);
          stream.periodStart = start;
          if (stream.segments.length || stream.single) streams.push(stream);
        }
      }
    }
    if (!streams.length) return { ok: false, reason: 'empty-mpd', type: '', duration: mediaPresentationDuration, streams: [] };
    return {
      ok: true,
      type: attr(mpdTag, 'type') || 'static',
      duration: mediaPresentationDuration,
      streams
    };
  }

  function score(stream, type) {
    if (type === 'video') return (Number(stream.height) || 0) * 100000 + (Number(stream.bandwidth) || 0) / 1000;
    return Number(stream.bandwidth) || 0;
  }

  /** Best representation of a type ('video'|'audio'), optionally capped by height. */
  function best(parsed, type, options) {
    if (!parsed || !parsed.ok) return null;
    const list = parsed.streams.filter(stream => stream.type === type);
    if (!list.length) return null;
    const maxHeight = Number(options && options.maxHeight) || 0;
    const candidates = maxHeight > 0 && type === 'video'
      ? list.filter(stream => !stream.height || stream.height <= maxHeight)
      : list;
    const pool = candidates.length ? candidates : list;
    return pool.slice().sort((a, b) => score(b, type) - score(a, type))[0] || null;
  }

  /** All video representations, highest first (for a quality picker). */
  function videoOptions(parsed) {
    if (!parsed || !parsed.ok) return [];
    return parsed.streams.filter(stream => stream.type === 'video')
      .sort((a, b) => score(b, 'video') - score(a, 'video'));
  }

  /** Audio representations, highest bandwidth first. */
  function audioOptions(parsed) {
    if (!parsed || !parsed.ok) return [];
    return parsed.streams.filter(stream => stream.type === 'audio')
      .sort((a, b) => score(b, 'audio') - score(a, 'audio'));
  }

  const api = { parse, best, videoOptions, audioOptions, parseDuration, expandTemplate, absolute };
  root.LinkDragDash = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
