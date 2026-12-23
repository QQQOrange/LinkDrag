'use strict';
/**
 * Static regression checks for the security-sensitive parts of the extension.
 * Run with: node --test test/security_static.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const manifest = JSON.parse(read('extension/manifest.json'));
const source = read('src/extension.content.js');
const built = read('extension/content.js');
const builtCss = built + read('extension/content.css');

test('generated content is in sync with the canonical source and manifest version', () => {
  // The extension artifact must be written with LF.  Comparing raw text made
  // the test fail whenever a Windows editor saved the canonical source with
  // CRLF, even though the built file was correct.
  const normalize = value => String(value || '').replace(/\r\n/g, '\n');
  assert.equal(normalize(built), normalize(source.replaceAll('__LPS_VERSION__', manifest.version)));
  assert.ok(!built.includes('__LPS_VERSION__'));
  assert.ok(!built.includes('\r\n'), 'extension/content.js must use LF line endings');
  assert.match(built, new RegExp('v' + manifest.version.replaceAll('.', '\\.')));
});

test('page-hosted settings UI uses a closed shadow root', () => {
  assert.match(built, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/);
});

test('stored AI keys are not written into page-side input values', () => {
  const aiField = built.match(/<div class="settings-ai-field"><span>API Key[\s\S]*?<\/div><\/div>/);
  assert.ok(aiField, 'API key field not found');
  assert.match(aiField[0], /data-ai-key="apiKey"\s+value=""/);
  assert.doesNotMatch(aiField[0], /apiKeys\[/);
});

test('reader sandbox cannot execute scripts', () => {
  assert.match(built, /const READER_SANDBOX = '[^']*'/);
  const match = built.match(/const READER_SANDBOX = '([^']*)'/);
  assert.ok(match);
  assert.doesNotMatch(match[1], /allow-scripts/);
});

test('summary appearance stylesheet is mounted inside the closed shadow root', () => {
  const start = built.indexOf('function ensureSummaryAppearanceCSS()');
  const end = built.indexOf('\n  function ', start + 10);
  assert.ok(start >= 0 && end > start);
  const body = built.slice(start, end);
  assert.match(body, /const root = shell && shell\.root/);
  assert.match(body, /\(root \|\| document\.head/);
  assert.doesNotMatch(body, /\(document\.head \|\| document\.documentElement\)\.appendChild/);
});

test('summary uses one content scroller with actions outside it', () => {
  assert.match(built, /const scroll = el\('div', 'summary-scroll'\)/);
  // The composer may sit between the scroller and the action bar.
  assert.match(built, /body\.appendChild\(scroll\);[\s\S]{0,80}body\.appendChild\(actions\);/);
  assert.match(builtCss, /\.summary-scroll\{[^}]*overflow-y:auto!important/);
  assert.doesNotMatch(builtCss, /\.media-summary-answer,\.video-summary-answer\{[^}]*overflow:auto!important/);
});

test('DNR rules only touch media CDN Referer headers', () => {
  const rules = JSON.parse(read('extension/rules.json'));
  assert.ok(rules.length > 0);
  // Only the media CDNs of the supported sites may be rewritten.  The list is
  // intentionally explicit: a broad rule (or <all_urls>) would silently change
  // headers for unrelated browsing.
  const allowedHosts = /douyinvod|byteicdn|bilivideo|hdslb|twimg|kwaicdn|kwimgs|xhscdn|ixigua|tiktokcdn|tiktokv|cdninstagram|fbcdn|douyinpic/;
  for (const rule of rules) {
    assert.match(rule.condition.urlFilter, allowedHosts, rule.condition.urlFilter);
    assert.notEqual(rule.condition.urlFilter, '<all_urls>');
    assert.deepEqual(rule.action.requestHeaders.map(h => h.header), ['Referer']);
    assert.ok(!rule.condition.resourceTypes || rule.condition.resourceTypes.includes('xmlhttprequest'));
    // `media` is only listed so downloads initiated by the browser (not fetch)
    // also carry the first-party referer the CDNs require.
    if (rule.condition.resourceTypes) {
      for (const type of rule.condition.resourceTypes) {
        assert.ok(['xmlhttprequest', 'other', 'media'].includes(type), type);
      }
    }
  }
});
