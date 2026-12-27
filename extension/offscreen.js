'use strict';

function wavChunk(buffer, sampleRate, startFrame, endFrame) {
  const channels = 1;
  // startFrame/endFrame are output-timeline positions (16 kHz).  Converting
  // source offsets to output frames *and then* applying the source/output rate
  // ratio again made every chunk after the first run too fast and end in
  // silence.
  const frames = Math.max(0, Math.floor(endFrame) - Math.floor(startFrame));
  const out = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(out);
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 2, true);
  let offset = 44;
  const sourceRate = buffer.sampleRate;
  const channel = buffer.getChannelData(0);
  const start = Math.max(0, Math.floor(startFrame));
  for (let i = 0; i < frames; i++) {
    const sourceIndex = Math.min(buffer.length - 1, Math.floor((start + i) * sourceRate / sampleRate));
    const sample = channel[sourceIndex] || 0;
    const value = Math.max(-1, Math.min(1, sample));
    view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7FFF, true);
    offset += 2;
  }
  return new Blob([out], { type: 'audio/wav' });
}

function blobToDataUrl(blob) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => resolve('');
    reader.readAsDataURL(blob);
  });
}

async function transcribeAudioFile(dataUrl, endpoint, key, model) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return { ok: false, reason: 'bad-data' };
  const bytes = Uint8Array.from(atob(dataUrl.slice(comma + 1)), char => char.charCodeAt(0));
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model || 'FunAudioLLM/SenseVoiceSmall');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 240000);
  try {
    const res = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 180) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const text = String((data && data.text) || (!data ? raw : '') || '').trim();
    return text ? { ok: true, text } : { ok: false, reason: 'empty-asr' };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeRemote(request) {
  const url = String(request && request.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: 'invalid-url' };
  // Validate credentials before downloading a potentially huge media file.
  const endpoint = String(request.endpoint || '').replace(/\/chat\/completions\/?$/i, '/audio/transcriptions');
  const key = String(request.key || '');
  const model = String(request.model || 'FunAudioLLM/SenseVoiceSmall');
  if (!endpoint || !key) return { ok: false, reason: 'missing-config' };
  const headers = {};
  // Signed CDN URLs often check Referer/Origin.  Derive them from the page that
  // produced the URL instead of only special-casing Bilibili: Douyin, TikTok,
  // Kuaishou, Xigua and Xiaohongshu all need this for direct MP4 extraction.
  const referer = String(request.referer || '');
  let mediaOrigin = '';
  try {
    const parsed = new URL(referer);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') mediaOrigin = parsed.origin + '/';
  } catch (e) { mediaOrigin = ''; }
  if (mediaOrigin && /(douyin|iesdouyin|tiktok|kuaishou|ixigua|xhscdn|xiaohongshu|bilibili|bilivideo|hdslb)/i.test(url)) {
    headers.Referer = mediaOrigin;
    headers.Origin = mediaOrigin.replace(/\/$/, '');
    headers.Accept = '*/*';
  } else if (/bilibili|bilivideo/i.test(url)) {
    headers.Referer = 'https://www.bilibili.com/';
    headers.Origin = 'https://www.bilibili.com';
    headers.Accept = '*/*';
  }
  const maxBytes = Number(request.maxBytes) || 120 * 1024 * 1024;
  // Signed Douyin URLs can be hundreds of MB.  Probe with a one-byte range so
  // an over-limit file is rejected before allocating it.
  if (maxBytes > 0 && /douyin|iesdouyin|tiktok|kuaishou|ixigua/i.test(url)) {
    try {
      const probe = await fetch(url, {
        method: 'GET', credentials: 'include', redirect: 'follow',
        headers: Object.assign({}, headers, { Range: 'bytes=0-0' })
      });
      const contentRange = probe.headers.get('content-range') || '';
      const total = Number(String(contentRange).split('/')[1]);
      try { await probe.arrayBuffer(); } catch (e) { /* ignore */ }
      if (total && total > maxBytes) return { ok: false, reason: 'too-large', size: total, detail: '媒体 ' + Math.round(total / 1048576) + 'MB，超过 ' + Math.round(maxBytes / 1048576) + 'MB' };
    } catch (e) { /* range unsupported: fall through to the normal download */ }
  }
  let res;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    res = await fetch(url, { credentials: 'include', redirect: 'follow', headers, signal: controller.signal });
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  }
  if (!res.ok) { clearTimeout(timer); return { ok: false, reason: 'http', detail: '媒体 HTTP ' + res.status }; }
  let bytes;
  try {
    bytes = await res.arrayBuffer();
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: '媒体读取失败' };
  } finally {
    clearTimeout(timer);
  }
  if (bytes.byteLength > maxBytes) return { ok: false, reason: 'too-large', size: bytes.byteLength, detail: '音频超过 ' + Math.round(maxBytes / 1048576) + 'MB' };
  let audio;
  let context = null;
  try {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    // Long podcasts can be 30–60 minutes.  Decoding them at 48 kHz creates a
    // huge AudioBuffer; 16 kHz is all the ASR pipeline needs and cuts memory
    // to one third.
    try { context = new AudioCtor({ sampleRate: 16000 }); }
    catch (e) { context = new AudioCtor(); }
    audio = await Promise.race([
      context.decodeAudioData(bytes.slice(0)),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('音频解码超时')), 90000))
    ]);
  } catch (e) {
    return { ok: false, reason: 'decode', detail: e && e.message ? String(e.message).slice(0, 160) : '无法解码音频' };
  } finally {
    // Chromium caps the number of live AudioContexts per document (~6), so a
    // failed or timed-out decode must release its context as well.
    if (context) { try { await context.close(); } catch (e) { /* ignore */ } }
  }
  const sampleRate = 16000;
  const chunkSeconds = Number(request.chunkSeconds) || 300;
  const totalFrames = Math.ceil(audio.duration * sampleRate);
  const chunkFrames = Math.max(1, Math.round(sampleRate * chunkSeconds));
  const totalChunks = Math.ceil(totalFrames / chunkFrames);
  if (!totalChunks || !Number.isFinite(totalChunks)) return { ok: false, reason: 'empty-audio' };
  const parts = new Array(totalChunks);
  let nextChunk = 0;
  let failure = null;
  const worker = async () => {
    while (!failure) {
      const index = nextChunk++;
      if (index >= totalChunks) return;
      const start = index * chunkFrames;
      const end = Math.min(totalFrames, start + chunkFrames);
      const chunk = await blobToDataUrl(wavChunk(audio, sampleRate, start, end));
      if (!chunk) {
        failure = { reason: 'encode', detail: '第 ' + (index + 1) + ' 段编码失败' };
        return;
      }
      const one = await transcribeAudioFile(chunk, endpoint, key, model);
      if (!one.ok) {
        failure = { reason: 'asr', detail: '第 ' + (index + 1) + '/' + totalChunks + ' 段：' + (one.detail || one.reason || '转写失败') };
        return;
      }
      parts[index] = one.text;
    }
  };
  // Two in-flight chunks keep the ASR endpoint busy without flooding it.  The
  // old sequential loop made a 36-minute video wait for every 5-minute upload
  // one after another even when the provider accepted concurrent requests.
  const concurrency = Math.min(3, totalChunks);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (failure) return { ok: false, reason: failure.reason, detail: failure.detail };
  // `parts` keeps the order of the fixed-length chunks so the page can turn
  // them into timed cues (ASR itself returns plain text without timestamps).
  return { ok: true, text: parts.join('\n'), chunks: totalChunks, chunkSeconds: chunkSeconds, duration: audio.duration, parts: parts };
}

/**
 * Copy a PNG to the system clipboard.  Offscreen documents run with the
 * extension's clipboardWrite permission and hold a real DOM, so the
 * contenteditable + execCommand fallback works even when the async Clipboard
 * API refuses because the document is not focused.
 */
async function copyImageToClipboard(dataUrl) {
  const value = String(dataUrl || '');
  if (!/^data:image\//i.test(value)) return { ok: false, reason: 'bad-data' };
  try {
    const response = await fetch(value);
    const blob = await response.blob();
    if (navigator.clipboard && typeof window.ClipboardItem === 'function') {
      await navigator.clipboard.write([new window.ClipboardItem({ [blob.type || 'image/png']: blob })]);
      return { ok: true, via: 'async' };
    }
  } catch (e) { /* fall back to the selection hack */ }
  try {
    const holder = document.createElement('div');
    holder.contentEditable = 'true';
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;opacity:0;';
    const image = document.createElement('img');
    image.src = value;
    holder.appendChild(image);
    document.body.appendChild(holder);
    const range = document.createRange();
    range.selectNodeContents(holder);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const ok = document.execCommand('copy');
    selection.removeAllRanges();
    holder.remove();
    return ok ? { ok: true, via: 'execCommand' } : { ok: false, reason: 'exec-command-failed' };
  } catch (e) {
    return { ok: false, reason: 'exception', detail: String((e && e.message) || e).slice(0, 160) };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'ldp-offscreen') return false;
  if (message.type === 'copyImage') {
    copyImageToClipboard(message.dataUrl).then(sendResponse, error => {
      sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) });
    });
    return true;
  }
  if (message.type !== 'transcribe') return false;
  transcribeRemote(message.request || {}).then(sendResponse, error => {
    sendResponse({ ok: false, reason: 'exception', detail: error && error.message ? error.message : String(error) });
  });
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.target === 'ldp-offscreen' && message.type === 'revoke') {
    // The background only asks for this after chrome.downloads reports the
    // download complete/interrupted (or failed to start), so the blob URL is no
    // longer needed and can be freed right away.
    const url = String(message.url || '');
    if (url) releaseCompletedResultByUrl(url);
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

/* ------------------------------------------------------------------------- */
/* Download engine host                                                       */
/* ------------------------------------------------------------------------- */

/**
 * Jobs currently running in this document.  The background worker forwards
 * "cancel" messages here; the engine checks the flag between chunks so a
 * cancelled download stops fetching immediately instead of finishing silently.
 */
const runningDownloadJobs = new Map();
/**
 * Finished job outputs kept alive until the page finishes streaming them into
 * the folder the user picked in the system folder dialog (or until the
 * `<a download>` hand-off releases the blob URLs).  `blobs` holds the actual
 * Blob objects so each chunk can be sliced without copying the whole file.
 */
const completedDownloadResults = new Map();
// Blob URLs pinned for the page's folder-picker hand-off: keep them long
// enough to finish a slow save, but not for two hours — each entry can pin
// hundreds of megabytes of Blob data in the offscreen document.
const COMPLETED_RESULT_TTL = 20 * 60 * 1000;
const COMPLETED_RESULT_MAX = 4;
// An object URL handed to <a download> only needs to stay alive until the
// browser's download manager has picked up the blob; there is no completion
// event for that path, so release on a conservative timer instead of never.
const ANCHOR_RELEASE_DELAY_MS = 60 * 1000;
const SHA256_MAX_BYTES = 64 * 1024 * 1024;
let completedPruneTimer = 0;

function pruneCompletedDownloadResults() {
  const now = Date.now();
  for (const [jobId, entry] of completedDownloadResults) {
    if (!entry || now - Number(entry.at || 0) > COMPLETED_RESULT_TTL) releaseCompletedResult(jobId);
  }
  if (!completedDownloadResults.size && completedPruneTimer) {
    clearInterval(completedPruneTimer);
    completedPruneTimer = 0;
  }
}

function stopCompletedPruneIfIdle() {
  if (!completedDownloadResults.size && completedPruneTimer) {
    clearInterval(completedPruneTimer);
    completedPruneTimer = 0;
  }
}

function releaseCompletedResult(jobId) {
  const entry = completedDownloadResults.get(jobId);
  if (!entry) return;
  for (const file of (entry.files || [])) {
    if (file && file.objectUrl) { try { URL.revokeObjectURL(file.objectUrl); } catch (e) { /* ignore */ } }
  }
  completedDownloadResults.delete(jobId);
  stopCompletedPruneIfIdle();
}

function releaseCompletedResultByUrl(url) {
  const target = String(url || '');
  if (!target) return;
  try { URL.revokeObjectURL(target); } catch (e) { /* ignore */ }
  for (const [jobId, entry] of completedDownloadResults) {
    if (entry && Array.isArray(entry.files) && entry.files.some(file => file && file.objectUrl === target)) {
      completedDownloadResults.delete(jobId);
    }
  }
  stopCompletedPruneIfIdle();
}

function rememberCompletedResult(jobId, files, blobs) {
  completedDownloadResults.set(jobId, { files, blobs, at: Date.now() });
  while (completedDownloadResults.size > COMPLETED_RESULT_MAX) {
    releaseCompletedResult(completedDownloadResults.keys().next().value);
  }
  if (!completedPruneTimer) completedPruneTimer = setInterval(pruneCompletedDownloadResults, 5 * 60 * 1000);
}

function scheduleAnchorRelease(url, delayMs) {
  const target = String(url || '');
  if (!target) return;
  setTimeout(() => releaseCompletedResultByUrl(target), Math.max(1000, Number(delayMs) || ANCHOR_RELEASE_DELAY_MS));
}

async function readDownloadChunk(request) {
  const jobId = String((request && request.jobId) || '');
  const index = Math.max(0, Number(request && request.index) || 0);
  const entry = completedDownloadResults.get(jobId);
  if (!entry || !entry.files || !entry.files[index]) return { ok: false, reason: 'not-found' };
  const file = entry.files[index];
  const size = Math.max(0, Number(file.size) || 0);
  const offset = Math.max(0, Math.min(size, Number(request && request.offset) || 0));
  const want = Math.max(1, Math.min(8 * 1024 * 1024, Number(request && request.size) || 4 * 1024 * 1024));
  if (offset >= size) return { ok: true, base64: '', offset, next: size, eof: true, size };
  const end = Math.min(size, offset + want);
  try {
    const blob = (entry.blobs && entry.blobs[index]) || await (await fetch(file.objectUrl)).blob();
    const dataUrl = await blobToDataUrl(blob.slice(offset, end));
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return { ok: false, reason: 'encode-failed' };
    return { ok: true, base64: dataUrl.slice(comma + 1), offset, next: end, eof: end >= size, size };
  } catch (e) {
    return { ok: false, reason: 'read-failed', detail: String((e && e.message) || e).slice(0, 160) };
  }
}

function offlineReportProgress(jobId, percent, info) {
  try {
    chrome.runtime.sendMessage({
      target: 'ldp-background',
      type: 'downloadProgress',
      jobId,
      percent: Math.max(0, Math.min(100, Number(percent) || 0)),
      label: String((info && info.label) || ''),
      received: Number((info && info.received) || 0),
      total: Number((info && info.total) || 0)
    }, () => { try { void chrome.runtime.lastError; } catch (e) { /* ignore */ } });
  } catch (e) { /* worker asleep; progress is best-effort */ }
}

async function transcodeAudioToMp3(blob) {
  let audioContext = null;
  try {
    if (!window.lamejs || !blob || typeof AudioContext === 'undefined') return null;
    audioContext = new AudioContext();
    const audio = await audioContext.decodeAudioData(await blob.arrayBuffer());
    const channels = Math.min(2, Number(audio.numberOfChannels) || 1);
    const sampleRate = Number(audio.sampleRate) || 44100;
    const encoder = new window.lamejs.Mp3Encoder(channels, sampleRate, 192);
    const left = audio.getChannelData(0);
    const right = channels > 1 ? audio.getChannelData(1) : left;
    // Convert one 1152-sample block at a time instead of materialising two
    // full-track Int16Array copies: a 2-hour stereo track would otherwise add
    // ~800 MB of temporary buffers on top of the decoded Float32 audio.
    const block = 1152;
    const leftBlock = new Int16Array(block);
    const rightBlock = new Int16Array(block);
    const parts = [];
    for (let index = 0; index < left.length; index += block) {
      const count = Math.min(block, left.length - index);
      for (let i = 0; i < count; i += 1) {
        const l = Math.max(-1, Math.min(1, left[index + i]));
        leftBlock[i] = l < 0 ? l * 0x8000 : l * 0x7FFF;
        const r = Math.max(-1, Math.min(1, right[index + i]));
        rightBlock[i] = r < 0 ? r * 0x8000 : r * 0x7FFF;
      }
      const chunk = encoder.encodeBuffer(leftBlock.subarray(0, count), rightBlock.subarray(0, count));
      if (chunk.length) parts.push(new Uint8Array(chunk));
    }
    const tail = encoder.flush();
    if (tail.length) parts.push(new Uint8Array(tail));
    return parts.length ? new Blob(parts, { type: 'audio/mpeg' }) : null;
  } catch (e) { return null; }
  finally {
    if (audioContext) { try { await audioContext.close(); } catch (e) { /* ignore */ } }
  }
}

function asciiAtBytes(bytes, offset, text) {
  if (!bytes || bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function indexOfAsciiBytes(bytes, text, limit) {
  const max = Math.min(bytes.length - text.length, limit == null ? bytes.length : limit);
  for (let index = 0; index <= max; index += 1) {
    if (asciiAtBytes(bytes, index, text)) return index;
  }
  return -1;
}

/** Detect the real media container from the leading bytes of a finished file. */
function mediaExtensionFromBytes(bytes, kindHint) {
  if (!bytes || bytes.length < 4) return '';
  const b = bytes;
  // ISO BMFF (mp4 / m4a / mov / 3gp)
  if (b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = b.length >= 12 ? String.fromCharCode(b[8], b[9], b[10], b[11]) : '';
    if (brand === 'qt  ') return 'mov';
    if (/^3g[p2]/i.test(brand)) return '3gp';
    if (/^M4[ABP] /i.test(brand) || /^F4[AB] /.test(brand)) return 'm4a';
    if (/audio/i.test(String(kindHint || '')) && !/^M4V /i.test(brand)) return 'm4a';
    return 'mp4';
  }
  // Matroska / WebM (EBML)
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return indexOfAsciiBytes(b, 'webm', 64) >= 0 ? 'webm' : 'mkv';
  }
  // RIFF container
  if (asciiAtBytes(b, 0, 'RIFF') && b.length >= 12) {
    if (asciiAtBytes(b, 8, 'WAVE')) return 'wav';
    if (asciiAtBytes(b, 8, 'AVI ')) return 'avi';
    if (asciiAtBytes(b, 8, 'WEBP')) return 'webp';
  }
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'ogg';
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return 'flac';
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'mp3';
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return 'mp3';
  if (b[0] === 0x46 && b[1] === 0x4c && b[2] === 0x56 && b[3] === 0x01) return 'flv';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (asciiAtBytes(b, 0, 'GIF87a') || asciiAtBytes(b, 0, 'GIF89a')) return 'gif';
  if (b[0] === 0x47 && b.length >= 189 && b[188] === 0x47) return 'ts';
  return '';
}

/** Fix a mislabelled file extension using its real container signature. */
function correctDownloadFileName(name, bytes, kindHint) {
  const original = String(name || 'media');
  const actual = mediaExtensionFromBytes(bytes, kindHint);
  if (!actual) return original;
  const dot = original.lastIndexOf('.');
  const hasExt = dot > 0 && /^\.[a-z0-9]{1,8}$/i.test(original.slice(dot));
  const stem = hasExt ? original.slice(0, dot) : original;
  const current = hasExt ? original.slice(dot + 1).toLowerCase() : '';
  if (current === actual || (actual === 'jpg' && current === 'jpeg')) return original;
  return (stem || 'media') + '.' + actual;
}

async function runDownloadJob(jobId, request) {
  const engine = window.LinkDragDownloader;
  if (!engine || typeof engine.run !== 'function') {
    return { ok: false, reason: 'engine-missing', detail: '下载引擎未加载' };
  }
  pruneCompletedDownloadResults();
  const state = {
    cancelled: false, paused: false, startedAt: Date.now(),
    pauseWaiters: [],
    waitIfPaused() {
      if (!state.paused) return Promise.resolve();
      return new Promise(resolve => state.pauseWaiters.push(resolve));
    },
    resume() {
      state.paused = false;
      const waiters = state.pauseWaiters.splice(0);
      for (const resolve of waiters) { try { resolve(); } catch (e) { /* ignore */ } }
    }
  };
  runningDownloadJobs.set(jobId, state);
  // A long download (a 4K movie can take minutes) must not let the MV3 worker
  // go idle: the worker owns progress relay and the downloads API call.
  const heartbeat = setInterval(() => {
    try {
      chrome.runtime.sendMessage({ target: 'ldp-background', type: 'downloadHeartbeat', jobId }, () => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }, 20000);
  try {
    // When the engine touches a new host (segment CDN, key server), ask the
    // worker to extend the tab's Referer rule before the request is sent.
    // One message per hostname keeps the overhead negligible for long HLS jobs.
    const preparedHosts = new Map();
    const prepareUrl = async url => {
      try {
        const parsed = new URL(String(url || ''), location.href);
        if (!/^https?:$/i.test(parsed.protocol)) return;
        const key = parsed.protocol + '//' + parsed.host;
        let pending = preparedHosts.get(key);
        if (!pending) {
          // Store the in-flight promise so concurrent segment fetches to the
          // same new host all wait for the rule instead of racing past it.
          pending = new Promise(resolve => {
            let done = false;
            const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
            const timer = setTimeout(finish, 1500);
            try {
              chrome.runtime.sendMessage({ target: 'ldp-background', type: 'prepareMediaRequest', jobId, url: parsed.href }, () => {
                try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
                finish();
              });
            } catch (e) { finish(); }
          });
          preparedHosts.set(key, pending);
        }
        await pending;
      } catch (e) { /* non-http or messaging unavailable */ }
    };
    const result = await engine.run((request && request.job) || {}, {
      fetch: async (url, init) => { await prepareUrl(url); return fetch(url, init); },
      crypto: window.crypto,
      cancelled: () => state.cancelled,
      waitIfPaused: () => state.waitIfPaused(),
      onProgress: (percent, info) => offlineReportProgress(jobId, percent, info)
    });
    const files = [];
    const blobs = [];
    const job = (request && request.job) || {};
    for (const file of result.files || []) {
      if (!file || !file.data) continue;
      if (job.convertAudio === 'mp3' && (/audio/i.test(String(file.kind || '')) || /\.(m4a|aac|mp4|webm|ogg|opus|wav)$/i.test(String(file.name || '')))) {
        const mp3 = await transcodeAudioToMp3(file.data);
        if (mp3) {
          file.data = mp3;
          file.name = String(file.name || 'audio').replace(/\.[^.]+$/, '') + '.mp3';
        } else {
          // The browser could not decode/encode this track; keep the original
          // bytes and restore the original extension instead of mislabelling it.
          file.name = String(file.name || 'audio').replace(/\.mp3$/i, '.' + String(job.originalContainer || 'm4a'));
        }
      }
      // Validate the finished file's extension against its real magic bytes so
      // a truncated/mislabelled container name cannot survive to disk.
      try {
        const head = new Uint8Array(await file.data.slice(0, 512).arrayBuffer());
        file.name = correctDownloadFileName(file.name, head, job.kind || file.kind || '');
      } catch (e) { /* keep the engine file name */ }
      let sha256 = '';
      try {
        // Reading the whole blob through arrayBuffer() doubles the peak memory
        // of the finished file; hashing is only a diagnostic aid, so cap it.
        if ((Number(file.data.size) || 0) <= SHA256_MAX_BYTES) {
          const digest = await crypto.subtle.digest('SHA-256', await file.data.arrayBuffer());
          sha256 = Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
        }
      } catch (e) { sha256 = ''; }
      const objectUrl = URL.createObjectURL(file.data);
      blobs.push(file.data);
      files.push({
        name: String(file.name || 'media'),
        objectUrl,
        size: Number(file.data.size) || 0,
        sha256,
        kind: String(file.kind || 'file')
      });
    }
    if (!files.length) return { ok: false, reason: 'empty', detail: '没有生成任何文件' };
    rememberCompletedResult(jobId, files, blobs);
    // Tell the worker autonomously as well: if the MV3 worker was restarted
    // while this long job was running, the promise awaiting the RPC is gone,
    // but this message still reaches a fresh worker and saves the file.
    try {
      chrome.runtime.sendMessage({
        target: 'ldp-background',
        type: 'downloadFilesReady',
        jobId,
        files,
        note: String(result.note || '')
      }, () => { try { void chrome.runtime.lastError; } catch (e) { /* ignore */ } });
    } catch (e) { /* ignore */ }
    return { ok: true, files, note: String(result.note || '') };
  } catch (error) {
    const cancelled = !!(error && error.code === 'cancelled');
    try {
      chrome.runtime.sendMessage({
        target: 'ldp-background',
        type: 'downloadFailed',
        jobId,
        cancelled,
        reason: String((error && error.code) || (cancelled ? 'cancelled' : 'exception')),
        message: String((error && error.message) || error || '').slice(0, 300)
      }, () => { try { void chrome.runtime.lastError; } catch (e) { /* ignore */ } });
    } catch (e) { /* ignore */ }
    return {
      ok: false,
      cancelled,
      reason: String((error && error.code) || (cancelled ? 'cancelled' : 'exception')),
      detail: String((error && error.message) || error || '').slice(0, 300)
    };
  } finally {
    clearInterval(heartbeat);
    runningDownloadJobs.delete(jobId);
  }
}

/**
 * Read an HLS playlist and report its variants so the page can offer one
 * quality card per rendition of a master playlist.  A media playlist (or a
 * failed request) leaves the caller with its original single option.
 */
async function probeHlsVariants(request) {
  const url = String((request && request.url) || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: 'invalid-url' };
  const planner = window.LinkDragHlsPlan;
  if (!planner || typeof planner.plan !== 'function') return { ok: false, reason: 'engine-missing' };
  const headers = {};
  const referer = String((request && request.referer) || '');
  if (referer) headers.Referer = referer;
  else if (/video\.twimg\.com|twimg/i.test(url)) headers.Referer = 'https://x.com/';
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => { try { controller && controller.abort(); } catch (e) { /* ignore */ } }, 15000);
  try {
    const response = await fetch(url, { headers, credentials: 'include', redirect: 'follow', signal: controller ? controller.signal : undefined });
    if (!response || !response.ok) return { ok: false, reason: 'http', status: response ? response.status : 0 };
    const text = await response.text();
    const plan = planner.plan(text, url);
    if (!plan || !plan.ok) return { ok: false, reason: (plan && plan.reason) || 'invalid-hls' };
    if (plan.kind !== 'master') return { ok: true, kind: 'media', variants: [] };
    const variants = (plan.variants || []).map(item => ({
      url: item.url,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      bandwidth: Number(item.bandwidth) || 0,
      averageBandwidth: Number(item.averageBandwidth) || 0,
      frameRate: Number(item.frameRate) || 0,
      codecs: String(item.codecs || '')
    }));
    return { ok: true, kind: 'master', variants: variants };
  } catch (error) {
    return { ok: false, reason: 'network', detail: String((error && error.message) || error).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'ldp-offscreen') return false;
  if (message.type === 'anchorDownload') {
    const url = String(message.url || '');
    const filename = String(message.filename || '').trim();
    if (!url || !filename) { sendResponse({ ok: false, reason: 'bad-args' }); return false; }
    try {
      // Save through <a download="…"> rather than chrome.downloads.download():
      // the downloads API filename is ignored whenever another extension
      // listens to onDeterminingFilename, and download managers (IDM …)
      // answer that event with an empty suggestion that wipes our name, so
      // blob URLs land as <uuid>.mp4.  The download attribute becomes the
      // download's suggested filename, which the browser keeps as the
      // fallback even when another extension overrides the filename.
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Free the finished blob once the download manager has had time to pick
      // it up (this path has no downloads.onChanged completion event).
      scheduleAnchorRelease(url, message.releaseAfterMs);
      sendResponse({ ok: true });
    } catch (error) {
      sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) });
    }
    return false;
  }
  if (message.type === 'downloadJob') {
    const jobId = String(message.jobId || '');
    if (!jobId) { sendResponse({ ok: false, reason: 'no-job-id' }); return false; }
    // A retry from the worker (it times out after 30 minutes) must attach to
    // the job that is already running instead of starting a second engine
    // pass over the same segments.
    const existing = runningDownloadJobs.get(jobId);
    if (existing && existing.promise) {
      existing.promise.then(sendResponse, error => {
        sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) });
      });
      return true;
    }
    const promise = runDownloadJob(jobId, message.request || {});
    const started = runningDownloadJobs.get(jobId);
    if (started) started.promise = promise;
    promise.then(sendResponse, error => {
      sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) });
    });
    return true;
  }
  if (message.type === 'downloadPause') {
    const jobId = String(message.jobId || '');
    const state = runningDownloadJobs.get(jobId);
    if (state && typeof state.waitIfPaused === 'function') {
      state.paused = true;
      sendResponse({ ok: true, paused: true });
    } else {
      sendResponse({ ok: false, reason: 'not-running' });
    }
    return false;
  }
  if (message.type === 'downloadResume') {
    const jobId = String(message.jobId || '');
    const state = runningDownloadJobs.get(jobId);
    if (state && typeof state.resume === 'function') {
      state.resume();
      sendResponse({ ok: true, resumed: true });
    } else {
      sendResponse({ ok: false, reason: 'not-running' });
    }
    return false;
  }
  if (message.type === 'downloadCancel') {
    const jobId = String(message.jobId || '');
    const state = runningDownloadJobs.get(jobId);
    if (state) { state.cancelled = true; sendResponse({ ok: true, cancelled: true }); return false; }
    sendResponse({ ok: false, reason: 'not-found' });
    return false;
  }
  if (message.type === 'downloadChunk') {
    readDownloadChunk(message).then(sendResponse, error => {
      sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) });
    });
    return true;
  }
  if (message.type === 'releaseDownloadResult' || message.type === 'releaseDownloadJob') {
    releaseCompletedResult(String(message.jobId || ''));
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'downloadProbe') {
    const engine = window.LinkDragDownloader;
    if (!engine || typeof engine.probe !== 'function') { sendResponse({ ok: false, reason: 'engine-missing' }); return false; }
    engine.probe({ fetch: (url, init) => fetch(url, init), crypto: window.crypto, cancelled: () => false }, String(message.url || ''))
      .then(sendResponse, error => sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) }));
    return true;
  }
  if (message.type === 'hlsVariants') {
    probeHlsVariants(message).then(sendResponse, error => sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) }));
    return true;
  }
  return false;
});

