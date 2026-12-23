'use strict';
/**
 * v5.3.37: image dragging is gone; the image viewer is still reachable from the
 * right-click entry, so its window behaviour and candidate ranking stay tested.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');

test('the opening gesture cannot immediately close its own window', () => {
  assert.match(source, /let ignoreBackdropClickUntil = 0;/);
  assert.match(source, /ignoreBackdropClickUntil = Date\.now\(\) \+ 450;/);
  assert.match(source, /shell\.backdrop\.addEventListener\('click', \(\) => \{\s*if \(Date\.now\(\) < ignoreBackdropClickUntil\) return;/);
});

test('high-res candidates are ranked before the thumbnail', () => {
  const info = source.slice(source.indexOf('function imageInfoFromElement('), source.indexOf('function imageInfoFromEvent('));
  const fullAttr = info.indexOf("'data-full'");
  const srcset = info.indexOf("parseImageSrcset(img.getAttribute('srcset')");
  const current = info.indexOf("const current = normalizeImageUrl(img.currentSrc");
  assert.ok(fullAttr > 0 && srcset > fullAttr && current > srcset, 'data-full -> srcset -> current order');
  assert.match(info, /url: list\[0\]/);
});

test('the right-click image entry still opens the viewer', () => {
  const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  assert.ok(background.includes('用 LinkDrag 查看高清图片'));
  assert.ok(background.includes("id: 'ldp-preview-image'"));
  assert.ok(source.includes('function imageInfoFromElement(img)'));
  assert.ok(source.includes("type === 'ldp:open-image'"));
});
