'use strict';
/**
 * X/Twitter site hook.
 *
 * Regression for v5.3.62: `readTwitter` de-duplicated candidates with
 * `candidates.filter(item => item && candidates.indexOf(item) === index)`
 * where `index` was not a callback parameter.  Every X extraction threw
 * `ReferenceError: index is not defined`, the hook replied `{ok:false}`, and
 * the dialog fell back to the generic sniffer: one single-playlist HLS card
 * (no quality choices, no separate audio rendition).  These tests execute the
 * real `readTwitter` in a sandbox so that class of failure is caught at test
 * time instead of only on a live tweet page.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { constSlice, scriptOf } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

const FOCAL_ID = '2119833138889158657';
const OTHER_ID = '2119796210655490048';
const STATUS_ID = '2119833829389041896';
const TWIMG = 'https://video.twimg.com/amplify_video/';
const FOCAL_MASTER = TWIMG + FOCAL_ID + '/pl/NhxX_vigv3vjnDEn.m3u8?tag=29&v=6ed';
const FOCAL_VARIANTS = [
  TWIMG + FOCAL_ID + '/pl/avc1/480x270/SnSVHjUT1XizZik5.m3u8',
  TWIMG + FOCAL_ID + '/pl/avc1/640x360/Cc1.m3u8',
  TWIMG + FOCAL_ID + '/pl/avc1/1280x720/Mm1.m3u8',
  TWIMG + FOCAL_ID + '/pl/avc1/1920x1080/pqwbt89wKQxKl1Vh.m3u8',
  TWIMG + FOCAL_ID + '/pl/avc1/3840x2160/Ldcb2z9Dq9nDa7Mt.m3u8'
];
const FOCAL_AUDIO = [
  TWIMG + FOCAL_ID + '/pl/mp4a/32000/AJWvqOPkeSM8E5bN.m3u8',
  TWIMG + FOCAL_ID + '/pl/mp4a/128000/ZqfZ4_zEpbgP2t5s.m3u8'
];
const FOCAL_SUBTITLE = TWIMG + FOCAL_ID + '/pl/s0/Ss0.m3u8';
const FOCAL_INIT_VIDEO = TWIMG + FOCAL_ID + '/vid/avc1/0/0/1280x720/InitV.mp4';
const FOCAL_INIT_AUDIO = TWIMG + FOCAL_ID + '/aud/mp4a/0/0/128000/InitA.mp4';
const FOCAL_SEGMENT = TWIMG + FOCAL_ID + '/vid/avc1/0/3/1280x720/Seg1.m4s';
const FOCAL_MP4 = TWIMG + FOCAL_ID + '/vid/avc1/1920x1080/UiCPU-ApBcrp_Pcz.mp4';
const OTHER_MASTER = TWIMG + OTHER_ID + '/pl/OtherHash.m3u8?tag=29';
const OTHER_VARIANT = TWIMG + OTHER_ID + '/pl/avc1/1280x720/Other.m3u8';

function makeSandbox(overrides) {
  const opts = Object.assign({
    poster: 'https://pbs.twimg.com/ext_tw_video_thumb/' + FOCAL_ID + '/pu/img/poster.jpg',
    resources: [
      FOCAL_MP4, FOCAL_MASTER, ...FOCAL_VARIANTS, ...FOCAL_AUDIO, FOCAL_SUBTITLE,
      FOCAL_INIT_VIDEO, FOCAL_INIT_AUDIO, FOCAL_SEGMENT,
      OTHER_MASTER, OTHER_VARIANT,
      'https://pbs.twimg.com/media/photo.jpg',
      'https://abs.twimg.com/responsive-web/client-web/main.js'
    ],
    candidates: [
      { url: FOCAL_MASTER, kind: 'hls' },
      { url: FOCAL_INIT_VIDEO, kind: 'file' },
      { url: FOCAL_INIT_AUDIO, kind: 'file' },
      { url: 'https://example.com/not-twimg.mp4', kind: 'file' }
    ]
  }, overrides || {});

  const focalVideo = {
    poster: opts.poster,
    currentSrc: 'blob:https://x.com/focal',
    src: '',
    getAttribute(name) { return name === 'poster' ? opts.poster : ''; },
    querySelectorAll() { return []; }
  };
  const focalArticle = {
    querySelector(sel) { return sel.includes('/status/' + STATUS_ID) ? {} : null; },
    querySelectorAll(sel) { return sel === 'video' ? [focalVideo] : []; }
  };
  const meta = {
    'og:image': opts.poster,
    'og:description': 'NASA on X: "The weekend ends."'
  };
  const document = {
    title: 'NASA on X',
    documentElement: { innerHTML: '' },
    querySelectorAll(sel) {
      if (sel === 'article') return [focalArticle];
      if (sel === 'video') return [focalVideo];
      return [];
    },
    querySelector(sel) {
      const match = /meta\[property="([^"]+)"/.exec(String(sel || ''));
      if (match && meta[match[1]] !== undefined) return { getAttribute: () => meta[match[1]] };
      return null;
    }
  };
  const location = {
    href: 'https://x.com/NASA/status/' + STATUS_ID,
    pathname: '/NASA/status/' + STATUS_ID,
    hostname: 'x.com'
  };
  const performance = {
    getEntriesByType(type) {
      return type === 'resource' ? opts.resources.map(name => ({ name })) : [];
    }
  };
  let fetched = 0;
  const fetch = () => { fetched += 1; throw new Error('network should not be needed when candidates exist'); };

  const helpers = [
    constSlice(HOOK, 'MEDIA_EXT_RE'),
    scriptOf(HOOK, ['text', 'absolute', 'httpUrl', 'metaContent', 'performanceMediaUrls', 'inlineMediaUrls', 'pickHeightLabel', 'twitterCleanTitle', 'readTwitter'])
  ].join('\n');
  const build = new Function(
    'document', 'location', 'performance', 'fetch', 'URL', 'window', 'readGeneric', 'cleanText',
    helpers + '\nreturn { readTwitter };'
  );
  const api = build(
    document, location, performance, fetch, URL, {},
    () => ({ ok: false, error: 'generic' }), (value, max) => String(value || '').slice(0, max || 200)
  );
  return { readTwitter: api.readTwitter, fetched: () => fetched, request: { url: location.href, candidates: opts.candidates } };
}

test('readTwitter runtime: no ReferenceError, master first, audio last, only focal tweet renditions', async () => {
  const sandbox = makeSandbox();
  const descriptor = await sandbox.readTwitter(sandbox.request);
  assert.equal(sandbox.fetched(), 0);
  assert.equal(descriptor.ok, true);
  assert.equal(descriptor.site, 'twitter');
  const hls = descriptor.options.filter(option => option.id === 'x-hls');
  assert.equal(hls.length, 1, 'a single HLS option carries every playlist');
  const urls = hls[0].video.urls;
  assert.equal(urls[0], FOCAL_MASTER, 'the master playlist must come first');
  // Video variants follow, audio renditions last.
  const audioIndexes = FOCAL_AUDIO.map(url => urls.indexOf(url));
  const variantIndexes = FOCAL_VARIANTS.map(url => urls.indexOf(url));
  assert.ok(variantIndexes.every(index => index > 0), 'every video variant kept');
  assert.ok(audioIndexes.every(index => index > 0), 'every audio rendition kept');
  assert.ok(audioIndexes.every(a => variantIndexes.every(v => a > v)), 'audio renditions sorted after video variants');
  // fMP4 init maps, media segments and subtitle playlists are not renditions.
  for (const noise of [FOCAL_SUBTITLE, FOCAL_INIT_VIDEO, FOCAL_INIT_AUDIO, FOCAL_SEGMENT]) {
    assert.equal(urls.indexOf(noise), -1, 'noise URL must be filtered: ' + noise);
  }
  // Recommended tweets on the same page load their own amplify_video set.
  assert.ok(!urls.some(url => url.indexOf(OTHER_ID) >= 0), 'other tweets must not leak into the options');
  // Progressive MP4 renditions stay selectable alongside HLS.
  const mp4 = descriptor.options.filter(option => /^x-mp4-/.test(option.id));
  assert.equal(mp4.length, 1, 'progressive MP4 kept, init map dropped');
  assert.equal(mp4[0].video.url, FOCAL_MP4);
  assert.equal(mp4[0].height, 1080);
  assert.ok(mp4[0].label.includes('1080P'), 'MP4 label carries the resolution: ' + mp4[0].label);
});

test('readTwitter runtime: no candidates falls back to readGeneric without throwing', async () => {
  const sandbox = makeSandbox({ poster: '', resources: [], candidates: [] });
  const descriptor = await sandbox.readTwitter(sandbox.request);
  assert.equal(descriptor.ok, false);
  assert.match(descriptor.error, /generic/);
});

test('readTwitter runtime: candidates from the content-script sniffer are usable too', async () => {
  const sandbox = makeSandbox({ poster: '', resources: [], candidates: [{ url: FOCAL_VARIANTS[4], kind: 'hls' }, { url: FOCAL_AUDIO[0], kind: 'hls' }] });
  const descriptor = await sandbox.readTwitter(sandbox.request);
  assert.equal(descriptor.ok, true);
  const urls = descriptor.options.find(option => option.id === 'x-hls').video.urls;
  assert.deepEqual(urls, [FOCAL_VARIANTS[4], FOCAL_AUDIO[0]]);
});

test('site_hook dedupe callbacks declare their index parameter (v5.3.62 regression)', () => {
  // `index` used as a free variable in a filter callback throws at runtime.
  assert.doesNotMatch(HOOK, /\.filter\(\s*\w+\s*=>[^\n]*indexOf\(\w+\)\s*===\s*index\s*\)/);
  assert.match(HOOK, /candidates\.filter\(\(item, index\) => item && candidates\.indexOf\(item\) === index/);
  assert.match(HOOK, /candidates\.filter\(\(item, index\) => item && candidates\.indexOf\(item\) === index && usableCandidate\(item\)\)/);
});
