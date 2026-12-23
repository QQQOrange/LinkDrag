'use strict';
/**
 * v5.3.37: image dragging is gone — only links start a preview gesture.
 * Dropping a picture must stay a native browser drag.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const popup = fs.readFileSync(path.join(ROOT, 'extension', 'popup.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'extension', 'popup.html'), 'utf8');

test('the image-drag code is deleted, not merely gated', () => {
  for (const dead of ['IMAGE_DRAG_ENABLED', 'IMAGE_DRAG_THRESHOLD', 'imageDragPreview',
    'imagePointerDrag', 'childImageDrag', 'sendChildImage', 'openImagePreview',
    'lastImagePreviewAt',
    'probeImageWidth', 'verifyOriginalCandidate', 'imageDragProbe']) {
    assert.ok(!source.includes(dead), dead + ' must be gone');
  }
  // The viewer itself stays, and the right-click snapshot still needs these two
  // helpers — they are no longer drag entry points.
  assert.ok(source.includes('function imageInfoFromElement(img)'));
  assert.ok(source.includes('function imageInfoFromEvent(event)'));
  assert.ok(!source.includes('openImagePreview'));
  assert.ok(!source.includes("type: 'openImage'"));
  assert.ok(source.includes("type === 'ldp:open-image'"));
});

test('only links can start a preview drag', () => {
  assert.ok(source.includes("const previewSource = target && target.closest && target.closest('a[href]');"));
  assert.ok(!source.includes("target.closest('a[href],img')"));
});

test('the toggle is gone from settings and the popup', () => {
  assert.ok(!source.includes("['imageDragPreview', '拖拽图片时预览高清原图', 'checkbox']"));
  assert.ok(!popup.includes('imageDragPreview'));
  assert.ok(!html.includes('imageDragPreview'));
  // The help text no longer promises image dragging.
  assert.ok(!source.includes('按住图片直接拖动，不再打开缩略网页'));
  assert.ok(source.includes('图片拖拽已下线'));
});
