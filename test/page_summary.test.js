'use strict';
/**
 * "网页总结" and "音视频总结" are separate entry points: a page that happens
 * to embed a video must still summarize its text when the user asks for the
 * web-page summary.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');

test('the page-summary message opens the text summary, not media', () => {
  assert.match(source, /type === 'ldp:summary-page' \? openPageSummary\(\) : openPageOrMediaSummary\(\)/);
  assert.match(source, /function openPageSummary\(\) \{/);
  assert.match(source, /return openQuickTextAISummary\(location\.href, document\.title \|\| '网页总结'\);/);
  assert.match(source, /function openPageOrMediaSummary\(\) \{/);
});

test('the text summary panel is still the web-page header and keeps TOC wiring', () => {
  assert.match(source, /panelFrame\(item, '网页 AI 总结', 'close'\)/);
  assert.match(source, /ensureTextSummaryHeadings\(item, out\)/);
  assert.match(source, /refreshSummaryToc\(item\)/);
  assert.match(built, /openPageSummary/);
  assert.match(built, /网页 AI 总结/);
});

test('a new AI summary replaces the previous summary window', () => {
  assert.match(source, /function closeOtherSummaryWindows\(nextItem\)/);
  assert.match(source, /existing\.summaryCloseRequested = true/);
  assert.match(source, /existing\.panelMode === 'text-ai'/);
  assert.match(source, /existing\.panelMode === 'video'/);
  assert.match(source, /existing\.panelMode === 'media'/);
  assert.ok((source.match(/closeOtherSummaryWindows\(item\)/g) || []).length >= 5);
});
