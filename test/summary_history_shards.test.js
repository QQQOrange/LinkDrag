'use strict';
/* 总结历史分片存储：旧格式迁移、单条写入、40 条上限淘汰与删除。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const librarySource = fs.readFileSync(path.join(ROOT, 'extension', 'summary-library.js'), 'utf8');

const START = "  const SUMMARY_HISTORY_KEY = STORE + '_SUMMARY_HISTORY';";
const END = '  function summaryMarkdownDocument(record) {';

function historyEnv(options) {
  const opts = options || {};
  const start = source.indexOf(START);
  const end = source.indexOf(END, start);
  assert.ok(start >= 0 && end > start, 'summary history block must exist');
  const block = source.slice(start, end);
  const writes = [];
  const persisted = [];
  const removed = [];
  const cache = Object.assign({}, opts.cache || {});
  const state = { ready: opts.ready !== false };
  const readyQueue = [];
  const env = {
    STORE: 'ldp',
    HAS: { extStore: true },
    extCache: cache,
    extReady: state.ready,
    EXT: {
      storage: {
        local: {
          remove: (key, callback) => {
            removed.push(key);
            if (typeof callback === 'function') callback();
          },
        },
      },
      runtime: {},
    },
    location: { href: 'https://example.com/page' },
    document: { title: 'Doc title' },
    currentPageUrl: () => 'https://example.com/page',
    sanitizeSummaryAnswerText: text => String(text || ''),
    persistLocalMap: payload => { persisted.push(payload); return true; },
    writeStore: (key, value) => { writes.push([key, value]); cache[key] = value; return true; },
    isObj: value => !!value && typeof value === 'object' && !Array.isArray(value),
    whenStoreReady: fn => { if (env.extReady) fn(); else readyQueue.push(fn); },
  };
  const api = vm.runInNewContext(
    block + '\n;({ summaryHistoryList, saveSummaryHistory, deleteSummaryHistoryRecord, migrateSummaryHistory });',
    env
  );
  const setReady = value => {
    state.ready = value;
    env.extReady = value;
  };
  const runReady = () => {
    setReady(true);
    const queue = readyQueue.splice(0);
    for (const fn of queue) fn();
    return queue.length;
  };
  return { api, env, cache, writes, persisted, removed, setReady, runReady, readyQueue };
}

function record(id, index, answer) {
  return {
    id: id,
    type: 'page',
    title: 'Title ' + index,
    url: 'https://example.com/' + index,
    date: '2026-01-01T00:00:00.000Z',
    answer: answer || ('answer-' + index + '-' + 'x'.repeat(40)),
  };
}

test('legacy array history is migrated once into an id index plus per-record shards', () => {
  const legacy = [record('sum-a', 1), record('sum-b', 2)];
  const env = historyEnv({ cache: { ldp_SUMMARY_HISTORY: legacy } });
  const list = env.api.summaryHistoryList();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'sum-a');
  assert.equal(list[1].answer, record('sum-b', 2).answer);
  assert.equal(env.persisted.length, 1, 'migration persists everything in one batched set()');
  const payload = env.persisted[0];
  assert.deepEqual(Array.from(payload.ldp_SUMMARY_HISTORY), ['sum-a', 'sum-b']);
  assert.equal(payload['ldp_SUMMARY_HISTORY_E_sum-a'].title, 'Title 1');
  assert.equal(payload['ldp_SUMMARY_HISTORY_E_sum-b'].title, 'Title 2');
  assert.equal(env.writes.length, 0, 'migration must not issue per-key writes');
  // Second access must not migrate (or write) again.
  env.api.summaryHistoryList();
  assert.equal(env.persisted.length, 1);
});

test('legacy migration mints ids for entries without one and caps the history at 40', () => {
  const legacy = [];
  for (let i = 0; i < 45; i += 1) {
    const rec = record('', i);
    delete rec.id;
    legacy.push(rec);
  }
  const env = historyEnv({ cache: { ldp_SUMMARY_HISTORY: legacy } });
  const list = env.api.summaryHistoryList();
  assert.equal(list.length, 40, 'only the newest 40 legacy records are kept');
  assert.equal(list[0].title, 'Title 0');
  assert.equal(list[39].title, 'Title 39');
  const payload = env.persisted[0];
  assert.equal(payload.ldp_SUMMARY_HISTORY.length, 40);
  assert.equal(typeof payload.ldp_SUMMARY_HISTORY[0], 'string');
  assert.ok(payload['ldp_SUMMARY_HISTORY_E_' + payload.ldp_SUMMARY_HISTORY[0]]);
  assert.equal(Object.keys(payload).length, 41);
});

test('saving writes only the new record shard plus the light id index', () => {
  const env = historyEnv({
    cache: {
      ldp_SUMMARY_HISTORY: ['sum-old'],
      'ldp_SUMMARY_HISTORY_E_sum-old': record('sum-old', 0),
    },
  });
  env.api.saveSummaryHistory({ aiAnswer: 'fresh summary answer text that is long enough', title: 'New title' });
  assert.equal(env.writes.length, 2, 'one shard write + one index write, never the whole history');
  const shardKey = env.writes[0][0];
  const shard = env.writes[0][1];
  assert.ok(shardKey.indexOf('ldp_SUMMARY_HISTORY_E_') === 0, 'record goes to its own shard key');
  assert.equal(shard.title, 'New title');
  assert.equal(shard.url, 'https://example.com/page');
  assert.equal(shard.type, 'page');
  assert.equal(shard.answer, 'fresh summary answer text that is long enough');
  assert.equal(env.writes[1][0], 'ldp_SUMMARY_HISTORY');
  const ids = Array.from(env.writes[1][1]);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], shard.id);
  assert.equal(ids[1], 'sum-old');
  const list = env.api.summaryHistoryList();
  assert.equal(list.length, 2);
  assert.equal(list[0].title, 'New title');
  assert.equal(list[1].id, 'sum-old');
});

test('re-saving the same url and answer refreshes the entry and cleans up the replaced shard', () => {
  const env = historyEnv();
  const item = { aiAnswer: 'the exact same summary answer text', title: 'Same', originalUrl: 'https://example.com/same' };
  env.api.saveSummaryHistory(item);
  const firstKey = env.writes[0][0];
  env.api.saveSummaryHistory(item);
  const list = env.api.summaryHistoryList();
  assert.equal(list.length, 1, 'duplicate url+answer must not accumulate');
  assert.notEqual(env.writes[2][0], firstKey, 'the refreshed entry gets a new id');
  assert.equal(env.removed.length, 1);
  assert.equal(env.removed[0], firstKey, 'the replaced shard key is removed');
});

test('history is capped at 40 records and evicted shards are deleted', () => {
  const cache = { ldp_SUMMARY_HISTORY: [], 'ldp_SUMMARY_HISTORY_E_sum-old': record('sum-old', 99) };
  const ids = [];
  for (let i = 0; i < 39; i += 1) {
    const id = 'sum-' + i;
    ids.push(id);
    cache['ldp_SUMMARY_HISTORY_E_' + id] = record(id, i);
  }
  ids.push('sum-old');
  cache.ldp_SUMMARY_HISTORY = ids;   // 40 existing records, oldest last
  const env = historyEnv({ cache });
  env.api.saveSummaryHistory({ aiAnswer: 'a brand new summary answer long enough to save', title: 'Fresh' });
  const index = Array.from(env.writes[1][1]);
  assert.equal(index.length, 40);
  assert.equal(index[0], env.writes[0][1].id);
  assert.equal(index[39], 'sum-38', 'the 40th record survives, the oldest falls off');
  assert.deepEqual(Array.from(env.removed), ['ldp_SUMMARY_HISTORY_E_sum-old']);
  assert.equal(env.api.summaryHistoryList().length, 40);
});

test('deleteSummaryHistoryRecord drops the id from the index and removes its shard', () => {
  const cache = { ldp_SUMMARY_HISTORY: ['sum-a', 'sum-b'], 'ldp_SUMMARY_HISTORY_E_sum-a': record('sum-a', 1), 'ldp_SUMMARY_HISTORY_E_sum-b': record('sum-b', 2) };
  const env = historyEnv({ cache });
  env.api.deleteSummaryHistoryRecord('sum-a');
  assert.equal(env.writes.length, 1);
  assert.equal(env.writes[0][0], 'ldp_SUMMARY_HISTORY');
  assert.deepEqual(Array.from(env.writes[0][1]), ['sum-b']);
  assert.deepEqual(Array.from(env.removed), ['ldp_SUMMARY_HISTORY_E_sum-a']);
  const list = env.api.summaryHistoryList();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'sum-b');
});

test('a save before the extension store is ready is deferred instead of clobbering history', () => {
  const env = historyEnv({ ready: false });
  env.api.saveSummaryHistory({ aiAnswer: 'early summary answer that arrives before storage is ready', title: 'Early' });
  assert.equal(env.writes.length, 0, 'nothing is written while the store is still loading');
  assert.equal(env.readyQueue.length, 1);
  assert.equal(env.runReady(), 1);
  assert.equal(env.writes.length, 2);
  assert.equal(env.api.summaryHistoryList().length, 1);
});

test('short answers are not stored', () => {
  const env = historyEnv();
  env.api.saveSummaryHistory({ aiAnswer: 'too short', title: 'Tiny' });
  assert.equal(env.writes.length, 0);
  assert.equal(env.readyQueue.length, 0);
});

test('summary library deletes through the sharded helper and the content script injects it', () => {
  assert.match(source, /deleteSummaryRecord:\s*deleteSummaryHistoryRecord/);
  assert.match(librarySource, /deleteSummaryRecord/);
  assert.match(librarySource, /typeof deleteSummaryRecord === 'function'/);
});
