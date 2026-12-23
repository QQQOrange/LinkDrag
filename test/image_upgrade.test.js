'use strict';
/** Thumbnail CDN links must resolve to the original picture. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

function load() {
  const start = source.indexOf('function upgradeImageUrl(raw) {');
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const body = source.slice(start, i + 1);
        const ctx = vm.createContext({ window: { URL }, location: { href: 'https://www.douyin.com/video/1' } });
        vm.runInContext(body + '\nthis.upgrade = upgradeImageUrl;', ctx);
        return ctx.upgrade;
      }
    }
  }
  throw new Error('upgradeImageUrl not found');
}

test('thumbnails are rewritten to the original picture', () => {
  const upgrade = load();
  assert.equal(upgrade('https://example.com/pics/cat_300x300.jpg'), 'https://example.com/pics/cat.jpg');
  assert.equal(upgrade('https://example.com/pics/cat.jpg?w=200&h=200&q=60'), 'https://example.com/pics/cat.jpg');
  assert.equal(upgrade('https://github.com/u/r/blob/main/img/a.png'), 'https://raw.githubusercontent.com/u/r/main/img/a.png');
  const douyin = upgrade('https://p11-sign.douyinpic.com/tos-cn-i-p14lwwcsbr/e0f6438a8251467aa1c8c8d13d87392e~tplv-p14lwwcsbr-medium-webp:248:332:q75.webp?lk3s=7b078dd2&x-expires=1794726000&x-signature=DZEqh6YTd6glFUN0EREpe0amG5s%3D&from=2064092626&se=false&sc=thumb&biz_tag=aweme_comment');
  assert.ok(douyin.startsWith('https://p11-sign.douyinpic.com/tos-cn-i-p14lwwcsbr/e0f6438a8251467aa1c8c8d13d87392e?'));
  assert.ok(douyin.includes('x-signature='));
  assert.ok(!douyin.includes('~tplv'));
  assert.ok(!/[?&]sc=thumb/.test(douyin));
});

test('the moved-to-page upgrade no longer probes candidates', () => {
  // v5.3.38: the drag-triggered prober is gone; the viewer upgrades itself
  // from the page metadata instead (right-click entry).
  assert.ok(!source.includes('verifyOriginalCandidate'));
  assert.ok(!source.includes('probeImageWidth'));
  assert.ok(source.includes('function upgradeImageViewerFromPage(item, pageUrl)'));
  assert.ok(source.includes('function mergeImageViewerCandidates(item, extra, pageUrl)'));
});
