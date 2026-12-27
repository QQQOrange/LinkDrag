/**
 * LinkDrag download engine.
 *
 * Runs inside the offscreen document (it needs Blob/URL and WebCrypto) and is
 * unit-tested in Node with an injected fetch.  The engine understands:
 *
 *   - a plain file URL (MP4/WebM/FLV/MP3/M4A/TS)
 *   - HLS (m3u8): master variants, audio renditions, EXT-X-MAP fMP4, byte
 *     ranges and AES-128 decryption
 *   - DASH (mpd): video + audio representations, merged into one MP4
 *   - separate video-only and audio-only files (Bilibili/YouTube DASH)
 *
 * Fragmented MP4 and MPEG-TS are remuxed into a plain progressive MP4 with
 * extension/engines/mp4.js and extension/engines/mp2t.js.  Nothing is uploaded
 * anywhere; every byte goes from the site's CDN to the user's disk.
 */
(function (root) {
  'use strict';

  const MAX_PARALLEL_CHUNKS = 6;
  const CHUNK_SIZE = 4 * 1024 * 1024;
  const REQUEST_TIMEOUT = 120000;

  function engine(name) {
    const api = root[name];
    if (api) return api;
    if (typeof require === 'function') {
      try { return require('./' + moduleName(name)); } catch (e) { /* fall through */ }
    }
    return null;
  }

  function moduleName(globalName) {
    return String(globalName)
      .replace(/^LinkDrag/, '')
      .replace(/HlsPlan$/, 'hlsplan')
      .toLowerCase();
  }

  const Mp4 = () => root.LinkDragMp4 || null;
  const Mp2t = () => root.LinkDragMp2t || null;
  const Dash = () => root.LinkDragDash || null;
  const HlsPlan = () => root.LinkDragHlsPlan || null;

  function bytesOf(value) {
    if (!value) return new Uint8Array(0);
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(0);
  }

  function concatBytes(parts) {
    if (!parts || !parts.length) return new Uint8Array(0);
    // A single part is already contiguous: copying it again only doubled peak
    // memory for the most common case (a plain file fetched into one buffer).
    if (parts.length === 1) return parts[0];
    let total = 0;
    for (const part of parts) total += part.byteLength;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }

  /**
   * Concatenate parts while dropping references as they are copied, so the
   * source segments of a large HLS/DASH stream can be collected while the
   * merged buffer is being filled instead of staying alive until return.
   */
  function concatAndRelease(parts) {
    if (!parts || !parts.length) return new Uint8Array(0);
    if (parts.length === 1) {
      const only = parts[0];
      parts[0] = null;
      return only;
    }
    let total = 0;
    for (const part of parts) total += part ? part.byteLength : 0;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      parts[index] = null;
      if (!part) continue;
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }

  function sanitizeName(value, fallback) {
    let text = String(value || '')
      .replace(/[\\/:*?"<>|\r\n\t\x00-\x1f]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 120)
      .replace(/[.\s]+$/g, '');
    // Windows refuses these device names as a file name stem ("CON.mp4").
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(text)) text = '_' + text;
    return text || fallback || 'media';
  }

  function extensionOf(value) {
    const match = /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(String(value || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function isM3u8(url) {
    return /\.m3u8(?:$|[?#])/i.test(String(url || '')) || /[?&](?:format|type)=m3u8/i.test(String(url || ''));
  }

  function isMpd(url) {
    return /\.mpd(?:$|[?#])/i.test(String(url || ''));
  }

  function isTsSegment(url) {
    return /\.ts(?:$|[?#])/i.test(String(url || ''));
  }

  function isFmp4Segment(url) {
    return /\.(?:m4s|mp4|cmfv|cmfa)(?:$|[?#])/i.test(String(url || ''));
  }

  class DownloadError extends Error {
    constructor(code, message) {
      super(message || code);
      this.code = code;
    }
  }

  function cancelledError() {
    return new DownloadError('cancelled', '下载已取消');
  }

  function checkCancelled(env) {
    if (env && typeof env.cancelled === 'function' && env.cancelled()) throw cancelledError();
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /** fetch() with retries, timeout and cancellation. */
  async function request(env, url, options) {
    const settings = options || {};
    const attempts = Math.max(1, Number(settings.attempts) || 3);
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (env && typeof env.waitIfPaused === 'function') await env.waitIfPaused();
      checkCancelled(env);
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timeout = setTimeout(() => { try { controller && controller.abort(); } catch (e) { /* ignore */ } }, Number(settings.timeout) || REQUEST_TIMEOUT);
      try {
        const headers = Object.assign({}, settings.headers || {});
        if (settings.range) headers.Range = 'bytes=' + settings.range;
        const response = await env.fetch(url, {
          method: settings.method || 'GET',
          headers,
          credentials: 'include',
          redirect: 'follow',
          signal: controller ? controller.signal : undefined,
          cache: 'no-store'
        });
        if (!response) throw new DownloadError('network', '网络请求没有返回');
        if (response.status === 416 && settings.range) {
          return { ok: true, empty: true, response };
        }
        if (!response.ok) {
          const error = new DownloadError('http', 'HTTP ' + response.status + ' ' + String(url).slice(0, 120));
          error.status = response.status;
          if (response.status >= 500 || response.status === 429) { lastError = error; }
          else throw error;
        } else {
          return { ok: true, response };
        }
      } catch (e) {
        if (e && e.code === 'cancelled') throw e;
        if (e && e.code === 'http' && e.status && e.status < 500 && e.status !== 429) throw e;
        lastError = lastError || e;
      } finally {
        clearTimeout(timeout);
      }
      if (attempt < attempts - 1) await sleep(350 * (attempt + 1));
    }
    throw lastError || new DownloadError('network', '网络请求失败');
  }

  /** Stream a response body, reporting progress. */
  async function readResponse(env, response, onProgress, signalInfo) {
    const total = Number((response.headers && response.headers.get) ? response.headers.get('content-length') || 0 : 0);
    const parts = [];
    let received = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      for (;;) {
        checkCancelled(env);
        const step = await reader.read();
        if (step.done) break;
        const chunk = bytesOf(step.value);
        if (!chunk.byteLength) continue;
        parts.push(chunk);
        received += chunk.byteLength;
        if (onProgress) onProgress(received, total, signalInfo);
      }
    } else {
      const buffer = await response.arrayBuffer();
      parts.push(bytesOf(buffer));
      received = buffer.byteLength;
      if (onProgress) onProgress(received, total, signalInfo);
    }
    return { parts, received, total };
  }

  /** Full-body fetch with progress. */
  async function fetchBytes(env, url, options) {
    const settings = options || {};
    const result = await request(env, url, settings);
    if (result.empty) return { parts: [], received: 0, total: 0, contentType: '' };
    if (settings.expectText) {
      const text = await result.response.text();
      return { text, received: text.length, total: text.length, contentType: 'text/plain' };
    }
    const chunks = await readResponse(env, result.response, settings.onProgress, settings.info);
    return {
      parts: chunks.parts,
      received: chunks.received,
      total: chunks.total,
      contentType: String((result.response.headers && result.response.headers.get ? result.response.headers.get('content-type') : '') || '')
    };
  }

  /**
   * Ranged, parallel download.  YouTube throttles a single connection with the
   * `n` parameter; several range requests get their own allowance and finish
   * far faster than one stream.
   */
  async function fetchParallel(env, url, options) {
    const settings = options || {};
    let head = null;
    try {
      const probe = await request(env, url, { headers: settings.headers, method: 'GET', range: '0-0', attempts: 2, timeout: 30000 });
      if (probe.response) head = probe.response;
      // A server that ignores Range answers 200 with the whole file; discard it
      // and fall back to the streaming path (we cannot reuse that body here).
      if (head && head.status === 200) {
        const length = Number(head.headers.get('content-length') || 0);
        if (length > 0) {
          return fetchBytes(env, url, settings);
        }
      }
    } catch (e) { /* fall through to the sequential path */ }
    let total = 0;
    try {
      const rangeHeader = head && head.headers ? head.headers.get('content-range') || '' : '';
      const match = /\/(\d+)\s*$/.exec(rangeHeader);
      if (match) total = Number(match[1]) || 0;
    } catch (e) { total = 0; }
    if (!total) return fetchBytes(env, url, settings);
    const concurrency = Math.max(1, Math.min(MAX_PARALLEL_CHUNKS, Number(settings.concurrency) || 6));
    const chunkSize = Math.max(1024 * 1024, Math.ceil(total / (concurrency * 4)) || CHUNK_SIZE);
    const ranges = [];
    for (let start = 0; start < total; start += chunkSize) {
      ranges.push({ start, end: Math.min(total, start + chunkSize) - 1, index: ranges.length });
    }
    const buffers = new Array(ranges.length);
    let received = 0;
    let nextRange = 0;
    // Once a server ignores Range and answers 200 with the whole body, any
    // other in-flight range responses must be ignored: appending them to the
    // full-file parts would corrupt the output.
    let wholeFile = false;
    const report = () => {
      if (settings.onProgress) settings.onProgress(received, total, settings.info);
    };
    const worker = async () => {
      for (;;) {
        checkCancelled(env);
        const index = nextRange++;
        if (index >= ranges.length) return;
        const range = ranges[index];
        const result = await request(env, url, {
          headers: settings.headers,
          range: range.start + '-' + range.end,
          attempts: 3,
          timeout: settings.timeout || REQUEST_TIMEOUT
        });
        if (wholeFile) return;
        if (result.empty) { buffers[index] = new Uint8Array(0); continue; }
        const response = result.response;
        if (response.status === 200) {
          // Range ignored: this response is the whole file; use it as-is.
          if (wholeFile) return;
          wholeFile = true;
          nextRange = ranges.length;
          const whole = await readResponse(env, response, null);
          buffers.length = 0;
          for (const part of whole.parts) buffers.push(part);
          received = whole.received;
          report();
          return;
        }
        const buffer = bytesOf(await response.arrayBuffer());
        if (wholeFile) return;
        buffers[index] = buffer;
        received += buffer.byteLength;
        report();
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const parts = buffers.filter(Boolean);
    let receivedBytes = 0;
    for (const part of parts) receivedBytes += part.byteLength;
    // Keep the chunk list: the caller performs the single merge (if any), so
    // this function no longer copies every chunk into one buffer first.
    return { parts, received: receivedBytes, total: Math.max(total, receivedBytes), contentType: '' };
  }

  async function textFrom(env, url, options) {
    const result = await fetchBytes(env, url, Object.assign({}, options, { expectText: true }));
    return result.text || '';
  }

  async function decodeAesCbc(env, data, keyBytes, ivBytes) {
    const subtle = (env.crypto || root.crypto || {}).subtle;
    if (!subtle) throw new DownloadError('crypto', '浏览器不支持解密 HLS 分片');
    const key = await subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    try {
      const plain = await subtle.decrypt({ name: 'AES-CBC', iv: ivBytes || new Uint8Array(16) }, key, data);
      return bytesOf(plain);
    } catch (e) {
      // Some servers omit PKCS#7 padding; retry without removing it.
      throw new DownloadError('decrypt', 'HLS 分片解密失败：' + String(e && e.message || e).slice(0, 80));
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Sources                                                                  */
  /* ----------------------------------------------------------------------- */

  function sourceUrls(source) {
    const list = [];
    if (source && source.url) list.push(String(source.url));
    for (const candidate of (source && Array.isArray(source.urls) ? source.urls : [])) {
      if (candidate && list.indexOf(candidate) < 0) list.push(String(candidate));
    }
    return list.filter(item => /^https?:\/\//i.test(item) || /^blob:/i.test(item) || /^data:/i.test(item));
  }

  function sourceHeaders(source, url) {
    const headers = Object.assign({}, (source && source.headers) || {});
    const referer = (source && source.referer) || '';
    if (referer) headers.Referer = referer;
    // A site CDN that needs a first-party referer gets one automatically.
    if (!headers.Referer) {
      if (/bilivideo|hdslb/i.test(url)) headers.Referer = 'https://www.bilibili.com/';
      else if (/douyinvod|byteicdn|douyinpic/i.test(url)) headers.Referer = 'https://www.douyin.com/';
      else if (/kwaicdn|kwimgs|kuaishou/i.test(url)) headers.Referer = 'https://www.kuaishou.com/';
      else if (/xhscdn|xiaohongshu/i.test(url)) headers.Referer = 'https://www.xiaohongshu.com/';
      else if (/ixigua|byteimg/i.test(url)) headers.Referer = 'https://www.ixigua.com/';
      else if (/tiktokcdn|tiktokv/i.test(url)) headers.Referer = 'https://www.tiktok.com/';
      else if (/cdninstagram|fbcdn/i.test(url)) headers.Referer = 'https://www.instagram.com/';
      else if (/video\.twimg\.com|twimg/i.test(url)) headers.Referer = 'https://x.com/';
    }
    return headers;
  }

  async function runFirstAvailable(env, urls, runner) {
    let lastError = null;
    for (const url of urls) {
      try {
        return await runner(url);
      } catch (e) {
        if (e && e.code === 'cancelled') throw e;
        lastError = e;
      }
    }
    throw lastError || new DownloadError('network', '没有可用的媒体地址');
  }

  /**
   * Rank the playlists captured for one stream: a master listing the audio
   * rendition is the most complete entry, then any master, then a video media
   * playlist.  An audio-only media playlist ranks below every video candidate
   * so it is never mistaken for the video stream.
   */
  function hlsPlanRank(planResult) {
    if (!planResult || !planResult.ok) return -1;
    if (planResult.kind !== 'master') return planResult.audioOnly ? 0 : 1;
    const hasAudio = (planResult.renditions || []).some(item => item.type === 'AUDIO' && item.url);
    return hasAudio ? 3 : 2;
  }

  /**
   * Read and plan one playlist URL.  Throws a DownloadError when the text is
   * not a usable M3U8 playlist.
   */
  async function readHlsPlan(env, url, source, info) {
    const planner = HlsPlan();
    if (!planner) throw new DownloadError('engine', 'HLS 解析器未加载');
    const playlistText = await textFrom(env, url, { headers: sourceHeaders(source, url), info });
    const planResult = planner.plan(playlistText, url);
    if (!planResult.ok) throw new DownloadError(planResult.reason || 'invalid-hls', '不是有效的 M3U8 播放列表');
    return planResult;
  }

  /**
   * Download one HLS playlist (master or media), decrypt if needed and return
   * the concatenated bytes plus how to remux them.
   */
  async function downloadHls(env, playlistUrl, source, options) {
    const planner = HlsPlan();
    if (!planner) throw new DownloadError('engine', 'HLS 解析器未加载');
    const settings = options || {};
    const headers = sourceHeaders(source, playlistUrl);
    let planResult = null;
    let extraAudioUrl = '';
    // A page can hand over several captured playlists (X/Twitter lists the
    // master, every variant and the audio rendition as separate .m3u8 URLs).
    // The first URL is not necessarily the master; without the master its
    // audio rendition is never discovered and the saved video is silent.
    // Rank the candidates and use the most complete one.
    if (settings.pickPlaylist !== false && source && Array.isArray(source.urls) && source.urls.length > 1) {
      let bestUrl = '';
      let bestRank = -1;
      let firstError = null;
      let audioOnlyUrl = '';
      for (const candidate of sourceUrls(source)) {
        try {
          const planned = await readHlsPlan(env, candidate, source, settings.info);
          if (planned.kind === 'media' && planned.audioOnly && !audioOnlyUrl) audioOnlyUrl = candidate;
          const rank = hlsPlanRank(planned);
          if (rank > bestRank) {
            bestRank = rank;
            bestUrl = candidate;
            planResult = planned;
          }
          // Nothing can beat a master that carries its audio rendition.
          if (bestRank === 3) break;
        } catch (e) {
          if (e && e.code === 'cancelled') throw e;
          firstError = firstError || e;
        }
      }
      if (planResult) playlistUrl = bestUrl;
      else if (firstError) throw firstError;
      // The master is missing but its two halves were captured separately:
      // download the video playlist here and pair the audio playlist as the
      // audio track below (remux merges them back together).
      if (planResult && planResult.kind === 'media' && !planResult.audioOnly
        && audioOnlyUrl && audioOnlyUrl !== playlistUrl) {
        extraAudioUrl = audioOnlyUrl;
      }
    }
    if (!planResult) {
      const playlistText = await textFrom(env, playlistUrl, { headers, info: settings.info });
      planResult = planner.plan(playlistText, playlistUrl);
      if (!planResult.ok) throw new DownloadError(planResult.reason || 'invalid-hls', '不是有效的 M3U8 播放列表');
    }
    if (planResult.kind === 'media' && planResult.audioOnly && !settings.allowAudioOnly) {
      throw new DownloadError('audio-only', '只找到音频播放列表，没有可下载的视频流');
    }

    let audioPlanUrl = '';
    if (planResult.kind === 'master') {
      const variant = planner.pickVariant(planResult, {
        maxHeight: settings.maxHeight,
        variantUrl: source && source.variantUrl ? String(source.variantUrl) : ''
      });
      if (!variant) throw new DownloadError('empty-hls', '主播放列表没有可用的码率');
      const rendition = planner.pickAudioRendition(planResult, variant);
      audioPlanUrl = rendition && rendition.url ? rendition.url : '';
      const variantText = await textFrom(env, variant.url, { headers: sourceHeaders(source, variant.url), info: settings.info });
      planResult = planner.plan(variantText, variant.url);
      if (!planResult.ok) throw new DownloadError(planResult.reason || 'invalid-hls', '清晰的播放列表无法解析');
      settings.info = Object.assign({}, settings.info, { height: variant.height || 0 });
    }

    if (planResult.live) {
      throw new DownloadError('live', '这是直播流，无法作为完整视频下载（可以使用录制）');
    }
    if (!planResult.segments.length) throw new DownloadError('empty-hls', '播放列表没有媒体分片');

    const segments = planResult.segments;
    const keyCache = new Map();
    const getKey = async key => {
      if (!key || !key.uri) throw new DownloadError('decrypt', 'HLS 加密播放列表没有密钥地址');
      if (keyCache.has(key.uri)) return keyCache.get(key.uri);
      const data = await fetchBytes(env, key.uri, { headers: sourceHeaders(source, key.uri) });
      const bytes = concatBytes(data.parts);
      if (bytes.byteLength !== 16) throw new DownloadError('decrypt', 'HLS 密钥长度不是 16 字节');
      keyCache.set(key.uri, bytes);
      return bytes;
    };

    // Initialisation sections (fMP4): a playlist may switch EXT-X-MAP
    // mid-stream (ad breaks, codec changes).  Each distinct map is fetched
    // once and inserted before the first segment that uses it.
    const mapKeyOf = map => {
      if (!map || !map.url) return '';
      return map.url + '|' + (map.range ? (map.range.start + '-' + map.range.end) : '');
    };
    const mapBytes = new Map();
    const loadMap = map => {
      const key = mapKeyOf(map);
      if (!key) return Promise.resolve(new Uint8Array(0));
      if (mapBytes.has(key)) return mapBytes.get(key);
      const pending = (async () => {
        const range = map.range ? (map.range.start + '-' + map.range.end) : '';
        const data = await fetchBytes(env, map.url, { headers: sourceHeaders(source, map.url), range });
        return concatBytes(data.parts);
      })();
      mapBytes.set(key, pending);
      return pending;
    };
    const uniqueMaps = [];
    const seenMapKeys = new Set();
    for (const segment of segments) {
      const key = mapKeyOf(segment.map);
      if (!key || seenMapKeys.has(key)) continue;
      seenMapKeys.add(key);
      uniqueMaps.push(segment.map);
    }
    let hasInit = false;
    if (uniqueMaps.length) {
      checkCancelled(env);
      const loaded = await Promise.all(uniqueMaps.map(loadMap));
      hasInit = loaded.some(bytes => bytes && bytes.byteLength > 0);
    }

    const buffers = new Array(segments.length);
    let completed = 0;
    let received = 0;
    const totalHint = segments.reduce((sum, segment) => sum + (segment.range ? segment.range.length : 0), 0);
    const report = () => {
      if (!settings.onProgress) return;
      const ratio = segments.length ? completed / segments.length : 0;
      settings.onProgress(ratio * 100, received, totalHint || 0, settings.info);
    };
    let next = 0;
    const concurrency = Math.max(1, Math.min(4, Number(settings.concurrency) || 3));
    const worker = async () => {
      for (;;) {
        checkCancelled(env);
        const index = next++;
        if (index >= segments.length) return;
        const segment = segments[index];
        const range = segment.range ? (segment.range.start + '-' + segment.range.end) : '';
        const data = await fetchBytes(env, segment.url, {
          headers: sourceHeaders(source, segment.url),
          range,
          attempts: 3
        });
        let bytes = concatBytes(data.parts);
        if (segment.key && segment.key.method === 'AES-128') {
          const keyBytes = await getKey(segment.key);
          bytes = await decodeAesCbc(env, bytes, keyBytes, segment.key.iv);
        } else if (segment.key && segment.key.method !== 'SAMPLE-AES') {
          throw new DownloadError('decrypt', '不支持的 HLS 加密方式：' + segment.key.method);
        } else if (segment.key && segment.key.method === 'SAMPLE-AES') {
          throw new DownloadError('decrypt', 'HLS 使用了 SAMPLE-AES 加密，浏览器无法解密');
        }
        buffers[index] = bytes;
        completed += 1;
        received += bytes.byteLength;
        report();
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const parts = [];
    let activeMapKey = '';
    for (let index = 0; index < segments.length; index++) {
      const key = mapKeyOf(segments[index].map);
      if (key && key !== activeMapKey) {
        const initBytes = await mapBytes.get(key);
        if (initBytes && initBytes.byteLength) parts.push(initBytes);
        activeMapKey = key;
      }
      if (buffers[index]) parts.push(buffers[index]);
    }
    const media = concatAndRelease(parts);
    buffers.length = 0;
    const isTs = isTsSegment(segments[0].url) || (!hasInit && looksLikeTs(media));
    let audioBytes = null;
    let audioFailed = '';
    const audioTrackUrl = audioPlanUrl || extraAudioUrl;
    if (audioTrackUrl) {
      try {
        audioBytes = await downloadHls(env, audioTrackUrl, source, {
          maxHeight: 0, onProgress: null, info: settings.info, pickPlaylist: false, allowAudioOnly: true
        });
        audioBytes = audioBytes.media;
      } catch (e) {
        if (e && e.code === 'cancelled') throw e;
        // Remember why the audio track is missing: the caller turns this into
        // an error instead of silently saving a video without sound.
        audioFailed = String((e && e.message) || e || '').slice(0, 120);
        audioBytes = null;
      }
    }
    return { media, audio: audioBytes, audioFailed, isTs, isFmp4: hasInit, segments: segments.length, duration: planResult.duration };
  }

  function looksLikeTs(bytes) {
    if (!bytes || bytes.byteLength < 376) return false;
    if (bytes[0] !== 0x47) return false;
    return bytes[188] === 0x47 || bytes[376] === 0x47;
  }

  /** Download one DASH representation (init + media segments). */
  async function downloadDashStream(env, stream, source, options) {
    const settings = options || {};
    const headers = sourceHeaders(source, stream.baseUrl || stream.single || '');
    const totalSegments = stream.segments.length + (stream.initUrl ? 1 : 0);
    let completed = 0;
    let received = 0;
    const report = () => {
      if (!settings.onProgress) return;
      settings.onProgress(totalSegments ? (completed / totalSegments) * 100 : 0, received, 0, settings.info);
    };
    const parts = [];
    if (stream.initUrl) {
      const data = await fetchBytes(env, stream.initUrl, { headers: sourceHeaders(source, stream.initUrl) });
      const bytes = concatBytes(data.parts);
      received += bytes.byteLength;
      parts.push(bytes);
      completed += 1;
      report();
    }
    if (!stream.segments.length && stream.single) {
      const data = await fetchBytes(env, stream.single, { headers, parallel: true, onProgress: null });
      received += data.received;
      parts.push(concatBytes(data.parts));
      completed += 1;
      report();
      return concatAndRelease(parts);
    }
    let next = 0;
    const buffers = new Array(stream.segments.length);
    const concurrency = Math.max(1, Math.min(4, Number(settings.concurrency) || 3));
    const worker = async () => {
      for (;;) {
        checkCancelled(env);
        const index = next++;
        if (index >= stream.segments.length) return;
        const segment = stream.segments[index];
        const data = await fetchBytes(env, segment.url, { headers: sourceHeaders(source, segment.url), attempts: 3 });
        const bytes = concatBytes(data.parts);
        buffers[index] = bytes;
        received += bytes.byteLength;
        completed += 1;
        report();
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    for (const buffer of buffers) if (buffer) parts.push(buffer);
    const mergedStream = concatAndRelease(parts);
    buffers.length = 0;
    return mergedStream;
  }

  async function downloadDash(env, manifestUrl, source, options) {
    const parser = Dash();
    if (!parser) throw new DownloadError('engine', 'DASH 解析器未加载');
    const settings = options || {};
    const text = await textFrom(env, manifestUrl, { headers: sourceHeaders(source, manifestUrl), info: settings.info });
    const parsed = parser.parse(text, manifestUrl);
    if (!parsed.ok) throw new DownloadError(parsed.reason || 'invalid-mpd', '无法解析 DASH 清单');
    const onlyAudio = String(settings.kind || '').toLowerCase() === 'audio';
    // An audio-only job pointed at a DASH manifest must not pull the video
    // representation along: save just the audio adaptation set when present.
    const videoStream = onlyAudio ? null : parser.best(parsed, 'video', { maxHeight: settings.maxHeight });
    const audioStream = parser.best(parsed, 'audio')
      || (onlyAudio ? parser.best(parsed, 'video', { maxHeight: settings.maxHeight }) : null);
    if (!videoStream && !audioStream) throw new DownloadError('empty-mpd', 'DASH 清单里没有音视频');
    let videoBytes = null;
    let audioBytes = null;
    if (videoStream) {
      videoBytes = await downloadDashStream(env, videoStream, source, {
        onProgress: (percent) => { if (settings.onProgress) settings.onProgress(percent * 0.85, 0, 0, { label: '视频' }); },
        info: { label: '视频', type: 'video' }
      });
    }
    if (audioStream) {
      audioBytes = await downloadDashStream(env, audioStream, source, {
        onProgress: (percent) => { if (settings.onProgress) settings.onProgress(85 + percent * 0.12, 0, 0, { label: '音频' }); },
        info: { label: '音频', type: 'audio' }
      });
    }
    return { media: videoBytes, audio: audioBytes, isTs: false, isFmp4: true, dash: true };
  }

  /* ----------------------------------------------------------------------- */
  /* Remuxing                                                                 */
  /* ----------------------------------------------------------------------- */

  /**
   * Turn one or two raw streams into a single MP4 when possible.
   *
   * Returns `{ bytes, mime, ext, note, audioIncluded }`.  `audioIncluded`
   * tells the caller whether the returned file actually carries sound: either
   * the video stream already had its own audio track or the separately
   * downloaded audio track was muxed in.  When it is false the audio bytes
   * (if any) must still be saved as their own file, and a failed audio track
   * download must surface as an error instead of a silent video.
   */
  async function remux(env, media, audio, container) {
    const mp4 = Mp4();
    if (!mp4) return null;
    const videoBytes = media ? bytesOf(media) : null;
    const audioBytes = audio ? bytesOf(audio) : null;
    const hasSeparateAudio = !!(audioBytes && audioBytes.byteLength);
    if (!videoBytes || !videoBytes.byteLength) return null;

    const parseTracks = value => {
      if (!value || !value.byteLength) return null;
      try {
        const result = mp4.parse(value);
        return result && result.ok && result.tracks.length ? result.tracks : null;
      } catch (e) { return null; }
    };
    const audioTracksOf = value => {
      const tracks = parseTracks(value);
      return tracks ? tracks.filter(track => track.type === 'audio') : [];
    };
    const buildWith = (tracks, note, audioIncluded) => {
      if (!tracks || !tracks.length) return null;
      try {
        const built = mp4.build(tracks);
        if (!built || !built.ok) return null;
        return {
          bytes: built.bytes,
          mime: 'video/mp4',
          ext: 'mp4',
          note: note || '',
          audioIncluded: audioIncluded === true
        };
      } catch (e) { return null; }
    };

    try {
      const separateAudio = audioBytes ? audioTracksOf(audioBytes) : [];
      if (mp4.isMp4(videoBytes)) {
        let parsed = null;
        try { parsed = mp4.parse(videoBytes); } catch (e) { parsed = null; }
        if (!parsed || !parsed.ok || !parsed.tracks.length) return null;
        const videoTracks = parsed.tracks.filter(track => track.type === 'video');
        const videoHasAudio = parsed.tracks.some(track => track.type === 'audio');
        // Merge a separate MP4 audio track into the video file whenever both
        // parse as MP4 (fragmented DASH/HLS, or progressive + audio track).
        if (separateAudio.length && videoTracks.length) {
          const built = buildWith(videoTracks.concat(separateAudio), '已合流', true);
          if (built) return built;
        }
        if (parsed.fragmented) {
          // The muxer could not include the separate audio track: the output
          // only has sound if the video stream itself carried audio.
          const built = buildWith(parsed.tracks, '', videoHasAudio);
          if (built) return built;
        } else {
          // Only a fragmented (moof/traf) file has to be rewritten into a
          // progressive one.  A progressive MP4 straight from a CDN — X,
          // Instagram, TikTok, Douyin — is already a finished, playable file:
          // rebuilding its moov loses the edit list and udta metadata and
          // repacks the chunk table, and stricter desktop players reject the
          // result even though Chrome plays it.  Keep those bytes untouched.
          return {
            bytes: videoBytes,
            mime: 'video/mp4',
            ext: 'mp4',
            note: '',
            audioIncluded: videoHasAudio
          };
        }
      }
      // MPEG-TS (HLS segments): demux the video and rebuild one progressive
      // MP4 together with the separate audio track when there is one.
      const demuxer = Mp2t();
      if (demuxer) {
        let tsTracks = null;
        try {
          const parsedTs = demuxer.demux(videoBytes);
          if (parsedTs && parsedTs.ok && parsedTs.tracks && parsedTs.tracks.length) tsTracks = parsedTs.tracks;
        } catch (e) { tsTracks = null; }
        if (tsTracks) {
          const tsVideo = tsTracks.filter(track => track.type === 'video');
          const tsHasAudio = tsTracks.some(track => track.type === 'audio');
          if (separateAudio.length) {
            const built = buildWith((tsVideo.length ? tsVideo : tsTracks).concat(separateAudio), '已合流', true);
            if (built) return built;
          }
          const built = buildWith(tsTracks, 'TS 已转封装为 MP4', tsHasAudio);
          if (built) return built;
        }
      }
    } catch (e) {
      // Remuxing is best-effort: the raw streams are still saved separately.
    }
    return null;
  }

  /** Remux MPEG-TS segments into MP4 (H.264 + AAC). */
  async function remuxTs(env, tsBytes) {
    const demuxer = Mp2t();
    const mp4 = Mp4();
    if (!demuxer || !mp4) return null;
    const parsed = demuxer.demux(tsBytes);
    if (!parsed || !parsed.ok || !parsed.tracks.length) return null;
    const built = mp4.build(parsed.tracks);
    if (!built || !built.ok) return null;
    return { bytes: built.bytes, mime: 'video/mp4', ext: 'mp4', note: 'TS 已转封装为 MP4' };
  }

  /* ----------------------------------------------------------------------- */
  /* Public API                                                               */
  /* ----------------------------------------------------------------------- */

  /**
   * Inspect a URL to decide how it should be downloaded.
   * @returns {{ok:boolean, kind:'file'|'hls'|'dash', size:number, contentType:string}}
   */
  async function probe(env, url) {
    const target = String(url || '');
    if (!/^https?:\/\//i.test(target)) return { ok: false, reason: 'invalid-url', kind: 'file', size: 0, contentType: '' };
    if (isM3u8(target)) return { ok: true, kind: 'hls', size: 0, contentType: 'application/vnd.apple.mpegurl' };
    if (isMpd(target)) return { ok: true, kind: 'dash', size: 0, contentType: 'application/dash+xml' };
    try {
      const result = await request(env, target, { range: '0-1', attempts: 2, timeout: 20000 });
      const response = result.response;
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      const range = String(response.headers.get('content-range') || '');
      const sizeMatch = /\/(\d+)\s*$/.exec(range);
      const size = sizeMatch ? Number(sizeMatch[1]) : Number(response.headers.get('content-length') || 0);
      if (/mpegurl|m3u8/.test(type)) return { ok: true, kind: 'hls', size, contentType: type };
      if (/dash\+xml|mpd/.test(type)) return { ok: true, kind: 'dash', size, contentType: type };
      return { ok: true, kind: 'file', size, contentType: type, acceptRanges: response.status === 206 };
    } catch (e) {
      return { ok: false, reason: e && e.code || 'network', kind: 'file', size: 0, contentType: '' };
    }
  }

  function pickExtension(source, mime, fallback) {
    const fromUrl = extensionOf(source && (source.url || (source.urls && source.urls[0])));
    if (fromUrl && /^(mp4|m4v|webm|mkv|flv|ts|mp3|m4a|aac|wav|opus|mov)$/i.test(fromUrl)) return fromUrl;
    const type = String(mime || '').toLowerCase();
    if (/webm/.test(type)) return 'webm';
    if (/mpegts|mp2t/.test(type)) return 'ts';
    if (/flv/.test(type)) return 'flv';
    if (/audio\/mpeg/.test(type)) return 'mp3';
    if (/audio\/mp4|audio\/aac|m4a/.test(type)) return 'm4a';
    if (/audio\//.test(type)) return 'mp3';
    return fallback || 'mp4';
  }

  /** Guess the container of a separately saved audio track from its magic bytes. */
  function sniffAudioExtension(bytes) {
    if (!bytes || bytes.byteLength < 4) return '';
    const head = bytes;
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'mp3';
    if (head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) return 'flac';
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
    if (head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) return 'ogg';
    if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) return 'wav';
    if (head[0] === 0xff && (head[1] & 0xf6) === 0xf0) return 'aac';
    if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
    if (head.byteLength >= 12 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) return 'm4a';
    return '';
  }

  function audioMimeOf(ext) {
    const value = String(ext || '').toLowerCase();
    if (value === 'mp3') return 'audio/mpeg';
    if (value === 'flac') return 'audio/flac';
    if (value === 'aac') return 'audio/aac';
    if (value === 'webm' || value === 'opus') return 'audio/webm';
    if (value === 'ogg') return 'audio/ogg';
    if (value === 'wav') return 'audio/wav';
    return 'audio/mp4';
  }

  /**
   * Run a download job.
   *
   * job = {
   *   kind: 'video'|'audio'|'asset',
   *   base: 'file name without extension',
   *   video: Source|null, audio: Source|null,
   *   assets: [{ kind, url, base, ext }],
   *   merge: boolean, maxHeight: number,
   *   container: 'mp4'|'m4a'|'mp3'|...
   * }
   * Source = { type:'file'|'hls'|'dash', url, urls, headers, referer, parallel }
   *
   * env = {
   *   fetch, crypto, onProgress(percent, received, total, info), cancelled()
   * }
   * @returns {{ok:true, files:Array<{name:string, data:Blob, kind:string}>, note:string}}
   */
  async function run(job, env) {
    const actualJob = job || {};
    if (!env || typeof env.fetch !== 'function') throw new DownloadError('env', '下载环境不可用');
    const base = sanitizeName(actualJob.base || actualJob.title || actualJob.filename || 'media', 'media');
    const files = [];
    const progress = (percent, info) => {
      if (typeof env.onProgress === 'function') env.onProgress(Math.max(0, Math.min(100, percent)), info);
    };
    const videoSource = actualJob.video || null;
    const audioSource = actualJob.audio || null;
    const merge = actualJob.merge !== false;
    const container = String(actualJob.container || '').toLowerCase();
    const notes = [];

    const resolveSource = async (source, share, label) => {
      const type = String(source.type || '').toLowerCase();
      const urls = sourceUrls(source);
      if (!urls.length) throw new DownloadError('no-url', '没有可下载的媒体地址');
      const effective = type || (isM3u8(urls[0]) ? 'hls' : (isMpd(urls[0]) ? 'dash' : 'file'));
      // Extensionless CDN URLs (jable.tv and most streaming sites) look like
      // plain files.  Probe once with a range request when the type is not
      // explicit: an HLS manifest with no `.m3u8` suffix must not be saved
      // verbatim as a broken MP4.
      let streamKind = effective;
      if (streamKind === 'file') {
        const firstExt = extensionOf(urls[0]).toLowerCase();
        const knownFile = /^(?:mp4|m4v|webm|mkv|flv|mov|mp3|m4a|aac|wav|ogg|opus|oga|jpe?g|png|webp|gif)$/.test(firstExt);
        if (!knownFile) {
          try {
            const info = await probe(env, urls[0]);
            if (info && info.ok && (info.kind === 'hls' || info.kind === 'dash')) streamKind = info.kind;
          } catch (e) { /* keep the plain-file path */ }
        }
      }
      return runFirstAvailable(env, urls, async url => {
        if (streamKind === 'hls') return downloadHls(env, url, source, {
          maxHeight: actualJob.maxHeight,
          allowAudioOnly: label === '音频',
          onProgress: (percent, received, total, info) => progress(share.start + (percent / 100) * share.size, Object.assign({ label }, info)),
          info: { label }
        });
        if (streamKind === 'dash') return downloadDash(env, url, source, {
          maxHeight: actualJob.maxHeight,
          kind: actualJob.kind,
          onProgress: (percent, received, total, info) => progress(share.start + (percent / 100) * share.size, Object.assign({ label }, info)),
          info: { label }
        });
        const data = await (source.parallel === false
          ? fetchBytes(env, url, {
            headers: sourceHeaders(source, url),
            onProgress: (received, total) => {
              const ratio = total > 0 ? received / total : 0;
              progress(share.start + ratio * share.size, { label });
            },
            info: { label }
          })
          : fetchParallel(env, url, {
            headers: sourceHeaders(source, url),
            onProgress: (received, total) => {
              const ratio = total > 0 ? received / total : 0;
              progress(share.start + ratio * share.size, { label });
            },
            info: { label }
          }));
        const parts = data.parts;
        const merged = concatBytes(parts);
        parts.length = 0;
        return {
          media: merged,
          audio: null,
          isTs: /mpegts|mp2t/i.test(data.contentType || '') || looksLikeTs(merged),
          isFmp4: false,
          contentType: data.contentType,
          size: data.received
        };
      });
    };

    let result = null;
    if (videoSource && audioSource) {
      const videoResult = await resolveSource(videoSource, { start: 0, size: merge ? 82 : 78 }, '视频');
      // An HLS master playlist may already carry its own audio rendition in
      // `videoResult.audio`: never download or overwrite it twice.  The
      // separate audio source is only fetched when that track is missing
      // (and even with merge:false it must still be downloaded).
      let audio = videoResult.audio || null;
      if (!audio) {
        const share = merge ? { start: 82, size: 12 } : { start: 78, size: 16 };
        const audioResult = await resolveSource(audioSource, share, '音频');
        audio = audioResult.media || audioResult.audio;
      }
      result = Object.assign({}, videoResult, {
        media: videoResult.media,
        audio,
        isTs: videoResult.isTs
      });
    } else if (videoSource) {
      result = await resolveSource(videoSource, { start: 0, size: 94 }, '视频');
    } else if (audioSource) {
      result = await resolveSource(audioSource, { start: 0, size: 94 }, '音频');
    } else if (Array.isArray(actualJob.assets) && actualJob.assets.length) {
      result = { media: null, audio: null, isTs: false, isFmp4: false, size: 0 };
    } else {
      throw new DownloadError('no-source', '没有要下载的内容');
    }

    // Extra assets (subtitles, danmaku, cover, images) are independent files.
    for (const asset of (Array.isArray(actualJob.assets) ? actualJob.assets : [])) {
      if (!asset || !asset.url) continue;
      checkCancelled(env);
      try {
        const data = await fetchBytes(env, asset.url, {
          headers: sourceHeaders({ headers: asset.headers, referer: asset.referer }, asset.url),
          attempts: 3
        });
        const blob = new Blob(data.parts, { type: asset.mime || 'application/octet-stream' });
        files.push({
          name: sanitizeName(asset.base || base, base) + '.' + sanitizeName(asset.ext || 'bin', 'bin'),
          data: blob,
          kind: asset.kind || 'asset'
        });
      } catch (e) {
        if (e && e.code === 'cancelled') throw e;
        notes.push('附加文件下载失败：' + String(e && e.message || e).slice(0, 80));
      }
    }

    if (result && (result.media || result.audio)) {
      progress(95, { label: '处理中' });
      // A DASH/HLS source may expose audio only (audio-only adaptation set).
      const videoBytesIn = result.media ? bytesOf(result.media) : null;
      const audioOnlyResult = !videoBytesIn;
      let mediaBytes = videoBytesIn || bytesOf(result.audio);
      let audioBytes = videoBytesIn && result.audio ? bytesOf(result.audio) : null;
      const audioProblem = String(result.audioFailed || '');
      // Drop the engine's references: once remuxing replaces mediaBytes the
      // raw stream buffers must be collectable during the remux peak.
      result.media = null;
      result.audio = null;
      let ext = container || (actualJob.kind === 'audio' ? 'm4a' : 'mp4');
      let mime = actualJob.kind === 'audio' ? 'audio/mp4' : 'video/mp4';
      let output = null;

      if (!audioOnlyResult && mediaBytes.byteLength) {
        try {
          // merge:false keeps video and audio as two files, so the audio track
          // is not handed to the muxer in that mode.
          output = await remux(env, mediaBytes, merge ? audioBytes : null, container);
        } catch (e) { output = null; }
      }

      if (output && output.bytes) {
        mediaBytes = bytesOf(output.bytes);
        if (output.audioIncluded === true) audioBytes = null;
        ext = output.ext || ext;
        mime = output.mime || mime;
        if (output.note) notes.push(output.note);
        // A remux of an audio-only job produces an MP4 container with a single
        // audio track; keep the audio extension instead of calling it .mp4.
        if (actualJob.kind === 'audio') {
          ext = container || (audioSource && audioSource.ext) || pickExtension(audioSource, '', 'm4a');
          if (ext === 'mp4') ext = 'm4a';
          mime = /flac/i.test(ext) ? 'audio/flac' : (/mp3/i.test(ext) ? 'audio/mpeg' : 'audio/mp4');
        }
      } else if (result.isTs) {
        ext = 'ts';
        mime = 'video/mp2t';
      } else {
        // No remux: keep each stream as its own file.
        const guessed = pickExtension(videoSource || audioSource, result.contentType, actualJob.kind === 'audio' ? 'm4a' : 'mp4');
        if (!container) ext = guessed;
      }

      // A downloaded audio track must never be dropped silently.  When the
      // muxer could not include it (merge:false, a container it cannot
      // rewrite, or an audio codec it cannot parse) save it next to the video.
      if (!audioOnlyResult && audioBytes && audioBytes.byteLength) {
        const declared = String((actualJob.audio && actualJob.audio.ext) || '').toLowerCase();
        const fromUrl = extensionOf(audioSource && (audioSource.url || (audioSource.urls && audioSource.urls[0])));
        let audioExt = /^(?:m4a|mp4|aac|mp3|flac|webm|opus|ogg|wav)$/.test(declared) ? declared
          : (/^(?:m4a|mp4|aac|mp3|flac|webm|opus|ogg|wav)$/i.test(fromUrl) ? fromUrl.toLowerCase() : '');
        if (!audioExt) audioExt = sniffAudioExtension(audioBytes) || 'm4a';
        if (audioExt === 'mp4') audioExt = 'm4a';
        files.push({
          name: base + '_audio.' + audioExt,
          data: new Blob([audioBytes], { type: audioMimeOf(audioExt) }),
          kind: 'audio'
        });
        notes.push('音频已另存为 ' + base + '_audio.' + audioExt);
        audioBytes = null;
      }
      // The only audio track failed to download and the saved video has no
      // sound: surface an error instead of handing over a silent file.
      if (!audioOnlyResult && audioProblem && !(output && output.audioIncluded) && !files.some(file => file.kind === 'audio')) {
        throw new DownloadError('audio', '音频流下载失败，未保存无声视频：' + audioProblem);
      }
      progress(99, { label: '保存中' });
      files.unshift({ name: base + '.' + ext, data: new Blob([mediaBytes], { type: mime }), kind: actualJob.kind || 'video' });
    }

    if (!files.length) throw new DownloadError('empty', '没有下载到任何文件');
    progress(100, { label: '完成' });
    return { ok: true, files, note: notes.filter(Boolean).join('；') };
  }

  const api = { run, probe, sanitizeName, extensionOf, sourceHeaders, looksLikeTs, DownloadError };
  root.LinkDragDownloader = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
