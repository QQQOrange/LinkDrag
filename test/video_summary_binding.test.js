'use strict';
/**
 * v5.3.47: the video summary must always describe the video the user clicked.
 *
 * Regression coverage for four ways another video used to win:
 *  1. generic pages ignored the clicked <video> and picked the first sniffed
 *     audio/stream URL of the whole tab;
 *  2. X/Twitter page HTML regex hits were treated as bound to the player;
 *  3. YouTube SPA navigation kept using `ytInitialPlayerResponse` of the first
 *     video for captions / audio / transcript;
 *  4. summary cache keys collapsed for blob players (duration-only identity)
 *     and video cache hits painted the media-panel elements.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice, scriptOf } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const content = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const mediaHook = fs.readFileSync(path.join(ROOT, 'extension', 'media_hook.js'), 'utf8');
const siteHook = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

function candidateApi(hostname, players) {
  const code = scriptOf(content, [
    'anchorMediaToken',
    'urlMatchesAnchorToken',
    'selectMediaCandidate'
  ]);
  const location = { hostname, href: 'https://' + hostname + '/page', search: '', pathname: '/page' };
  const document = {
    querySelectorAll: () => players || []
  };
  return new Function('location', 'document', 'window',
    code + '\nreturn { selectMediaCandidate, anchorMediaToken, urlMatchesAnchorToken };')(location, document, {});
}

test('generic pages bind the summary to the clicked player', () => {
  const anchor = { isConnected: true, tagName: 'VIDEO' };
  const other = { isConnected: true, tagName: 'VIDEO' };
  const api = candidateApi('example.com', [anchor, other]);
  const sniffedAudio = { kind: 'audio', url: 'https://cdn.example/ad-audio.m4a', element: null, unbound: true };
  const otherVideo = { kind: 'video', url: 'https://cdn.example/other.mp4', element: other };
  const own = { kind: 'video', url: 'https://cdn.example/current.mp4', element: anchor };
  assert.equal(api.selectMediaCandidate({ list: [sniffedAudio, otherVideo, own], anchorVideo: anchor }), own);
});

test('a clicked blob player never falls through to another video on the page', () => {
  const anchor = { isConnected: true, tagName: 'VIDEO' };
  const other = { isConnected: true, tagName: 'VIDEO' };
  const api = candidateApi('example.com', [anchor, other]);
  const ownBlob = { kind: 'video', srcKind: 'blob', url: 'blob:https://example.com/current', element: anchor };
  const otherVideo = { kind: 'video', url: 'https://cdn.example/other.mp4', element: other };
  const sniffedAudio = { kind: 'audio', url: 'https://cdn.example/other-audio.m4a', element: null, unbound: true };
  assert.equal(api.selectMediaCandidate({ list: [sniffedAudio, otherVideo, ownBlob], anchorVideo: anchor }), ownBlob);
  // Without any URL for the clicked player, refuse instead of summarizing a neighbour.
  const orphanAnchor = { isConnected: true, tagName: 'VIDEO' };
  const apiOrphan = candidateApi('example.com', [orphanAnchor, other]);
  assert.equal(apiOrphan.selectMediaCandidate({ list: [sniffedAudio, otherVideo], anchorVideo: orphanAnchor }), null);
});

test('a single-player page may still use its sniffed stream', () => {
  const anchor = { isConnected: true, tagName: 'VIDEO' };
  const api = candidateApi('example.com', [anchor]);
  const ownBlob = { kind: 'video', srcKind: 'blob', url: 'blob:https://example.com/current', element: anchor };
  const sniffedHls = { kind: 'video', srcKind: 'hls', url: 'https://cdn.example/master.m3u8', element: null, unbound: true };
  assert.equal(api.selectMediaCandidate({ list: [sniffedHls, ownBlob], anchorVideo: anchor }), ownBlob);
  const apiNoOwn = candidateApi('example.com', [anchor]);
  assert.equal(apiNoOwn.selectMediaCandidate({ list: [sniffedHls], anchorVideo: anchor }), sniffedHls);
});

test('X candidates are tied to the clicked player through the poster media id', () => {
  const anchor = {
    isConnected: true,
    tagName: 'VIDEO',
    poster: 'https://pbs.twimg.com/ext_tw_video_thumb/1111222233334444555/pu/img/abc.jpg',
    currentSrc: 'blob:https://x.com/current',
    getAttribute: name => (name === 'poster' ? 'https://pbs.twimg.com/ext_tw_video_thumb/1111222233334444555/pu/img/abc.jpg' : null)
  };
  const api = candidateApi('x.com', [anchor]);
  const otherTweet = { kind: 'video', url: 'https://video.twimg.com/ext_tw_video/9999888877776666555/pu/vid/720x1280/other.mp4', element: null, unbound: true };
  const clickedTweet = { kind: 'video', url: 'https://video.twimg.com/ext_tw_video/1111222233334444555/pu/vid/720x1280/current.mp4', element: null, unbound: true };
  const ownBlob = { kind: 'video', srcKind: 'blob', url: 'blob:https://x.com/current', element: anchor };
  assert.equal(api.anchorMediaToken(anchor), '1111222233334444555');
  assert.equal(api.selectMediaCandidate({ list: [otherTweet, clickedTweet, ownBlob], anchorVideo: anchor }), clickedTweet);
});

test('site-verified streams outrank the anchor blob (YouTube/Bilibili)', () => {
  const anchor = { isConnected: true, tagName: 'VIDEO' };
  const api = candidateApi('www.youtube.com', [anchor]);
  const ownBlob = { kind: 'video', srcKind: 'blob', url: 'blob:https://www.youtube.com/current', element: anchor };
  const verifiedAudio = { kind: 'audio', url: 'https://rr1.googlevideo.com/videoplayback?itag=140', element: null, unbound: true, siteVerified: true };
  assert.equal(api.selectMediaCandidate({ list: [ownBlob, verifiedAudio], anchorVideo: anchor }), verifiedAudio);
});

test('page-wide captured candidates no longer pretend to be bound DOM elements', () => {
  assert.ok(!content.includes('element: douyinHost ? null : baseElement'));
  assert.ok(!content.includes('element: baseElement'));
  assert.match(content, /syncCapturedMediaPage\(\);\s*\n\s*const list = \[\];/);
  assert.match(content, /genericCapturedUrls\.length = 0;\s*\n\s*douyinCapturedUrls\.length = 0;\s*\n\s*backgroundCapturedEntries = \[\];/);
  assert.match(content, /element: null, kind: 'video', url, srcKind: mediaUrlKind\(url, 'video'\), duration: 0, title: document\.title \|\| '', visible: true, unbound: true/);
  assert.match(content, /const verified = usable\.find\(candidate => candidate\.siteVerified/);
});

test('YouTube player responses are validated against the current URL video id', () => {
  const runner = new Function('location', 'document', 'window', 'URLSearchParams', scriptOf(content, [
    'youtubePageVideoId',
    'youtubeResponseMatchesPage',
    'youtubePlayerResponse'
  ]) + '\nreturn { youtubePlayerResponse, youtubeResponseMatchesPage };');

  const stale = { videoDetails: { videoId: 'OLD_VIDEO_1' }, streamingData: { formats: [] } };
  const live = { videoDetails: { videoId: 'NEW_VIDEO_2' }, streamingData: { formats: [] } };
  let current = 'NEW_VIDEO_2';
  const location = {
    hostname: 'www.youtube.com',
    pathname: '/watch',
    get search() { return '?v=' + current; }
  };
  const document = {
    querySelector: selector => (selector === '#movie_player' ? {
      getPlayerResponse: () => (current === 'NEW_VIDEO_2' ? live : { videoDetails: { videoId: 'NEW_VIDEO_2' }, streamingData: { formats: [] } })
    } : null),
    scripts: []
  };
  const window = { ytInitialPlayerResponse: stale };
  const api = runner(location, document, window, URLSearchParams);

  assert.equal(api.youtubePlayerResponse(), live);
  assert.equal(api.youtubeResponseMatchesPage(stale), false);
  // Navigated to a third video: every response in memory is stale -> null.
  current = 'THIRD_VIDEO_3';
  assert.equal(api.youtubePlayerResponse(), null);
});

test('the MAIN-world hook rejects stale ytInitialPlayerResponse and ytInitialData', () => {
  const start = mediaHook.indexOf('  function ytCurrentVideoId()');
  const end = mediaHook.indexOf('  function observedTimedText(', start);
  assert.ok(start >= 0 && end > start);
  const code = mediaHook.slice(start, end);
  const runner = new Function('location', 'document', 'window', 'URLSearchParams',
    code + '\nreturn { ytCurrentPlayerResponse, ytDataMatchesPage };');
  const stale = { videoDetails: { videoId: 'OLD_VIDEO_1' }, streamingData: {} };
  const live = { videoDetails: { videoId: 'NEW_VIDEO_2' }, streamingData: {} };
  const location = { hostname: 'www.youtube.com', pathname: '/watch', search: '?v=NEW_VIDEO_2' };
  const document = { getElementById: () => ({ getPlayerResponse: () => live }) };
  const api = runner(location, document, { ytInitialPlayerResponse: stale }, URLSearchParams);
  assert.equal(api.ytCurrentPlayerResponse(), live);
  assert.equal(api.ytDataMatchesPage({ currentVideoEndpoint: { watchEndpoint: { videoId: 'OLD_VIDEO_1' } } }, 'NEW_VIDEO_2'), false);
  assert.equal(api.ytDataMatchesPage({ currentVideoEndpoint: { watchEndpoint: { videoId: 'NEW_VIDEO_2' } } }, 'NEW_VIDEO_2'), true);
});

test('site_hook validates its YouTube response against the URL video id', () => {
  assert.match(siteHook, /Reject a stale bootstrap response from the previously watched video/);
  assert.match(siteHook, /if \(actual && String\(actual\) !== currentId\) return null;/);
});

test('summary cache identity separates blob players and uses video panel elements', () => {
  assert.match(content, /return 'blob:' \+ src\.slice\(5\) \+ '\|'/);
  assert.match(content, /if \(id\) return 'yt:' \+ id;/);
  assert.match(content, /if \(media\) return 'x:' \+ media;/);
  assert.match(content, /const out = kind === 'video' \? ui\.videoOut : ui\.mediaOut;/);
  assert.match(content, /const status = kind === 'video' \? ui\.videoStatus : ui\.mediaStatus;/);
  // The exact cache contract still holds.
  assert.ok(content.includes("return kind === 'text' ? 'text|' + page : kind + '|' + page + '|' + videoIdentityFor(video);"));
});
