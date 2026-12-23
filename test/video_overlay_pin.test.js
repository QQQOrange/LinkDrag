'use strict';
/**
 * v5.3.5: the video overlay is hidden by default and only appears when the
 * pointer reaches the top-right corner of the player.  Leaving that corner
 * hides it again after about a second.  These tests pin the hotspot geometry
 * and the source contract; the real-browser behaviour is covered by
 * probe/video_hover_e2e.js.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { functionSlice } = require('./source_slice.js');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');

function fakeVideo(left, top, width, height, extra) {
  const rect = { left, top, right: left + width, bottom: top + height, width, height };
  return Object.assign({
    isConnected: true,
    rect,
    getBoundingClientRect: () => rect
  }, extra || {});
}

function sandboxFor(videos) {
  return {
    document: { querySelectorAll: () => videos },
    isVideoSummaryEligible: video => video.eligible !== false,
    videoAIRect: video => video.rect,
    videoAIInCorner: (rect, x, y) => cornerRect(rect) &&
      x >= cornerRect(rect).left && x <= cornerRect(rect).right &&
      y >= cornerRect(rect).top && y <= cornerRect(rect).bottom
  };
}

const cornerFn = vm.runInNewContext(
  '(' + functionSlice(source, 'videoAICornerRect').trim() + ')', {}
);

function cornerRect(rect) { return rect ? cornerFn(rect) : null; }

function cornerPicker(videos) {
  return vm.runInNewContext(
    '(' + functionSlice(source, 'videoAtCorner').trim() + ')',
    sandboxFor(videos)
  );
}

test('the hotspot is the top-right corner of the measured player box', () => {
  const corner = cornerRect({ left: 16, top: 68, right: 952, bottom: 594, width: 936, height: 526 });
  assert.equal(corner.width, 374);
  assert.equal(corner.height, 116);
  assert.equal(corner.left, 578);
  assert.equal(corner.top, 68);
  assert.equal(corner.right, 952);
  assert.equal(corner.bottom, 184);
});

test('small players still get a usable hotspot', () => {
  const corner = cornerRect({ left: 0, top: 0, right: 300, bottom: 169, width: 300, height: 169 });
  assert.equal(corner.width, 220);
  assert.equal(corner.height, 84);
  assert.equal(corner.left, 80);
});

test('only a pointer inside the corner selects the player', () => {
  const video = fakeVideo(16, 68, 936, 526);
  const pick = cornerPicker([video]);
  assert.equal(pick(940, 80), video, 'top-right corner');
  assert.equal(pick(700, 120), video, 'just inside the left edge of the hotspot');
  assert.equal(pick(500, 300), null, 'middle of the player');
  assert.equal(pick(940, 300), null, 'below the hotspot');
  assert.equal(pick(560, 80), null, 'left of the hotspot');
  assert.equal(pick(940, 40), null, 'above the player');
});

test('the largest eligible player wins when corners overlap', () => {
  const big = fakeVideo(0, 0, 1200, 700);
  const small = fakeVideo(600, 0, 400, 240);
  const pick = cornerPicker([small, big]);
  assert.equal(pick(1180, 40), big);
  const hidden = fakeVideo(0, 0, 1200, 700, { eligible: false });
  assert.equal(cornerPicker([hidden])(1180, 40), null);
});

test('the overlay is hover-only: no scan timer, no pin state', () => {
  assert.doesNotMatch(source, /videoAIPin/);
  assert.doesNotMatch(source, /scanVisibleVideo/);
  assert.doesNotMatch(source, /primaryVideoForOverlay/);
  assert.match(source, /function showVideoAI\(video\) \{/);
  assert.match(source, /showVideoAI\(hovered\)/);
  assert.match(source, /videoAtCorner\(event\.clientX, event\.clientY\)/);
});

test('a pointer that left the corner closes the overlay', () => {
  assert.match(source,
    /if \(videoAIPointer\.x >= 0 && !videoAIInCorner\(rect, videoAIPointer\.x, videoAIPointer\.y\)\) \{ hideVideoAI\(\); return; \}/);
});

test('leaving the corner hides immediately; the buttons add one frame of grace', () => {
  const install = functionSlice(source, 'installVideoSummary');
  assert.match(install, /now - videoAIHoverProbeAt <= 120/);
  // v5.3.8: the one-second lingering made the overlay feel stuck.
  assert.match(install, /\}, 120\);/);
  assert.equal((source.match(/setTimeout\(hideVideoAI, 140\)/g) || []).length, 2);
  assert.doesNotMatch(install, /addEventListener\('mouseover'/);
  assert.doesNotMatch(install, /addEventListener\('mouseout'/);
});

/** The player can park the <video> outside its own box (YouTube does this
 *  while paused), so the overlay must measure the shell, not the element. */
function shellRectFor(video, width, height) {
  return vm.runInNewContext(
    '(' + functionSlice(source, 'videoShellRect').trim() + ')',
    { window: { innerWidth: width, innerHeight: height } }
  )(video);
}

function elem(rect, parent) {
  const box = {
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height
  };
  return { getBoundingClientRect: () => box, parentElement: parent || null };
}

test('a video parked above its player measures the player box', () => {
  const player = elem({ left: 16, top: 68, width: 936, height: 526 });
  const wrap = elem({ left: 16, top: 68, width: 936, height: 0 }, player);
  const video = elem({ left: 16, top: -458, width: 936, height: 526 }, wrap);
  const rect = shellRectFor(video, 1366, 903);
  assert.equal(rect.top, 68);
  assert.equal(rect.height, 526);
});

test('a fully visible video keeps its own box', () => {
  const video = elem({ left: 41, top: 168, width: 889, height: 500 });
  const rect = shellRectFor(video, 1366, 903);
  assert.equal(rect.top, 168);
  assert.equal(rect.width, 889);
});

test('no plausible ancestor leaves the raw box', () => {
  const huge = elem({ left: 0, top: 0, width: 2000, height: 1400 });
  const video = elem({ left: 100, top: -400, width: 320, height: 180 }, huge);
  const rect = shellRectFor(video, 1366, 903);
  assert.equal(rect.top, -400);
  assert.equal(rect.width, 320);
});
