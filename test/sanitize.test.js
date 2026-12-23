'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const start = source.indexOf('  function sanitizeSummaryAnswerText(value) {');
const end = source.indexOf('\n  function renderSummaryMarkdown', start);
assert.ok(start > 0 && end > start);
const sanitize = new Function('return (' + source.slice(start, end).trim() + ');')();

test('model placeholder timestamps are sanitized', () => {
  assert.equal(sanitize('时间戳 [Infinity]'), '时间戳 [00:00]');
  assert.equal(sanitize('时间戳 Infinity None'), '时间戳 00:00');
  assert.equal(sanitize('Infinity:NaN'), '00:00');
  assert.equal(sanitize('NaN 秒'), '00:00');
  assert.equal(sanitize('正常文本 03:12，不是 Infinity 概念'), '正常文本 03:12，不是 Infinity 概念');
  assert.equal(sanitize('None of these'), 'None of these');
});
