'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

test('the composer never swallows clicks aimed at its own controls', () => {
  // Capture-phase stopPropagation on an ancestor fires before the target, so a
  // blanket guard made the 追问 button and Enter-to-send dead.
  assert.ok(source.includes('const fromComposerControl = event => {'));
  assert.ok(source.includes('return path.some(node => node === input || node === send);'));
  assert.ok(source.includes('if (fromComposerControl(event)) return;'));
  assert.ok(source.includes("wrap.addEventListener(type, event => { event.stopPropagation(); }, false);"));
});

test('the send button and Enter both submit the question', () => {
  assert.ok(source.includes("send.addEventListener('click', submit);"));
  assert.ok(source.includes("if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {"));
  assert.ok(source.includes('askFollowup(item, value);'));
});
