'use strict';
/**
 * End-to-end download test in a real Chromium/Edge instance.
 *
 * It loads the unpacked extension, opens the extension's offscreen document as
 * a normal page (same origin, same host permissions) and runs the real download
 * engine against live media:
 *
 *   1. Bilibili DASH video + audio  -> merged progressive MP4, played in a
 *      <video> element to prove the container is valid;
 *   2. HLS with MPEG-TS segments     -> demuxed and remuxed to MP4;
 *   3. HLS with fMP4 segments        -> remuxed to MP4;
 *   4. the site hook on a real Bilibili page returns quality options;
 *   5. the toolbar entry point opens the in-page download dialog and the dialog
 *      lists those qualities.
 *
 * Usage:
 *   node tools/e2e_download.js
 *   node tools/e2e_download.js --port 9444 --keep
 *
 * The test needs network access (Bilibili public API + mux.dev test stream).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const PORT = Number(argValue('--port', '9455'));
const KEEP = args.includes('--keep');
const SKIP_DOWNLOADS = args.includes('--skip-downloads');
const SKIP_ENGINE = args.includes('--skip-engine') || SKIP_DOWNLOADS;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function browserPath() {
  for (const candidate of EDGE_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('no Chromium/Edge binary found');
}

async function cdpTargets() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  return response.json();
}

async function waitForDebugger(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { return await cdpTargets(); } catch (e) { await sleep(250); }
  }
  throw new Error('browser did not expose the DevTools endpoint');
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  };
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = error => reject(new Error('CDP socket error: ' + (error && error.message || '')));
  });
  return {
    ws,
    ready,
    send(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      });
      if (result.exceptionDetails) {
        throw new Error('evaluate: ' + (result.exceptionDetails.text || JSON.stringify(result.exceptionDetails).slice(0, 300)));
      }
      return result.result ? result.result.value : undefined;
    },
    close() { try { ws.close(); } catch (e) { /* ignore */ } }
  };
}

async function connectTarget(target, enableFields) {
  const connection = connect(target.webSocketDebuggerUrl);
  await connection.ready;
  for (const domain of enableFields || ['Runtime', 'Page']) {
    await connection.send(domain + '.enable').catch(() => {});
  }
  return connection;
}

async function openTarget(url) {
  const response = await fetch(`http://127.0.0.1:${PORT}/json/new?` + encodeURIComponent(url), { method: 'PUT' });
  if (!response.ok) throw new Error('cannot open target: HTTP ' + response.status);
  return response.json();
}

function fail(message) {
  console.error('FAIL ' + message);
  process.exitCode = 1;
}

function pass(message) {
  console.log('PASS ' + message);
}

/** Runs inside the extension page; returns plain JSON. */
const BILIBILI_JOB_SCRIPT = `(async () => {
  const view = await (await fetch('https://api.bilibili.com/x/web-interface/view?bvid=BV1GJ411x7h7', { credentials: 'include' })).json();
  const cid = view.data.cid;
  const play = await (await fetch('https://api.bilibili.com/x/player/playurl?bvid=BV1GJ411x7h7&cid=' + cid + '&fnval=4048&fnver=0&fourk=1&platform=pc&high_quality=1', { credentials: 'include' })).json();
  const dash = play.data.dash;
  const video = dash.video.find(item => item.id === 16 && String(item.codecs).startsWith('avc')) || dash.video[dash.video.length - 1];
  const audio = dash.audio.slice().sort((a, b) => a.bandwidth - b.bandwidth)[0];
  const job = {
    kind: 'video',
    base: 'e2e-bili-360p',
    container: 'mp4',
    merge: true,
    video: { type: 'file', url: video.baseUrl, referer: 'https://www.bilibili.com/' },
    audio: { type: 'file', url: audio.baseUrl, referer: 'https://www.bilibili.com/' }
  };
  const result = await LinkDragDownloader.run(job, {
    fetch: (url, init) => fetch(url, init),
    crypto: crypto,
    cancelled: () => false,
    onProgress: () => {}
  });
  const file = result.files[0];
  const bytes = new Uint8Array(await file.data.arrayBuffer());
  const info = LinkDragMp4.trackInfo(bytes);
  // Prove the merged container is playable with the browser's own demuxer.
  const url = URL.createObjectURL(file.data);
  const videoEl = document.createElement('video');
  videoEl.muted = true;
  videoEl.preload = 'metadata';
  const played = await new Promise(resolve => {
    const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), 20000);
    videoEl.addEventListener('loadedmetadata', () => {
      clearTimeout(timer);
      const snapshot = {
        ok: true,
        duration: videoEl.duration,
        width: videoEl.videoWidth,
        height: videoEl.videoHeight,
        error: videoEl.error ? videoEl.error.code : null
      };
      videoEl.removeAttribute('src');
      videoEl.load();
      resolve(snapshot);
    }, { once: true });
    videoEl.addEventListener('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, reason: 'media-error', code: videoEl.error && videoEl.error.code });
    }, { once: true });
    videoEl.src = url;
    document.body.appendChild(videoEl);
  });
  URL.revokeObjectURL(url);
  return {
    file: file.name,
    size: bytes.byteLength,
    note: result.note || '',
    tracks: (info.tracks || []).map(track => ({ type: track.type, codec: track.codec, width: track.width, height: track.height, sampleRate: track.sampleRate })),
    played
  };
})()`;

const HLS_JOB_SCRIPT = `(async () => {
  const job = {
    kind: 'video',
    base: 'e2e-hls',
    video: { type: 'hls', url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8' }
  };
  const started = Date.now();
  const result = await LinkDragDownloader.run(job, {
    fetch: (url, init) => fetch(url, init),
    crypto: crypto,
    cancelled: () => false,
    onProgress: () => {}
  });
  const file = result.files[0];
  const bytes = new Uint8Array(await file.data.arrayBuffer());
  const looksMp4 = bytes.length > 8 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
  const info = looksMp4 ? LinkDragMp4.trackInfo(bytes) : { tracks: [] };
  return {
    file: file.name,
    size: bytes.byteLength,
    isMp4: looksMp4,
    note: result.note || '',
    tracks: (info.tracks || []).map(track => ({ type: track.type, codec: track.codec })),
    seconds: Math.round((Date.now() - started) / 1000)
  };
})()`;

const APPLE_FMP4_JOB_SCRIPT = `(async () => {
  const job = {
    kind: 'video',
    base: 'e2e-apple-fmp4',
    video: { type: 'hls', url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8' },
    maxHeight: 480
  };
  const started = Date.now();
  const result = await LinkDragDownloader.run(job, {
    fetch: (url, init) => fetch(url, init),
    crypto: crypto,
    cancelled: () => false,
    onProgress: () => {}
  });
  const file = result.files[0];
  const bytes = new Uint8Array(await file.data.arrayBuffer());
  const looksMp4 = bytes.length > 8 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
  const info = looksMp4 ? LinkDragMp4.trackInfo(bytes) : { tracks: [] };
  return {
    file: file.name,
    size: bytes.byteLength,
    isMp4: looksMp4,
    note: result.note || '',
    tracks: (info.tracks || []).map(track => ({ type: track.type, codec: track.codec })),
    seconds: Math.round((Date.now() - started) / 1000)
  };
})()`;

async function findLinkDragExtension(targets) {
  // Every loaded extension has a service-worker target; the browser also ships
  // built-in extensions, so the id must be matched by manifest name instead of
  // "first chrome-extension target".
  const workers = targets.filter(target => target.type === 'service_worker' && String(target.url).startsWith('chrome-extension://'));
  const names = [];
  for (const worker of workers) {
    let connection = null;
    try {
      connection = connect(worker.webSocketDebuggerUrl);
      await connection.ready;
      await connection.send('Runtime.enable').catch(() => {});
      const name = await connection.evaluate('chrome.runtime.getManifest().name');
      const version = await connection.evaluate('chrome.runtime.getManifest().version');
      names.push(name + '@' + version);
      if (name === 'LinkDrag') return { id: new URL(worker.url).host, version, names };
    } catch (error) {
      names.push('? ' + String(error && error.message || error).slice(0, 60));
    } finally {
      if (connection) connection.close();
    }
  }
  return { id: '', names };
}

async function main() {
  const profile = path.join(os.tmpdir(), 'linkdrag-e2e-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    `--load-extension=${EXTENSION}`,
    `--disable-extensions-except=${EXTENSION}`,
    'about:blank'
  ], { stdio: 'ignore', detached: false });

  let passed = 0;
  const cleanup = async () => {
    try { child.kill(); } catch (e) { /* ignore */ }
    if (!KEEP) {
      await sleep(600);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  };

  try {
    await waitForDebugger(20000);
    await sleep(1500);
    const targets = await cdpTargets();
    const found = await findLinkDragExtension(targets);
    console.log('loaded extensions:', JSON.stringify(found.names));
    if (!found.id) throw new Error('LinkDrag was not loaded (found: ' + found.names.join(', ') + ')');
    const extensionId = found.id;
    console.log('extension id:', extensionId, 'version:', found.version);
    passed += 1;

    // 1) Open the offscreen page as a normal tab to run the engine with real
    //    extension permissions.
    const offscreenTarget = await openTarget(`chrome-extension://${extensionId}/offscreen.html`);
    await sleep(900);
    const offscreen = await connectTarget(offscreenTarget, ['Runtime']);
    const engineReady = await offscreen.evaluate(
      `({ downloader: typeof LinkDragDownloader, mp4: typeof LinkDragMp4, dash: typeof LinkDragDash, hls: typeof LinkDragHlsPlan, mp2t: typeof LinkDragMp2t })`
    );
    console.log('engine globals:', JSON.stringify(engineReady));
    pass('download engine is loaded in the offscreen page');

    if (!SKIP_ENGINE) {
      // 2) Bilibili DASH -> merged MP4 -> browser playback.
      const bili = await offscreen.evaluate(BILIBILI_JOB_SCRIPT);
      console.log('bilibili:', JSON.stringify(bili));
      if (!bili || !bili.size || bili.tracks.length < 2) fail('bilibili merge produced ' + JSON.stringify(bili));
      else if (!bili.played || !bili.played.ok) fail('merged MP4 did not load in <video>: ' + JSON.stringify(bili.played));
      else if (!(bili.played.duration > 10)) fail('merged MP4 duration looks wrong: ' + bili.played.duration);
      else { pass(`bilibili merged MP4 plays (${bili.size} bytes, ${bili.played.width}x${bili.played.height}, ${bili.played.duration.toFixed(1)}s)`); passed += 1; }

      // 3) HLS with MPEG-TS segments -> remuxed MP4.
      const hls = await offscreen.evaluate(HLS_JOB_SCRIPT);
      console.log('hls:', JSON.stringify(hls));
      if (!hls || !hls.size) fail('HLS download produced nothing');
      else if (!hls.isMp4) fail('HLS/TS was not remuxed to MP4 (got ' + hls.file + ')');
      else { pass(`HLS MPEG-TS remuxed to MP4 (${hls.size} bytes in ${hls.seconds}s)`); passed += 1; }

      // 4) HLS with fMP4 segments (Apple) -> MP4.
      const apple = await offscreen.evaluate(APPLE_FMP4_JOB_SCRIPT);
      console.log('apple:', JSON.stringify(apple));
      if (!apple || !apple.size) fail('Apple fMP4 download produced nothing');
      else if (!apple.isMp4) fail('Apple fMP4 was not muxed to MP4 (got ' + apple.file + ')');
      else { pass(`HLS fMP4 remuxed to MP4 (${apple.size} bytes in ${apple.seconds}s)`); passed += 1; }

    } else {
      console.log('skipped live download checks (--skip-downloads)');
    }

    // 8) YouTube resolver + (optional) a real merge of its smallest format.
    if (args.includes('--youtube')) {
      const ytTarget = await openTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      await sleep(10000);
      const ytPage = await connectTarget(ytTarget, ['Runtime', 'Page', 'DOM']);
      // Start playback so the player issues its own signed videoplayback
      // requests; those are what make full-quality downloads possible when
      // the manifest only exposes signature-ciphered formats.
      await ytPage.evaluate(`(async () => {
        const player = document.getElementById('movie_player');
        try { if (player && player.playVideo) player.playVideo(); } catch (e) { /* ignore */ }
        const button = document.querySelector('.ytp-large-play-button, button.ytp-play-button');
        try { if (button) button.click(); } catch (e) { /* ignore */ }
        await new Promise(resolve => setTimeout(resolve, 7000));
        return true;
      })()`);
      const ytHook = await ytPage.evaluate(`(async () => {
        const ready = await new Promise(resolve => {
          const deadline = Date.now() + 15000;
          const tick = () => {
            if (window.__LPS_SITE_HOOK__) return resolve(true);
            if (Date.now() > deadline) return resolve(false);
            setTimeout(tick, 200);
          };
          tick();
        });
        if (!ready) return { ready: false };
        const result = await new Promise(resolve => {
          const id = 'yt-' + Math.random().toString(36).slice(2);
          const timer = setTimeout(() => resolve({ timeout: true }), 25000);
          window.addEventListener('message', event => {
            if (event.data && event.data.source === 'LPS_SITE_RESULT' && event.data.id === id) {
              clearTimeout(timer);
              resolve(event.data);
            }
          });
          window.postMessage({ source: 'LPS_SITE_EXTRACT', id, url: location.href }, '*');
        });
        return { ready: true, result };
      })()`);
      const ytDescriptor = ytHook && ytHook.result && ytHook.result.descriptor;
      console.log('youtube hook:', JSON.stringify(ytDescriptor ? {
        ok: ytDescriptor.ok,
        title: ytDescriptor.title,
        error: ytDescriptor.error,
        options: (ytDescriptor.options || []).slice(0, 6).map(option => ({ kind: option.kind, label: option.label, hasAudio: !!option.audio, height: option.height })),
        subtitles: (ytDescriptor.subtitles || []).length
      } : ytHook));
      if (!ytHook || !ytHook.ready) fail('site hook was not injected on youtube.com');
      else if (!ytDescriptor || !ytDescriptor.ok) {
        console.log('NOTE youtube did not expose downloadable formats in this environment: ' + String((ytDescriptor && ytDescriptor.error) || 'no descriptor'));
      } else {
        pass('youtube resolver returned ' + (ytDescriptor.options || []).length + ' formats');
        passed += 1;
        const pick = (ytDescriptor.options || []).filter(option => option.kind === 'video' && option.audio && option.merge !== false)
          .sort((a, b) => (a.height || 9999) - (b.height || 9999))[0];
        if (pick) {
          const merged = await offscreen.evaluate(`(async () => {
            const job = ${JSON.stringify({
              kind: 'video',
              base: 'e2e-youtube',
              container: 'mp4',
              merge: true,
              video: pick.video,
              audio: pick.audio
            })};
            const result = await LinkDragDownloader.run(job, {
              fetch: (url, init) => fetch(url, init),
              crypto: crypto,
              cancelled: () => false,
              onProgress: () => {}
            });
            const file = result.files[0];
            const bytes = new Uint8Array(await file.data.arrayBuffer());
            const info = LinkDragMp4.trackInfo(bytes);
            return { size: bytes.byteLength, name: file.name, tracks: (info.tracks || []).map(track => track.type) };
          })()`);
          console.log('youtube merged:', JSON.stringify(merged));
          if (!merged || merged.size < 10000 || !merged.tracks.includes('video') || !merged.tracks.includes('audio')) {
            fail('youtube merge produced an unusable file: ' + JSON.stringify(merged));
          } else {
            pass('youtube ' + pick.label + ' merged into MP4 (' + Math.round(merged.size / 1024) + ' KB)');
            passed += 1;
          }
        } else {
          console.log('NOTE youtube has no directly downloadable mp4 video+audio pair here (signature-ciphered formats)');
        }
      }
      ytPage.close();
    }


    // 5) Site hook on a real Bilibili page.
    const pageTarget = await openTarget('https://www.bilibili.com/video/BV1GJ411x7h7/');
    await sleep(8000);
    const page = await connectTarget(pageTarget, ['Runtime', 'Page', 'DOM']);
    const hookResult = await page.evaluate(`(async () => {
      const ready = await new Promise(resolve => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (window.__LPS_SITE_HOOK__) return resolve(true);
          if (Date.now() > deadline) return resolve(false);
          setTimeout(tick, 200);
        };
        tick();
      });
      if (!ready) return { ready: false };
      const result = await new Promise(resolve => {
        const id = 'e2e-' + Math.random().toString(36).slice(2);
        const timer = setTimeout(() => resolve({ timeout: true }), 20000);
        window.addEventListener('message', event => {
          if (event.data && event.data.source === 'LPS_SITE_RESULT' && event.data.id === id) {
            clearTimeout(timer);
            resolve(event.data);
          }
        });
        window.postMessage({ source: 'LPS_SITE_EXTRACT', id, url: location.href }, '*');
      });
      return { ready: true, descriptor: result && result.descriptor ? {
        ok: result.descriptor.ok,
        site: result.descriptor.site,
        title: result.descriptor.title,
        options: (result.descriptor.options || []).map(option => ({ kind: option.kind, label: option.label, height: option.height, hasAudio: !!option.audio })),
        subtitles: (result.descriptor.subtitles || []).length,
        danmaku: !!(result.descriptor.danmaku && result.descriptor.danmaku.url)
      } : null, error: result && result.error };
    })()`);
    console.log('site hook:', JSON.stringify(hookResult && hookResult.descriptor && {
      ok: hookResult.descriptor.ok,
      site: hookResult.descriptor.site,
      title: hookResult.descriptor.title,
      options: hookResult.descriptor.options.length,
      first: hookResult.descriptor.options.slice(0, 3),
      subtitles: hookResult.descriptor.subtitles,
      danmaku: hookResult.descriptor.danmaku
    }));
    if (!hookResult || !hookResult.ready) fail('site hook was not injected on bilibili.com');
    else if (!hookResult.descriptor || !hookResult.descriptor.ok) fail('site hook returned no descriptor: ' + JSON.stringify(hookResult));
    else {
      const videos = hookResult.descriptor.options.filter(option => option.kind === 'video');
      const audios = hookResult.descriptor.options.filter(option => option.kind === 'audio');
      if (!videos.length || !audios.length) fail('site hook returned no video/audio options');
      else { pass(`site hook resolved ${videos.length} video + ${audios.length} audio options`); passed += 1; }
    }

    // 6) Toolbar popup entry -> in-page dialog with quality options.
    const dialogOpen = await offscreen.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*'] });
      const tab = tabs.find(item => item.url && item.url.indexOf('/video/') >= 0) || tabs[0];
      if (!tab || !tab.id) return { ok: false, reason: 'no-tab' };
      const reply = await new Promise(resolve => {
        chrome.tabs.sendMessage(tab.id, { namespace: 'LPS_EXT', type: 'ldp:download-dialog' }, response => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      });
      return { ok: !!(reply && reply.ok), reason: reply && reply.reason, tabId: tab.id };
    })()`);
    console.log('dialog trigger:', JSON.stringify(dialogOpen));
    await sleep(6500);
    const dialogDom = await (async () => {
      // The dialog lives in the extension's closed shadow root: page-level
      // querySelector cannot see it, only CDP's pierced DOM tree can.
      const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
      const found = [];
      const walk = node => {
        if (!node) return;
        const attrs = node.attributes || [];
        const map = {};
        for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
        if (map.class) {
          const classes = String(map.class).split(/\s+/);
          for (const name of classes) {
            if (name === 'ldp-dl-backdrop' || name === 'ldp-dl-card' || name === 'ldp-dl-option') found.push(name);
          }
        }
        for (const child of node.children || []) walk(child);
        for (const shadow of node.shadowRoots || []) walk(shadow);
      };
      walk(doc.root);
      return {
        count: found.length,
        backdrops: found.filter(name => name === 'ldp-dl-backdrop').length,
        options: found.filter(name => name === 'ldp-dl-option').length
      };
    })();
    console.log('dialog dom:', JSON.stringify(dialogDom));
    if (!dialogOpen || !dialogOpen.ok) fail('toolbar dialog trigger failed: ' + JSON.stringify(dialogOpen));
    else if (!dialogDom || !dialogDom.backdrops) fail('download dialog was not mounted in the page: ' + JSON.stringify(dialogDom));
    else if (!dialogDom.options) fail('download dialog lists no quality options: ' + JSON.stringify(dialogDom));
    else { pass('toolbar entry opened the in-page download dialog'); passed += 1; }

    // 7) Click the primary button inside the dialog and verify that the whole
    //    chain (content -> worker -> offscreen engine -> downloads API) saves a
    //    real file.
    const clickNode = async className => {
      const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
      let nodeId = 0;
      const walk = node => {
        if (!node || nodeId) return;
        const attrs = node.attributes || [];
        const map = {};
        for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
        if (map.class && String(map.class).split(/\s+/).includes(className)) { nodeId = node.nodeId; return; }
        for (const child of node.children || []) walk(child);
        for (const shadow of node.shadowRoots || []) walk(shadow);
      };
      walk(doc.root);
      if (!nodeId) return { ok: false, reason: 'node-not-found' };
      const resolved = await page.send('DOM.resolveNode', { nodeId });
      const result = await page.send('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: 'function () { this.click(); return true; }',
        returnByValue: true
      });
      return { ok: !result.exceptionDetails };
    };
    if (!SKIP_DOWNLOADS) {
      const clicked = await clickNode('ldp-dl-primary');
      console.log('primary click:', JSON.stringify(clicked));
      const saved = await offscreen.evaluate(`(async () => {
        const startedAt = Date.now();
        for (let attempt = 0; attempt < 150; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          const list = await chrome.downloads.search({ limit: 10, orderBy: ['-startTime'] });
          const hit = list.find(item => item && item.state === 'complete'
            && item.startTime && Date.parse(item.startTime) >= startedAt - 5000
            && /\.(mp4|m4a|ts|webm)$/i.test(String(item.filename || '')));
          if (hit) return { ok: true, filename: hit.filename, bytes: hit.fileSize || hit.bytesReceived, mime: hit.mime };
          const failed = list.find(item => item && item.state === 'interrupted'
            && item.startTime && Date.parse(item.startTime) >= startedAt - 5000);
          if (failed) return { ok: false, reason: 'interrupted', error: failed.error, filename: failed.filename };
        }
        return { ok: false, reason: 'timeout' };
      })()`);
      console.log('saved download:', JSON.stringify(saved));
      if (!saved || !saved.ok) fail('clicking download did not save a file: ' + JSON.stringify(saved));
      else if (!(saved.bytes > 100000)) fail('saved file is suspiciously small: ' + saved.bytes);
      else { pass(`dialog download saved ${path.basename(saved.filename || '')} (${Math.round(saved.bytes / 1024)} KB)`); passed += 1; }
    }

    // 9) Summary panel branding: the header must show the product mark and the
    //    removed outline button must not come back.
    await offscreen.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: ['*://*.bilibili.com/*'] });
      const tab = tabs.find(item => item.url && item.url.indexOf('/video/') >= 0) || tabs[0];
      if (!tab || !tab.id) return { ok: false };
      return await new Promise(resolve => {
        chrome.tabs.sendMessage(tab.id, { namespace: 'LPS_EXT', type: 'ldp:summary-media' }, response => {
          void chrome.runtime.lastError;
          resolve(response || null);
        });
      });
    })()`).catch(() => {});
    await sleep(4500);
    const panelBranding = await (async () => {
      const doc = await page.send('DOM.getDocument', { depth: -1, pierce: true });
      const found = { brand: 0, summaryWindow: 0, tocControl: 0, sparkGlyph: 0 };
      const walk = node => {
        if (!node) return;
        const attrs = node.attributes || [];
        const map = {};
        for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
        if (map.class) {
          const classes = String(map.class).split(/\s+/);
          if (classes.includes('panel-brand')) found.brand += 1;
          if (classes.includes('summary-window')) found.summaryWindow += 1;
          if (classes.includes('summary-toc-toggle') || classes.includes('toc-inline-trigger') || classes.includes('summary-toc-list')) found.tocControl += 1;
        }
        const text = String(node.nodeValue || '');
        if (text.indexOf('\u2726') >= 0) found.sparkGlyph += 1;
        for (const child of node.children || []) walk(child);
        for (const shadow of node.shadowRoots || []) walk(shadow);
      };
      walk(doc.root);
      return found;
    })();
    console.log('panel branding:', JSON.stringify(panelBranding));
    if (!panelBranding.summaryWindow) console.log('NOTE no summary window opened (media summary entry unavailable in this run)');
    else if (!panelBranding.brand) fail('summary panel header has no product brand mark');
    else if (panelBranding.tocControl) fail('summary panel still contains the removed outline controls');
    else if (panelBranding.sparkGlyph) fail('summary UI still renders the ✦ text glyph as an icon');
    else { pass('summary panel shows the product mark and no outline controls'); passed += 1; }

    page.close();
    offscreen.close();
    console.log('\n' + passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));
  } catch (error) {
    console.error('E2E ERROR', error && error.stack || error);
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

main();
