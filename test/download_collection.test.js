'use strict';
/**
 * Collection download tasks fold into one collapsible parent row in the
 * download center:
 *  - metadata flows descriptor -> downloadMetaFor -> startDownloadJob record;
 *  - records sharing a collectionKey render as one parent group, collapsed by
 *    default, and clicking it reveals the individual part rows;
 *  - single downloads keep their flat row unchanged.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const CENTER = fs.readFileSync(path.join(ROOT, 'extension', 'download-center.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');

/* -------------------------------------------------------------------------- */
/* content script: collection metadata                                         */
/* -------------------------------------------------------------------------- */

function collectionMetaFor(descriptor, partIndex, host) {
  const body = functionSlice(CONTENT, 'collectionMetaFor');
  // eslint-disable-next-line no-new-func
  return new Function('location', body + '\nreturn collectionMetaFor;')({ hostname: host || 'www.bilibili.com' })(descriptor, partIndex);
}

test('collectionMetaFor returns null for single clips and missing titles', () => {
  assert.equal(collectionMetaFor({ parts: [{ title: 'only' }], collectionTitle: '合集' }, 1), null);
  assert.equal(collectionMetaFor({ parts: [{}, {}], collectionTitle: '  ' }, 1), null);
  assert.equal(collectionMetaFor(null, 1), null);
});

test('collectionMetaFor carries key, title, part index and total', () => {
  const meta = collectionMetaFor({
    parts: [{}, {}, {}],
    partIndex: 2,
    collectionTitle: '职场干货合集',
    collectionKey: 'douyin-mix:7123456789012345678'
  }, 2);
  assert.deepEqual(meta, { key: 'douyin-mix:7123456789012345678', title: '职场干货合集', index: 2, total: 3 });
});

test('collectionMetaFor derives a key from host + title when the site did not supply one', () => {
  const meta = collectionMetaFor({
    parts: [{}, {}],
    collectionTitle: '某合集',
    partIndex: 1
  }, 0, 'www.bilibili.com');
  assert.equal(meta.key, 'www.bilibili.com:某合集');
  assert.equal(meta.index, 1, 'missing index defaults to the part index / 1st part');
  assert.equal(meta.total, 2);
});

test('collectionMetaFor clamps oversized keys and titles', () => {
  const meta = collectionMetaFor({
    parts: [{}, {}],
    collectionTitle: 'T'.repeat(200),
    collectionKey: 'K'.repeat(300),
    partIndex: 1
  }, 1);
  assert.equal(meta.title.length, 120);
  assert.equal(meta.key.length, 160);
});

test('downloadMetaFor attaches collection metadata only for multi-part descriptors', () => {
  const body = functionSlice(CONTENT, 'downloadMetaFor');
  assert.match(body, /const collection = collectionMetaFor\(descriptor, partIndex\);/);
  assert.match(body, /if \(collection\) meta\.collection = collection;/);
  const start = functionSlice(CONTENT, 'startDownloadJob');
  assert.match(start, /collectionKey: collection \? String\(collection\.key \|\| ''\)\.slice\(0, 160\) : '',/);
  assert.match(start, /collectionTitle: collection \? String\(collection\.title \|\| ''\)\.slice\(0, 120\) : '',/);
  assert.match(start, /collectionIndex: collection \? \(Number\(collection\.index\) \|\| 0\) : 0,/);
  assert.match(start, /collectionTotal: collection \? \(Number\(collection\.total\) \|\| 0\) : 0,/);
  assert.match(start, /collection: collection, pageUrl: String\(opts\.pageUrl \|\| ''\), fileName/);
  const retry = functionSlice(CONTENT, 'retryDownloadRecord');
  assert.match(retry, /if \(record\.collectionKey\) \{\s*meta\.collection = \{/);
  assert.match(retry, /title: String\(record\.collectionTitle \|\| record\.title \|\| '合集'\)\.slice\(0, 120\),/);
});

/* -------------------------------------------------------------------------- */
/* download center: grouped rows                                               */
/* -------------------------------------------------------------------------- */

function makeEl(tag, className, text) {
  const node = {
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
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; }
    }
  };
  return node;
}

function classesOf(node) {
  return String(node.className || '').split(/\s+/).filter(Boolean);
}
function hasClass(node, name) {
  return classesOf(node).indexOf(name) >= 0;
}
function findAll(node, className, out) {
  const list = out || [];
  for (const child of node.children || []) {
    if (hasClass(child, className)) list.push(child);
    findAll(child, className, list);
  }
  return list;
}
function findOne(node, className) {
  return findAll(node, className)[0] || null;
}
function textOf(node) {
  if (node.textContent) return String(node.textContent);
  return (node.children || []).map(textOf).filter(Boolean).join(' ');
}

function centerEnv(records) {
  const win = {};
  const body = makeEl('div', 'panel-body');
  const panel = makeEl('div', 'panel');
  const state = { item: null };
  const deps = {
    el: makeEl,
    panelFrame(item) {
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
    downloadStateLabel: (record) => record.label || record.state || '',
    records: () => records,
    getItem: () => state.item,
    setItem: (item) => { state.item = item; },
    refresh: () => {},
    history: () => [],
    clearHistory: () => {},
    loadHistory: () => {}
  };
  win.__LPS_DC_DEPS__ = deps;
  // eslint-disable-next-line no-new-func
  new Function('window', CENTER)(win);
  const item = {
    closed: false,
    ui: { panel, win: makeEl('div', 'window') },
    panelMode: ''
  };
  state.item = item;
  const render = () => win.__LPS_DC__.renderDownloadCenter(item);
  return { item, panel, body, render, win };
}

function sampleRecords() {
  return [
    { jobId: 's1', base: '单视频', title: '单视频', state: 'done', percent: 100, label: '完成' },
    {
      jobId: 'a1', base: 'P1 第一集', state: 'done', percent: 100, label: '完成',
      collectionKey: 'bilibili:合集A', collectionTitle: '合集A', collectionIndex: 1, collectionTotal: 3
    },
    {
      jobId: 'a2', base: 'P2 第二集', state: 'running', percent: 40, label: '下载中',
      collectionKey: 'bilibili:合集A', collectionTitle: '合集A', collectionIndex: 2, collectionTotal: 3
    },
    {
      jobId: 'b1', base: '博主视频1', state: 'failed', percent: 0, error: '解析失败',
      collectionKey: 'douyin-user:X', collectionTitle: '博主全部视频', collectionIndex: 1, collectionTotal: 2
    },
    {
      jobId: 'b2', base: '博主视频2', state: 'cancelled', percent: 0,
      collectionKey: 'douyin-user:X', collectionTitle: '博主全部视频', collectionIndex: 2, collectionTotal: 2
    },
    {
      jobId: 'a3', base: 'P3 第三集', state: 'done', percent: 100, label: '完成',
      collectionKey: 'bilibili:合集A', collectionTitle: '合集A', collectionIndex: 3, collectionTotal: 3
    }
  ];
}

test('the download center groups collection tasks and keeps single downloads flat', () => {
  const records = sampleRecords();
  const env = centerEnv(records);
  env.render();
  assert.ok(env.item.ui.win.classList, 'download-standalone class is applied through classList');
  const rows = findOne(env.body, 'ldp-download-center');
  assert.ok(rows, 'download center root renders');
  const topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  assert.equal(topTasks.length, 3, 'one single row + two collection parents');
  // Preserve first-appearance order: single, then collection A, then collection B.
  assert.equal(hasClass(topTasks[0], 'ldp-dl-collection'), false);
  assert.equal(textOf(findOne(topTasks[0], 'ldp-dl-task-name')), '单视频');
  assert.equal(hasClass(topTasks[1], 'ldp-dl-collection'), true);
  assert.equal(topTasks[1].dataset.collection, 'bilibili:合集A');
  assert.equal(hasClass(topTasks[2], 'ldp-dl-collection'), true);
  assert.equal(topTasks[2].dataset.collection, 'douyin-user:X');
  // Collection A also contains the trailing a3 record that appears after B in the raw list.
  assert.equal(textOf(findOne(topTasks[1], 'ldp-dl-collection-count')), '3 项');
  assert.equal(textOf(findOne(topTasks[2], 'ldp-dl-collection-count')), '2 项');
});

test('collection parents are collapsed by default and show aggregated progress', () => {
  const records = sampleRecords();
  const env = centerEnv(records);
  env.render();
  const rows = findOne(env.body, 'ldp-download-center');
  const topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  const groupA = topTasks[1];
  const groupB = topTasks[2];
  assert.equal(groupA.dataset.expanded, '0');
  assert.equal(groupA.dataset.state, 'running');
  const headA = findOne(groupA, 'ldp-dl-collection-head');
  assert.equal(headA.getAttribute('aria-expanded'), 'false');
  assert.equal(textOf(findOne(headA, 'ldp-dl-collection-caret')), '▸');
  assert.equal(textOf(findOne(headA, 'ldp-dl-task-name')), '合集A');
  assert.equal(textOf(findOne(headA, 'ldp-dl-task-state')), '下载中 · 已完成 2/3');
  const fillA = findOne(groupA, 'ldp-dl-task-fill');
  assert.equal(fillA.style.width, '80%', '(100 + 40 + 100) / 3 rounded');
  assert.equal(findOne(groupA, 'ldp-dl-collection-items'), null, 'collapsed group renders no child rows');
  assert.equal(findAll(groupA, 'ldp-dl-task').length, 0, 'no nested task rows exist while collapsed');

  // Group B: one failed, one cancelled -> failed summary, no active work.
  assert.equal(groupB.dataset.state, 'failed');
  const headB = findOne(groupB, 'ldp-dl-collection-head');
  assert.equal(textOf(findOne(headB, 'ldp-dl-task-name')), '博主全部视频');
  assert.equal(textOf(findOne(headB, 'ldp-dl-task-state')), '已完成 0/2 · 失败 1 · 已取消 1');
  assert.equal(findOne(groupB, 'ldp-dl-collection-items'), null);
});

test('clicking a collection parent expands its part rows and clicking again collapses them', () => {
  const records = sampleRecords();
  const env = centerEnv(records);
  env.render();
  let rows = findOne(env.body, 'ldp-download-center');
  let topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  const headA = findOne(topTasks[1], 'ldp-dl-collection-head');
  headA.click();
  // The click re-rendered the panel from the same records.
  rows = findOne(env.body, 'ldp-download-center');
  topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  const groupA = topTasks[1];
  assert.equal(groupA.dataset.expanded, '1');
  assert.equal(findOne(groupA, 'ldp-dl-collection-head').getAttribute('aria-expanded'), 'true');
  assert.equal(textOf(findOne(groupA, 'ldp-dl-collection-caret')), '▾');
  const itemsA = findOne(groupA, 'ldp-dl-collection-items');
  assert.ok(itemsA, 'expanded group renders its item container');
  assert.equal(itemsA.getAttribute('role'), 'group');
  const childRows = itemsA.children.filter(child => hasClass(child, 'ldp-dl-task'));
  assert.equal(childRows.length, 3);
  assert.deepEqual(childRows.map(row => textOf(findOne(row, 'ldp-dl-task-name'))), ['P1 第一集', 'P2 第二集', 'P3 第三集']);
  assert.deepEqual(childRows.map(row => row.dataset.state), ['done', 'running', 'done']);
  // Each child keeps its own actions.
  assert.ok(findOne(childRows[1], 'ldp-dl-task-actions'), 'running part keeps pause/cancel actions');
  const actionLabels = findAll(childRows[1], 'ldp-dl-action').map(textOf);
  assert.deepEqual(actionLabels, ['暂停', '取消']);
  // Group B stays collapsed.
  assert.equal(topTasks[2].dataset.expanded, '0');
  assert.equal(findOne(topTasks[2], 'ldp-dl-collection-items'), null);

  // Collapse again.
  findOne(groupA, 'ldp-dl-collection-head').click();
  rows = findOne(env.body, 'ldp-download-center');
  topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  assert.equal(topTasks[1].dataset.expanded, '0');
  assert.equal(findOne(topTasks[1], 'ldp-dl-collection-items'), null);
});

test('expanding one collection does not expand another and state survives re-render', () => {
  const records = sampleRecords();
  const env = centerEnv(records);
  env.render();
  let rows = findOne(env.body, 'ldp-download-center');
  let topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  findOne(topTasks[2], 'ldp-dl-collection-head').click();
  // Re-render for an unrelated progress tick.
  env.render();
  rows = findOne(env.body, 'ldp-download-center');
  topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  assert.equal(topTasks[1].dataset.expanded, '0', 'still-collapsed sibling stays collapsed');
  assert.equal(topTasks[2].dataset.expanded, '1', 'expanded group remembers its state across renders');
  const itemsB = findOne(topTasks[2], 'ldp-dl-collection-items');
  assert.equal(itemsB.children.length, 2);
  assert.deepEqual(itemsB.children.map(row => row.dataset.state), ['failed', 'cancelled']);
  assert.deepEqual(findAll(itemsB.children[0], 'ldp-dl-action').map(textOf), ['重试']);
});

test('a collection with a single started part still folds into its parent row', () => {
  const records = [{
    jobId: 'c1', base: 'P1 第一集', state: 'queued', percent: 0, label: '排队中',
    collectionKey: 'bilibili:只有一集已开始', collectionTitle: '只有一集已开始', collectionIndex: 1, collectionTotal: 5
  }];
  const env = centerEnv(records);
  env.render();
  const rows = findOne(env.body, 'ldp-download-center');
  const topTasks = rows.children.filter(child => hasClass(child, 'ldp-dl-task'));
  assert.equal(topTasks.length, 1);
  assert.equal(hasClass(topTasks[0], 'ldp-dl-collection'), true);
  assert.equal(topTasks[0].dataset.state, 'running');
  assert.equal(topTasks[0].dataset.expanded, '0');
  assert.equal(textOf(findOne(topTasks[0], 'ldp-dl-collection-count')), '1 项');
  // Collapsing a queued child never hides its cancel action once expanded.
  findOne(topTasks[0], 'ldp-dl-collection-head').click();
  const expanded = findOne(env.body, 'ldp-dl-collection-items');
  assert.deepEqual(findAll(expanded.children[0], 'ldp-dl-action').map(textOf), ['取消']);
});

test('collection fold styles exist for the parent row, caret and item list', () => {
  assert.match(CSS, /\.ldp-dl-collection\{padding:0!important;gap:0!important;overflow:hidden\}/);
  assert.match(CSS, /\.ldp-dl-collection-head\{display:flex;align-items:center;gap:8px;width:100%/);
  assert.match(CSS, /\.ldp-dl-collection-caret\{/);
  assert.match(CSS, /\.ldp-dl-collection-count\{/);
  assert.match(CSS, /\.ldp-dl-collection-items\{display:flex;flex-direction:column;gap:8px;/);
});
