'use strict';
/**
 * One visual language across surfaces: the toolbar popup defines the palette,
 * the in-page UI and the options/side panel pages must match it, and disabled
 * controls must never be grey text on a grey fill.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const popup = read('extension/popup.css');
const content = read('src/extension.content.js') + read('extension/content.css');
const options = read('extension/options.css');
const sidepanel = read('extension/sidepanel.css');
const tokens = read('extension/tokens.css');
const components = read('extension/components.css');

const hostBlock = (css, selector) => {
  const start = css.indexOf(selector);
  if (start < 0) return '';
  const end = css.indexOf('}', start);
  return css.slice(start, end < 0 ? css.length : end);
};
const token = (css, name) => {
  const blocks = [hostBlock(css, ':host{'), hostBlock(css, ':root{')].filter(Boolean);
  for (const block of blocks) {
    const match = block.match(new RegExp('--' + name + '\\s*:\\s*([^;]+);'));
    if (match) return match[1].trim();
  }
  const match = css.match(new RegExp('--' + name + '\\s*:\\s*([^;]+);'));
  return match ? match[1].trim() : '';
};

test('light palette matches the toolbar popup everywhere', () => {
  assert.equal(token(content, 'accent'), '#4c6fe8');
  assert.equal(token(content, 'bg'), '#f4f6fb');
  assert.equal(token(content, 'text'), '#172033');
  assert.equal(token(content, 'muted'), '#69758c');
  // Extension pages share one token sheet instead of repeating the palette.
  assert.equal(token(tokens, 'accent'), '#4c6fe8');
  assert.equal(token(tokens, 'muted'), '#69758c');
  for (const file of ['popup.html', 'options.html', 'sidepanel.html']) {
    const html = read('extension/' + file);
    assert.match(html, /<link rel="stylesheet" href="tokens\.css">/, file + ' loads tokens.css');
    assert.match(html, /<link rel="stylesheet" href="components\.css">/, file + ' loads components.css');
  }
  for (const css of [popup, options, sidepanel]) {
    assert.doesNotMatch(css, /--muted:\s*#a0aac0/, 'dark secondary text must not fall back to the low-contrast grey');
  }
  // Dark secondary text stays readable on the navy surfaces (>= #b6c0d6).
  const dark = tokens.slice(tokens.indexOf('prefers-color-scheme: dark'));
  assert.match(dark, /--muted:\s*#b6c0d6/);
});

test('dark palette is the popup navy palette, not neutral grey', () => {
  const dark = content.slice(content.indexOf(':host([data-theme="dark"])'));
  assert.match(dark, /--bg:#10131b/);
  assert.match(dark, /--text:#edf1fa/);
  assert.match(dark, /--accent:#8ea7ff/);
});

test('disabled buttons keep readable text instead of fading everything', () => {
  for (const selector of ['button:disabled', '.text-button:disabled', '.ldp-dl-btn:disabled',
    '.ldp-dl-primary:disabled', '.followup-send:disabled']) {
    assert.ok(content.includes(selector), 'missing disabled rule: ' + selector);
  }
  assert.match(content, /color:color-mix\(in srgb,var\(--text\) 62%,var\(--muted\)\)!important/);
  assert.match(content, /background:color-mix\(in srgb,var\(--muted\) 10%,var\(--surface\)\)!important/);
  // The old rules faded the whole control to ~50%, which made the label vanish.
  assert.doesNotMatch(content, /\.summary-actions \.text-button:disabled\{opacity:\.48/);
  assert.doesNotMatch(content, /\.ldp-dl-btn:disabled\{opacity:\.55/);
  // Extension pages share the same disabled rule through components.css.
  assert.match(components, /button:disabled/);
  assert.match(components, /color:color-mix\(in srgb,var\(--text\) 62%,var\(--muted\)\)!important/);
  assert.match(components, /background:color-mix\(in srgb,var\(--muted\) 10%,var\(--surface\)\)!important/);
});

test('primary actions use the popup gradient, secondary actions stay neutral', () => {
  assert.match(content, /\.text-button\.primary,\.ldp-dl-primary,\.followup-send,\.settings-close-btn\{/);
  assert.match(content, /linear-gradient\(135deg,var\(--accent\),color-mix\(in srgb,var\(--accent\) 76%,#1f3fa8\)\)/);
});

test('the settings sheet uses the shared header/close-bar design', () => {
  assert.match(content, /\.window\.settings-standalone \.panel-brand\{display:inline-flex!important/);
  assert.match(content, /\.settings-close-btn\{height:34px!important/);
  assert.match(content, /\.settings-nav-item\.active\{background:var\(--accent-soft\)!important/);
});
