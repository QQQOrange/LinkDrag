'use strict';
/**
 * Douyin collections (mix) and creator video lists:
 *  - a compilation tab URL resolves to its mix (from the opened clip's
 *    mix_info, the hydrated page state, or the clip detail endpoint);
 *  - a creator "video" tab resolves to that creator's whole post list;
 *  - list pages are paginated, de-duplicated, cached and reused per part;
 *  - readDouyin({ partIndex }) resolves that exact part instead of the page clip.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { functionSlice, constSlice } = require('./source_slice');

const ROOT = path.resolve(__dirname, '..');
const SITE_HOOK = fs.readFileSync(path.join(ROOT, 'extension', 'site_hook.js'), 'utf8');

const SEC_UID = 'MS4wLjABAAAA_jJbPP6-mD--Tjh5qDwPqsTyCbdr_SRUqsWmAnsk24PPNnOJqbj2_aczvRHrezvI';
const MODAL_ID = '7722053490805116196';
const MIX_ID = '7123456789012345678';
const COMPILATION_URL = 'https://www.douyin.com/user/' + SEC_UID
  + '?from_tab_name=main&modal_id=' + MODAL_ID + '&showSubTab=compilation&vid=' + MODAL_ID;
const VIDEO_TAB_URL = 'https://www.douyin.com/user/' + SEC_UID
  + '?from_tab_name=main&showSubTab=video&vid=' + MODAL_ID;

function aweme(id, desc, options) {
  const opts = options || {};
  const bitrates = opts.bitrates === undefined ? [1080, 720] : opts.bitrates;
  const item = {
    aweme_id: id,
    desc: desc || ('作品 ' + id),
    video: {
      duration: 21000,
      bit_rate: bitrates.map((height, index) => ({
        gear_name: 'normal_' + height + '_' + index,
        bit_rate: 3000000 - index * 500000,
        width: Math.round(height * 16 / 9),
        height,
        play_addr: {
          width: Math.round(height * 16 / 9),
          height,
          url_list: ['https://v.douyin.com/' + id + '-' + height + '.mp4']
        }
      }))
    }
  };
  if (opts.author) item.author = { nickname: opts.author, sec_uid: SEC_UID };
  if (opts.mix) item.mix_info = opts.mix;
  return item;
}

function collectionEnv(options) {
  const opts = options || {};
  const script = [
    constSlice(SITE_HOOK, 'DOUYIN_WEB_API'),
    constSlice(SITE_HOOK, 'douyinScopeCache'),
    functionSlice(SITE_HOOK, 'douyinCachedAweme'),
    functionSlice(SITE_HOOK, 'douyinCookie'),
    functionSlice(SITE_HOOK, 'fetchDouyinDetail'),
    functionSlice(SITE_HOOK, 'douyinWebParams'),
    functionSlice(SITE_HOOK, 'douyinApiGet'),
    functionSlice(SITE_HOOK, 'douyinRememberAweme'),
    functionSlice(SITE_HOOK, 'douyinScopeCached'),
    functionSlice(SITE_HOOK, 'douyinScopePart'),
    functionSlice(SITE_HOOK, 'douyinMixName'),
    functionSlice(SITE_HOOK, 'douyinMixParts'),
    functionSlice(SITE_HOOK, 'douyinUserParts'),
    functionSlice(SITE_HOOK, 'douyinModalAwemeId'),
    functionSlice(SITE_HOOK, 'douyinUserTitle'),
    functionSlice(SITE_HOOK, 'douyinScopeTarget'),
    functionSlice(SITE_HOOK, 'douyinResolveScope'),
    functionSlice(SITE_HOOK, 'douyinApplyScope'),
    functionSlice(SITE_HOOK, 'douyinAttachScope'),
    functionSlice(SITE_HOOK, 'douyinReadPart')
  ].join('\n');
  const win = {
    __LPS_DOUYIN_AWEME_CACHE__: opts.cache || {},
    __LPS_GENERATE_A_BOGUS__: (query) => 'SIG-' + query.length
  };
  const calls = [];
  const fetchStub = async (url) => {
    calls.push(String(url));
    const payload = opts.route ? opts.route(new URL(String(url))) : null;
    if (payload === undefined || payload === null) throw new Error('unexpected fetch ' + url);
    if (typeof payload === 'string') return { text: async () => payload };
    return { text: async () => JSON.stringify(payload) };
  };
  const page = { detail: opts.pageDetail || null };
  // eslint-disable-next-line no-new-func
  const built = new Function(
    'window', 'location', 'document', 'navigator', 'fetch', 'URLSearchParams',
    'douyinAwemeId', 'douyinPageAweme', 'douyinDescriptor', 'text', 'findDeep',
    script + '\nreturn { douyinScopeTarget, douyinResolveScope, douyinApplyScope, douyinAttachScope, douyinReadPart, douyinMixParts, douyinUserParts, douyinModalAwemeId };'
  )(
    win,
    { href: opts.href || 'https://www.douyin.com/' },
    { cookie: opts.cookie || 'webid=web-1; msToken=tok-1; uifid=ui-1' },
    { userAgent: 'UA-Test/1.0' },
    fetchStub,
    URLSearchParams,
    (url) => {
      const value = String(url || '');
      const match = value.match(/\/(?:video|note)\/(\d{8,})/) || value.match(/[?&](?:modal_id|vid|aweme_id)=(\d{8,})/);
      return match ? match[1] : '';
    },
    () => page.detail,
    (detail, url) => ({
      ok: true,
      site: 'douyin',
      videoId: String(detail.aweme_id || ''),
      title: String(detail.desc || ''),
      author: String((detail.author && detail.author.nickname) || ''),
      duration: Math.round((Number(detail.video && detail.video.duration) || 0) / 1000),
      url: url || ''
    }),
    (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim(),
    () => null
  );
  return { ...built, calls, win, page };
}

/* -------------------------------------------------------------------------- */
/* target detection                                                            */
/* -------------------------------------------------------------------------- */

test('compilation tab: a clip with mix_info resolves to its Douyin mix', () => {
  const env = collectionEnv({});
  const detail = aweme(MODAL_ID, '首集', { mix: { mix_id: MIX_ID, mix_name: '职场干货合集' } });
  assert.deepEqual(env.douyinScopeTarget(COMPILATION_URL, detail), {
    kind: 'mix', id: MIX_ID, needsMix: false
  });
});

test('compilation tab without mix info keeps the creator and asks to resolve the mix', () => {
  const env = collectionEnv({});
  assert.deepEqual(env.douyinScopeTarget(COMPILATION_URL, null), {
    kind: 'user', id: SEC_UID, needsMix: true
  });
});

test('creator video tab resolves to the creator whole-video list', () => {
  const env = collectionEnv({});
  assert.deepEqual(env.douyinScopeTarget(VIDEO_TAB_URL, aweme(MODAL_ID, '随便一个作品')), {
    kind: 'user', id: SEC_UID, needsMix: false
  });
});

test('explicit mix routes resolve directly', () => {
  const env = collectionEnv({});
  assert.equal(env.douyinScopeTarget('https://www.douyin.com/collection/' + MIX_ID, null).id, MIX_ID);
  assert.equal(env.douyinScopeTarget('https://www.douyin.com/video/' + MODAL_ID + '?mix_id=' + MIX_ID, null).id, MIX_ID);
});

test('a plain video page never adopts an unrelated mix_info from page state', () => {
  const env = collectionEnv({});
  env.win.__INITIAL_STATE__ = { aweme: { aweme_id: '7000000000000000001', mix_info: { mix_id: MIX_ID } } };
  const url = 'https://www.douyin.com/video/' + MODAL_ID;
  assert.equal(env.douyinScopeTarget(url, aweme(MODAL_ID, '单条视频')), null);
  // but the clip's own mix_info still counts
  const inMix = aweme(MODAL_ID, '合集里的视频', { mix: { mix_id: MIX_ID, mix_name: '某个合集' } });
  assert.equal(env.douyinScopeTarget(url, inMix).id, MIX_ID);
});

test('douyinModalAwemeId prefers modal_id / vid over the page path', () => {
  const env = collectionEnv({});
  assert.equal(env.douyinModalAwemeId(COMPILATION_URL), MODAL_ID);
  assert.equal(env.douyinModalAwemeId('https://www.douyin.com/video/7000000000000000002'), '7000000000000000002');
});

/* -------------------------------------------------------------------------- */
/* pagination                                                                  */
/* -------------------------------------------------------------------------- */

test('mix parts paginate on cursor, de-duplicate and feed the shared aweme cache', async () => {
  const cache = {};
  const env = collectionEnv({
    cache,
    route: (url) => {
      if (url.pathname.indexOf('/mix/aweme/') < 0) return null;
      const cursor = url.searchParams.get('cursor');
      if (cursor === '0') {
        return {
          aweme_list: [aweme('7000000000000000001', '第一集'), aweme('7000000000000000002', '第二集')],
          has_more: 1, cursor: '20', mix_info: { mix_name: '职场干货合集' }
        };
      }
      if (cursor === '20') {
        return {
          aweme_list: [
            aweme('7000000000000000003', '第三集'),
            aweme('7000000000000000002', '第二集（重复）'),
            { aweme_id: 'bad' }
          ],
          has_more: 0, cursor: '40'
        };
      }
      return null;
    }
  });
  const scope = await env.douyinMixParts(MIX_ID);
  assert.equal(scope.kind, 'mix');
  assert.equal(scope.title, '职场干货合集');
  assert.deepEqual(scope.parts.map(part => part.awemeId), [
    '7000000000000000001', '7000000000000000002', '7000000000000000003'
  ]);
  assert.deepEqual(scope.parts.map(part => part.index), [1, 2, 3]);
  assert.equal(scope.parts[0].title, '第一集');
  assert.equal(scope.parts[0].url, 'https://www.douyin.com/video/7000000000000000001');
  assert.equal(scope.parts[0].duration, 21);
  assert.ok(cache['7000000000000000001'] && cache['7000000000000000003'], 'listed clips are cached for per-part reuse');
  assert.equal(env.calls.length, 2);
  assert.match(env.calls[0], /\/aweme\/v1\/web\/mix\/aweme\//);
  assert.match(env.calls[0], /mix_id=/);
  assert.match(env.calls[0], /a_bogus=SIG-/);
  assert.match(env.calls[0], /webid=web-1/);
});

test('mix title falls back to the seed mix_info, then the mix detail endpoint', async () => {
  const seeded = collectionEnv({
    route: (url) => url.pathname.indexOf('/mix/aweme/') >= 0
      ? { aweme_list: [aweme('7000000000000000001', '一')], has_more: 0, cursor: '1' }
      : null
  });
  const fromSeed = await seeded.douyinMixParts(MIX_ID, { mix_info: { mix_name: '种子标题' } });
  assert.equal(fromSeed.title, '种子标题');

  const detailed = collectionEnv({
    route: (url) => {
      if (url.pathname.indexOf('/mix/aweme/') >= 0) {
        return { aweme_list: [aweme('7000000000000000001', '一')], has_more: 0, cursor: '1' };
      }
      if (url.pathname.indexOf('/mix/detail/') >= 0) return { mix_info: { mix_name: '详情标题' }, status_code: 0 };
      return null;
    }
  });
  const fromDetail = await detailed.douyinMixParts('7999999999999999999');
  assert.equal(fromDetail.title, '详情标题');
});

test('creator posts paginate on max_cursor and take the author nickname as title', async () => {
  const cache = {};
  const env = collectionEnv({
    cache,
    route: (url) => {
      if (url.pathname.indexOf('/aweme/post/') < 0) return null;
      const cursor = url.searchParams.get('max_cursor');
      if (cursor === '0') {
        return {
          aweme_list: [
            aweme('7000000000000000011', '日常一', { author: '博主小A' }),
            aweme('7000000000000000012', '日常二', { author: '博主小A' })
          ],
          has_more: 1, max_cursor: 100
        };
      }
      if (cursor === '100') {
        return {
          aweme_list: [
            aweme('7000000000000000013', '日常三', { author: '博主小A' }),
            aweme('7000000000000000011', '日常一（重复）', { author: '博主小A' })
          ],
          has_more: 0, max_cursor: 200
        };
      }
      return null;
    }
  });
  const scope = await env.douyinUserParts(SEC_UID);
  assert.equal(scope.kind, 'user');
  assert.equal(scope.id, SEC_UID);
  assert.equal(scope.title, '博主小A');
  assert.deepEqual(scope.parts.map(part => part.awemeId), [
    '7000000000000000011', '7000000000000000012', '7000000000000000013'
  ]);
  assert.equal(env.calls.length, 2);
  assert.match(env.calls[0], /sec_user_id=/);
  assert.match(env.calls[0], /locate_query=false/);
  assert.ok(cache['7000000000000000012'], 'creator clips are cached too');
});

test('creator list without nickname falls back to a generic title', async () => {
  const env = collectionEnv({
    route: (url) => url.pathname.indexOf('/aweme/post/') >= 0
      ? { aweme_list: [aweme('7000000000000000021', '无作者信息')], has_more: 0, max_cursor: 1 }
      : null
  });
  const scope = await env.douyinUserParts(SEC_UID);
  assert.equal(scope.title, '博主全部视频');
});

test('compilation URL without mix info discovers mix_id through the opened clip detail', async () => {
  const env = collectionEnv({
    route: (url) => {
      if (url.pathname.indexOf('/aweme/detail/') >= 0) {
        assert.equal(url.searchParams.get('aweme_id'), MODAL_ID);
        return {
          aweme_detail: aweme(MODAL_ID, '首集', { mix: { mix_id: MIX_ID, mix_name: '职场干货合集' } })
        };
      }
      if (url.pathname.indexOf('/mix/aweme/') >= 0) {
        assert.equal(url.searchParams.get('mix_id'), MIX_ID);
        return {
          aweme_list: [aweme(MODAL_ID, '首集'), aweme('7000000000000000032', '第二集')],
          has_more: 0, cursor: '2', mix_info: { mix_name: '职场干货合集' }
        };
      }
      return null;
    }
  });
  const scope = await env.douyinResolveScope(COMPILATION_URL, null);
  assert.equal(scope.kind, 'mix');
  assert.equal(scope.id, MIX_ID);
  assert.equal(scope.parts.length, 2);
  assert.match(env.calls[0], /\/aweme\/detail\//);
  assert.match(env.calls[1], /\/mix\/aweme\//);
});

/* -------------------------------------------------------------------------- */
/* descriptor patching                                                         */
/* -------------------------------------------------------------------------- */

test('applyScope locates the current clip, numbers every part and marks the collection', () => {
  const env = collectionEnv({});
  const scope = {
    kind: 'mix', id: MIX_ID, title: '职场干货合集',
    parts: [
      { index: 1, title: '一', awemeId: '7000000000000000001', url: 'u1' },
      { index: 1, title: '二', awemeId: '7000000000000000002', url: 'u2' },
      { index: 1, title: '三', awemeId: '7000000000000000003', url: 'u3' }
    ]
  };
  const descriptor = { ok: true, title: '二' };
  const applied = env.douyinApplyScope(descriptor, scope, 0, '7000000000000000002');
  assert.strictEqual(applied, descriptor);
  assert.equal(descriptor.partIndex, 2);
  assert.equal(descriptor.parts.length, 3);
  assert.deepEqual(descriptor.parts.map(part => part.index), [1, 2, 3]);
  assert.equal(descriptor.collectionTitle, '职场干货合集');
  assert.equal(descriptor.collectionKind, 'mix');
  assert.equal(descriptor.collectionKey, 'douyin-mix:' + MIX_ID);
});

test('applyScope puts an unlisted current clip first so nothing is lost', () => {
  const env = collectionEnv({});
  const scope = {
    kind: 'user', id: SEC_UID, title: '',
    parts: [{ index: 1, title: '旧作品', awemeId: '7000000000000000091', url: 'u1' }]
  };
  const descriptor = { ok: true, title: '新作品', duration: 12 };
  env.douyinApplyScope(descriptor, scope, 0, '7000000000000000092');
  assert.equal(descriptor.partIndex, 1);
  assert.equal(descriptor.parts.length, 2);
  assert.equal(descriptor.parts[0].awemeId, '7000000000000000092');
  assert.equal(descriptor.parts[0].title, '新作品');
  assert.equal(descriptor.parts[1].awemeId, '7000000000000000091');
  assert.equal(descriptor.collectionKind, 'user');
  assert.equal(descriptor.collectionKey, 'douyin-user:' + SEC_UID);
  assert.equal(descriptor.collectionTitle, '博主全部视频');
});

test('applyScope respects an explicit partIndex and ignores out-of-range requests', () => {
  const env = collectionEnv({});
  const scope = {
    kind: 'mix', id: MIX_ID, title: '合集',
    parts: [
      { index: 1, title: '一', awemeId: '7000000000000000001', url: 'u1' },
      { index: 2, title: '二', awemeId: '7000000000000000002', url: 'u2' }
    ]
  };
  const picked = env.douyinApplyScope({ ok: true, title: '二' }, scope, 2, '');
  assert.equal(picked.partIndex, 2);
  const untouched = { ok: true, title: '越界' };
  env.douyinApplyScope(untouched, scope, 9, '7000000000000000001');
  assert.equal(untouched.parts, undefined);
  assert.equal(untouched.collectionKey, undefined);
});

test('attachScope stays inert when the list cannot be read or has one clip', async () => {
  const empty = collectionEnv({ route: () => null });
  const single = { ok: true, title: '单条', videoId: MODAL_ID };
  await empty.douyinAttachScope(aweme(MODAL_ID, '单条', { mix: { mix_id: MIX_ID } }), single, COMPILATION_URL);
  assert.equal(single.parts, undefined);

  const onlyOne = collectionEnv({
    route: (url) => url.pathname.indexOf('/mix/aweme/') >= 0
      ? { aweme_list: [aweme(MODAL_ID, '单条')], has_more: 0, cursor: '1' }
      : null
  });
  const descriptor = { ok: true, title: '单条', videoId: MODAL_ID };
  await onlyOne.douyinAttachScope(aweme(MODAL_ID, '单条', { mix: { mix_id: MIX_ID } }), descriptor, COMPILATION_URL);
  assert.equal(descriptor.parts, undefined, 'a one-clip mix is not a batch');
});

test('attachScope folds a multi-clip mix into the descriptor and marks the current part', async () => {
  const env = collectionEnv({
    route: (url) => url.pathname.indexOf('/mix/aweme/') >= 0
      ? {
        aweme_list: [aweme('7000000000000000001', '一'), aweme(MODAL_ID, '二'), aweme('7000000000000000003', '三')],
        has_more: 0, cursor: '3', mix_info: { mix_name: '职场干货合集' }
      }
      : null
  });
  const descriptor = { ok: true, title: '二', videoId: MODAL_ID };
  const result = await env.douyinAttachScope(
    aweme(MODAL_ID, '二', { mix: { mix_id: MIX_ID } }), descriptor, COMPILATION_URL
  );
  assert.equal(result.parts.length, 3);
  assert.equal(result.partIndex, 2);
  assert.equal(result.collectionTitle, '职场干货合集');
});

/* -------------------------------------------------------------------------- */
/* per-part extraction                                                         */
/* -------------------------------------------------------------------------- */

function mixRouteFactory() {
  return (url) => {
    if (url.pathname.indexOf('/mix/aweme/') >= 0) {
      return {
        aweme_list: [
          aweme('7000000000000000001', '第一集', { bitrates: [] }),
          aweme('7000000000000000002', '第二集'),
          aweme('7000000000000000003', '第三集', { bitrates: [] })
        ],
        has_more: 0, cursor: '3', mix_info: { mix_name: '职场干货合集' }
      };
    }
    if (url.pathname.indexOf('/aweme/detail/') >= 0) {
      const id = url.searchParams.get('aweme_id');
      if (id === '7000000000000000003') return { aweme_detail: aweme(id, '第三集（详情）') };
      return null;
    }
    return null;
  };
}

test('a cached complete part is used without a detail request', async () => {
  const cache = {};
  cache['7000000000000000002'] = aweme('7000000000000000002', '第二集（缓存）');
  const env = collectionEnv({ cache, route: mixRouteFactory() });
  const pageDetail = aweme(MODAL_ID, '第一集', { mix: { mix_id: MIX_ID, mix_name: '职场干货合集' } });
  env.page.detail = pageDetail;
  const result = await env.douyinReadPart({ url: COMPILATION_URL, partIndex: 2 }, COMPILATION_URL, 2);
  assert.equal(result.ok, true);
  assert.equal(result.videoId, '7000000000000000002');
  assert.equal(result.title, '第二集（缓存）');
  assert.equal(result.partIndex, 2);
  assert.equal(result.parts.length, 3);
  assert.equal(result.collectionKey, 'douyin-mix:' + MIX_ID);
  assert.equal(result.collectionTitle, '职场干货合集');
  assert.ok(env.calls.every(url => url.indexOf('/aweme/detail/') < 0), 'no detail fetch needed for a cached part');
});

test('a part listed without bit_rate is upgraded through the detail endpoint', async () => {
  const env = collectionEnv({ route: mixRouteFactory() });
  env.page.detail = aweme(MODAL_ID, '第一集', { mix: { mix_id: MIX_ID, mix_name: '职场干货合集' } });
  const result = await env.douyinReadPart({ url: COMPILATION_URL, partIndex: 3 }, COMPILATION_URL, 3);
  assert.equal(result.ok, true);
  assert.equal(result.videoId, '7000000000000000003');
  assert.equal(result.title, '第三集（详情）');
  assert.equal(result.partIndex, 3);
  assert.ok(env.calls.some(url => url.indexOf('/aweme/detail/') >= 0 && url.indexOf('aweme_id=7000000000000000003') >= 0));
});

test('an out-of-range part index reports an error instead of the page clip', async () => {
  const env = collectionEnv({ route: mixRouteFactory() });
  env.page.detail = aweme(MODAL_ID, '第一集', { mix: { mix_id: MIX_ID, mix_name: '职场干货合集' } });
  const result = await env.douyinReadPart({ url: COMPILATION_URL, partIndex: 9 }, COMPILATION_URL, 9);
  assert.equal(result.ok, false);
  assert.equal(result.site, 'douyin');
  assert.match(result.error, /第 9 个作品/);
});

test('a creator part resolves through the creator list endpoint', async () => {
  const env = collectionEnv({
    route: (url) => {
      if (url.pathname.indexOf('/aweme/post/') >= 0) {
        return {
          aweme_list: [
            aweme(MODAL_ID, '置顶作品', { author: '博主小A' }),
            aweme('7000000000000000042', '第二个作品', { author: '博主小A' })
          ],
          has_more: 0, max_cursor: 2
        };
      }
      return null;
    }
  });
  env.page.detail = null;
  const result = await env.douyinReadPart({ url: VIDEO_TAB_URL, partIndex: 2 }, VIDEO_TAB_URL, 2);
  assert.equal(result.ok, true);
  assert.equal(result.videoId, '7000000000000000042');
  assert.equal(result.partIndex, 2);
  assert.equal(result.collectionKind, 'user');
  assert.equal(result.collectionKey, 'douyin-user:' + SEC_UID);
  assert.equal(result.collectionTitle, '博主小A');
});
