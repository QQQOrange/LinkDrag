'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const library = fs.readFileSync(path.join(ROOT, 'extension', 'summary-library.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');

test('page, video and media summaries can export a mobile long image', () => {
  assert.match(source, /function exportSummaryLongImage\(item, kind\)/);
  assert.match(source, /function summaryLongImageBlocks\(markdown\)/);
  assert.match(source, /canvas\.toBlob/);
  assert.match(source, /'image\/png'/);
  assert.match(source, /exportSummaryLongImage\(item, 'text'\)/);
  assert.match(source, /exportSummaryLongImage\(item, 'video'\)/);
  assert.match(source, /exportSummaryLongImage\(item, 'media'\)/);
  assert.match(source, /导出长图/);
  assert.match(library, /exportSummaryLongImageRecord/);
});

test('summary long images are saved to disk and copied to the clipboard', () => {
  // Page-side Clipboard API first, then the extension context, then download.
  assert.match(source, /async function copyImageToClipboard\(blob\)/);
  assert.match(source, /await navigator\.clipboard\.write\(\[new window\.ClipboardItem\(\{ 'image\/png': blob \}\)\]\)/);
  assert.match(source, /type: 'ldp:copyImage'/);
  // Summary long image: the file is saved AND copied.  A successful clipboard
  // write used to return early, so the exported image never reached the
  // download folder at all.
  assert.match(source, /const copyTask = copyImageToClipboard\(blob\)\.catch\(\(\) => false\);/);
  assert.match(source, /const saveTask = saveImageViaBackground\(blob, filename\)\.catch\(\(\) => false\);/);
  assert.match(source, /Promise\.all\(\[copyTask, saveTask\]\)/);
  assert.ok(source.includes("'长图已保存，并已复制到剪贴板'"));
  assert.ok(source.includes("'已复制到剪贴板，但保存失败'"));
  // Full-page screenshot keeps its clipboard-first flow.
  assert.match(source, /const copied = await copyImageToClipboard\(blob\);/);
  assert.match(source, /长截图已复制到剪贴板/);
  assert.match(source, /无法写入剪贴板，已改为下载/);
  // Extension side.
  assert.match(background, /type === 'ldp:copyImage'/);
  assert.match(offscreen, /async function copyImageToClipboard\(dataUrl\)/);
  assert.match(offscreen, /document\.execCommand\('copy'\)/);
});

test('markdown layout keeps list, quote, table and code geometry intact', () => {
  // List markers live in their own gutter so wrapped lines align with the text.
  assert.ok(source.includes('const gutter = block.ordinal ? 60 : 42;'));
  assert.ok(source.includes('x: indent + gutter,'));
  assert.ok(source.includes('function listDepth(prefix)'));
  assert.ok(source.includes('depth: listDepth(bullet[1])'));
  // Heading / quote bars follow the measured paragraph height.
  assert.ok(source.includes('h: Math.max(26, body.lines * (size + 20) - 18)'));
  assert.ok(source.includes('h: Math.max(24, body.lines * 42 - 14)'));
  // Code blocks advance one line at a time instead of stacking on one baseline.
  assert.ok(source.includes('let lineY = y + 14;'));
  assert.ok(source.includes('lineY += lineHeight;'));
  // Table header separators never render as data rows.
  assert.ok(source.includes('const isSeparator = cells.length > 0'));
  // Inline emphasis stripping keeps identifiers and maths intact.
  assert.ok(source.includes("(\\*\\*|__)"));
});

test('markdown tables render as a real grid', () => {
  assert.ok(source.includes("type: 'table', header, rows, aligns: table.aligns"));
  assert.ok(source.includes('const isSeparator = cells.length > 0'));
  assert.ok(source.includes("if (table) table.aligns = cells.map(cell => {"));
  assert.ok(source.includes('const colCount = Math.max(1, ...grid.map(row => row.length));'));
  assert.ok(source.includes('rowHeights.push(maxLines * cellLine + CELL_PAD);'));
  assert.ok(source.includes("ops.push({ kind: 'line', x1: gridX, y: tableTop, y2: tableTop + tableH, color: '#e3e9f6' });"));
  assert.ok(source.includes("stroke: '#e0e7f5'"));
});
