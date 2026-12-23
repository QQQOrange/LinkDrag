'use strict';
/**
 * Douyin media summaries must transcribe the video's own audio.
 *
 * The descriptor also lists the post's background music as an `audio` option,
 * and audio sources used to be tried first — so a 12-minute talk was "transcribed"
 * from its BGM (empty result) and the flow then fell into a 3-minute local
 * download.  These tests pin the source order and the music marker.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

const descriptor = {
  ok: true,
  site: 'douyin',
  title: '蒸馏讲解',
  duration: 759,
  options: [
    { id: 'v1440', kind: 'video', height: 1440, label: '1440P 超清', video: { type: 'file', url: 'https://cdn.test/1440.mp4' } },
    { id: 'v1080', kind: 'video', height: 1080, label: '1080P 高清', video: { type: 'file', url: 'https://cdn.test/1080.mp4' } },
    { id: 'v720', kind: 'video', height: 720, label: '720P 准高清', video: { type: 'file', url: 'https://cdn.test/720.mp4' } },
    { id: 'v540', kind: 'video', height: 540, label: '540P 标清', video: { type: 'file', url: 'https://cdn.test/540.mp4' } },
    { id: 'douyin-music', kind: 'audio', role: 'music', label: '背景音乐', audio: { type: 'file', url: 'https://cdn.test/music.mp3' } }
  ]
};

function build(attempts, remoteResponse) {
  const calls = [];
  const body = functionSlice(CONTENT, 'requestDescriptorTranscript');
  // eslint-disable-next-line no-new-func
  const run = new Function('requestSiteDescriptor', 'requestRemoteTranscript', 'location',
    body + '\nreturn requestDescriptorTranscript;')(
    async () => descriptor,
    async candidate => { calls.push(candidate.url); return remoteResponse || null; },
    { href: 'https://www.douyin.com/video/7705023120167456035' }
  );
  return { run, calls };
}

test('the background music is never transcribed as the video audio', async () => {
  const { run, calls } = build(3, null);
  await run({}, 759, 3);
  assert.ok(!calls.some(url => /music\.mp3/.test(url)), 'music.mp3 must be skipped: ' + calls.join(','));
});

test('the smallest video rendition is tried first', async () => {
  const { run, calls } = build(1, null);
  await run({}, 759, 1);
  assert.deepEqual(calls, ['https://cdn.test/540.mp4']);
});

test('further attempts grow by height, still without the music', async () => {
  const { run, calls } = build(3, null);
  await run({}, 759, 3);
  assert.deepEqual(calls, [
    'https://cdn.test/540.mp4',
    'https://cdn.test/720.mp4',
    'https://cdn.test/1080.mp4'
  ]);
});

test('a transcript from the first audio source short-circuits the rest', async () => {
  const { run, calls } = build(3, { ok: true, text: '字幕内容', chunks: 3, duration: 759 });
  const result = await run({}, 759, 3);
  assert.equal(result.text, '字幕内容');
  assert.equal(calls.length, 1);
});

test('Douyin and TikTok mark the music option so it can be filtered everywhere', () => {
  assert.match(HOOK, /id: 'douyin-music',[\s\S]{0,220}role: 'music'/);
  assert.match(HOOK, /id: 'tt-audio', label: '背景音乐', kind: 'audio', role: 'music'/);
});

test('Douyin never runs the multi-minute local download first', () => {
  assert.match(CONTENT, /const isDouyinPage = \/douyin\\\.com\|iesdouyin\\\.com\/i\.test\(location\.hostname\)/);
  assert.match(CONTENT, /if \(!audio && !audioTranscript && !isDouyinPage\) \{[\s\S]{0,1500}?extractAudioFromVideo\(candidate\)/);
  // The descriptor attempt that precedes it must skip Douyin as well.
  assert.match(CONTENT, /if \(!audio && !audioTranscript && !isDouyinPage\) \{[\s\S]{0,600}?requestDescriptorTranscript\(item, expectedDuration, 1\)/);
});
