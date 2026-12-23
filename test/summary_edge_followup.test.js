'use strict';
/**
 * v5.3.8: the edge tab follows the dock side, follow-up turns travel into the
 * exported long image, and the video overlay hides immediately.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

test('the edge tab points at the side the summary window is docked to', () => {
  assert.ok(source.includes("arrow.textContent = side === 'right' ? '展开 ›' : '‹ 展开';"));
  assert.ok(source.includes("item.ui.summaryCollapseBtn.textContent = side === 'right' ? '›' : '‹';"));
  assert.ok(source.includes('item.refreshSummaryTab = placeTab;'));
  // Re-placed after a dock change and after a free drag.
  assert.ok(source.includes('if (typeof item.refreshSummaryTab === \'function\') {'));
  assert.ok(source.includes('tab.style.setProperty(\'border-radius\', side === \'right\' ? \'12px 0 0 12px\' : \'0 12px 12px 0\', \'important\');'));
  assert.ok(source.includes("tab.style.setProperty('right', side === 'right' ? '0' : 'auto', 'important');"));
});

test('the exported long image keeps the follow-up conversation', () => {
  assert.ok(source.includes("const turns = (item && Array.isArray(item.followupHistory) ? item.followupHistory : [])"));
  assert.ok(source.includes("'## 追问记录\\n\\n'"));
  assert.ok(source.includes("turn.role === 'user' ? '**问：** ' : '**答：** '"));
  assert.ok(source.includes("const answer = followup ? (base ? base + '\\n\\n' + followup : followup) : base;"));
});

test('the video overlay disappears as soon as the pointer leaves', () => {
  const index = source.indexOf('if (videoAIInRect(buttonRect, event.clientX, event.clientY) || videoAIInCorner(videoRect, event.clientX, event.clientY))');
  assert.ok(index > 0, 'the leave branch must exist');
  const block = source.slice(index, index + 2000);
  assert.ok(block.includes('}, 120);'), 'leave-to-hide must wait only one frame');
  assert.ok(!block.includes('}, 1000);'), 'the old one-second lingering is gone');
  assert.ok(source.includes('videoAIHideTimer = setTimeout(hideVideoAI, 140);'));
  assert.ok(!source.includes('setTimeout(hideVideoAI, 800);'));
});

test('the collapse animation follows the side the window is on', () => {
  assert.ok(source.includes('const live = win.getBoundingClientRect();'));
  assert.ok(source.includes('const dx = (liveLeft + liveWidth / 2) < v.w / 2'));
  assert.ok(source.includes('? -(liveLeft + liveWidth + 24)'));
  assert.ok(source.includes(': (v.w - liveLeft + 24);'));
  // Expansion starts from the same live box.
  assert.ok(source.includes('const side = tabSide();'));
});
