'use strict';
/**
 * X/Twitter: the page hook only sees the player, and
 * `cdn.syndication.twimg.com/tweet-result` only answers with a token derived
 * from the status id — and it is CORS-locked to platform.twitter.com, so the
 * worker has to read it.  This test pins the token, the rendition list and the
 * file name that come out of that pipeline.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { scriptOf, functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const BACKGROUND = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const TWEET = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'x_tweet_result.json'), 'utf8'));

const STATUS_ID = '2119833829389041896';

// eslint-disable-next-line no-new-func
const api = new Function('location', 'document',
  scriptOf(CONTENT, ['twitterTitleFromText', 'twitterResolutionOf', 'twitterQualityLabel', 'twitterDescriptorFromResult'])
  + '\nreturn { twitterTitleFromText, twitterDescriptorFromResult };')(
  { hostname: 'x.com', href: 'https://x.com/NASA/status/' + STATUS_ID },
  { title: 'NASA (@NASA) / X' }
);

// eslint-disable-next-line no-new-func
const tokenFor = new Function(scriptOf(BACKGROUND, ['twitterSyndicationToken']) + '\nreturn twitterSyndicationToken;')();

function workerReply(fixture) {
  const variants = [];
  for (const media of fixture.mediaDetails || []) {
    for (const variant of (media.video_info && media.video_info.variants) || []) {
      variants.push({ url: variant.url, type: variant.content_type, bitrate: variant.bitrate || 0 });
    }
  }
  return {
    ok: true,
    id: fixture.id_str,
    title: fixture.text,
    author: fixture.user && fixture.user.name,
    cover: fixture.mediaDetails && fixture.mediaDetails[0] && fixture.mediaDetails[0].media_url_https,
    duration: Math.round(((fixture.video && fixture.video.durationMs) || 0) / 1000),
    variants
  };
}

const descriptor = api.twitterDescriptorFromResult(workerReply(TWEET));
const videos = descriptor.options.filter(option => option.kind === 'video' && option.video.type === 'file');
const hls = descriptor.options.filter(option => option.video && option.video.type === 'hls');

test('the syndication token is derived from the id, not the last digits', () => {
  assert.equal(tokenFor(STATUS_ID), '54znk2zx2sh');
  assert.equal(tokenFor('https://x.com/NASA/status/' + STATUS_ID), '54znk2zx2sh');
  assert.equal(tokenFor(''), '');
  assert.equal(tokenFor('not-a-number'), '');
  assert.doesNotMatch(tokenFor(STATUS_ID), /[.0]/);
});

test('the worker owns the CORS-locked tweet-result request', () => {
  assert.match(BACKGROUND, /cdn\.syndication\.twimg\.com\/tweet-result/);
  assert.match(BACKGROUND, /credentials: 'omit'/);
  assert.match(BACKGROUND, /type === 'ldp:resolveTwitter'/);
  assert.match(HOOK, /cdn\.syndication\.twimg\.com\/tweet-result/);
});

test('the page descriptor is upgraded from the worker reply', () => {
  assert.match(CONTENT, /async function withTwitterSyndication\(descriptor\)/);
  assert.match(CONTENT, /finalDescriptor = await withTwitterSyndication\(finalDescriptor\)/);
  assert.match(CONTENT, /type: 'ldp:resolveTwitter'/);
});

test('every MP4 rendition of the tweet is offered, best first', () => {
  assert.equal(videos.length, 5);
  assert.deepEqual(videos.map(option => option.height), [2160, 1080, 720, 360, 270]);
  assert.match(videos[0].video.url, /\/3840x2160\//);
  assert.equal(videos[0].label, '4K · 25128K');
  assert.equal(videos[1].label, '1080P · 10368K');
  assert.equal(videos[0].video.referer, 'https://x.com/');
  assert.ok(videos.every(option => option.video.type === 'file' && option.ext === 'mp4'));
});

test('the HLS master stays available as a fallback', () => {
  assert.equal(hls.length, 1);
  assert.equal(descriptor.options[descriptor.options.length - 1].id, 'x-hls');
  assert.match(hls[0].video.url, /\.m3u8/);
});

test('the file name comes from the tweet text, not the page title', () => {
  assert.equal(descriptor.title, 'The weekend ends. The mission keeps going. This is what American ambition looks like. 🇺🇸🚀');
  assert.equal(descriptor.site, 'twitter');
  assert.equal(descriptor.author, 'NASA');
  assert.match(descriptor.cover, /^https:\/\/pbs\.twimg\.com\//);
  assert.equal(descriptor.defaultOption, 'x-mp4-0');
  assert.deepEqual(descriptor.options.map(option => option.id).slice(0, 5), ['x-mp4-0', 'x-mp4-1', 'x-mp4-2', 'x-mp4-3', 'x-mp4-4']);
});

test('titles like "NASA on X: …" are reduced to the tweet text', () => {
  assert.equal(api.twitterTitleFromText('NASA on X: "Hello world"'), 'Hello world');
  assert.equal(api.twitterTitleFromText('Someone on Twitter: “A quote”'), 'A quote');
  assert.equal(api.twitterTitleFromText('Plain text / X'), 'Plain text');
});

test('the worker resolver sends the derived token and normalizes the reply', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, json: async () => TWEET };
  };
  // eslint-disable-next-line no-new-func
  const resolve = new Function('fetch', scriptOf(BACKGROUND, ['twitterSyndicationToken', 'resolveTwitter']) + '\nreturn resolveTwitter;')(fakeFetch);

  const reply = await resolve('https://x.com/NASA/status/' + STATUS_ID + '?s=20');
  assert.equal(reply.ok, true);
  assert.equal(reply.id, STATUS_ID);
  assert.equal(reply.author, 'NASA');
  assert.match(reply.title, /^The weekend ends\./);
  assert.equal(reply.cover, TWEET.mediaDetails[0].media_url_https);
  assert.equal(reply.variants.length, 6);
  assert.equal(reply.variants[0].type, 'application/x-mpegURL');
  assert.match(reply.variants[1].url, /\.mp4/);
  assert.equal(reply.variants[1].bitrate, 256000);
  assert.ok(seen[0].url.includes('token=' + tokenFor(STATUS_ID)));
  assert.ok(seen[0].url.includes('id=' + STATUS_ID));
  assert.equal(seen[0].init.credentials, 'omit');
});

test('page HLS playlists merge into the syndication HLS option without a duplicate card', async () => {
  const pageMaster = 'https://video.twimg.com/amplify_video/2119833138889158657/pl/NhxX_vigv3vjnDEn.m3u8?tag=29&v=6ed';
  const pageVariant = 'https://video.twimg.com/amplify_video/2119833138889158657/pl/avc1/1920x1080/pqwbt89wKQxKl1Vh.m3u8';
  const pageAudio = 'https://video.twimg.com/amplify_video/2119833138889158657/pl/mp4a/128000/ZqfZ4_zEpbgP2t5s.m3u8';
  const make = (reply, options) => new Function('location', 'document', 'EXT',
    scriptOf(CONTENT, ['twitterTitleFromText', 'twitterResolutionOf', 'twitterQualityLabel', 'twitterDescriptorFromResult', 'normalizeTwitterPageDescriptor', 'twitterStatusId', 'withTwitterSyndication'])
    + '\nreturn withTwitterSyndication;')(
    { href: 'https://x.com/NASA/status/' + STATUS_ID, hostname: 'x.com', pathname: '/NASA/status/' + STATUS_ID },
    { title: 'NASA (@NASA) / X' },
    { runtime: { lastError: null, sendMessage: (message, callback) => setTimeout(() => callback(reply), 0) } }
  )({ ok: true, site: 'twitter', pageUrl: 'https://x.com/NASA/status/' + STATUS_ID, defaultOption: options[0].id, options, subtitles: [], danmaku: null });

  // The syndication master differs only by query (?v=6ed vs ?tag=29&v=6ed):
  // the old url-only dedupe offered two identical HLS cards.
  const merged = await make(workerReply(TWEET), [{
    id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4',
    video: { type: 'hls', url: pageMaster, urls: [pageMaster, pageVariant, pageAudio], referer: 'https://x.com/' }
  }]);
  const hlsOptions = merged.options.filter(option => /\.m3u8/.test(String(option.video && option.video.url)));
  assert.equal(hlsOptions.length, 1, 'single HLS card');
  assert.equal(hlsOptions[0].video.url, pageMaster, 'page master (with every playlist) wins ordering');
  const urls = hlsOptions[0].video.urls;
  assert.equal(urls[0], pageMaster);
  assert.ok(urls.indexOf(pageVariant) > 0 && urls.indexOf(pageAudio) > 0, 'page playlists merged');
  assert.equal(new Set(urls).size, urls.length, 'no duplicate playlist urls');
  assert.ok(!merged.options.some(option => /^x-page-/.test(option.id)), 'no extra x-page HLS card');

  // A tweet-result without any HLS variant still keeps the page HLS as fallback.
  const mp4Only = workerReply(TWEET);
  mp4Only.variants = mp4Only.variants.filter(variant => !/mpegurl/i.test(String(variant.type || '')));
  const fallback = await make(mp4Only, [{
    id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4',
    video: { type: 'hls', url: pageMaster, urls: [pageMaster, pageAudio], referer: 'https://x.com/' }
  }]);
  const pageHls = fallback.options.filter(option => /\.m3u8/.test(String(option.video && option.video.url)));
  assert.equal(pageHls.length, 1);
  assert.match(pageHls[0].id, /^x-page-/);
  assert.deepEqual(pageHls[0].video.urls, [pageMaster, pageAudio]);
});

test('the worker resolver rejects input without a status id', async () => {
  let called = 0;
  const fakeFetch = async () => { called += 1; return { ok: true, json: async () => ({}) }; };
  // eslint-disable-next-line no-new-func
  const resolve = new Function('fetch', scriptOf(BACKGROUND, ['twitterSyndicationToken', 'resolveTwitter']) + '\nreturn resolveTwitter;')(fakeFetch);
  const reply = await resolve('https://x.com/NASA');
  assert.equal(reply.ok, false);
  assert.equal(reply.reason, 'invalid-url');
  assert.equal(called, 0);
});
