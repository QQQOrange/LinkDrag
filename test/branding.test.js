'use strict';
/**
 * Branding regression: every surface the user sees must use LinkDrag's own
 * artwork instead of a borrowed glyph, a placeholder dot or the page's icon.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the manifest ships the product icon for the toolbar and the store', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  for (const size of ['16', '32', '48', '128']) {
    assert.equal(manifest.icons[size], 'icons/' + size + '.png');
    assert.equal(manifest.action.default_icon[size], 'icons/' + size + '.png');
  }
  for (const file of ['extension/icons/16.png', 'extension/icons/32.png', 'extension/icons/48.png', 'extension/icons/128.png']) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file + ' must exist');
    assert.ok(fs.statSync(path.join(ROOT, file)).size > 200, file + ' must not be empty');
  }
});

test('extension pages declare the product icon as their favicon', () => {
  for (const file of ['popup.html', 'options.html', 'sidepanel.html']) {
    const html = read('extension/' + file);
    assert.match(html, /<link rel="icon" type="image\/png"[^>]*href="icons\/32\.png"/, file);
    assert.match(html, /href="icons\/128\.png"/, file);
  }
});

test('the side panel header and empty state show the product icon', () => {
  const html = read('extension/sidepanel.html');
  assert.match(html, /<img class="brand-icon" src="icons\/32\.png"/);
  assert.match(html, /<div class="empty-icon"><img src="icons\/128\.png"/);
  assert.doesNotMatch(html, /<span class="dot"><\/span>/);
  const css = read('extension/sidepanel.css');
  assert.match(css, /\.brand-icon\{[^}]*border-radius/);
});

test('context menus and the toolbar action are kept on the product icon', () => {
  const background = read('extension/background.js');
  assert.match(background, /icons: \{ 16: 'icons\/16\.png', 32: 'icons\/32\.png' \}/);
  assert.match(background, /function applyActionIcon\(\)/);
  assert.match(background, /chrome\.action\.setIcon\(\{/);
  // Every lifecycle path that can reset the toolbar icon should re-apply it.
  const applications = (background.match(/applyActionIcon\(\)/g) || []).length;
  assert.ok(applications >= 3, 'installed/startup/worker boot must each apply the icon, got ' + applications);
});

test('in-page UI uses the extension\'s own PNG artwork, not a redrawn icon', () => {
  const source = read('src/extension.content.js') + read('extension/content.css');
  // The dialog, the summary header and the collapsed edge tab must all use the
  // exact icons/128.png the toolbar uses, embedded as a data URI.
  assert.match(source, /const BRAND_IMAGE = 'data:image\/png;base64,[A-Za-z0-9+/=]+'/);
  assert.match(source, /const BRAND_ICON = '<img class="ldp-brand-img" src="' \+ BRAND_IMAGE/);
  assert.doesNotMatch(source, /<svg viewBox="0 0 32 32"/, 'the brand mark must not be a redrawn SVG');
  assert.doesNotMatch(source, /ldp-brand-grad/);
  assert.match(source, /\.ldp-brand-img\{[^}]*object-fit:contain/);
  assert.match(source, /const brand = el\('span', 'ldp-dl-brand'\);/);
  assert.match(source, /brand\.innerHTML = BRAND_ICON/);
  assert.match(source, /const brand = el\('span', 'panel-brand'\);/);
});

test('the embedded brand image is the shipped icons/128.png', () => {
  const crypto = require('node:crypto');
  const source = read('src/extension.content.js') + read('extension/content.css');
  const match = /const BRAND_IMAGE = 'data:image\/png;base64,([A-Za-z0-9+/=]+)'/.exec(source);
  assert.ok(match, 'BRAND_IMAGE data URI missing');
  const embedded = Buffer.from(match[1], 'base64');
  const shipped = fs.readFileSync(path.join(ROOT, 'extension', 'icons', '128.png'));
  assert.equal(embedded.length, shipped.length, 'embedded icon size differs from icons/128.png');
  assert.equal(
    crypto.createHash('sha256').update(embedded).digest('hex'),
    crypto.createHash('sha256').update(shipped).digest('hex'),
    'embedded brand image must be byte-identical to icons/128.png'
  );
});

test('summary panels use the product mark instead of a text glyph', () => {
  const source = read('src/extension.content.js') + read('extension/content.css');
  // Regression: the AI summary header rendered a "✦" character via ::before.
  assert.doesNotMatch(source, /content:"✦"/);
  assert.match(source, /const brand = el\('span', 'panel-brand'\)/);
  assert.match(source, /\.window\.summary-window \.panel-head \.panel-brand\{display:grid/);
  assert.match(source, /\.panel-brand\{display:none\}/);
});

test('the notification and update banner use the product icon', () => {
  assert.match(read('extension/background.js'), /iconUrl: chrome\.runtime\.getURL\('icons\/128\.png'\)/);
});
