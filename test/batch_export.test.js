'use strict';
/**
 * v2.2: multi-part selector/batch download, cover+subtitle companions,
 * Webhook/Obsidian export and English strings for the new UI.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const downloadCenterSource = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');
const summaryLibrarySource = fs.readFileSync(path.join(ROOT, 'extension', 'summary-library.js'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const i18n = fs.readFileSync(path.join(ROOT, 'extension', 'i18n.js'), 'utf8');

test('multi-part pages get a part selector and batch download', () => {
  assert.match(source, /const partSelect = el\('select', 'ldp-dl-select'\)/);
  assert.match(source, /partSelect\.value = String\(descriptor\.partIndex \|\| 1\)/);
  assert.match(source, /openDownloadDialog\(item, presetKind, \{ partIndex \}\)/);
  assert.match(source, /'下载全部 ' \+ parts\.length \+ ' P'/);
  assert.match(source, /requestSiteDescriptor\(item, \{ partIndex: part\.index, force: true \}\)/);
  assert.match(source, /partIndex: callOptions && callOptions\.partIndex/);
});

test('cover and first subtitle can be saved with the video', () => {
  assert.match(source, /saveExtrasWithVideo/);
  assert.match(source, /function saveCoverAsset\(item, cover, ui, options\)/);
  assert.match(source, /downloadSubtitleAsset\(item, subtitles\[0\], true, folderHandle\)/);
  assert.match(source, /assetJob\(descriptor\.cover, cleanBaseDownloadName\(item\) \+ ' 封面'/);
});

test('summary export supports Webhook and Obsidian', () => {
  assert.match(summaryLibrarySource, /function sendSummaryToWebhook\(record\)/);
  assert.match(summaryLibrarySource, /function openInObsidian\(record\)/);
  assert.match(summaryLibrarySource, /obsidian:\/\/new\?file=/);
  assert.match(summaryLibrarySource, /'ldp:exportWebhook'/);
  assert.match(background, /type === 'ldp:exportWebhook'/);
  assert.match(background, /JSON\.stringify\(message\.payload/);
  assert.match(source, /exportWebhook/);
});

test('Notion and Readwise exports are wired', () => {
  assert.match(summaryLibrarySource, /function sendSummaryToNotion\(record\)/);
  assert.match(summaryLibrarySource, /function sendSummaryToReadwise\(record\)/);
  assert.match(summaryLibrarySource, /ldp:notionExport/);
  assert.match(summaryLibrarySource, /ldp:readwiseExport/);
  assert.match(background, /api\.notion\.com\/v1\/pages/);
  assert.match(background, /api\/v2\/save\//);
  assert.match(source, /delete payload\.notionToken/);
});

test('new UI strings have English translations', () => {
  assert.match(i18n, /'总结模板': 'Summary template'/);
  assert.match(i18n, /'命令面板': 'Command palette'/);
  assert.match(i18n, /'原文': 'Source'/);
  assert.match(i18n, /'下载任务中心': 'Download task center'/);
  assert.match(i18n, /'站点解析诊断': 'Site diagnostics'/);
  assert.match(i18n, /'发送到 Webhook': 'Send to Webhook'/);
});

test('long documents are chunked for map-reduce', () => {
  const start = source.indexOf('  function splitLongText(text, maxChars) {');
  const end = source.indexOf('\n  function', start + 10);
  const fnSource = source.slice(start, end);
  const context = vm.createContext({});
  vm.runInContext(fnSource + '\nthis.splitLongText = splitLongText;', context);
  const chunks = context.splitLongText('a'.repeat(12000), 5000);
  assert.ok(chunks.length >= 3, 'expected at least 3 chunks, got ' + chunks.length);
  assert.ok(chunks.every(chunk => chunk.length <= 5000));
});

test('downloads can be paused and resumed without restarting', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'extension', 'engines', 'downloader.js'), 'utf8');
  const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
  assert.match(engine, /waitIfPaused/);
  assert.match(offscreen, /downloadPause/);
  assert.match(offscreen, /downloadResume/);
  assert.match(source, /function pauseDownloadJob\(jobId\)/);
  assert.match(source, /function resumeDownloadJob\(jobId\)/);
  assert.match(background, /ldp:downloadPause/);
});

test('finished files get a SHA-256 checksum', () => {
  const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
  assert.match(offscreen, /crypto\.subtle\.digest\('SHA-256'/);
  assert.match(offscreen, /sha256/);
  assert.match(background, /sha256: String\(file\.sha256/);
  assert.match(downloadCenterSource, /SHA-256:/);
});

test('content runtime is injected automatically with its modules', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const entry = manifest.content_scripts.find(item => item.js && item.js.includes('content.js'));
  assert.ok(entry, 'content entry exists');
  assert.ok(entry.js.includes('markdown.js'));
  assert.ok(entry.js.includes('ai-prompts.js'));
  assert.ok(entry.js.includes('ai-summary-format.js'));
  // The full bundle only runs in the top frame; subframes get the lightweight
  // frame_bridge.js derived from the same source by tools/build_content.py.
  assert.equal(entry.all_frames, false);
  const bridge = manifest.content_scripts.find(item => item.js && item.js.includes('frame_bridge.js'));
  assert.ok(bridge, 'subframe bridge entry exists');
  assert.equal(bridge.all_frames, true);
  assert.equal(bridge.run_at, 'document_start');
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'frame_bridge.js')));
});

test('audio can be transcoded to MP3 with the bundled encoder', () => {
  const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
  const lame = fs.readFileSync(path.join(ROOT, 'extension', 'engines', 'lame.min.js'), 'utf8');
  const vm = require('node:vm');
  const context = vm.createContext({ console, Int16Array, Int8Array, Int32Array, Float32Array, Uint8Array, Array, Math });
  vm.runInContext(lame + '\nthis.L = lamejs;', context);
  const encoder = new context.L.Mp3Encoder(1, 44100, 128);
  const samples = new Int16Array(44100);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin(i / 20) * 12000);
  const first = encoder.encodeBuffer(samples);
  const tail = encoder.flush();
  assert.ok((first && first.length) || (tail && tail.length), 'encoder produced MP3 bytes');
  assert.match(offscreen, /transcodeAudioToMp3/);
  assert.match(source, /audioFormat/);
  assert.match(source, /convertAudio/);
});

test('YouTube playlists expose parts and lazily fetch each video', () => {
  const hook = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');
  assert.match(hook, /function youtubePlaylistItems\(\)/);
  assert.match(hook, /playlistVideoRenderer/);
  assert.match(hook, /playlistPanelVideoRenderer/);
  assert.match(hook, /async function fetchYouTubePlaylistPlayer\(videoId\)/);
  assert.match(hook, /ytInitialPlayerResponse/);
  assert.match(hook, /descriptor\.parts = playlist/);
  assert.match(hook, /descriptor\.partIndex/);
});

test('content bundle is injectable on demand and subframes use the tiny bridge', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const entry = manifest.content_scripts.find(item => item.js && item.js.includes('content.js'));
  assert.ok(entry, 'content script exists');
  assert.equal(entry.all_frames, false);
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.content_scripts[0].js.includes('content.js'));
  assert.ok(manifest.content_scripts[0].js.includes('markdown.js'));
  assert.ok(manifest.content_scripts[0].js.includes('ai-summary-format.js'));
  assert.match(background, /ensureContentInjected/);
  assert.match(background, /chrome\.scripting\.executeScript/);
  assert.match(background, /__ldpReplay/);
});

test('downloads respect a configurable concurrency queue', () => {
  assert.match(source, /const downloadQueue = \[\]/);
  assert.match(source, /function downloadConcurrencyLimit\(\)/);
  assert.match(source, /function launchDownloadTask\(task\)/);
  assert.match(source, /downloadConcurrency/);
  assert.match(source, /排队中/);
});

test('queued tasks are visible and can be cancelled before starting', () => {
  assert.match(source, /state: 'queued', percent: 0, label: '排队中…'/);
  assert.match(source, /queueId/);
  assert.match(source, /String\(jobId\)\.indexOf\('queue-'\) === 0/);
  assert.match(source, /downloadQueue\.findIndex\(task => task\.queueId === jobId\)/);
  assert.match(source, /if \(record\.state === 'queued'\)/);
});

test('content bundle is split into bootstrap, CSS and Markdown modules', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.ok(manifest.web_accessible_resources.some(entry => entry.resources.includes('content.css')));
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'content.css')));
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'markdown.js')));
  const markdown = fs.readFileSync(path.join(ROOT, 'extension', 'markdown.js'), 'utf8');
  assert.match(markdown, /__LPS_MARKDOWN__/);
  assert.match(source, /window\.__LPS_MARKDOWN__/);
  assert.match(background, /ai-summary-format\.js/);
  assert.match(source, /adoptContentStylesheet/);
  assert.match(source, /content\.css/);
});

test('new panels expose accessible roles and reduced-motion styles', () => {
  assert.match(source, /role="dialog" aria-modal="true"/);
  assert.match(source, /setAttribute\('role', 'status'\)/);
  assert.match(source, /setAttribute\('aria-live', 'polite'\)/);
  assert.match(downloadCenterSource, /setAttribute\('role', 'listitem'\)/);
  const css = fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');
  assert.match(css, /:focus-visible\{outline:2px solid var\(--accent\)/);
  assert.match(css, /prefers-reduced-motion:reduce/);
});

test('download task center is a lazily injected business bundle', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'download-center.js')));
  const bundle = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');
  assert.match(bundle, /window\.__LPS_DC_DEPS__/);
  assert.match(bundle, /window\.__LPS_DC__/);
  assert.match(source, /ldp:inject-download-center/);
  assert.match(source, /__LPS_DC_DEPS__/);
  assert.match(background, /type === 'ldp:inject-download-center'/);
  assert.match(background, /files: \['download-center\.js'\]/);
});

test('summary library is a lazily injected business bundle', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'summary-library.js')));
  const bundle = fs.readFileSync(path.join(ROOT, 'extension', 'summary-library.js'), 'utf8');
  assert.match(bundle, /window\.__LPS_SL_DEPS__/);
  assert.match(bundle, /window\.__LPS_SL__/);
  assert.match(bundle, /openSummaryLibrary/);
  assert.match(source, /ldp:inject-summary-library/);
  assert.match(source, /__LPS_SL_DEPS__/);
  assert.match(background, /type === 'ldp:inject-summary-library'/);
  assert.match(background, /files: \['summary-library\.js'\]/);
});

test('command palette and diagnostics are a lazily injected bundle', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'extension', 'tools-panel.js')));
  const bundle = fs.readFileSync(path.join(ROOT, 'extension', 'tools-panel.js'), 'utf8');
  assert.match(bundle, /window\.__LPS_TP_DEPS__/);
  assert.match(bundle, /window\.__LPS_TP__/);
  assert.match(bundle, /ldp-cmd-box/);
  assert.match(source, /ldp:inject-tools-panel/);
  assert.match(source, /__LPS_TP_DEPS__/);
  assert.match(background, /type === 'ldp:inject-tools-panel'/);
  assert.match(background, /files: \['tools-panel\.js'\]/);
});

test('built artifact contains the new workflows', () => {
  assert.match(built, /saveExtrasWithVideo/);
  assert.match(summaryLibrarySource, /ldp:exportWebhook/);
  assert.match(built, /partSelect/);
});
