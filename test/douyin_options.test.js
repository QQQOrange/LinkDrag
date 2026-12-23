'use strict';
/**
 * Douyin exposes ~20 bitrate "gears" with opaque names (normal_1080_0,
 * adapt_low_540_0...) plus the same resolution again as play_addr /
 * download_addr.  The descriptor must collapse them to one card per height
 * with a plain quality name.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
const start = source.indexOf('  function douyinDescriptor(detail, url) {');
const end = source.indexOf('  async function readDouyin(', start);
assert.ok(start > 0 && end > start, 'douyinDescriptor must exist');

const fn = source.slice(start, end).trim();
const httpUrl = value => {
  if (!value) return '';
  try {
    const url = new URL(String(value), 'https://www.douyin.com/');
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch (e) { return ''; }
};
const allHttp = list => (Array.isArray(list) ? list : []).map(httpUrl).filter(Boolean);
const text = value => String(value == null ? '' : value).trim();
const documentStub = { title: 'doc title' };
const locationStub = { href: 'https://www.douyin.com/video/123' };
// eslint-disable-next-line no-new-func
const descriptor = new Function('httpUrl', 'allHttp', 'text', 'document', 'location',
  fn + '\nreturn douyinDescriptor;')(httpUrl, allHttp, text, documentStub, locationStub);

const detail = {
  aweme_id: '123',
  desc: 'test video',
  author: { nickname: 'author' },
  music: { play_url: { url_list: ['https://v.douyin.com/music.mp3'] } },
  video: {
    duration: 600000,
    bit_rate: [
      { gear_name: 'normal_1080_0', bit_rate: 3000000, width: 1920, height: 1080, play_addr: { width: 1920, height: 1080, url_list: ['https://v.douyin.com/1080-best.mp4'] } },
      { gear_name: '1080_1_1', bit_rate: 2500000, width: 1920, height: 1080, play_addr: { width: 1920, height: 1080, url_list: ['https://v.douyin.com/1080-second.mp4'] } },
      { gear_name: 'normal_720_0', bit_rate: 1500000, width: 1280, height: 720, play_addr: { width: 1280, height: 720, url_list: ['https://v.douyin.com/720-best.mp4'] } },
      { gear_name: 'low_720_0', bit_rate: 1200000, width: 1280, height: 720, play_addr: { width: 1280, height: 720, url_list: ['https://v.douyin.com/720-low.mp4'] } },
      { gear_name: 'lower_540_0', bit_rate: 900000, width: 960, height: 540, play_addr: { width: 960, height: 540, url_list: ['https://v.douyin.com/540.mp4'] } },
      // Portrait rendition: the long side is 1920 but it is still 1080P.
      { gear_name: 'normal_1080_portrait', bit_rate: 2800000, width: 1080, height: 1920, play_addr: { width: 1080, height: 1920, url_list: ['https://v.douyin.com/1080-portrait.mp4'] } },
      // Same rendition reported with a slightly different long side.
      { gear_name: 'normal_1080_1088', bit_rate: 2400000, width: 1920, height: 1088, play_addr: { width: 1920, height: 1088, url_list: ['https://v.douyin.com/1080-1088.mp4'] } }
    ],
    play_addr_h264: { width: 1920, height: 1080, url_list: ['https://v.douyin.com/clean.mp4'] },
    play_addr: { width: 1080, height: 1920, url_list: ['https://v.douyin.com/original-portrait.mp4'] },
    download_addr: { width: 1920, height: 1080, url_list: ['https://v.douyin.com/watermark.mp4'] }
  }
};

const result = descriptor(detail, 'https://www.douyin.com/video/123');
const videos = result.options.filter(o => o.kind === 'video');

test('landscape and portrait at the same resolution are both kept and labelled', () => {
  const landscape = videos.filter(o => o.label === '1080P 高清 · 横屏');
  const portrait = videos.filter(o => o.label === '1080P 高清 · 竖屏');
  assert.equal(landscape.length, 1);
  assert.equal(portrait.length, 1);
  assert.equal(landscape[0].orientation, '横屏');
  assert.equal(portrait[0].orientation, '竖屏');
  // The 1920x1088 variant is the same landscape cut and merges into it.
  assert.ok(!videos.some(o => /1088\.mp4/.test(o.video.url)));
});

test('one card per resolution + orientation, highest bitrate wins', () => {
  assert.equal(videos.length, 4);
  assert.deepEqual(videos.map(o => o.height), [1080, 1080, 720, 540]);
  assert.equal(videos[0].label, '1080P 高清 · 横屏');
  assert.equal(videos[0].video.url, 'https://v.douyin.com/1080-best.mp4');
  assert.equal(videos[1].label, '1080P 高清 · 竖屏');
  assert.equal(videos[1].video.url, 'https://v.douyin.com/1080-portrait.mp4');
  assert.equal(videos[2].video.url, 'https://v.douyin.com/720-best.mp4');
});

test('labels are plain quality names with an orientation, never raw gear names', () => {
  assert.deepEqual(videos.map(o => o.label), [
    '1080P 高清 · 横屏', '1080P 高清 · 竖屏', '720P 准高清 · 横屏', '540P 标清 · 横屏'
  ]);
  for (const option of result.options) {
    assert.doesNotMatch(String(option.label), /normal_|adapt_|low_|lower_|^\d+_\d+_/);
  }
});

test('the watermarked download_addr is not offered when a clean source exists', () => {
  assert.ok(!videos.some(o => /watermark/.test(o.video.url)));
  assert.ok(!videos.some(o => /download_addr/.test(o.id)));
});

test('audio stays a single option', () => {
  const audio = result.options.filter(o => o.kind === 'audio');
  assert.equal(audio.length, 1);
});
