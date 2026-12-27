'use strict';
/**
 * Settings surfaces share one schema and one structure:
 *  - the in-page panel and the options page expose the exact same fields, and
 *    every field lives in exactly one coherent group;
 *  - the options page no longer duplicates the extension-wide switches and AI
 *    form at page level; the schema is the primary content and separate
 *    storage blocks live in collapsed secondary sections;
 *  - clearing the settings search restores OCR provider visibility.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SOURCE = read('src/extension.content.js');
const HTML = read('extension/options.html');
const JS = read('extension/options.js');
const CSS = read('extension/options.css');
const COMPONENTS = read('extension/components.css');

function loadSchema() {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('extension/settings-schema.js'), ctx);
  return ctx.window.__LPS_SETTINGS_SCHEMA__;
}

test('every shared setting lives in exactly one coherent group', () => {
  const schema = loadSchema();
  const groups = schema.filter(entry => Array.isArray(entry) && entry.length === 1).map(entry => entry[0]);
  assert.deepEqual(groups, [
    '常规', '扩展集成', '外观与主题', '窗口与布局', '画中画', '阅读模式', '触发方式',
    '图片 OCR', '快捷 AI', '总结窗口', '导出与同步', '下载', '高级', '默认尺寸'
  ]);
  const keys = schema.filter(entry => Array.isArray(entry) && entry.length > 1).map(entry => entry[0]);
  // 104 fields: the stale pageTint note row was removed together with the
  // unused pageTint setting, and the never-read gridMenu switch was dropped
  // instead of misleading users with a checkbox that did nothing.
  assert.equal(keys.length, 104);
  assert.equal(keys.indexOf('pageTint'), -1, 'the removed pageTint note row must not come back');
  assert.equal(keys.indexOf('gridMenu'), -1, 'the removed dead gridMenu switch must not come back');
  assert.equal(new Set(keys).size, keys.length, 'no duplicate field keys');

  // Spot-check the regrouped keys: they moved groups but were not dropped.
  const groupOf = key => {
    let current = '';
    for (const entry of schema) {
      if (entry.length === 1) { current = entry[0]; continue; }
      if (entry[0] === key) return current;
    }
    return '';
  };
  assert.equal(groupOf('enabled'), '扩展集成');
  assert.equal(groupOf('disabledSites'), '扩展集成');
  assert.equal(groupOf('contextMenu'), '扩展集成');
  assert.equal(groupOf('badgeCount'), '扩展集成');
  assert.equal(groupOf('cloudSync'), '导出与同步');
  assert.equal(groupOf('notionToken'), '导出与同步');
  assert.equal(groupOf('readwiseToken'), '导出与同步');
  assert.equal(groupOf('pipEnabled'), '画中画');
  assert.equal(groupOf('pipBarWidth'), '画中画');
  assert.equal(groupOf('autoFocus'), '窗口与布局');
  assert.equal(groupOf('favicon'), '窗口与布局');
  assert.equal(groupOf('shortcutsMap'), '高级');
  assert.equal(groupOf('forceDark'), '高级');
  assert.equal(groupOf('theme'), '外观与主题');
  assert.equal(groupOf('summaryDock'), '总结窗口');
  assert.equal(groupOf('ocrSiliconflowKey'), '图片 OCR');
  assert.equal(groupOf('language'), '常规');
});

test('in-page panel keeps the AI/OCR hooks and folds theme diagnostics into appearance', () => {
  assert.match(SOURCE, /groups\.find\(g => g\.title === '图片 OCR'\)/);
  assert.match(SOURCE, /const appearance = groups\.find\(g => g\.title === '外观与主题'\);/);
  assert.match(SOURCE, /if \(appearance\) appearance\.rows\.push\(diagnosticRow\);/);
  assert.doesNotMatch(SOURCE, /title: '动画与外观'/);
  assert.doesNotMatch(SOURCE, /title: '窗口行为'/);
  // The regenerated schema comes from the 触发方式 marker inside FIELDS.
  assert.match(SOURCE, /\n    \['触发方式'\],\n/);
});

test('in-page maintenance actions stay grouped without dropping any action', () => {
  const start = SOURCE.indexOf('const SETTINGS_ACTIONS = [');
  const end = SOURCE.indexOf('];', start);
  const block = SOURCE.slice(start, end);
  for (const action of ['retheme', 'exportSettings', 'importSettings', 'syncUpload', 'syncDownload',
    'defaults', 'saveSession', 'restoreSession', 'sessions', 'clearLayouts', 'clearHistory',
    'diagnostics', 'downloads', 'summaries', 'help']) {
    assert.ok(block.includes("['" + action + "'"), action + ' action must remain available');
  }
  const titles = (block.match(/title: '/g) || []).length;
  assert.ok(titles <= 5, 'maintenance actions collapsed into at most 5 semantic groups, got ' + titles);
});

test('options page drops the duplicated extension/AI cards and promotes shared settings', () => {
  assert.match(HTML, /<section class="card wide primary-card" id="allSettingsCard">/);
  const allSettingsAt = HTML.indexOf('id="allSettingsCard"');
  assert.ok(allSettingsAt > 0);
  assert.ok(HTML.indexOf('id="aiConfigCard"') > allSettingsAt, 'secondary AI config sits below the shared settings');
  // Removed duplicated page-level form controls:
  for (const gone of ['id="enabled"', 'id="contextMenu"', 'id="badgeCount"', 'id="disabledSites"',
    'id="saveBasic"', 'id="saveState"', 'id="allSettingsCard"']) {
    if (gone === 'id="allSettingsCard"') continue;
    assert.ok(!HTML.includes(gone), gone + ' should no longer be duplicated outside the schema');
  }
  // Quick language switch stays in the header and is the single id="language".
  assert.equal((HTML.match(/id="language"/g) || []).length, 1);
  assert.match(HTML, /<label class="hero-language" for="language">/);
  // Separate-storage blocks stay available but collapsed.
  for (const id of ['aiConfigCard', 'updateCard', 'diagnosticsCard', 'aboutCard']) {
    assert.match(HTML, new RegExp('<details class="card wide more-card[^"]*" id="' + id + '">'));
  }
  // Essential controls are all still present.
  for (const id of ['aiProvider', 'aiEndpoint', 'aiModel', 'aiKey', 'saveAI', 'testAI', 'aiState',
    'updateEnabled', 'updateToken', 'saveUpdate', 'checkUpdate', 'openUpdate',
    'factVersion', 'factStorage', 'openExtensions', 'openActiveTab', 'diagState',
    'settingsFilter', 'settingsCount', 'allSettings', 'settingsState', 'clearData',
    'openPageSettings', 'openShortcuts', 'footerVersion']) {
    assert.ok(HTML.includes('id="' + id + '"'), id + ' must remain in options.html');
  }
});

test('options script no longer drives the removed duplicate form and persists language via the shared saver', () => {
  assert.ok(!/\$\('enabled'\)/.test(JS));
  assert.ok(!/\$\('contextMenu'\)/.test(JS));
  assert.ok(!/\$\('badgeCount'\)/.test(JS));
  assert.ok(!/\$\('disabledSites'\)/.test(JS));
  assert.ok(!JS.includes("$('saveBasic')"));
  assert.match(JS, /\$\('language'\)\.addEventListener\('change', async \(\) => \{/);
  assert.match(JS, /await saveSettingsField\('language', value\);/);
  assert.match(JS, /if \(key === 'language'\) \{/);
  assert.match(JS, /if \(select\) select\.value = lang;/);
});

test('clearing the settings filter restores OCR provider visibility', () => {
  const start = JS.indexOf('function installSettingsFilter()');
  const end = JS.indexOf('\nasync function loadAllSettings', start);
  const block = JS.slice(start, end);
  assert.match(block, /if \(!keyword\) \{\s*\/\/ Clearing the search must not reveal the OCR fields of other providers\.\s*applyOcrProviderVisibility\(\);\s*return;\s*\}/);
  assert.match(block, /const groupHit = !!keyword && heading\.indexOf\(keyword\) >= 0;/);
});

test('options styles support the collapsed secondary cards and never show hidden blocks', () => {
  assert.match(CSS, /\[hidden\] \{ display: none !important; \}/);
  assert.match(CSS, /\.more-card \{ padding: 0; overflow: hidden; \}/);
  assert.match(CSS, /\.more-card > summary \{/);
  assert.match(CSS, /\.more-card\[open\] > summary::after \{ content: '收起'; \}/);
  assert.match(CSS, /\.hero-language select \{/);
  assert.match(CSS, /\.ocr-tools\[hidden\] \{ display: none !important; \}/);
  // Disabled buttons and other shared primitives live in components.css.
  assert.match(COMPONENTS, /button:disabled/);
  assert.match(CSS, /#allSettings \{ display: grid; grid-template-columns: 220px/);
});
