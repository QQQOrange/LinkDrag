'use strict';
/**
 * P2 rendering regression: the download center keeps its panel shell and
 * reuses task rows by jobId across 180 ms progress refreshes instead of
 * clearing the panel and rebuilding every button on each tick.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const CENTER = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');

function makeEl(tag, className, text) {
  return {
    tagName: String(tag || 'div').toUpperCase(),
    className: className || '',
    textContent: text == null ? '' : String(text),
    title: '', type: '', disabled: false, hidden: false,
    dataset: {}, style: {}, attributes: {}, children: [], listeners: {}, childElementCount: 0,
    appendChild(child) { this.children.push(child); this.childElementCount = this.children.length; return child; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {}, target: this }); },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }
  };
}

function classesOf(node) {
  return String(node.className || '').split(/\s+/).filter(Boolean);
}
function hasClass(node, name) { return classesOf(node).indexOf(name) >= 0; }
function findAll(node, className, out) {
  const list = out || [];
  for (const child of node.children || []) {
    if (hasClass(child, className)) list.push(child);
    findAll(child, className, list);
  }
  return list;
}
function findOne(node, className) { return findAll(node, className)[0] || null; }
function textOf(node) {
  if (node.textContent) return String(node.textContent);
  return (node.children || []).map(textOf).filter(Boolean).join(' ');
}

function centerEnv(records, history) {
  const win = {};
  const body = makeEl('div', 'panel-body');
  const panel = makeEl('div', 'panel');
  const state = { item: null, frames: 0, localized: 0 };
  const deps = {
    el: makeEl,
    panelFrame(item) {
      state.frames += 1;
      item.ui.panel.children = [];
      body.children = [];
      body.childElementCount = 0;
      return body;
    },
    openWindow: () => null,
    focusWindow: () => {},
    toastStandalone: () => {},
    downloadStandaloneItem: () => ({}),
    startDownloadJob: () => Promise.resolve({ ok: true }),
    pauseDownloadJob: () => {},
    resumeDownloadJob: () => {},
    cancelDownloadJob: () => {},
    revealDownloadFile: () => {},
    downloadStateLabel: record => record.label || record.state || '',
    records: () => records,
    getItem: () => state.item,
    setItem: item => { state.item = item; },
    refresh: () => {},
    history: () => history,
    clearHistory: () => {},
    loadHistory: () => {}
  };
  win.__LPS_DC_DEPS__ = deps;
  win.LinkDragI18N = { localizeTree: () => { state.localized += 1; } };
  new Function('window', CENTER)(win);
  const item = { closed: false, ui: { panel, win: makeEl('div', 'window') }, panelMode: '' };
  state.item = item;
  const render = () => win.__LPS_DC__.renderDownloadCenter(item);
  return { item, panel, body, render, state };
}

test('progress ticks update task rows in place without rebuilding the panel', () => {
  const records = [
    { jobId: 'r1', base: '正在下载的视频', state: 'running', percent: 10, label: '下载中' },
    { jobId: 'c1', base: 'P1', state: 'done', percent: 100, label: '完成', collectionKey: 'col:1', collectionTitle: '合集一', collectionIndex: 1, collectionTotal: 2 }
  ];
  const history = [];
  const env = centerEnv(records, history);
  env.render();
  assert.equal(env.state.frames, 1, 'panel shell is built once');
  const wrap = findOne(env.body, 'ldp-download-center');
  const firstRow = findAll(wrap, 'ldp-dl-task').find(node => hasClass(node, 'ldp-dl-collection') === false);
  const fill = findOne(firstRow, 'ldp-dl-task-fill');
  const cancel = findAll(firstRow, 'ldp-dl-action').find(button => textOf(button) === '取消');
  assert.equal(fill.style.width, '10%');
  const localizedAfterBuild = env.state.localized;

  // A progress tick: same state, new percent/label.
  records[0].percent = 57;
  records[0].label = '合并分片';
  env.render();
  assert.equal(env.state.frames, 1, 'a progress tick must not call panelFrame again');
  const sameRow = findAll(wrap, 'ldp-dl-task').find(node => hasClass(node, 'ldp-dl-collection') === false);
  assert.equal(sameRow, firstRow, 'the row node is reused across progress ticks');
  assert.equal(sameRow.dataset.state, 'running');
  assert.equal(findOne(sameRow, 'ldp-dl-task-fill').style.width, '57%');
  assert.equal(textOf(findOne(sameRow, 'ldp-dl-task-state')), '合并分片');
  assert.match(textOf(findOne(sameRow, 'ldp-dl-task-detail')), /合并分片 · 57%/);
  assert.equal(findAll(sameRow, 'ldp-dl-action').find(button => textOf(button) === '取消'), cancel,
    'action buttons keep their listeners');
  assert.equal(env.state.localized, localizedAfterBuild, 'pure text ticks need no re-localisation');

  // A structural change (state transition) replaces only that row.
  records[0].state = 'done';
  records[0].percent = 100;
  records[0].files = ['video.mp4'];
  env.render();
  assert.equal(env.state.frames, 1);
  const doneRow = findAll(wrap, 'ldp-dl-task').find(node => hasClass(node, 'ldp-dl-collection') === false);
  assert.notEqual(doneRow, firstRow, 'state transition rebuilds the row');
  assert.equal(doneRow.dataset.state, 'done');
  assert.deepEqual(findAll(doneRow, 'ldp-dl-action').map(textOf), ['打开文件', '所在文件夹']);
  assert.ok(env.state.localized > localizedAfterBuild, 'new nodes are localised once');
});

test('new, reordered and removed tasks reconcile by jobId without a full rebuild', () => {
  const records = [
    { jobId: 'a', base: '任务 A', state: 'running', percent: 5, label: '下载中' },
    { jobId: 'b', base: '任务 B', state: 'queued', percent: 0, label: '排队中' }
  ];
  const env = centerEnv(records, []);
  env.render();
  const wrap = findOne(env.body, 'ldp-download-center');
  const rowNames = () => wrap.children.filter(child => hasClass(child, 'ldp-dl-task')).map(row => textOf(findOne(row, 'ldp-dl-task-name')));
  assert.deepEqual(rowNames(), ['任务 A', '任务 B']);
  const rowA = wrap.children.filter(child => hasClass(child, 'ldp-dl-task'))[0];

  // Newest task is unshifted to the front; existing nodes are kept.
  records.unshift({ jobId: 'c', base: '任务 C', state: 'queued', percent: 0, label: '排队中' });
  env.render();
  assert.equal(env.state.frames, 1);
  assert.deepEqual(rowNames(), ['任务 C', '任务 A', '任务 B']);
  assert.equal(wrap.children.filter(child => hasClass(child, 'ldp-dl-task'))[1], rowA);

  // Removing the middle task leaves the others alone.
  records.splice(1, 1);
  env.render();
  assert.equal(env.state.frames, 1);
  assert.deepEqual(rowNames(), ['任务 C', '任务 B']);

  // Clearing everything brings the empty placeholder back in place.
  records.length = 0;
  env.render();
  const empty = findOne(wrap, 'ldp-dl-empty');
  assert.equal(empty.style.display, '');
  assert.equal(textOf(findOne(wrap, 'ldp-dl-center-count')), '暂无任务');
  assert.ok(wrap.children.indexOf(empty) >= 0, 'placeholder stays inside the panel root');
});

test('the history section only rebuilds when the history actually changes', () => {
  const records = [{ jobId: 'a', base: '任务 A', state: 'running', percent: 1, label: '下载中' }];
  const history = [];
  const env = centerEnv(records, history);
  env.render();
  const slot = findOne(env.body, 'ldp-dl-history-slot');
  const initial = slot.children[0];
  assert.match(textOf(initial), /还没有下载历史/);

  records[0].percent = 33;
  env.render();
  assert.equal(slot.children[0], initial, 'progress ticks do not touch the history section');

  history.push({ id: 'h1', title: '历史视频', qualityLabel: '1080P', finishedAt: Date.now(), files: [{ name: 'a.mp4', size: 1024 }] });
  env.render();
  const updated = slot.children[0];
  assert.notEqual(updated, initial, 'new history entries rebuild the section');
  assert.match(textOf(updated), /历史视频/);

  env.render();
  assert.equal(slot.children[0], updated, 'unchanged history is left alone');
});

test('download-center source keeps the keyed reconciliation helpers', () => {
  assert.match(CENTER, /function rowSignature\(record\)/);
  assert.match(CENTER, /row\._dlUpdate = next => \{/);
  assert.match(CENTER, /function reconcileTaskRows\(container, rows, list\)/);
  assert.match(CENTER, /function reconcileEntries\(container, anchor, map, entries, onToggle\)/);
  assert.match(CENTER, /const reusable = !!view && view\.item === item && view\.panel === panel/);
});
