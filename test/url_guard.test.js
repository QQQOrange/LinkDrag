'use strict';
/**
 * Regression tests for the private-network / SSRF URL guards and the
 * security-relevant worker plumbing added with them.
 * Run with: node --test test/url_guard.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const background = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const content = fs.readFileSync(path.join(ROOT, 'src/extension.content.js'), 'utf8');

function sliceFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' not found');
  // Scan forward to the matching closing brace of the function body.
  let depth = 0;
  let i = source.indexOf('{', start);
  const from = i;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(name + ' body not terminated at ' + from);
}

const worker = new Function([
  sliceFunction(background, 'isPublicHttpUrl'),
  'const MEDIA_CREDENTIAL_HOST_RE = /(^\|\\.)(bilibili\\.com|bilivideo\\.com|hdslb\\.com|youtube\\.com|youtu\\.be|googlevideo\\.com)$/i;',
  sliceFunction(background, 'isTrustedMediaCredentialHost'),
  'return { isPublicHttpUrl, isTrustedMediaCredentialHost };'
].join('\n'))();

global.location = { hostname: 'www.example.com', href: 'https://www.example.com/article/1' };
global.window = { URL };
const page = new Function([
  sliceFunction(content, 'isSafeRemoteUrl'),
  'return { isSafeRemoteUrl };'
].join('\n'))();

const BLOCKED = [
  'http://localhost/',
  'http://127.0.0.1/',
  'http://127.1/',
  'http://0.0.0.0/',
  'http://10.0.0.5/',
  'http://172.16.0.1/',
  'http://172.31.255.254/',
  'http://192.168.1.1/',
  'http://100.64.0.1/',
  'http://169.254.169.254/latest/meta-data/',
  'http://192.0.0.8/',
  'http://198.18.0.1/',
  'http://224.0.0.1/',
  'http://[::1]/',
  'http://[::]/',
  'http://[fd00::1]/',
  'http://[fe80::1]/',
  'http://[ff02::1]/',
  'http://[::ffff:10.0.0.1]/',
  'http://[::ffff:127.0.0.1]/',
  'http://0x7f000001/',
  'http://2130706433/',
  'http://intranet.local/',
  'http://api.internal/',
  'http://printer.home.arpa/',
  'http://metadata.google.internal/',
  'file:///etc/passwd',
  'ftp://example.com/file'
];

const ALLOWED = [
  'https://example.com/page',
  'https://sub.example.org:8443/a?b=1',
  'http://172.32.0.1/',
  'http://[2606:4700:4700::1111]/',
  'https://8.8.8.8/'
];

test('worker blocks private, loopback, link-local and exotic IP spellings', () => {
  for (const url of BLOCKED) assert.equal(worker.isPublicHttpUrl(url), false, 'worker allowed ' + url);
  for (const url of ALLOWED) assert.equal(worker.isPublicHttpUrl(url), true, 'worker blocked ' + url);
});

test('content script blocks the same private targets', () => {
  for (const url of BLOCKED) assert.equal(page.isSafeRemoteUrl(url), false, 'page allowed ' + url);
  for (const url of ALLOWED) assert.equal(page.isSafeRemoteUrl(url), true, 'page blocked ' + url);
});

test('credentials are only forwarded between hosts of the same media platform', () => {
  assert.equal(worker.isTrustedMediaCredentialHost('https://www.bilibili.com/video/BV1', 'https://aisubtitle.hdslb.com/x.json'), true);
  assert.equal(worker.isTrustedMediaCredentialHost('https://www.youtube.com/watch?v=1', 'https://www.youtube.com/api/timedtext'), true);
  assert.equal(worker.isTrustedMediaCredentialHost('https://www.bilibili.com/video/BV1', 'https://evil.example/x'), false);
  assert.equal(worker.isTrustedMediaCredentialHost('https://evil.example/', 'https://www.bilibili.com/'), false);
  assert.equal(worker.isTrustedMediaCredentialHost('chrome://extensions', 'https://www.youtube.com/'), false);
  assert.equal(worker.isTrustedMediaCredentialHost('', 'https://www.youtube.com/'), false);
  assert.equal(worker.isTrustedMediaCredentialHost('https://notbilibili.com/', 'https://www.bilibili.com/'), false);
});

test('worker page fetches default to anonymous credentials and re-validate redirect hops', () => {
  assert.match(background, /async function fetchPage\(url, timeoutMs, options\)/);
  assert.match(background, /const creds = options && options\.withCredentials \? 'include' : 'omit';/);
  assert.match(background, /credentials: hopCreds,\s*\n\s*redirect: 'manual'/);
  assert.match(background, /if \(!next \|\| !isPublicHttpUrl\(next\)\) return \{ ok: false, reason: 'blocked'/);
  assert.match(background, /if \(!isPublicHttpUrl\(followed\.url\)\) return \{ ok: false, reason: 'blocked'/);
  assert.match(background, /if \(!isPublicHttpUrl\(res\.url \|\| current\)\) return \{ ok: false, reason: 'blocked'/);
});

test('settings writes flow through the single worker queue', () => {
  assert.match(background, /function patchSettings\(patch\)/);
  assert.match(background, /settingsPatchQueue = settingsPatchQueue\.then\(apply, apply\)/);
  assert.match(background, /type === 'ldp:patch-settings'/);
  assert.match(content, /type: 'ldp:patch-settings'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'extension/options.js'), 'utf8'), /type: 'ldp:patch-settings'/);
  assert.match(fs.readFileSync(path.join(ROOT, 'extension/popup.js'), 'utf8'), /type: 'ldp:patch-settings'/);
});

test('sniffing lock is released by the worker and expires locally', () => {
  assert.match(background, /function notifySniffingReleased\(tabId\)/);
  assert.match(background, /type: 'ldp:release-sniffing'/);
  assert.match(content, /BACKGROUND_SNIFFING_REFRESH_MS = 30000/);
  assert.match(content, /function resetBackgroundSniffing\(\)/);
  assert.match(content, /type === 'ldp:release-sniffing'/);
});
