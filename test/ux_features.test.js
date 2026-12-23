'use strict';
/**
 * v2 workflow features: readable-page extraction, selection summaries,
 * bidirectional page/summary navigation, download task center, diagnostics,
 * keyboard shortcuts and the command palette.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const toolsSource = fs.readFileSync(path.join(ROOT, 'extension', 'tools-panel.js'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

test('page summaries use density-based article extraction', () => {
  assert.match(source, /function extractReadablePageText\(\)/);
  assert.match(source, /const root = readerExtract\(document\.body\)/);
  assert.match(source, /readerPurify\(clone, true\)/);
  assert.match(source, /const currentText = extractReadablePageText\(\);/);
  assert.match(built, /extractReadablePageText/);
});

test('selection summaries only send the selected text', () => {
  assert.match(source, /function summarizeSelection\(\)/);
  assert.match(source, /window\.getSelection\(\)\.toString\(\)/);
  assert.match(source, /selectionText: text/);
  assert.match(source, /if \(item && item\.selectionText\)/);
  assert.match(source, /仅总结选中内容/);
  assert.match(source, /type === 'ldp:summary-selection'/);
});

test('article headings can scroll the matching summary section', () => {
  assert.match(source, /function focusSummaryOnArticleHeading\(articleHeading\)/);
  assert.match(source, /function installArticleHeadingLink\(\)/);
  assert.match(source, /installArticleHeadingLink\(\);/);
  assert.match(source, /articleHeadingLinkBound/);
  assert.match(source, /jumpToHeading\(root, best\)/);
});

test('download task center tracks jobs and offers actions', () => {
  assert.match(source, /const downloadCenterRecords = \[\]/);
  assert.match(source, /function openDownloadCenter\(\)/);
  assert.match(source, /function renderDownloadCenter\(item\)/);
  assert.match(source, /function revealDownloadFile\(name, folder, extra\)/);
  assert.match(source, /downloadNameTemplate/);
  assert.match(source, /当下载开始后|下载开始后点顶部胶囊/);
  assert.match(background, /ldp:downloadReveal/);
  assert.match(background, /chrome\.downloads\.showDefaultFolder/);
  assert.match(background, /chrome\.downloads\.show\(found\.id\)/);
});

test('site diagnostics exposes hook, timing, tracks and errors', () => {
  assert.match(source, /const siteDiagnosticStats =/);
  assert.match(source, /function openSiteDiagnostics\(\)/);
  assert.match(toolsSource, /站点解析诊断/);
  assert.match(toolsSource, /复制诊断信息/);
  assert.match(source, /\[\['diagnostics', '站点解析诊断'\]/);
});

test('summary templates, language and long-document map-reduce', () => {
  assert.match(source, /const SUMMARY_TEMPLATE_PROMPTS =/);
  assert.match(source, /function summaryStylePrompt\(\)/);
  assert.match(source, /summaryTemplate/);
  assert.match(source, /summaryLanguage/);
  assert.match(source, /function splitLongText\(text, maxChars\)/);
  assert.match(source, /async function summarizeLongDocument\(item, text, out, meta, status\)/);
  assert.match(source, /长文分节总结/);
  assert.match(source, /function aiMessageRequest\(request\)/);
  assert.match(source, /lmstudio/);
});

test('article citations link summary blocks back to the page', () => {
  assert.match(source, /function articleSourceBlocks\(\)/);
  assert.match(source, /function decorateArticleCitations\(item, out\)/);
  assert.match(source, /className = 'md-cite'/);
  assert.match(source, /scrollIntoView\(\{ behavior: 'smooth', block: 'center' \}\)/);
  assert.match(source, /decorateArticleCitations\(item, out\)/);
});

test('summary history, library and Markdown export', () => {
  assert.match(source, /const SUMMARY_HISTORY_KEY = STORE \+ '_SUMMARY_HISTORY'/);
  assert.match(source, /function saveSummaryHistory\(item\)/);
  assert.match(source, /function openSummaryLibrary\(\)/);
  assert.match(source, /function summaryMarkdownDocument\(record\)/);
  assert.match(source, /function exportSummaryRecord\(record\)/);
  assert.match(source, /saveSummaryHistory\(item\)/);
  assert.match(source, /ldp:open-summary-library/);
});

test('quality memory, fallback and cloud sync', () => {
  assert.match(source, /downloadQualityMemory/);
  assert.match(source, /settings\.downloadQualityMemory\[location\.hostname\]/);
  assert.match(source, /settings\.autoFallback/);
  assert.match(source, /首选线路失败/);
  assert.match(source, /function cloudSyncSettings\(\)/);
  assert.match(source, /case 'syncUpload'/);
  assert.match(source, /case 'syncDownload'/);
});

test('shortcuts and the command palette expose the new actions', () => {
  assert.match(source, /alt\+shift\+k=palette/);
  assert.match(source, /alt\+shift\+a=summary/);
  assert.match(source, /alt\+shift\+x=selection/);
  assert.match(source, /alt\+shift\+d=download/);
  assert.match(source, /function openCommandPalette\(\)/);
  assert.match(toolsSource, /总结选中内容/);
  assert.match(toolsSource, /ldp-cmd-box/);
  assert.match(source, /action === 'palette'/);
  assert.match(source, /action === 'diagnostics'/);
});
