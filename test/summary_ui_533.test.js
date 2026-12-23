'use strict';
/**
 * v5.3.3 summary-window regressions:
 *   - the long image is both saved and copied (copying no longer short-circuits),
 *   - the long image carries no [mm:ss] markers (they are click targets, and a
 *     PNG cannot be clicked),
 *   - the outline is published while the answer is still streaming.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { functionSlice } = require('./source_slice.js');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

const stripTimestamps = vm.runInNewContext(
  '(' + functionSlice(source, 'stripSummaryImageTimestamps').trim() + ')'
);

test('exported long images drop timestamp markers but keep the text', () => {
  assert.equal(stripTimestamps('[00:12] 开场'), '开场');
  assert.equal(stripTimestamps('【1:02:33】深水区'), '深水区');
  assert.equal(stripTimestamps('00:45 引言'), '引言');
  assert.equal(stripTimestamps('[00:10-00:50] 片段'), '片段');
  assert.equal(stripTimestamps('（03:00）补充说明'), '补充说明');
  assert.equal(stripTimestamps('章节 2：方法 [2:10]'), '章节 2：方法');
  assert.equal(stripTimestamps('先说结论 [00:12] 然后展开'), '先说结论 然后展开');
  // The marker used to leave a hole in front of Chinese punctuation.
  assert.equal(stripTimestamps('这段讲了完整流程。[00:12] 先交代背景。'), '这段讲了完整流程。先交代背景。');
  assert.doesNotMatch(stripTimestamps('[00:00] 一\n[00:30] 二'), /[\[【]\s*\d+:\d+/);
});

test('long-image blocks never reach the canvas with a marker or a hole', () => {
  const stripInline = vm.runInNewContext(
    '(' + functionSlice(source, 'stripSummaryMarkdownInline')
      .replace(/stripSummaryImageTimestamps/g, '__ts') + ')',
    { __ts: stripTimestamps }
  );
  const blocksFor = vm.runInNewContext(
    '(' + functionSlice(source, 'summaryLongImageBlocks').trim() + ')',
    { stripSummaryMarkdownInline: stripInline, listDepth: () => 0 }
  );
  const answer = [
    '## 第一章 概览', '',
    '这段视频讲完了完整流程。[00:12] 先交代背景。', '',
    '## 第二章 关键事实', '',
    '- 事实一：按钮直接注入。[01:02]', '',
    '## 第三章 结论', '',
    '结论收拢成建议。补充说明一段。最后一段：[02:30] 收尾。', ''
  ].join('\n');
  const texts = blocksFor(answer).map(block => block.text).join('\n');
  assert.doesNotMatch(texts, /[\[【]\s*\d+:\d{2}/);
  assert.match(texts, /完整流程。先交代背景。/);
  assert.match(texts, /最后一段：收尾。/);
  assert.doesNotMatch(texts, /[。：][ \t]+[^\n]/);
});

test('the exported image carries no wall-clock stamp', () => {
  assert.match(source, /pushText\('共 ' \+ payload\.answer\.length \+ ' 字'/);
  assert.doesNotMatch(source, /pushText\(payload\.date/);
  assert.doesNotMatch(source, /date: new Date\(\)\.toISOString\(\)\.slice\(0, 19\)/);
});

test('timestamp stripping leaves ordinary prose alone', () => {
  assert.equal(stripTimestamps('1.5 倍速播放'), '1.5 倍速播放');
  assert.equal(stripTimestamps('标题：你好'), '标题：你好');
  assert.equal(stripTimestamps('共 12 条结论'), '共 12 条结论');
  assert.equal(stripTimestamps(''), '');
});

test('long-image text goes through the stripping pass', () => {
  assert.match(source, /const text = stripSummaryMarkdownInline\(paragraph\.join\(' '\)\);/);
  assert.match(source, /blocks\.push\(\{ type: 'h', level: heading\[1\]\.length, text: stripSummaryMarkdownInline\(heading\[2\]\) \}\);/);
  assert.match(source, /return stripSummaryImageTimestamps\(String\(value \|\| ''\)/);
});

test('the outline is published while the answer is still streaming', () => {
  // The media/audio panel used to build the outline only when the stream ended.
  // The stream now renders incrementally (stable blocks are appended once and
  // only the in-progress tail is rebuilt), and the outline is refreshed on the
  // same tick instead of waiting for the final full render.
  assert.match(source, /resetStreamingMarkdownRenderer\(item, target\);[\s\S]{0,1400}refreshStreamingSummaryToc\(item, target\);/);
  assert.doesNotMatch(source, /target\.innerHTML = renderSummaryMarkdown\(answer\);/);
  assert.match(source, /function createStreamingMarkdownRenderer\(target\)/);
  // Two headings are what the outline needs; below that there is nothing to show.
  assert.match(source, /if \(count < TOC_MIN_HEADINGS\) return;/);
  // A rebuilt panel with the same heading count still needs a fresh outline.
  assert.match(source, /const nav = item\._tocNav && item\._tocNav\.isConnected \? item\._tocNav : null;/);
  assert.match(source, /if \(nav && count === item\._streamTocCount\) return;/);
});

test("the renderer's own auto-scroll never counts as the reader scrolling", () => {
  assert.match(source, /function scrollSummaryPane\(item, scroller, top\)/);
  assert.match(source, /item\._tocAutoScrollAt = Date\.now\(\);/);
  assert.match(source, /if \(Date\.now\(\) - \(item\._tocAutoScrollAt \|\| 0\) < 150\) return;/);
  // No streaming render writes scrollTop directly any more: doing so tripped the
  // "user is scrolling" guard and hid the outline for the whole stream.
  assert.doesNotMatch(source, /scroller\.scrollTop = stick \?/);
});

test('the outline follows re-rendered headings instead of detached nodes', () => {
  assert.match(source, /const live = collectSummaryHeadings\(root\);/);
  assert.match(source, /if \(trigger && !trigger\.isConnected && nav\.isConnected\) nav\.appendChild\(trigger\);/);
  assert.match(source, /item\._tocSync = sync;/);
  assert.match(source, /jumpToHeading\(root, collectSummaryHeadings\(root\)\[index\] \|\| node\)/);
});
