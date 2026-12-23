'use strict';
/**
 * The options page must expose every setting (same schema as the in-page
 * panel), mask secrets, and let the OCR block pull/search/test models.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'extension', 'options.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'extension', 'options.js'), 'utf8');
const schemaFile = fs.readFileSync(path.join(ROOT, 'extension', 'settings-schema.js'), 'utf8');
const content = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'extension', 'options.css'), 'utf8');

function loadSchema() {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(schemaFile, ctx);
  return ctx.window.__LPS_SETTINGS_SCHEMA__;
}

test('the options page renders every setting from the shared schema', () => {
  assert.ok(html.includes('<script src="settings-schema.js"></script>'));
  assert.ok(html.includes('id="allSettings"'));
  assert.ok(js.includes('function renderAllSettings()'));
  assert.ok(js.includes('const SCHEMA = Array.isArray(window.__LPS_SETTINGS_SCHEMA__) ? window.__LPS_SETTINGS_SCHEMA__ : [];'));
  const schema = loadSchema();
  assert.ok(Array.isArray(schema) && schema.length > 100, 'schema must carry the full list');
  const keys = schema.filter(entry => Array.isArray(entry) && entry.length > 1).map(entry => entry[0]);
  for (const key of ['ocrProvider', 'ocrSiliconflowKey', 'ocrSiliconflowModel', 'ocrBaiduKey',
    'ocrBaiduSecret', 'ocrCustomEndpoint', 'ocrCustomKey', 'ocrCustomModel', 'imageOcr',
    'summaryDock', 'hoverDelay', 'videoAI', 'theme']) {
    assert.ok(keys.includes(key), key + ' must be rendered');
  }
});

test('secret fields are masked and can be revealed on demand', () => {
  assert.ok(js.includes("const SECRET_KEYS = new Set(['ocrSiliconflowKey', 'ocrBaiduKey', 'ocrBaiduSecret', 'ocrCustomKey']);"));
  assert.ok(js.includes("input.type = SECRET_KEYS.has(key) ? 'password' : 'text';"));
  assert.ok(js.includes("const show = input.type === 'password';"));
  assert.ok(js.includes("input.type = show ? 'text' : 'password';"));
});

test('the OCR block pulls models, filters them and tests the connection', () => {
  assert.ok(js.includes("type: 'ldp:listModels'"));
  assert.ok(js.includes("endpoint: OCR_ENDPOINT"));
  // One text box: the model field doubles as the search field (datalist).
  assert.ok(js.includes('id="ocrModelInput"'));
  assert.ok(js.includes('<datalist id="ocrModelList"></datalist>'));
  assert.ok(!js.includes('id="ocrModelSearch"'));
  assert.ok(js.includes("type: 'ldp:testOCR'"));
  assert.ok(background.includes("type === 'ldp:testOCR'"));
  assert.ok(background.includes('async function testOcrConfig(config)'));
  // SiliconFlow endpoint is the one the OCR feature actually uses.
  assert.ok(js.includes("const OCR_ENDPOINT = 'https://api.siliconflow.cn/v1/chat/completions';"));
});

test('edited fields are persisted to the same settings key as the content script', () => {
  assert.ok(js.includes("const SETTINGS_KEY = 'FOX_QQQORANGE_PREVIEW_140_SETTINGS';"));
  assert.ok(js.includes('async function saveSettingsField(key, value)'));
  assert.ok(js.includes('await storageSet({ [SETTINGS_KEY]: current });'));
  assert.ok(content.includes("const SETTINGS_KEY = STORE + '_SETTINGS';"));
});

test('the options page shows one section at a time with a left-hand index', () => {
  assert.ok(js.includes("nav.className = 'settings-nav'"));
  assert.ok(js.includes("content.className = 'settings-content'"));
  assert.ok(js.includes('section.hidden = true;'));
  assert.ok(js.includes('const show = index => {'));
  assert.ok(js.includes("button.addEventListener('click', () => show(index));"));
  assert.ok(js.includes('if (groups.length) show(0);'));
  assert.match(css, /#allSettings \{ display: grid; grid-template-columns: 220px/);
  assert.ok(css.includes('.settings-nav-item.active'));
});
