'use strict';
/**
 * Quality selection around a download:
 *  - the in-page dialog tells the file name before downloading;
 *  - HLS master playlists are expanded into one option per rendition;
 *  - the job carries the video title and quality list to the worker;
 *  - the save dialog's quality choice asks the page to download that rendition.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scriptOf } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const DOWNLOAD_CENTER = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

function expandEnv(EXT, href) {
  const body = scriptOf(CONTENT, ['twitterQualityLabel', 'hlsVariantLabel', 'probeHlsVariantsForOptions', 'expandHlsOptions']);
  // eslint-disable-next-line no-new-func
  const factory = new Function('EXT', 'location', 'setTimeout', 'clearTimeout',
    'const hlsVariantCache = new Map();\n' + body + '\nreturn { expandHlsOptions, hlsVariantLabel };');
  return factory(EXT, { href: href || 'https://x.com/dayao520/status/2131651432428216437' }, setTimeout, clearTimeout);
}

function runtimeReplying(reply) {
  const calls = [];
  return {
    calls,
    EXT: {
      runtime: {
        lastError: null,
        sendMessage(message, callback) {
          calls.push(message);
          callback(typeof reply === 'function' ? reply(message) : reply);
        }
      }
    }
  };
}

const MASTER_REPLY = {
  ok: true,
  kind: 'master',
  variants: [
    { url: 'https://video.twimg.com/v/360/index.m3u8', width: 640, height: 360, bandwidth: 832000, codecs: 'avc1.4d401e' },
    { url: 'https://video.twimg.com/v/1080/index.m3u8', width: 1920, height: 1080, bandwidth: 10368000, codecs: 'avc1.640028' },
    { url: 'https://video.twimg.com/v/720/index.m3u8', width: 1280, height: 720, bandwidth: 2176000, codecs: 'avc1.64001f' }
  ]
};

test('a master playlist is expanded into one selectable option per rendition', async () => {
  const reply = runtimeReplying(MASTER_REPLY);
  const api = expandEnv(reply.EXT);
  const descriptor = {
    ok: true,
    site: 'generic',
    options: [{
      id: 'hls', label: 'HLS 视频流', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4',
      video: { type: 'hls', url: 'https://cdn.example.com/master.m3u8', urls: ['https://cdn.example.com/master.m3u8'], referer: 'https://example.com/page' }
    }]
  };
  const expanded = await api.expandHlsOptions(descriptor);
  assert.equal(reply.calls.length, 1);
  assert.equal(reply.calls[0].type, 'ldp:hlsVariants');
  assert.equal(reply.calls[0].namespace, 'LPS_EXT');
  assert.equal(reply.calls[0].url, 'https://cdn.example.com/master.m3u8');
  assert.equal(expanded.options.length, 3);
  assert.deepEqual(expanded.options.map(option => option.height), [1080, 720, 360]);
  assert.deepEqual(expanded.options.map(option => option.label), ['1080P · 10368K', '720P · 2176K', '360P · 832K']);
  const top = expanded.options[0];
  assert.equal(top.id, 'hls-v0');
  assert.equal(top.video.type, 'hls');
  assert.equal(top.video.url, 'https://cdn.example.com/master.m3u8');
  assert.equal(top.video.variantUrl, 'https://video.twimg.com/v/1080/index.m3u8');
  assert.deepEqual(top.video.urls, ['https://cdn.example.com/master.m3u8']);
  assert.equal(top.video.referer, 'https://example.com/page');
  assert.equal(top.bandwidth, 10368000);
  assert.equal(top.codec, 'HLS');
  assert.equal(top.kind, 'video');
});

test('the probed playlist is cached and a media playlist leaves the option untouched', async () => {
  const media = runtimeReplying({ ok: true, kind: 'media', variants: [] });
  const api = expandEnv(media.EXT);
  const descriptor = { ok: true, options: [{ id: 'hls', label: 'HLS 视频流', kind: 'video', video: { type: 'hls', url: 'https://cdn.example.com/media.m3u8' } }] };
  const same = await api.expandHlsOptions(descriptor);
  assert.equal(same.options.length, 1);
  assert.equal(same.options[0].id, 'hls');
  assert.equal(same.options[0].video.variantUrl, undefined);
  // Second look is served from the cache.
  await api.expandHlsOptions(descriptor);
  assert.equal(media.calls.length, 1);

  const cachedMaster = runtimeReplying(MASTER_REPLY);
  const api2 = expandEnv(cachedMaster.EXT);
  const first = await api2.expandHlsOptions({ ok: true, options: [{ id: 'hls', kind: 'video', video: { type: 'hls', url: 'https://cdn.example.com/m2.m3u8' } }] });
  assert.equal(first.options.length, 3);
  const second = await api2.expandHlsOptions({ ok: true, options: [{ id: 'hls', kind: 'video', video: { type: 'hls', url: 'https://cdn.example.com/m2.m3u8' } }] });
  assert.equal(second.options.length, 3);
  assert.equal(cachedMaster.calls.length, 1, 'cached probe result reused');
});

test('X/Twitter keeps its MP4 qualities and adds only HLS renditions they lack', async () => {
  const reply = runtimeReplying({
    ok: true,
    kind: 'master',
    variants: [
      { url: 'https://video.twimg.com/v/1080.m3u8', width: 1920, height: 1080, bandwidth: 5000000 },
      { url: 'https://video.twimg.com/v/720.m3u8', width: 1280, height: 720, bandwidth: 2500000 },
      { url: 'https://video.twimg.com/v/480.m3u8', width: 854, height: 480, bandwidth: 1200000 }
    ]
  });
  const api = expandEnv(reply.EXT);
  const mp4 = (height, id) => ({ id, label: height + 'P', kind: 'video', height, codec: 'MP4', ext: 'mp4', video: { type: 'file', url: 'https://video.twimg.com/v/' + height + '.mp4', referer: 'https://x.com/' } });
  const descriptor = {
    ok: true,
    site: 'twitter',
    options: [
      mp4(2160, 'x-mp4-0'), mp4(1080, 'x-mp4-1'), mp4(720, 'x-mp4-2'), mp4(360, 'x-mp4-3'), mp4(270, 'x-mp4-4'),
      { id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4', video: { type: 'hls', url: 'https://video.twimg.com/master.m3u8', referer: 'https://x.com/' } }
    ]
  };
  const expanded = await api.expandHlsOptions(descriptor);
  assert.deepEqual(expanded.options.map(option => option.id), ['x-mp4-0', 'x-mp4-1', 'x-mp4-2', 'x-hls-v0', 'x-mp4-3', 'x-mp4-4']);
  const added = expanded.options.find(option => option.id === 'x-hls-v0');
  assert.equal(added.height, 480);
  assert.equal(added.label, '480P · 1200K');
  assert.equal(added.video.variantUrl, 'https://video.twimg.com/v/480.m3u8');
  // Direct MP4 qualities keep their original type.
  assert.equal(expanded.options[0].video.type, 'file');
  assert.equal(expanded.options[0].video.variantUrl, undefined);
});

test('a failed HLS probe keeps the original option', async () => {
  const reply = runtimeReplying({ ok: false, reason: 'network' });
  const api = expandEnv(reply.EXT);
  const descriptor = { ok: true, options: [{ id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', video: { type: 'hls', url: 'https://video.twimg.com/master.m3u8' } }] };
  const same = await api.expandHlsOptions(descriptor);
  assert.equal(same.options.length, 1);
  assert.equal(same.options[0].id, 'x-hls');
});

test('every captured m3u8 is probed so the master is found even when it is not first', async () => {
  const master = 'https://video.twimg.com/amplify_video/1/pl/master.m3u8';
  const audio = 'https://video.twimg.com/amplify_video/1/pl/aud/128000.m3u8';
  const variant = 'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/index.m3u8';
  const reply = runtimeReplying(message => {
    if (message.url === master) return MASTER_REPLY;
    return { ok: true, kind: 'media', variants: [] };
  });
  const api = expandEnv(reply.EXT);
  const descriptor = {
    ok: true,
    site: 'twitter',
    options: [{
      id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4',
      video: { type: 'hls', url: audio, urls: [audio, variant, master], referer: 'https://x.com/' }
    }]
  };
  const expanded = await api.expandHlsOptions(descriptor);
  assert.deepEqual(reply.calls.map(call => call.url).sort(), [audio, variant, master].sort());
  assert.equal(expanded.options.length, 3);
  assert.deepEqual(expanded.options.map(option => option.height), [1080, 720, 360]);
  const top = expanded.options[0];
  assert.equal(top.id, 'x-hls-v0');
  assert.equal(top.video.url, master, 'quality cards must download from the master playlist');
  assert.deepEqual(top.video.urls, [master]);
  assert.equal(top.video.variantUrl, 'https://video.twimg.com/v/1080/index.m3u8');
});

test('a single 1080p MP4 still gets the lower HLS qualities to choose from', async () => {
  const master = 'https://video.twimg.com/amplify_video/1/pl/master.m3u8';
  const audio = 'https://video.twimg.com/amplify_video/1/pl/aud/128000.m3u8';
  const reply = runtimeReplying(message => {
    if (message.url === master) {
      return {
        ok: true,
        kind: 'master',
        variants: [
          { url: 'https://video.twimg.com/v/1080.m3u8', width: 1920, height: 1080, bandwidth: 5000000 },
          { url: 'https://video.twimg.com/v/720.m3u8', width: 1280, height: 720, bandwidth: 2500000 },
          { url: 'https://video.twimg.com/v/480.m3u8', width: 854, height: 480, bandwidth: 1200000 }
        ]
      };
    }
    return { ok: true, kind: 'media', variants: [] };
  });
  const api = expandEnv(reply.EXT);
  const descriptor = {
    ok: true,
    site: 'twitter',
    options: [
      { id: 'x-mp4-0', label: '1080P', kind: 'video', height: 1080, width: 1920, codec: 'MP4', ext: 'mp4', video: { type: 'file', url: 'https://video.twimg.com/vid/avc1/1920x1080/x.mp4', referer: 'https://x.com/' } },
      { id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4', video: { type: 'hls', url: audio, urls: [audio, master], referer: 'https://x.com/' } }
    ]
  };
  const expanded = await api.expandHlsOptions(descriptor);
  assert.equal(expanded.options.length, 3, 'the direct 1080p MP4 plus the 720p/480p HLS renditions');
  const ids = expanded.options.map(option => option.id);
  assert.ok(ids.includes('x-mp4-0'));
  const labels = expanded.options.filter(option => /^x-hls-v/.test(option.id)).map(option => option.label).sort();
  assert.deepEqual(labels, ['480P · 1200K', '720P · 2500K']);
  const card = expanded.options.find(option => option.id === 'x-hls-v0');
  assert.equal(card.video.url, master);
  assert.equal(card.video.variantUrl, 'https://video.twimg.com/v/720.m3u8');
  assert.deepEqual(card.video.urls, [master]);
});

test('the download dialog announces the file name and the top bar shows it while downloading', () => {
  // Dialog line: "将保存为：<file name>", updated whenever the selected card changes.
  assert.match(CONTENT, /const saveName = el\('div', 'ldp-dl-savename', ''\);/);
  assert.match(CONTENT, /ui\.saveName\.textContent = preview \? '将保存为：' \+ preview : '';/);
  assert.match(CONTENT, /function previewDownloadName\(item, descriptor, option\)/);
  // Top bar: "正在下载：<file name> · 42%…"
  assert.match(CONTENT, /setFileName\(name\) \{ state\.fileName = String\(name \|\| ''\); \}/);
  assert.match(CONTENT, /progressText\.replace\(\/\^正在下载\/, '正在下载：' \+ fileName\)/);
  // Overall dialog explains how many qualities exist.
  assert.match(CONTENT, /videoOptions\.length \+ ' 个画质'/);
  const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
  assert.match(built, /ldp-dl-savename/);
  assert.match(built, /将保存为：/);
});

test('the dialog carries title and qualities and the folder picker saves the chosen quality', () => {
  assert.match(CONTENT, /function downloadMetaFor\(item, descriptor, options, option, base\)/);
  assert.match(CONTENT, /qualityId: option \? String\(option\.id \|\| ''\) : ''/);
  assert.match(CONTENT, /qualityLabel: option \? String\(option\.label \|\| ''\) : ''/);
  assert.match(CONTENT, /qualities: list\.filter\(entry => entry && entry\.id\)\.map\(entry => \(\{/);
  assert.match(CONTENT, /startDownloadJob\(item, job, ui, downloadMetaFor\(item, descriptor, allOptions, option, job\.base\), folderHandle \? \{ folderHandle: folderHandle \} : null\)/);
  // The chosen quality is persisted per host so the dialog reopens on it.
  assert.match(CONTENT, /settings\.downloadQualityMemory\[location\.hostname\] = String\(option\.label \|\| ''\)/);
  // The dialog saves through the system folder picker (no branded save popup).
  assert.match(CONTENT, /showDirectoryPicker\(\{\s*id: 'linkdrag-save-folder',\s*mode: 'readwrite',\s*startIn: 'downloads'\s*\}\)/);
  assert.match(CONTENT, /if \(pickerHandle\) \{[\s\S]{0,420}saveMode: 'picker'/);
  assert.doesNotMatch(CONTENT, /function switchQuality\(|ldp:saveQuality/);
  // Re-downloading from history preselects the recorded quality in the dialog.
  assert.match(CONTENT, /function handleHistoryAutoRedownload\(record\)/);
  assert.match(CONTENT, /const wantedQuality = String\(record\.qualityId \|\| ''\)/);
  assert.match(CONTENT, /if \(match\) match\.click\(\)/);
  assert.match(CONTENT, /ldp:historyAutoRedownload/);
  assert.match(CONTENT, /function redownloadFromHistory\(record\)/);
  // Background keeps the recorded quality with the history entry.
  assert.match(BACKGROUND, /qualityId: String\(meta\.qualityId \|\| ''\)\.slice\(0, 60\)/);
  assert.match(BACKGROUND, /qualityLabel: String\(meta\.qualityLabel \|\| ''\)\.slice\(0, 80\)/);
  // The download center shows the recorded quality label on history rows.
  assert.match(DOWNLOAD_CENTER, /entry\.qualityLabel/);
  assert.match(DOWNLOAD_CENTER, /redownloadHistory\(entry\)/);
  // Quality cards in the in-page dialog select without a separate save popup.
  assert.match(CONTENT, /const allOptions = \[\];/);
  assert.match(CONTENT, /allOptions\.forEach\(option => \{/);
  assert.match(CONTENT, /button\.setAttribute\('aria-pressed', option\.id === state\.optionId \? 'true' : 'false'\)/);
});
