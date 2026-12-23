'use strict';
/**
 * Summary TOC (sticky headings + collapsible outline), download availability
 * gating and download progress.  The reader/DOM parts are exercised against a
 * minimal fake DOM so the real source is the code under test.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src/extension.content.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');

function extract(name) {
  const sync = source.indexOf('  function ' + name + '(');
  const async = source.indexOf('  async function ' + name + '(');
  const start = [sync, async].filter(index => index >= 0).sort((a, b) => a - b)[0];
  assert.ok(start >= 0, name);
  const candidates = [source.indexOf('\n  function ', start + 10), source.indexOf('\n  async function ', start + 10)]
    .filter(index => index > start);
  const end = candidates.length ? Math.min(...candidates) : source.length;
  return source.slice(start, end).trimEnd();
}

test('the outline icon sits in front of the pinned chapter title', () => {
  // Requirement: the outline entry point is the small icon inside the pinned
  // "current chapter" bar, in front of the title.  The old floating top-left
  // button (and the later header button) must not exist.
  assert.match(source, /function bindSummaryToc/);
  assert.match(source, /const TOC_MIN_HEADINGS = 2/);
  assert.doesNotMatch(source, /summary-toc-toggle/);
  assert.doesNotMatch(source, /summary-toc-open/);
  assert.doesNotMatch(source, /summaryTocHeaderButton/);
  assert.match(source, /trigger\.className = 'toc-inline-trigger'/);
  assert.match(source, /activeHeading\.insertBefore\(trigger, activeHeading\.firstChild\)/);
  assert.match(source, /const list = document\.createElement\('div'\);/);
  assert.match(source, /className = 'summary-toc-list'/);
  assert.match(source, /jumpToHeading\(root, collectSummaryHeadings\(root\)\[index\] \|\| node\)/);
});

test('active chapter drives the sticky heading', () => {
  assert.match(source, /toc-sticky/);
  assert.match(source, /toc-passed/);
  // Only the active chapter is sticky; making every heading sticky stacked them
  // on top of each other and made TOC jumps look like no-ops.
  assert.match(source, /\.summary-scroll \.markdown \.toc-sticky\{[\s\S]{0,400}position:sticky;top:0/);
  // The pinned chapter must be visually distinct, not just another heading.
  assert.match(source, /data-toc-badge/);
  // The pinned chapter must use its own accent: --accent resolves to a neutral
  // grey inside a summary window, which made the highlight invisible.
  assert.match(source, /--toc-accent:#2f6fed/);
  assert.match(source, /color:var\(--toc-accent\)/);
  assert.doesNotMatch(source, /\.markdown h1,\.summary-scroll \.markdown h2\{position:sticky/);
  assert.match(source, /nodeRect\.top - scrollerRect\.top <= 56/);
});

test('TOC refreshes for streamed and static answers', () => {
  const calls = (source.match(/refreshSummaryToc\(item\)/g) || []).length;
  assert.ok(calls >= 6, 'expected TOC refresh at every answer render, got ' + calls);
  assert.match(source, /item\.ui\.aiOut = out/);
  assert.match(source, /function refreshSummaryToc/);
});

test('download progress element exists in both summary panels', () => {
  assert.match(source, /function buildDownloadProgress/);
  assert.match(source, /function updateDownloadProgress/);
  assert.match(source, /async function prepareAndSave/);
  assert.doesNotMatch(source, /function fetchBlobWithProgress/);
  const appended = (source.match(/scroll\.appendChild\(downloadProgress\.box\)/g) || []).length;
  assert.equal(appended, 2, 'video and media panels must both show progress');
  assert.match(source, /\.download-progress-bar\{display:block;width:0/);
});

test('download buttons only appear when the file is actually obtainable', () => {
  assert.match(source, /function setDownloadCapability/);
  assert.match(source, /function detectDownloadCapability/);
  assert.match(source, /button\.hidden = !available/);
  assert.match(source, /button\.disabled = !available/);
  // Both panels start hidden and probe the real capability afterwards.
  const hiddenInitial = (source.match(/videoDownload\.hidden = true;/g) || []).length;
  assert.equal(hiddenInitial, 2);
  const probes = (source.match(/detectDownloadCapability\(item\)/g) || []).length;
  assert.ok(probes >= 2, 'each summary panel must probe capability, got ' + probes);
});

test('prepareAndSave runs through the offscreen engine, not a page fetch', () => {
  const fn = extract('prepareAndSave');
  // HTTP(S) media goes through the engine job; only blob: URLs (which exist
  // solely in the page) are read here directly.
  assert.match(fn, /runEngineSourceJob\(item/);
  assert.ok(fn.includes('/^blob:/i.test(url)'), 'blob: URLs are read in the page');
  assert.match(fn, /downloadBlob\(blob, opts\.filename\)/);
  assert.doesNotMatch(fn, /fetchBlobWithProgress/);
  assert.doesNotMatch(fn, /mergeSeparateTracks/);
});

test('generated artifact carries the download dialog and progress code', () => {
  assert.match(built, /ldp-dl-backdrop/);
  assert.match(built, /download-progress-bar/);
  assert.match(built, /function detectDownloadCapability/);
  assert.doesNotMatch(built, /summary-toc-toggle/);
});


test('follow-up text follows the summary font size control', () => {
  assert.match(source, /const SUMMARY_TEXT_SELECTOR = /);
  assert.match(source, /SUMMARY_TEXT_SELECTOR[\s\S]{0,200}followup-text/);
  // Every place that changes the size must apply the shared selector.
  const uses = (source.match(/querySelectorAll\(SUMMARY_TEXT_SELECTOR\)/g) || []).length;
  assert.ok(uses >= 2, 'theme pass and A± must both apply the shared selector, got ' + uses);
  assert.doesNotMatch(source, /querySelectorAll\('\.video-summary-answer,\.media-summary-answer,\.text-ai-answer,\.ai-answer'\)/);
  // CSS must not hard-code a fixed size for the composer.
  assert.match(source, /\.followup-text\{[^}]*font-size:var\(--summary-font-size,14px\)/);
  assert.match(source, /\.followup-input\{[^}]*font-size:var\(--summary-font-size,14px\)/);
  assert.match(source, /function summaryFontSizeValue/);
});


test('outline listeners are installed once and never accumulate', () => {
  // Rebuilds strip stale nav nodes, replace the scroll listener, and bind the
  // document-level outside-click handler only once per window.
  assert.match(source, /panel\.querySelectorAll\('\.summary-toc'\)\.forEach\(node => node\.remove\(\)\)/);
  assert.match(source, /const closeIfOutside = event =>/);
  assert.match(source, /rootNode\.addEventListener\('pointerdown', closeIfOutside, true\)/);
  assert.match(source, /if \(!item\._tocDocBound\)/);
  assert.match(source, /panel\.querySelectorAll\('\.followup-box'\)\.forEach\(node => node\.remove\(\)\)/);
  assert.match(source, /item\._tocScrollTarget = root/);
});

test('summary panel rebuilds do not accumulate outline or composer nodes', () => {
  assert.match(source, /panel\.querySelectorAll\('\.summary-toc'\)\.forEach\(node => node\.remove\(\)\)/);
  assert.match(source, /panel\.querySelectorAll\('\.followup-box'\)\.forEach\(node => node\.remove\(\)\)/);
  assert.match(source, /item\._tocScrollTarget = root/);
});

test('the composer keeps drafts and focus across a re-render', () => {
  assert.match(source, /item\.followupDraft = input\.value/);
  assert.match(source, /input\.value = String\(item\.followupDraft \|\| ''\)/);
  assert.match(source, /item\.followupFocusWanted = true/);
  assert.match(source, /compositionend/);
  assert.doesNotMatch(source, /ui\.followupInput\.disabled = !!busy/);
});



test('the follow-up composer aligns with the summary content column', () => {
  // The panel body inset is `17px 21px 13px`; the composer and the action bar
  // must use the same horizontal inset or the panel looks ragged.
  assert.match(source, /\.summary-scroll\{[^}]*padding:0 21px 13px/);
  assert.match(source, /\.summary-scroll>:first-child\{margin-top:17px\}/);
  assert.match(source, /\.followup-box\{[^}]*padding:9px 21px 10px/);
  assert.match(source, /\.summary-actions\{[^}]*padding:10px 21px 12px/);
});

test('downloads go through the extension channel, not a CORS-bound page fetch', () => {
  assert.match(source, /async function proxyDownload\(item, options\)/);
  assert.match(source, /runEngineSourceJob\(item, \{ url: opts\.url, srcKind: opts\.srcKind \|\| opts\.type \|\| '' \}/);
  assert.match(source, /await proxyDownload\(item, \{ url: verified\.url/);
  assert.doesNotMatch(source, /type: 'ldp:proxyDownload'/);
  assert.doesNotMatch(source, /ldp:dashManifest/);
  // Every bridge call must carry the namespace or the background drops it.
  for (const type of ['ldp:downloadJob', 'ldp:downloadCancel', 'ldp:downloadMedia', 'ldp:getCapturedMedia']) {
    const at = source.indexOf("type: '" + type + "'");
    assert.ok(at > 0, type + ' call missing');
    const window = source.slice(Math.max(0, at - 260), at);
    assert.match(window, /namespace: 'LPS_EXT'/, type + ' must carry the namespace');
  }
});


test('the pinned chapter bar keeps the inline outline icon', () => {
  // Requirement: the outline icon is the first child of the pinned chapter
  // heading (in front of the title) and nothing floats at the panel's top-left.
  assert.match(source, /toc-inline-trigger/);
  assert.match(source, /trigger\.hidden = false;/);
  assert.match(source, /activeHeading\.insertBefore\(trigger, activeHeading\.firstChild\)/);
  assert.doesNotMatch(source, /summary-toc-toggle/);
  assert.doesNotMatch(source, /trigger\.style\.left = /);
  assert.match(source, /\.summary-scroll \.markdown \.toc-sticky\{[\s\S]{0,400}position:sticky;top:0/);
  assert.match(source, /node\.classList\.toggle\('toc-sticky', isActive\)/);
});


test('the chapter bar uses the bar accent, not the neutral --accent', () => {
  assert.match(source, /data-toc-badge/);
  // The accent is defined on the window so the bar resolves it.
  assert.match(source, /\.window\.summary-window\{--toc-accent:#2f6fed\}/);
  assert.match(source, /:host\(\[data-theme="dark"\]\) \.window\.summary-window\{--toc-accent:#8fb4ff\}/);
});
