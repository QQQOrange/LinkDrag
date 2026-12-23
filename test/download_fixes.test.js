'use strict';
/**
 * v5.3.53 download fixes:
 *  - toast contrast on both themes,
 *  - batch downloads create a collection-named folder (sanitized/deduped),
 *  - long file names keep their extension through clamping and de-duplication,
 *  - finished files get their extension validated against magic bytes,
 *  - the download center renders as a single-layer window.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice, constSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const OFFSCREEN = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
const DOWNLOAD_CENTER = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');
const SITE_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

function loadPicker() {
  const body = [
    constSlice(CONTENT, 'DOWNLOAD_FILE_NAME_LIMIT'),
    constSlice(CONTENT, 'DOWNLOAD_FOLDER_NAME_LIMIT'),
    functionSlice(CONTENT, 'splitNameExtension'),
    functionSlice(CONTENT, 'sanitizeFileComponent'),
    functionSlice(CONTENT, 'isReservedWindowsName'),
    functionSlice(CONTENT, 'clampFileStem'),
    functionSlice(CONTENT, 'clampFileNameKeepExtension'),
    functionSlice(CONTENT, 'sanitizeFolderName'),
    functionSlice(CONTENT, 'createUniqueFolder'),
    functionSlice(CONTENT, 'resolveAvailableFileName')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(body + '\nreturn { clampFileNameKeepExtension, sanitizeFolderName, createUniqueFolder, resolveAvailableFileName };')();
}

function memoryDir(initial) {
  const entries = new Map(Object.entries(initial || {}));
  return {
    entries,
    async getFileHandle(name, options) {
      if (entries.has(name)) {
        if (entries.get(name) === 'dir') {
          const error = new Error('not a file');
          error.name = 'TypeMismatchError';
          throw error;
        }
        return { name };
      }
      if (options && options.create) {
        entries.set(name, 'file');
        return { name };
      }
      const error = new Error('not found');
      error.name = 'NotFoundError';
      throw error;
    },
    async getDirectoryHandle(name, options) {
      if (entries.has(name)) {
        if (entries.get(name) === 'dir') return { name };
        const error = new Error('not a directory');
        error.name = 'TypeMismatchError';
        throw error;
      }
      if (options && options.create) {
        entries.set(name, 'dir');
        return { name };
      }
      const error = new Error('not found');
      error.name = 'NotFoundError';
      throw error;
    }
  };
}

test('clamping a file name keeps the extension and stays within the limit', async () => {
  const api = loadPicker();
  const longStem = '劝退！！普通人千万别碰WorkBuddy，骂醒一个是一个！！！一位八年普通上班族的酒后真言，揭开了行业的遮羞布！'.repeat(2);
  const raw = longStem + '.mp4';
  assert.ok(raw.length > 110);
  const clamped = api.clampFileNameKeepExtension(raw, 'media');
  assert.ok(clamped.length <= 110);
  assert.ok(clamped.endsWith('.mp4'));
  assert.ok(!/[. ]$/.test(clamped.slice(0, -4)));
  assert.ok(!/[\\/:*?"<>|]/.test(clamped));

  // Existing files get " (n)" without losing the extension or exceeding 110.
  const dir = memoryDir({ [clamped]: 'file' });
  const next = await api.resolveAvailableFileName(dir, raw);
  assert.ok(next.length <= 110);
  assert.ok(next.endsWith(' (1).mp4'));
  assert.ok(!next.includes('..'));

  // Names without an extension still clamp cleanly.
  const plain = api.clampFileNameKeepExtension('a'.repeat(200), 'media');
  assert.equal(plain.length, 110);
  assert.ok(!/[. ]$/.test(plain));

  // Reserved Windows device names never pass through unprefixed.
  assert.equal(api.clampFileNameKeepExtension('CON.mp4', 'media'), '_CON.mp4');
  assert.equal(api.clampFileNameKeepExtension('nul', 'media'), '_nul');
});

test('collection folders are sanitized, truncated and de-duplicated', async () => {
  const api = loadPicker();
  const parent = memoryDir();
  const illegal = await api.createUniqueFolder(parent, 'a:b/c*d?e<f>g|h"i');
  assert.equal(illegal.name, 'a_b_c_d_e_f_g_h_i');
  assert.ok(!/[\\/:*?"<>|]/.test(illegal.name));

  const longTitle = '合集标题'.repeat(40);
  const longDir = await api.createUniqueFolder(memoryDir(), longTitle + '...');
  assert.ok(longDir.name.length <= 90);
  assert.ok(!/[. ]$/.test(longDir.name));

  // An existing folder or a file with the same name pushes us to " (1)".
  const existing = memoryDir({ '我的合集': 'dir' });
  const renamed = await api.createUniqueFolder(existing, '我的合集');
  assert.equal(renamed.name, '我的合集 (1)');
  const occupied = memoryDir({ '我的合集': 'file' });
  const renamed2 = await api.createUniqueFolder(occupied, '我的合集');
  assert.equal(renamed2.name, '我的合集 (1)');

  assert.equal(api.sanitizeFolderName('CON', '合集'), '_CON');
  assert.equal(api.sanitizeFolderName('', '合集'), '合集');
});

test('batch download creates the collection folder and saves every part into it', () => {
  assert.match(CONTENT, /const collectionTitle = String\(descriptor\.collectionTitle \|\| descriptor\.title/);
  assert.match(CONTENT, /await createUniqueFolder\(folderHandle, collectionTitle\)/);
  assert.match(CONTENT, /startDownloadJob\(item, partJob, ui, downloadMetaFor\(item, partDescriptor, list, option, partJob\.base\), targetFolder \? \{ folderHandle: targetFolder \} : null\)/);
  assert.match(SITE_HOOK, /collectionTitle: title \|\| ''/);
  assert.match(SITE_HOOK, /descriptor\.collectionTitle = collectionTitle/);
  assert.match(SITE_HOOK, /function youtubePlaylistTitle\(\)/);
  assert.match(SITE_HOOK, /youtubeVisionosDescriptor\(visionos, \{ playlist, partIndex, currentId, activeItem, collectionTitle \}\)/);
});

test('finished files are sniffed and get the extension matching their real format', () => {
  const body = [
    functionSlice(OFFSCREEN, 'asciiAtBytes'),
    functionSlice(OFFSCREEN, 'indexOfAsciiBytes'),
    functionSlice(OFFSCREEN, 'mediaExtensionFromBytes'),
    functionSlice(OFFSCREEN, 'correctDownloadFileName')
  ].join('\n');
  // eslint-disable-next-line no-new-func
  const api = new Function(body + '\nreturn { mediaExtensionFromBytes, correctDownloadFileName };')();

  const mp4 = new Uint8Array(512);
  [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d].forEach((value, index) => { mp4[index] = value; });
  assert.equal(api.mediaExtensionFromBytes(mp4, 'video'), 'mp4');
  assert.equal(api.mediaExtensionFromBytes(mp4, 'audio'), 'm4a');
  assert.equal(api.correctDownloadFileName('长标题.m', mp4, 'video'), '长标题.mp4');
  assert.equal(api.correctDownloadFileName('长标题', mp4, 'video'), '长标题.mp4');
  assert.equal(api.correctDownloadFileName('长标题.mp4', mp4, 'video'), '长标题.mp4');

  const ts = new Uint8Array(400);
  ts[0] = 0x47;
  ts[188] = 0x47;
  assert.equal(api.mediaExtensionFromBytes(ts, 'video'), 'ts');
  assert.equal(api.correctDownloadFileName('clip.mp4', ts, 'video'), 'clip.ts');

  const mp3 = new Uint8Array(16);
  mp3[0] = 0x49; mp3[1] = 0x44; mp3[2] = 0x33;
  assert.equal(api.mediaExtensionFromBytes(mp3, 'audio'), 'mp3');

  const webm = new Uint8Array(64);
  [0x1a, 0x45, 0xdf, 0xa3].forEach((value, index) => { webm[index] = value; });
  'webm'.split('').forEach((ch, index) => { webm[20 + index] = ch.charCodeAt(0); });
  assert.equal(api.mediaExtensionFromBytes(webm, 'video'), 'webm');
  assert.equal(api.correctDownloadFileName('clip.mp4', webm, 'video'), 'clip.webm');

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(api.correctDownloadFileName('cover.jpg', png, 'cover'), 'cover.png');

  assert.match(OFFSCREEN, /file\.name = correctDownloadFileName\(file\.name, head, job\.kind \|\| file\.kind \|\| ''\)/);
});

test('toast notifications stay readable in light and dark themes', () => {
  const toastRule = /\.toast\{\s*bottom:15px!important[\s\S]{0,400}?\}/.exec(CSS);
  assert.ok(toastRule, 'toast override rule should exist');
  assert.match(toastRule[0], /background:color-mix\(in srgb,var\(--surface\) 96%,transparent\)!important/);
  assert.match(toastRule[0], /color:var\(--text\)!important/);
  const pageToast = /\.ldp-page-toast\{[^}]*\}/.exec(CSS);
  assert.ok(pageToast);
  assert.match(pageToast[0], /color:var\(--text\)!important/);
  assert.match(pageToast[0], /background:var\(--surface\)!important/);
});

test('download center renders as a single-layer window', () => {
  assert.match(DOWNLOAD_CENTER, /item\.ui\.win\.classList\.add\('download-standalone'\)/);
  assert.doesNotMatch(DOWNLOAD_CENTER, /summary-window/);
  assert.match(CSS, /\.window\.download-standalone\s*\{/);
  assert.match(CSS, /\.window\.download-standalone \.header,[^{]*\.content,[^{]*\{display:none!important\}/);
  assert.match(CSS, /\.window\.download-standalone \.panel\{position:absolute!important;inset:0!important/);
  assert.match(CSS, /\.window\.download-standalone \.panel-body\{flex:1 1 auto!important/);
});
