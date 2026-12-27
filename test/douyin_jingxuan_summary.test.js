'use strict';
/**
 * Regression coverage for the Douyin /jingxuan recommendation feed summary.
 *
 * Both trigger paths (clicking the largest feed player directly, and opening
 * the clip detail/overlay first) used to stall on "正在提取音轨":
 *  - the clicked player exposed only a blob URL and no id in the URL, so the
 *    detail lookup was skipped or its response rejected;
 *  - a blob player borrowed recent audio requests belonging to other clips;
 *  - the hook descriptor had no bound id and fell back to sniffed URLs that
 *    each burned a long timeout;
 *  - MSE audio chunks were evicted by the much larger video SourceBuffer.
 * These tests pin every link of that chain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const DOUYIN_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'douyin_hook.js'), 'utf8');
const SITE_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

const AWEME = '7705023120167456035';

function verifiedDescriptor() {
  return {
    ok: true,
    site: 'douyin',
    videoId: AWEME,
    duration: 60,
    pageUrl: 'https://www.douyin.com/jingxuan',
    options: [
      { id: 'v1080', kind: 'video', height: 1080, video: { url: 'https://cdn.test/1080.mp4' } },
      { id: 'v720', kind: 'video', height: 720, video: { url: 'https://cdn.test/720.mp4' } },
      { id: 'v540', kind: 'video', height: 540, video: { url: 'https://cdn.test/540.mp4' } }
    ]
  };
}

function descriptorRun(options) {
  const opts = options || {};
  const siteCalls = [];
  const remoteCalls = [];
  const currentId = opts.currentId === undefined ? () => '' : opts.currentId;
  const modalId = opts.modalId === undefined ? () => '' : opts.modalId;
  const body = functionSlice(CONTENT, 'requestDescriptorTranscript');
  // eslint-disable-next-line no-new-func
  const run = new Function('requestSiteDescriptor', 'requestRemoteTranscript', 'location', 'currentDouyinAwemeId', 'douyinModalClipId',
    body + '\nreturn requestDescriptorTranscript;')(
    async (item, options) => { siteCalls.push(options || {}); return opts.descriptor || null; },
    async (candidate, onSlow, timeoutMs) => {
      remoteCalls.push({ url: candidate.url, timeoutMs });
      return typeof opts.remote === 'function' ? opts.remote(candidate, remoteCalls.length) : null;
    },
    { href: 'https://www.douyin.com/jingxuan', hostname: 'www.douyin.com' },
    currentId,
    modalId
  );
  return { run, siteCalls, remoteCalls };
}

test('the descriptor request carries the clicked player aweme id to the site hook', async () => {
  const { run, siteCalls, remoteCalls } = descriptorRun({
    descriptor: verifiedDescriptor(),
    remote: () => ({ ok: true, text: '转写结果', chunks: 2, duration: 60 })
  });
  const result = await run({ mediaState: { boundAwemeId: AWEME } }, 60, 2, { timeoutMs: 90000 });
  assert.equal(result.text, '转写结果');
  assert.equal(siteCalls.length, 1);
  assert.equal(siteCalls[0].force, true);
  assert.equal(siteCalls[0].videoId, AWEME);
  assert.equal(remoteCalls[0].timeoutMs, 90000);
});

test('the descriptor request recovers the id from the anchor or modal query', async () => {
  const anchor = { isConnected: true };
  const fromAnchor = descriptorRun({
    descriptor: verifiedDescriptor(),
    currentId: video => (video === anchor ? AWEME : '')
  });
  await fromAnchor.run({ mediaState: { boundAwemeId: '', anchorVideo: anchor } }, 60, 1);
  assert.equal(fromAnchor.siteCalls[0].videoId, AWEME);

  const fromModal = descriptorRun({
    descriptor: verifiedDescriptor(),
    modalId: () => AWEME
  });
  await fromModal.run({ mediaState: {} }, 60, 1);
  assert.equal(fromModal.siteCalls[0].videoId, AWEME);
});

test('unbound sniffed fallback descriptors are never transcribed on Douyin', async () => {
  const sniffed = {
    ok: true,
    site: 'sniffed',
    pageUrl: 'https://www.douyin.com/jingxuan',
    options: verifiedDescriptor().options
  };
  const { run, remoteCalls } = descriptorRun({ descriptor: sniffed, remote: () => null });
  await run({ mediaState: { boundAwemeId: AWEME } }, 60, 3);
  assert.equal(remoteCalls.length, 0, 'feed-wide sniffed URLs may belong to neighbouring clips');
});

test('a descriptor for another clip or with a mismatched duration is rejected', async () => {
  const otherClip = Object.assign(verifiedDescriptor(), { videoId: AWEME + '9' });
  const mismatchedId = descriptorRun({ descriptor: otherClip, remote: () => null });
  await mismatchedId.run({ mediaState: { boundAwemeId: AWEME } }, 60, 3);
  assert.equal(mismatchedId.remoteCalls.length, 0);

  const otherDuration = Object.assign(verifiedDescriptor(), { duration: 180 });
  const mismatchedDuration = descriptorRun({ descriptor: otherDuration, remote: () => null });
  await mismatchedDuration.run({ mediaState: { boundAwemeId: AWEME } }, 60, 3);
  assert.equal(mismatchedDuration.remoteCalls.length, 0);

  const foreignSite = Object.assign(verifiedDescriptor(), { site: 'sniffed' });
  const wrongSite = descriptorRun({ descriptor: foreignSite, remote: () => null });
  await wrongSite.run({ mediaState: { boundAwemeId: AWEME } }, 60, 3);
  assert.equal(wrongSite.remoteCalls.length, 0);
});

test('a verified descriptor keeps the full timeout and stops when cancelled', async () => {
  const full = descriptorRun({ descriptor: verifiedDescriptor(), remote: () => null });
  await full.run({ mediaState: { boundAwemeId: AWEME } }, 60, 3);
  assert.equal(full.remoteCalls.length, 3);
  assert.ok(full.remoteCalls.every(call => call.timeoutMs === 180000));

  const cancelled = descriptorRun({ descriptor: verifiedDescriptor(), remote: () => null });
  await cancelled.run({ mediaState: { boundAwemeId: AWEME } }, 60, 3, { cancelled: () => true });
  assert.equal(cancelled.remoteCalls.length, 0);
});

test('requestRemoteTranscript honours a custom timeout and reports it', async () => {
  const sent = [];
  const delays = [];
  const body = functionSlice(CONTENT, 'requestRemoteTranscript');
  const realSetTimeout = global.setTimeout;
  // eslint-disable-next-line no-new-func
  const run = new Function('EXT', 'aiConfig', 'document', 'location', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    body + '\nreturn requestRemoteTranscript;')(
    { runtime: { sendMessage: message => { sent.push(message); } } },
    {},
    { title: '测试' },
    { href: 'https://www.douyin.com/jingxuan' },
    (fn, ms) => { delays.push(ms); return realSetTimeout(fn, 0); },
    () => {},
    () => 2,
    () => {}
  );
  const custom = await run({ url: 'https://cdn.test/audio.m4a' }, null, 90000);
  assert.equal(custom.ok, false);
  assert.equal(custom.reason, 'timeout');
  assert.match(custom.detail, /90 秒没有返回/);
  assert.equal(delays[0], 90000);
  assert.equal(sent[0].type, 'ldp:transcribeRemote');

  delays.length = 0;
  const fallback = await run({ url: 'https://cdn.test/audio.m4a' }, null);
  assert.match(fallback.detail, /180 秒没有返回/);
  assert.equal(delays[0], 180000);
});

test('detail responses are bound on modal, canonical and feed-overlay pages', () => {
  const body = functionSlice(CONTENT, 'douyinDetailBoundId');
  const seconds = value => { const n = Number(value) || 0; return n > 1000 ? n / 1000 : n; };
  function bound(detail, currentId, duration, pathname, search) {
    // eslint-disable-next-line no-new-func
    return new Function('location', 'douyinDurationSeconds', body + '\nreturn douyinDetailBoundId;')(
      { pathname, search }, seconds
    )(detail, currentId, duration);
  }
  const detail = { awemeId: AWEME, duration: 60000 };
  assert.equal(bound(detail, AWEME, 60, '/jingxuan', ''), AWEME);
  assert.equal(bound(detail, '', 60, '/video/' + AWEME, ''), AWEME);
  assert.equal(bound(detail, '', 60, '/jingxuan', '?modal_id=' + AWEME), AWEME);
  // Feed overlay with no id in the address bar: accepted only after the
  // duration check ties the response to the clicked player.
  assert.equal(bound(detail, '', 60, '/jingxuan', ''), AWEME);
  assert.equal(bound(detail, '', 75, '/jingxuan', ''), '');
  assert.equal(bound({ awemeId: AWEME + '9', duration: 60000 }, '', 60, '/jingxuan', '?modal_id=' + AWEME), '');
});

test('modal_id and aweme_id parameters resolve the opened clip id', () => {
  const body = functionSlice(CONTENT, 'douyinModalClipId');
  // eslint-disable-next-line no-new-func
  const modal = search => new Function('location', body + '\nreturn douyinModalClipId;')({ search })();
  assert.equal(modal('?from_tab_name=main&modal_id=' + AWEME + '&showSubTab=compilation'), AWEME);
  assert.equal(modal('?aweme_id=' + AWEME), AWEME);
  assert.equal(modal('?recommend=1'), '');
  assert.equal(modal('?modal_id=short'), '');
});

test('the /jingxuan summary always tries the bound detail lookup', () => {
  assert.match(CONTENT, /let detail = await requestDouyinDetail\(currentId, anchorVideo\);/);
  assert.match(CONTENT, /currentDouyinAwemeId\(anchorVideo\) \|\| douyinModalClipId\(\)/);
  assert.match(CONTENT, /function douyinModalClipId\(\)/);
  assert.match(CONTENT, /state\.boundAwemeId = detailId;/);
  // When the in-page detail request fails but the hook resolved the id, fall
  // back to the background resolver before MSE/cloning.
  assert.match(CONTENT, /if \(!detail && currentId\) \{[\s\S]{0,600}?requestDouyinBackgroundDetail\(currentId\)/);
  // A verified direct video URL (no audio-only track) is transcribed directly.
  assert.match(CONTENT, /isDouyinPage && candidate\.kind === 'video' && candidate\.url && \/\^https\?:\/i\.test\(candidate\.url\)[\s\S]{0,1200}?requestRemoteTranscript\(\{/);
});

test('blob players never borrow another clip audio request', () => {
  assert.match(CONTENT, /if \(matched\.length\) return matched;[\s\S]{0,700}?if \(!directSource\) return \[\];/);
  assert.match(CONTENT, /const directSource = \/\^https\?:\\\/\\\/\/i\.test\(current\);/);
});

test('Douyin bound audio candidates require the same aweme or the anchor element', () => {
  assert.match(CONTENT, /const douyinStrictAudio = \/douyin\\\.com\|iesdouyin\\\.com\/i\.test\(location\.hostname\)/);
  assert.match(CONTENT, /douyinStrictAudio[\s\S]{0,160}state\.boundAwemeId && entry\.boundAwemeId === state\.boundAwemeId/);
  assert.match(CONTENT, /entry\.element === anchorVideo\)\)\)\.slice\(0, douyinStrictAudio \? 2 : 4\)/);
});

test('MSE retries the live player and audio chunks survive video appends', () => {
  assert.match(CONTENT, /let mseChunks = state\.mseChunksPromise/);
  assert.match(CONTENT, /if \(!mseChunks\.length\) \{[\s\S]{0,800}?requestDouyinMseChunks\(liveBlob\)/);
  assert.doesNotMatch(CONTENT, /if \(candidate\.srcKind !== 'blob'\) state\.mseChunksPromise = null/);
  assert.match(CONTENT, /state\.douyinAnchorBlob = anchorBlob/);
  assert.match(CONTENT, /if \(state\.douyinAnchorBlob && liveBlob && liveBlob !== state\.douyinAnchorBlob\) liveBlob = '';/);
  assert.match(DOUYIN_HOOK, /var MSE_AUDIO_MAX_BYTES = 24 \* 1024 \* 1024;/);
  assert.match(DOUYIN_HOOK, /var MSE_VIDEO_MAX_BYTES = 48 \* 1024 \* 1024;/);
  assert.match(DOUYIN_HOOK, /var isAudioChunk = \/audio\/i\.test\(mime\);/);
  assert.doesNotMatch(DOUYIN_HOOK, /while \(mseBytes \+ copy\.byteLength > MSE_MAX_BYTES/);
});

test('the MAIN-world hook shares the active clip id with site_hook', () => {
  assert.match(DOUYIN_HOOK, /window\.__LPS_DOUYIN_LAST_AWEME_ID__ = value/);
  assert.match(SITE_HOOK, /window\.__LPS_DOUYIN_LAST_AWEME_ID__/);
  assert.match(SITE_HOOK, /if \(\/\^\\d\{10,\}\$\/\.test\(lastId\)\) awemeId = lastId;/);
});

test('currentDouyinAwemeId trusts ?modal_id over stale DOM ids', () => {
  const body = functionSlice(CONTENT, 'currentDouyinAwemeId');
  // eslint-disable-next-line no-new-func
  const run = new Function('douyinModalClipId', 'awemeIdFromVideo', 'location', 'document',
    body + '\nreturn currentDouyinAwemeId;')(
    () => AWEME,
    () => '1111111111111111111',
    { pathname: '/jingxuan', search: '?modal_id=' + AWEME },
    { querySelector: () => null, querySelectorAll: () => [] }
  );
  assert.equal(run({}), AWEME);
});

test('the Douyin summary fallback chain is bounded', () => {
  // Detail lookups: 6 s in-page, 8 s background (no new tab).
  assert.match(CONTENT, /const timer = setTimeout\(\(\) => finish\(null\), 6000\);/);
  assert.match(CONTENT, /const timer = setTimeout\(\(\) => finish\(null\), 8000\);/);
  assert.match(CONTENT, /requestDouyinResolve\('https:\/\/www\.douyin\.com\/video\/' \+ id, \{ fast: true \}\)/);
  assert.match(BACKGROUND, /resolveDouyinShare\(message\.url, \{ fast: !!message\.fast \}\)/);
  assert.match(BACKGROUND, /if \(fast\) return \{ ok: false, reason: 'no-media', detail: '现有抖音标签页没有返回视频详情' \};/);
  // One descriptor source, 45 s cap instead of two 90 s downloads.
  assert.match(CONTENT, /requestDescriptorTranscript\(item, expectedDuration, 1, \{\s*timeoutMs: 45000/);
});

test('the summary watchdog uses the real run token', () => {
  assert.match(CONTENT, /cancelled: \(\) => !!state\.cancelled \|\| state\.runToken !== runToken \|\| !!item\.closed/);
  assert.doesNotMatch(CONTENT, /state\.runTokenChanged/);
});
