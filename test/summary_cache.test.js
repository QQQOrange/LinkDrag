'use strict';
/**
 * v5.3.10: a summary survives closing the panel.  Re-opening 总结 shows the
 * previous result; a page reload (or a different video on a feed) misses.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

test('the cache is per page load and keyed by page + video identity', () => {
  assert.ok(source.includes('const summaryCache = new Map();'));
  assert.ok(source.includes('const SUMMARY_CACHE_LIMIT = 24;'));
  assert.ok(source.includes("return kind === 'text' ? 'text|' + page : kind + '|' + page + '|' + videoIdentityFor(video);"));
  // Tracking parameters must not create a second cache entry for the same video.
  assert.ok(source.includes("'vd_source'"));
  // Feeds reuse one URL: the aweme/video source is part of the key.
  assert.ok(source.includes("return 'aweme:' + id;"));
  assert.ok(source.includes("return 'src:' + url.origin + url.pathname;"));
});

test('all three summary runners consult the cache and can force a refresh', () => {
  assert.ok(source.includes("if (!(options && options.force) && applyCachedSummary(item, 'video')) return;"));
  assert.ok(source.includes("if (!(options && options.force) && applyCachedSummary(item, 'text')) return;"));
  assert.ok(source.includes("if (!(options && options.force) && applyCachedSummary(item, 'media')) return;"));
  assert.ok(source.includes("retry.addEventListener('click', () => startVideoSummary(item, { force: true }));"));
  assert.ok(source.includes("retry.addEventListener('click', () => startMediaSummary(item, { force: true }));"));
});

test('every finished answer is remembered', () => {
  assert.equal((source.match(/rememberSummary\(item, '/g) || []).length, 5);
  for (const kind of ['video', 'text', 'media']) {
    assert.ok(source.includes("rememberSummary(item, '" + kind + "'"), kind + ' must be stored');
  }
});

test('a cache hit renders the panel instead of hitting the network', () => {
  assert.ok(source.includes('已使用上次总结 · 刷新页面后重新生成'));
  assert.ok(source.includes('out.innerHTML = renderSummaryMarkdown(hit.answer);'));
  assert.ok(source.includes('if (typeof decorateSummaryTimestamps === \'function\') decorateSummaryTimestamps(item, out);'));
});
