'use strict';
/**
 * The video overlay exposes a download button next to the AI summary button and
 * opens the same download dialog as the toolbar entry.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');

test('a download button lives in the video overlay host', () => {
  assert.match(source, /let videoAIDownloadButton = null;/);
  assert.match(source, /download\.className = 'ldp-video-ai ldp-video-dl'/);
  assert.match(source, /download\.title = '下载这个视频'/);
  assert.match(source, /root\.appendChild\(download\)/);
});

test('clicking it opens the in-page download dialog', () => {
  const start = source.indexOf("download.addEventListener('click'");
  const block = source.slice(start, start + 700);
  assert.match(block, /openDownloadDialog\(null, 'video', \{ videoId: videoId \}\)/);
});

test('it is positioned directly beside the AI button', () => {
  assert.match(source, /const AI_W = measured\(videoAIButton/);
  assert.match(source, /const DL_W = measured\(videoAIDownloadButton/);
  assert.match(source, /videoAIDownloadButton\.style\.left = Math\.round\(cursor\)/);
  assert.match(source, /cursor \+= DL_W \+ \(aiOn \? GAP : 0\)/);
});

test('settings expose an independent toggle', () => {
  assert.match(source, /videoDownload: true/);
  assert.match(source, /\['videoDownload', '视频旁下载按钮', 'checkbox'\]/);
  assert.match(source, /settings\.videoDownload === false/);
});

test('the overlay passes the exact video id to the descriptor', () => {
  assert.match(source, /const videoId = String\(opts\.videoId \|\| ''\)\.trim\(\);/);
  assert.match(source, /videoId = currentDouyinAwemeId\(activeVideo\)/);
  assert.match(source, /openDownloadDialog\(null, 'video', \{ videoId: videoId \}\)/);
  const hook = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  assert.match(hook, /request\.videoId \|\| request\.awemeId/);
});

test('starting a download closes the dialog and uses the page-top bar', () => {
  assert.match(source, /ui\.onStarted = jobId => \{/);
  assert.match(source, /const bar = handoffDownloadToTopBar\(item, jobId\);/);
  assert.match(source, /ui\.backdrop\.remove\(\)/);
  assert.match(source, /entry\.ui = bar/);
  assert.match(source, /function ensureDownloadTopBar\(\)/);
});

test('the top bar is pinned, slim, and does not frost the page', () => {
  assert.match(source, /\.ldp-download-pill\{position:fixed!important;top:10px!important;left:50%!important;transform:translateX\(-50%\)!important/);
  assert.match(source, /\.ldp-download-pill\{[^}]*border-radius:999px/);
  // The bar itself must not use backdrop-filter (only the small text chip may).
  const barRule = source.match(/\.ldp-download-pill\{[^}]*\}/);
  assert.ok(barRule && !/backdrop-filter/.test(barRule[0]));
  assert.match(source, /setDone\(done, cancelled\)/);
  assert.match(source, /text\.textContent = '已保存';/);
  assert.match(source, /正在下载/);
});

test('the built artifact contains the button', () => {
  assert.match(built, /ldp-video-dl/);
  assert.match(built, /下载这个视频/);
});
