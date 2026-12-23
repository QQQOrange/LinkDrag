'use strict';
/**
 * v5.3.9: a long summary must not stop mid-sentence.  The old 1400-token
 * ceiling made the model finish with finish_reason="length"; the stream now
 * asks for a bigger budget and automatically continues when it still runs out.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const content = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

function slice(from, to, length) {
  const start = background.indexOf(from);
  assert.ok(start >= 0, from + ' must exist');
  return background.slice(start, start + length);
}

test('the streaming summary asks for a real output budget', () => {
  const block = slice('async function streamAI(', 'async function aiChat(', 12000);
  assert.match(block, /const maxTokens = Math\.max\(512, Math\.min\(8192, Number\(request\.maxTokens\) \|\| 4096\)\);/);
  assert.match(block, /max_tokens: maxTokens,/);
  assert.doesNotMatch(block, /max_tokens: 1400/);
});

test('a truncated stream continues instead of stopping', () => {
  const block = slice('async function streamAI(', 'async function aiChat(', 14000);
  assert.match(block, /const MAX_CONTINUATIONS = 2;/);
  assert.match(block, /if \(choice && choice\.finish_reason\) finishReason = String\(choice\.finish_reason\);/);
  assert.match(block, /if \(finishReason === 'length' && turn < MAX_CONTINUATIONS\) \{/);
  assert.match(block, /请接着上面中断的地方继续写完/);
  assert.match(block, /type: 'notice', text: '输出达到长度上限，正在自动续写…'/);
  // The provider may restart a sentence: the repeated head is trimmed.
  assert.match(block, /if \(full\.slice\(-size\) === text\.slice\(0, size\)\) \{ sendDelta\(text\.slice\(size\)\); return; \}/);
});

test('the non-stream chat and media paths use the same budget', () => {
  assert.equal((background.match(/Number\(request\.maxTokens\) \|\| 4096/g) || []).length, 3);
  assert.doesNotMatch(background, /max_tokens: 1400/);
  assert.doesNotMatch(background, /max_tokens: 2200/);
});

test('the panel shows the automatic continuation', () => {
  assert.ok(content.includes("if (msg.type === 'notice') { if (status) status.textContent = String(msg.text || ''); return; }"));
});
