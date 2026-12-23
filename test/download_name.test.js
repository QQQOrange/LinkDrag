'use strict';
/**
 * Saved files must be named after the media, not after the page.
 *
 * Page titles arrive with site decoration attached ("… - YouTube",
 * "NASA on X: "…"", "…_哔哩哔哩_bilibili", "… - Jable.TV"), and the download
 * used to fall back to them whenever the descriptor had no title — which is
 * exactly what happens on a page whose media resolver failed.  Generic sites
 * also hand back their own brand as the title.  These tests pin the cleanup,
 * the fallback through title sources and the `{title}` template.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice, constSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

const body = [
  constSlice(CONTENT, 'SITE_TITLE_DOMAIN'),
  constSlice(CONTENT, 'SITE_TITLE_DOMAIN_INLINE'),
  constSlice(CONTENT, 'SITE_TITLE_TECH_TAG'),
  constSlice(CONTENT, 'SITE_TITLE_STOCK_PHRASE'),
  constSlice(CONTENT, 'SITE_TITLE_STOCK_TOKEN'),
  constSlice(CONTENT, 'MEDIA_TITLE_SITE_SUFFIX'),
  functionSlice(CONTENT, 'isStockPhraseText'),
  functionSlice(CONTENT, 'isSiteDecorationWord'),
  functionSlice(CONTENT, 'isSiteDecorationSegment'),
  functionSlice(CONTENT, 'stripSiteTitleEdges'),
  functionSlice(CONTENT, 'isBareSiteTitle'),
  functionSlice(CONTENT, 'mediaTitleForName'),
  functionSlice(CONTENT, 'clampDownloadName'),
  functionSlice(CONTENT, 'pickMediaTitle'),
  functionSlice(CONTENT, 'downloadBaseName'),
  functionSlice(CONTENT, 'cleanBaseDownloadName')
].join('\n');

const settings = { downloadNameTemplate: '{title}', audioFormat: 'm4a' };

function makeApi(location, document) {
  // eslint-disable-next-line no-new-func
  return new Function('settings', 'location', 'document',
    body + '\nreturn { mediaTitleForName, downloadBaseName, cleanBaseDownloadName };')(
    settings,
    location || { hostname: 'www.youtube.com', href: 'https://www.youtube.com/watch?v=x' },
    document || { title: 'Document title' }
  );
}

const api = makeApi();

function fakeDocument(options) {
  const opts = options || {};
  return {
    title: opts.title || '',
    querySelector(selector) {
      if (/meta/.test(selector) && opts.meta) {
        return { getAttribute: name => (name === 'content' ? opts.meta : null) };
      }
      if (selector === 'h1' && opts.h1) return { textContent: opts.h1 };
      return null;
    }
  };
}

test('site decoration is stripped from titles', () => {
  assert.equal(api.mediaTitleForName('Big Buck Bunny 4K - YouTube'), 'Big Buck Bunny 4K');
  assert.equal(api.mediaTitleForName('【4K】测试视频_哔哩哔哩_bilibili'), '【4K】测试视频');
  assert.equal(api.mediaTitleForName('【4K】测试视频_哔哩哔哩bilibili'), '【4K】测试视频');
  assert.equal(api.mediaTitleForName('Plain text / X'), 'Plain text');
  assert.equal(api.mediaTitleForName('Something | Twitter'), 'Something');
  assert.equal(api.mediaTitleForName('Normal title'), 'Normal title');
});

test('X titles collapse to the tweet text', () => {
  assert.equal(api.mediaTitleForName('NASA on X: "The weekend ends."'), 'The weekend ends.');
  assert.equal(api.mediaTitleForName('NASA on X: "Look https://t.co/abc123 here"'), 'Look here');
});

test('the descriptor title wins over the page title', () => {
  const name = api.downloadBaseName({ title: 'Page title from the tab' }, { title: 'Episode 12 - YouTube' }, { label: '1080P' });
  assert.equal(name, 'Episode 12');
});

test('without a descriptor title the page title is cleaned, never used raw', () => {
  const name = api.downloadBaseName({ title: 'Some clip - YouTube' }, null, { label: '720P' });
  assert.equal(name, 'Some clip');
});

test('the {title} template still expands quality/date/kind', () => {
  settings.downloadNameTemplate = '{title} [{quality}]';
  const name = api.downloadBaseName({}, { title: 'Episode 12' }, { label: '1080P60', kind: 'video' });
  assert.equal(name, 'Episode 12 [1080P60]');
  settings.downloadNameTemplate = '{title}';
});

test('illegal path characters never reach the file name', () => {
  const name = api.downloadBaseName({}, { title: 'a/b\\c:d*e?f"g<h>i|j' }, {});
  assert.equal(name, 'a_b_c_d_e_f_g_h_i_j');
});

test('very long titles are clamped with room for the extension', () => {
  const name = api.downloadBaseName({}, { title: 'x'.repeat(400) }, {});
  assert.equal(name.length, 110);
});

test('domain and stock-phrase decoration is stripped from generic sites', () => {
  const jable = makeApi({ hostname: 'jable.tv', href: 'https://jable.tv/videos/ipzz-006/' }, fakeDocument({ title: 'IPZZ-006 标题 - Jable.TV' }));
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 - Jable.TV'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('Jable.TV - IPZZ-006 标题'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 | 在线观看'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 - 免费观看'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 - Jable.TV 在线观看'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 - Jable TV'), 'IPZZ-006 标题');
  assert.equal(jable.mediaTitleForName('IPZZ-006 标题 - 免费在线观看高清完整版'), 'IPZZ-006 标题');
  // A real hyphen inside the title and release tags must survive.
  assert.equal(api.mediaTitleForName('Movie 2024 - v2.0'), 'Movie 2024 - v2.0');
  assert.equal(api.mediaTitleForName('Movie - 4K.HEVC'), 'Movie - 4K.HEVC');
});

test('a bare site name as the descriptor title falls through to the video title', () => {
  const jable = makeApi({ hostname: 'jable.tv', href: 'https://jable.tv/videos/ipzz-006/' }, fakeDocument({
    title: 'IPZZ-006 标题 - Jable.TV',
    meta: 'Jable.TV'
  }));
  const item = { title: 'IPZZ-006 标题 - Jable.TV' };
  assert.equal(jable.downloadBaseName(item, { title: 'Jable.TV' }, { label: '1080P' }), 'IPZZ-006 标题');
  assert.equal(jable.downloadBaseName(item, { title: 'Jable' }, { label: '1080P' }), 'IPZZ-006 标题');
  assert.equal(jable.downloadBaseName({}, { title: 'Jable.TV' }, { label: '1080P' }), 'IPZZ-006 标题');
  // The legacy fallback path uses the same cleanup and skips the bare brand.
  assert.equal(jable.cleanBaseDownloadName({ title: 'Jable.TV' }), 'IPZZ-006 标题');
});

test('a truncated descriptor title is upgraded to the full page title', () => {
  const jable = makeApi({ hostname: 'jable.tv', href: 'https://jable.tv/videos/ipzz-006/' }, fakeDocument({
    title: 'IPZZ-006 完整作品标题 - Jable.TV',
    meta: 'IPZZ-006'
  }));
  const item = { title: 'IPZZ-006 完整作品标题 - Jable.TV' };
  // og:title / descriptor only carries the release code; the page <title>
  // carries "code + real title" and must win.
  assert.equal(jable.downloadBaseName(item, { title: 'IPZZ-006' }, { label: '1080P' }), 'IPZZ-006 完整作品标题');
  assert.equal(jable.cleanBaseDownloadName(item), 'IPZZ-006 完整作品标题');
  // An unrelated descriptor title is still authoritative.
  assert.equal(jable.downloadBaseName(item, { title: '不同标题' }, { label: '1080P' }), '不同标题');
});

test('title sources fall back through og:title and h1 when the page title is a placeholder', () => {
  const site = makeApi({ hostname: 'www.example.com', href: 'https://www.example.com/v/1' }, fakeDocument({
    title: 'Video',
    h1: 'The Real Clip Title',
    meta: 'The Real Clip Title'
  }));
  assert.equal(site.downloadBaseName({}, null, {}), 'The Real Clip Title');
  const onlyHeading = makeApi({ hostname: 'www.example.com', href: 'https://www.example.com/v/1' }, fakeDocument({
    title: 'Example',
    h1: 'Heading Title'
  }));
  assert.equal(onlyHeading.downloadBaseName({}, null, {}), 'Heading Title');
  // Nothing usable at all still yields a sane default, never an empty name.
  const bare = makeApi({ hostname: 'www.example.com', href: 'https://www.example.com/v/1' }, fakeDocument({ title: 'example.com' }));
  assert.equal(bare.downloadBaseName({}, null, {}), 'video');
});

test('multi-part downloads keep only the single video title with a P prefix', () => {
  const collection = '劝退！！普通人千万别碰WorkBuddy，骂醒一个是一个！！！一位八年普通上班族的酒后真言，揭开了行业的遮羞布！劝新手别盲目冲！！！【AI办公/开发/设计】';
  const descriptor = {
    title: collection,
    collectionTitle: collection,
    partIndex: 2,
    parts: [
      { index: 1, title: '劝退！！普通人千万别碰WorkBuddy，骂醒一个是一个！！！' },
      { index: 2, title: '【AI智能体-前言】01-AI真的开始介入打工人的工作了' },
      { index: 3, title: '【AI智能体-安装】02-用手机操作电脑办公的时代来了' }
    ]
  };
  const p2 = api.downloadBaseName({}, descriptor, { kind: 'video', ext: 'mp4' });
  assert.equal(p2, 'P2 【AI智能体-前言】01-AI真的开始介入打工人的工作了');
  const p1 = api.downloadBaseName({}, Object.assign({}, descriptor, { partIndex: 1 }), { kind: 'video', ext: 'mp4' });
  assert.equal(p1, 'P1 劝退！！普通人千万别碰WorkBuddy，骂醒一个是一个！！！');
  // The collection name must never leak back into the file name.
  assert.ok(!p1.includes('酒后真言'));
  assert.ok(!p2.includes('酒后真言'));
});

test('a very long part title stays clamped and never carries the collection name', () => {
  const longPart = '【超长分P】' + '长'.repeat(200);
  const descriptor = {
    title: '合集名'.repeat(30),
    partIndex: 1,
    parts: [{ index: 1, title: longPart }, { index: 2, title: '第二集' }]
  };
  const name = api.downloadBaseName({}, descriptor, {});
  assert.ok(name.startsWith('P1 '));
  assert.ok(name.length <= 110);
  assert.ok(!name.includes('合集名'));
});
