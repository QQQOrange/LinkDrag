'use strict';
/**
 * Download dialog: one merged option list, one selection, an overlay that
 * cannot leak pointer/wheel events to the page, and direct close controls.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const source = read('src/extension.content.js') + read('extension/content.css');
const built = read('extension/content.js');

function block(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, startMarker);
  const end = source.indexOf(endMarker, start);
  return source.slice(start, end < 0 ? source.length : end);
}

test('quality and audio choices are one list with a single selection', () => {
  const fn = block('function fillDownloadDialog(', 'function downloadStandaloneItem(');
  // One grid, one state: video cards and "仅音频" cards share the same list.
  assert.match(fn, /for \(const option of videoOptions\.concat\(audioOptions\)\)/);
  assert.match(fn, /ui\.optionsGrid\.appendChild\(button\)/);
  assert.doesNotMatch(fn, /audioGrid|videoGrid/);
  // Selecting any card clears every other card's pressed state.
  assert.match(fn, /const setPressed = \(\) => \{[\s\S]{0,400}setAttribute\('aria-pressed'/);
  assert.match(fn, /button\.addEventListener\('click', \(\) => \{\s*state\.optionId = option\.id;\s*setPressed\(\);/);
  assert.match(fn, /仅音频 · /);
});

test('duplicate sources and duplicate qualities collapse into one card', () => {
  const fn = block('function fillDownloadDialog(', 'function downloadStandaloneItem(');
  assert.match(fn, /const seenSources = new Set\(\);/);
  assert.match(fn, /if \(seenSources\.has\(sourceKey\)\) continue;/);
  // Same visible quality (label + height) -> one card, best variant wins.
  assert.match(fn, /const qualityKeyOf = option => option\.kind \+ '\|' \+ String\(option\.label \|\| ''\)\.trim\(\)/);
  // Height is deliberately NOT part of the key, but orientation IS: a
  // portrait and a landscape cut at the same resolution stay two cards.
  const keyLine = (fn.match(/const qualityKeyOf = option => [^\n]+/) || [''])[0];
  assert.ok(keyLine && !/height/i.test(keyLine), 'quality key must ignore height: ' + keyLine);
  assert.match(fn, /const orientationOf = option => \{/);
  assert.match(fn, /return height > width \? '竖屏' : width > height \? '横屏' : '';/);
  assert.match(keyLine, /orientationOf\(option\)/);
  assert.match(fn, /' · ' \+ orientation/);
  assert.match(fn, /const byQuality = new Map\(\);/);
  assert.match(fn, /if \(!previous \|\| scoreOf\(option\) > scoreOf\(previous\)\) byQuality\.set\(qualityKey, option\);/);
  // Ids stay unique even if two descriptors still bring the same id.
  assert.match(fn, /if \(seenIds\.has\(id\)\) id = id \+ '#' \+ allOptions\.length;/);
  assert.match(fn, /Object\.assign\(\{\}, option, \{ id \}\)/);
});

test('the dialog has no second audio section or separate audio button', () => {
  const ui = block('function buildDownloadDialogUI(', 'function fillDownloadDialog(');
  assert.doesNotMatch(ui, /audioGrid|audioBtn|audioLabel|videoGrid|videoLabel/);
  assert.match(ui, /const optionsGrid = el\('div', 'ldp-dl-options'\)/);
  assert.match(ui, /const cancelBtn = el\('button', 'ldp-dl-btn ldp-dl-cancel', '取消下载'\)/);
});

test('the overlay cannot leak clicks or wheel events to the page', () => {
  const ui = block('function buildDownloadDialogUI(', 'function fillDownloadDialog(');
  assert.match(ui, /for \(const type of \['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'\]\)/);
  assert.match(ui, /backdrop\.addEventListener\('wheel', wheelGuard, \{ passive: false \}\)/);
  assert.match(ui, /backdrop\.addEventListener\('touchmove', wheelGuard, \{ passive: false \}\)/);
  assert.match(source, /\.ldp-dl-backdrop\{[^}]*pointer-events:auto/);
  assert.match(source, /\.ldp-dl-card\{[^}]*pointer-events:auto/);
  assert.match(source, /\.ldp-dl-body\{[^}]*overscroll-behavior:contain/);
});

test('a selected card is unmistakable and hover cannot look selected', () => {
  assert.match(source, /\.ldp-dl-option\[aria-pressed="true"\]::after\{content:"✓"/);
  assert.match(source, /\.ldp-dl-option:hover\{[^}]*background:var\(--surface\)/);
});

test('the generated artifact carries the merged dialog', () => {
  assert.match(built, /ldp-dl-options/);
  assert.doesNotMatch(built, /ldp-dl-audio-grid/);
});
