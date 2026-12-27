/**
 * LinkDrag site hook (MAIN world).
 *
 * Resolves the real, downloadable media for a page.  It runs in the page's own
 * JavaScript world on purpose:
 *
 *   - site APIs (Bilibili playurl, Douyin detail, Kuaishou GraphQL) need the
 *     page's first-party cookies and referer;
 *   - most sites keep the signed media URLs in page globals
 *     (`ytInitialPlayerResponse`, `__INITIAL_STATE__`, `__UNIVERSAL_DATA…`);
 *   - the content script lives in an isolated world and cannot read those.
 *
 * The content script posts {source:'LPS_SITE_EXTRACT', id, url, maxHeight} and
 * receives {source:'LPS_SITE_RESULT', id, ok, descriptor}.  Descriptors are
 * plain JSON: no DOM nodes, no functions.
 *
 * Sites: Bilibili (video / bangumi / course / music / multi-P), YouTube,
 * Douyin, Kuaishou, Xiaohongshu, Xigua, TikTok, Instagram, X/Twitter,
 * Facebook, plus a generic DOM/meta scan for everything else.
 */
(function () {
  'use strict';
  // Extraction requests are only posted by the top-frame content script.
  if (window.self !== window.top) return;
  if (window.__LPS_SITE_HOOK__) return;
  window.__LPS_SITE_HOOK__ = true;

  const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mkv|flv|mov|m3u8|mpd|mp3|m4a|aac|wav|ogg|opus)(?:$|[?#])/i;

  function text(value) { return value == null ? '' : String(value).trim(); }

  function absolute(url) {
    try { return new URL(String(url || ''), location.href).toString(); } catch (e) { return ''; }
  }

  function httpUrl(url) {
    const value = String(url || '').replace(/\\u002F/gi, '/').replace(/\\\//g, '/').trim();
    if (!/^(?:https?:)?\/\//i.test(value)) return '';
    return absolute(value.startsWith('//') ? 'https:' + value : value);
  }

  function firstHttp(list) {
    if (!Array.isArray(list)) return '';
    for (const item of list) {
      const url = httpUrl(item && (item.url || item.src || item.masterUrl || item.master_url) || item);
      if (url) return url;
    }
    return '';
  }

  function allHttp(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      let url = '';
      if (typeof item === 'string') url = httpUrl(item);
      else if (item && typeof item === 'object') url = httpUrl(item.url || item.src || item.masterUrl || item.master_url || item.main_url || item.backup_url);
      if (url && out.indexOf(url) < 0) out.push(url);
    }
    return out;
  }

  /** Depth-first search for the first object matching `predicate`. */
  function findDeep(root, predicate, limit) {
    const stack = [root];
    let seen = 0;
    const visited = new Set();
    while (stack.length && seen++ < (limit || 20000)) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || visited.has(node)) continue;
      visited.add(node);
      try {
        if (predicate(node)) return node;
        for (const key of Object.keys(node)) {
          const child = node[key];
          if (child && typeof child === 'object') stack.push(child);
        }
      } catch (e) { /* cross-origin proxies can throw */ }
    }
    return null;
  }

  function parseJsonScripts() {
    const values = [];
    const scripts = document.querySelectorAll('script[type="application/json"],script#__NEXT_DATA__,script[id^="__"],script[data-testid]');
    for (const node of scripts) {
      const raw = node.textContent || '';
      if (!raw || raw.length > 8 * 1024 * 1024) continue;
      try { values.push(JSON.parse(raw)); } catch (e) { /* not JSON */ }
    }
    return values;
  }

  function pageGlobals() {
    const out = [];
    const names = [
      '__INITIAL_STATE__', '__INITIAL_DATA__', '__NEXT_DATA__', '__NUXT__',
      '__UNIVERSAL_DATA_FOR_REHYDRATION__', '_ROUTER_DATA', '_SSR_HYDRATED_DATA',
      '__APOLLO_STATE__', '__PRELOADED_STATE__', 'SIGI_STATE', '_sharedData',
      '__playinfo__', 'ytInitialPlayerResponse', 'ytInitialData', '__pinia'
    ];
    for (const name of names) {
      try {
        const value = window[name];
        if (value && typeof value === 'object') out.push({ name, value });
      } catch (e) { /* ignore */ }
    }
    return out;
  }

  function metaContent(property) {
    const node = document.querySelector('meta[property="' + property + '"],meta[name="' + property + '"]');
    return node ? text(node.getAttribute('content')) : '';
  }

  function performanceMediaUrls(patterns) {
    const out = [];
    try {
      for (const entry of performance.getEntriesByType('resource')) {
        const name = String(entry && entry.name || '');
        if (!name || name.startsWith('blob:') || name.startsWith('data:')) continue;
        if (patterns && !patterns.test(name)) continue;
        if (!MEDIA_EXT_RE.test(name)) continue;
        if (out.indexOf(name) < 0) out.push(name);
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  function domVideoSources() {
    const out = [];
    for (const video of document.querySelectorAll('video')) {
      const candidates = [video.currentSrc, video.src];
      for (const source of video.querySelectorAll('source')) candidates.push(source.src);
      for (const url of candidates) {
        if (!url || url.startsWith('blob:') || url.startsWith('data:')) continue;
        if (out.indexOf(url) < 0) out.push(url);
      }
    }
    return out;
  }

  /**
   * Pull stream URLs out of inline scripts, page HTML and player configs.
   * Streaming sites such as jable.tv keep the signed m3u8 in an inline script
   * (often before the player ever runs), so meta/DOM/performance scans alone
   * find nothing until the video has already been played in full.
   */
  function inlineMediaUrls() {
    const out = [];
    const add = raw => {
      let value = String(raw || '').replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=').replace(/&amp;/gi, '&');
      value = value.replace(/[),;.]+$/, '');
      value = httpUrl(value);
      if (!value) return;
      if (!/\.(m3u8|mpd|mp4|m4v|webm|mov|mkv)(?:$|[?#])/i.test(value)) return;
      if (/(?:^|\/)(?:init|seg|segment|chunk|frag)[-_]?\d*\.(?:mp4|m4s|ts)(?:$|[?#])/i.test(value)) return;
      if (/(?:\.png|\.jpe?g|\.webp|\.gif|\.avif|\.svg|\.css|\.js)(?:$|[?#])/i.test(value)) return;
      if (out.indexOf(value) < 0 && out.length < 24) out.push(value);
    };
    const scan = text => {
      const raw = String(text || '');
      if (!raw) return;
      const limit = raw.length > 2 * 1024 * 1024 ? raw.slice(0, 2 * 1024 * 1024) : raw;
      const normalized = limit.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\u003d/gi, '=').replace(/&amp;/gi, '&');
      const re = /https?:\/\/[^\s"'<>`\\]+/g;
      let match;
      while ((match = re.exec(normalized)) && out.length < 24) add(match[0]);
      // Protocol-relative manifests ("//cdn.example/master.m3u8").
      const protoRe = /(?:^|[\s"'=(,])(\/\/[^\s"'<>`\\]+)/g;
      while ((match = protoRe.exec(normalized)) && out.length < 24) {
        if (/\.(m3u8|mpd|mp4|m4v|webm|mov|mkv)(?:$|[?#])/i.test(match[1])) add('https:' + match[1]);
      }
    };
    try {
      for (const node of document.querySelectorAll('script:not([src])')) {
        if (out.length >= 24) break;
        const type = String(node.getAttribute('type') || '').toLowerCase();
        if (type && !/javascript|json|module|application\/ld/.test(type)) continue;
        scan(node.textContent || '');
      }
    } catch (e) { /* ignore */ }
    try {
      if (out.length < 24 && document.documentElement) scan(document.documentElement.innerHTML);
    } catch (e) { /* ignore */ }
    return out;
  }

  function pickHeightLabel(height) {
    const value = Number(height) || 0;
    if (value >= 4320) return '8K';
    if (value >= 2160) return '4K';
    if (value >= 1440) return '2K';
    if (value >= 1080) return '1080P';
    if (value >= 720) return '720P';
    if (value >= 540) return '540P';
    if (value >= 480) return '480P';
    if (value >= 360) return '360P';
    return value ? value + 'P' : '视频';
  }

  function codecName(codec) {
    const value = String(codec || '').toLowerCase();
    if (/^avc|^h264/.test(value)) return 'AVC/H.264';
    if (/^hev|^hvc|^h265/.test(value)) return 'HEVC/H.265';
    if (/^av01/.test(value)) return 'AV1';
    if (/^vp9|^vp09/.test(value)) return 'VP9';
    if (/^vp8/.test(value)) return 'VP8';
    if (/^opus/.test(value)) return 'Opus';
    if (/^mp4a|^aac/.test(value)) return 'AAC';
    if (/^flac/.test(value)) return 'FLAC';
    if (/^ec-3|^ac-3|^ac3/.test(value)) return 'Dolby Audio';
    return value ? value.toUpperCase() : '';
  }

  function videoSource(url, extra) {
    return Object.assign({ type: 'file', url: httpUrl(url) }, extra || {});
  }

  function withFallbacks(source) {
    if (!source) return null;
    if (source.urls && source.urls.length) return source;
    return source;
  }

  /* ----------------------------------------------------------------------- */
  /* Bilibili                                                                 */
  /* ----------------------------------------------------------------------- */

  const BILI_QUALITY = {
    127: '8K 超高清', 126: '杜比视界', 125: 'HDR 真彩', 120: '4K 超清', 116: '1080P60',
    112: '1080P 高码率', 80: '1080P 高清', 74: '720P60', 64: '720P 高清', 32: '480P 标清', 16: '360P 流畅', 6: '240P 极速'
  };

  function biliCodecRank(codec) {
    const value = String(codec || '').toLowerCase();
    if (value.startsWith('avc')) return 3;
    if (value.startsWith('hev') || value.startsWith('hvc')) return 2;
    if (value.startsWith('av01')) return 1;
    return 0;
  }

  function biliAudioLabel(id, bandwidth) {
    if (Number(id) === 30250) return '杜比全景声';
    if (Number(id) === 30251) return 'Hi-Res 无损';
    const kbps = Math.round((Number(bandwidth) || 0) / 1000);
    return '音频 ' + (kbps || Math.round((Number(id) || 0) / 1000)) + 'K';
  }

  async function biliJson(url, fallback) {
    try {
      const response = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json, text/plain, */*' } });
      if (!response.ok) return fallback;
      return await response.json();
    } catch (e) { return fallback; }
  }

  function biliBvid(url) {
    const match = String(url || '').match(/\/(BV[0-9A-Za-z]{8,12})/) || String(url || '').match(/\b(BV[0-9A-Za-z]{8,12})\b/);
    return match ? match[1] : '';
  }

  function biliAid(url) {
    const match = String(url || '').match(/\/video\/av(\d+)/i) || String(url || '').match(/[?&]aid=(\d+)/i);
    return match ? match[1] : '';
  }

  function biliPageNumber(url) {
    try { return Math.max(1, Number(new URL(url, location.href).searchParams.get('p')) || 1); } catch (e) { return 1; }
  }

  /** Build descriptor from a playurl response + view metadata. */
  function biliDescriptorFromPlay(play, view, url, extras) {
    const data = (play && play.data) || (play && play.result) || null;
    if (!data) {
      return { ok: false, site: 'bilibili', error: (play && play.message) || 'B 站没有返回播放地址（可能需要登录或该内容不可用）' };
    }
    const options = [];
    const dash = data.dash && typeof data.dash === 'object' ? data.dash : null;
    if (dash && Array.isArray(dash.video)) {
      const groups = new Map();
      for (const item of dash.video) {
        const id = Number(item.id) || 0;
        const group = groups.get(id) || [];
        group.push(item);
        groups.set(id, group);
      }
      const ordered = Array.from(groups.keys()).sort((a, b) => b - a);
      for (const id of ordered) {
        const reps = groups.get(id).slice().sort((a, b) => {
          const rank = biliCodecRank(b.codecs) - biliCodecRank(a.codecs);
          return rank || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
        });
        const rep = reps[0];
        if (!rep) continue;
        const repUrls = [];
        for (const candidate of reps) {
          const list = [candidate.baseUrl || candidate.base_url, ...(candidate.backupUrl || candidate.backup_url || [])];
          for (const raw of list) {
            const value = httpUrl(raw);
            if (value && repUrls.indexOf(value) < 0) repUrls.push(value);
          }
        }
        if (!repUrls.length) continue;
        const height = Number(rep.height) || 0;
        const frame = String(rep.frameRate || rep.frame_rate || '');
        options.push({
          id: 'bili-' + id + '-' + String(rep.codecs || '').slice(0, 18),
          label: (BILI_QUALITY[id] || pickHeightLabel(height)) + (frame ? ' ' + frame.replace(/^(\d+).*/, '$1fps') : ''),
          kind: 'video',
          height,
          width: Number(rep.width) || 0,
          codec: codecName(rep.codecs),
          video: { type: 'file', url: repUrls[0], urls: repUrls, referer: 'https://www.bilibili.com/' },
          mergeWithAudio: true
        });
      }
    }
    // Progressive fallback (durl) when DASH is unavailable.
    if (!options.length && Array.isArray(data.durl) && data.durl.length) {
      const entries = data.durl;
      const urls = [];
      for (const entry of entries) {
        const value = httpUrl(entry && (entry.url || (Array.isArray(entry.backup_url) && entry.backup_url[0])));
        if (value) urls.push(value);
      }
      if (urls.length) {
        options.push({
          id: 'bili-progressive',
          label: entries.length > 1 ? '分段 MP4 (' + entries.length + ' 段)' : 'MP4 直链',
          kind: 'video',
          height: 0,
          codec: 'MP4',
          video: entries.length > 1
            ? { type: 'file', url: urls[0], urls, referer: 'https://www.bilibili.com/', segments: urls }
            : { type: 'file', url: urls[0], urls, referer: 'https://www.bilibili.com/' }
        });
      }
    }
    const audioOptions = [];
    if (dash && Array.isArray(dash.audio)) {
      const sorted = dash.audio.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
      const seen = new Set();
      for (const item of sorted) {
        const urls = [httpUrl(item.baseUrl || item.base_url)].concat(allHttp(item.backupUrl || item.backup_url));
        if (!urls[0] || seen.has(urls[0])) continue;
        seen.add(urls[0]);
        audioOptions.push({
          id: 'bili-audio-' + (Number(item.id) || urls[0].length),
          label: biliAudioLabel(item.id, item.bandwidth),
          kind: 'audio',
          ext: /30251/.test(String(item.id)) ? 'flac' : 'm4a',
          audio: { type: 'file', url: urls[0], urls, referer: 'https://www.bilibili.com/' }
        });
      }
    }
    // Bilibili returns `dolby` / `flac` either as `{ type, audio }` objects
    // (current API) or as bare audio arrays; accept both shapes so premium
    // audio tracks are actually listed as stand-alone options.
    const audioList = value => {
      if (!value) return [];
      if (Array.isArray(value)) return value.filter(Boolean);
      if (Array.isArray(value.audio)) return value.audio.filter(Boolean);
      if (value.audio && typeof value.audio === 'object') return [value.audio];
      return [];
    };
    const dolbyList = audioList(dash && dash.dolby);
    if (dolbyList.length) {
      for (const item of dolbyList) {
        const url = httpUrl(item.baseUrl || item.base_url);
        if (url) {
          audioOptions.unshift({
            id: 'bili-dolby-audio',
            label: '杜比全景声',
            kind: 'audio',
            ext: 'm4a',
            audio: { type: 'file', url, urls: [url].concat(allHttp(item.backupUrl || item.backup_url)), referer: 'https://www.bilibili.com/' }
          });
          break;
        }
      }
    }
    const flacList = audioList(dash && dash.flac);
    if (flacList.length) {
      const item = flacList[0];
      const url = httpUrl(item.baseUrl || item.base_url);
      if (url) {
        audioOptions.unshift({
          id: 'bili-flac-audio',
          label: 'Hi-Res 无损 (FLAC)',
          kind: 'audio',
          ext: 'flac',
          audio: { type: 'file', url, urls: [url].concat(allHttp(item.backupUrl || item.backup_url)), referer: 'https://www.bilibili.com/' }
        });
      }
    }
    if (!options.length) {
      return { ok: false, site: 'bilibili', error: '该视频没有可用的下载地址（可能需要大会员 / 登录，或视频已失效）' };
    }
    // Prefer the standard AAC track for video downloads.  Dolby (ec-3) and
    // Hi-Res FLAC are unplayable in many desktop players, so merging them into
    // every video made the downloaded file play without sound there.
    const standardAudio = audioOptions.find(item => !/^bili-(?:dolby|flac)-audio$/.test(String(item && item.id || ''))) || null;
    const bestAudio = standardAudio || audioOptions[0] || null;
    if (bestAudio) {
      for (const option of options) {
        if (option.kind !== 'video' || !option.video) continue;
        option.audio = bestAudio.audio;
        option.audioLabel = bestAudio.label;
        option.merge = true;
      }
    }
    const info = (view && (view.data || view.result)) || {};
    const pages = Array.isArray(info.pages) ? info.pages : [];
    const pageNo = extras && extras.pageNo ? extras.pageNo : 1;
    const page = pages[pageNo - 1] || null;
    const title = text(info.title || (page && page.part) || document.title).replace(/_哔哩哔哩.*$/, '');
    const descriptor = {
      ok: true,
      site: 'bilibili',
      title: title || 'bilibili',
      collectionTitle: title || '',
      author: text(info.owner && info.owner.name),
      duration: Number(info.duration) || 0,
      cover: httpUrl(info.pic),
      pageUrl: location.href,
      videoId: info.bvid || biliBvid(url) || '',
      options: options.concat(audioOptions),
      defaultOption: options[0] && options[0].id,
      subtitles: [],
      danmaku: null,
      parts: pages.map((item, index) => ({
        index: index + 1,
        title: text(item.part),
        cid: String(item.cid || ''),
        duration: Number(item.duration) || 0
      })),
      partIndex: pageNo,
      cid: String((extras && extras.cid) || (page && page.cid) || (dash && '') || info.cid || '')
    };
    return descriptor;
  }

  async function biliSubtitlesAndDanmaku(descriptor, bvid, cid) {
    if (!cid) return descriptor;
    try {
      const sub = await biliJson('https://api.bilibili.com/x/player/v2?bvid=' + encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(cid));
      const list = sub && sub.data && sub.data.subtitle && Array.isArray(sub.data.subtitle.subtitles) ? sub.data.subtitle.subtitles : [];
      descriptor.subtitles = list
        .filter(item => item && item.subtitle_url)
        .map(item => ({
          lang: String(item.lan || ''),
          label: String(item.lan_doc || item.lan || '字幕'),
          url: httpUrl(item.subtitle_url),
          ext: 'json'
        }))
        .filter(item => item.url);
    } catch (e) { /* subtitles are optional */ }
    descriptor.danmaku = {
      url: 'https://comment.bilibili.com/' + encodeURIComponent(cid) + '.xml',
      ext: 'xml',
      label: '弹幕 XML'
    };
    return descriptor;
  }

  async function readBilibili(request) {
    const url = String((request && request.url) || location.href);
    const bvid = biliBvid(url);
    const aid = biliAid(url);
    const pageNo = Number(request && request.partIndex) || biliPageNumber(url);
    // Audio (au/am) pages.
    const auMatch = url.match(/\/audio\/(?:au|am)(\d+)/i);
    if (auMatch) {
      const sid = auMatch[1];
      const info = await biliJson('https://api.bilibili.com/audio/music-service-c/songs/inside-info?sid=' + sid);
      const audio = await biliJson('https://api.bilibili.com/audio/music-service-c/url?sid=' + sid + '&quality=2&privilege=2&mid=0&platform=web');
      const cdns = audio && audio.data && Array.isArray(audio.data.cdns) ? audio.data.cdns : [];
      const urls = cdns.map(item => httpUrl(item)).filter(Boolean);
      if (!urls.length) return { ok: false, site: 'bilibili', error: '音频地址解析失败（可能需要登录）' };
      const song = (info && info.data) || {};
      return {
        ok: true,
        site: 'bilibili',
        title: text(song.title) || document.title,
        author: text(song.uname),
        duration: Number(song.duration) || 0,
        cover: httpUrl(song.cover),
        pageUrl: location.href,
        options: [{
          id: 'bili-audio-original',
          label: '音频原声',
          kind: 'audio',
          ext: 'm4a',
          audio: { type: 'file', url: urls[0], urls, referer: 'https://www.bilibili.com/' }
        }],
        subtitles: [],
        danmaku: null
      };
    }

    // Bangumi / 番剧.
    const epMatch = url.match(/\/bangumi\/play\/ep(\d+)/i);
    const ssMatch = url.match(/\/bangumi\/play\/ss(\d+)/i);
    if (epMatch || ssMatch) {
      let epId = epMatch ? epMatch[1] : '';
      let season = null;
      if (!epId && ssMatch) {
        season = await biliJson('https://api.bilibili.com/pgc/view/web/season?season_id=' + ssMatch[1]);
        const episodes = season && season.result && Array.isArray(season.result.episodes) ? season.result.episodes : [];
        epId = episodes.length ? String(episodes[0].id) : '';
      }
      if (!epId) return { ok: false, site: 'bilibili', error: '无法识别番剧集数' };
      const play = await biliJson('https://api.bilibili.com/pgc/player/web/playurl?ep_id=' + encodeURIComponent(epId)
        + '&fnval=4048&fnver=0&fourk=1&platform=pc&high_quality=1&support_multi_audio=true');
      if (!season) season = await biliJson('https://api.bilibili.com/pgc/view/web/season?ep_id=' + encodeURIComponent(epId));
      const info = (season && season.result) || {};
      const descriptor = biliDescriptorFromPlay(play, { data: info }, url, { pageNo: 1, cid: '' });
      if (!descriptor.ok) return descriptor;
      descriptor.site = 'bilibili';
      descriptor.title = descriptor.title || text(info.season_title);
      descriptor.cover = descriptor.cover || httpUrl(info.cover);
      const episodes = Array.isArray(info.episodes) ? info.episodes : [];
      descriptor.parts = episodes.map((item, index) => ({
        index: index + 1,
        title: text(item.title || item.long_title || ('第 ' + (index + 1) + ' 集')),
        url: 'https://www.bilibili.com/bangumi/play/ep' + item.id,
        duration: Number(item.duration) || 0
      }));
      descriptor.partIndex = Math.max(1, episodes.findIndex(item => String(item.id) === String(epId)) + 1);
      const cid = play && play.data && (play.data.cid || (play.data.dash && '')) || '';
      return biliSubtitlesAndDanmaku(descriptor, '', cid);
    }

    // Paid course (课程).
    const cheeseEp = url.match(/\/cheese\/play\/ep(\d+)/i);
    if (cheeseEp) {
      const play = await biliJson('https://api.bilibili.com/pugv/player/web/playurl?ep_id=' + cheeseEp[1] + '&fnval=4048&fourk=1');
      const info = await biliJson('https://api.bilibili.com/pugv/view/web/season?ep_id=' + cheeseEp[1]);
      const season = (info && info.data) || {};
      const descriptor = biliDescriptorFromPlay(play, { data: season }, url, { pageNo: 1, cid: '' });
      if (!descriptor.ok) return descriptor;
      descriptor.title = descriptor.title || text(season.title);
      descriptor.cover = descriptor.cover || httpUrl(season.cover);
      return descriptor;
    }

    if (!bvid && !aid) {
      return { ok: false, site: 'bilibili', error: '没有在这个页面找到 B 站视频' };
    }
    const viewUrl = bvid
      ? 'https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid)
      : 'https://api.bilibili.com/x/web-interface/view?aid=' + encodeURIComponent(aid);
    const view = await biliJson(viewUrl);
    const data = (view && view.data) || null;
    if (!data) return { ok: false, site: 'bilibili', error: 'B 站视频信息读取失败：' + text(view && view.message) };
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const page = pages[pageNo - 1] || pages[0] || null;
    const cid = String((page && page.cid) || data.cid || '');
    if (!cid) return { ok: false, site: 'bilibili', error: 'B 站视频缺少 cid' };
    const targetBvid = data.bvid || bvid;
    const play = await biliJson('https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(targetBvid)
      + '&cid=' + encodeURIComponent(cid) + '&fnval=4048&fnver=0&fourk=1&platform=pc&high_quality=1');
    let descriptor = biliDescriptorFromPlay(play, view, url, { pageNo, cid });
    if (!descriptor.ok) {
      // Older/locked videos only answer the html5 progressive endpoint.
      const progressive = await biliJson('https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(targetBvid)
        + '&cid=' + encodeURIComponent(cid) + '&platform=html5&high_quality=1&fnval=1&fnver=0&fourk=1&qn=120');
      descriptor = biliDescriptorFromPlay(progressive, view, url, { pageNo, cid });
    }
    if (!descriptor.ok) return descriptor;
    descriptor.title = descriptor.title || text(data.title);
    descriptor.author = text(data.owner && data.owner.name);
    descriptor.cover = descriptor.cover || httpUrl(data.pic);
    descriptor.duration = descriptor.duration || Number(data.duration) || 0;
    return biliSubtitlesAndDanmaku(descriptor, targetBvid, cid);
  }

  /* ----------------------------------------------------------------------- */
  /* YouTube                                                                  */
  /* ----------------------------------------------------------------------- */

  function youtubePlayerResponse() {
    try {
      let currentId = '';
      try { currentId = new URL(location.href).searchParams.get('v') || ''; } catch (e0) { currentId = ''; }
      if (!currentId) {
        try {
          const short = /^\/([\w-]{6,})/.exec(String(location.pathname || ''));
          const path = /\/(?:shorts|live|embed)\/([\w-]{6,})/.exec(String(location.pathname || ''));
          if (/\byoutu\.be$/i.test(String(location.hostname || '')) && short) currentId = short[1];
          else if (path) currentId = path[1];
        } catch (e1) { /* ignore */ }
      }
      let response = null;
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') response = player.getPlayerResponse();
      if (!response) response = window.ytInitialPlayerResponse || null;
      if (!response && window.ytplayer && window.ytplayer.config && window.ytplayer.config.args) {
        const raw = window.ytplayer.config.args.player_response;
        response = typeof raw === 'string' ? JSON.parse(raw) : raw;
      }
      // Reject a stale bootstrap response from the previously watched video.
      if (response && currentId) {
        const actual = response.videoDetails && response.videoDetails.videoId;
        if (actual && String(actual) !== currentId) return null;
      }
      return response;
    } catch (e) { /* ignore */ }
    return null;
  }

  function youtubeFormatUrl(format) {
    if (!format) return { url: '', cipher: false };
    if (format.url) return { url: httpUrl(format.url), cipher: false };
    if (format.signatureCipher || format.cipher) {
      try {
        const cipher = new URLSearchParams(format.signatureCipher || format.cipher);
        const base = httpUrl(cipher.get('url') || '');
        // A cipher with `s` needs the player's JS to sign the URL; without that
        // the CDN answers 403, so such a format is unusable here.
        return { url: base, cipher: Boolean(cipher.get('s')) };
      } catch (e) { return { url: '', cipher: true }; }
    }
    return { url: '', cipher: false };
  }

  /** Common YouTube itags -> display height (only the ones worth labelling). */
  const YT_ITAG_HEIGHT = {
    5: 240, 6: 270, 17: 144, 18: 360, 22: 720, 34: 360, 35: 480,
    133: 240, 134: 360, 135: 480, 136: 720, 137: 1080,
    160: 144, 242: 240, 243: 360, 244: 480, 247: 720, 248: 1080,
    264: 1440, 266: 2160, 271: 1440, 272: 2160, 278: 144, 298: 720,
    299: 1080, 302: 720, 303: 1080, 308: 1440, 313: 2160, 315: 2160,
    330: 144, 331: 240, 332: 360, 333: 480, 334: 720, 335: 1080, 336: 1440, 337: 2160
  };
  const YT_ITAG_FPS = { 298: 60, 299: 60, 302: 60, 303: 60, 308: 60, 315: 60, 272: 60, 266: 60 };

  /**
   * The player's own, already-signed videoplayback requests.
   *
   * When a format is signature-ciphered, the plain `url` field is unusable and
   * deciphering requires running YouTube's player JS.  The player has already
   * done that for whatever it is streaming, so the captured request URLs are
   * directly fetchable — and because they carry the transformed `n` parameter
   * they are not throttled either.
   */
  function youtubeCapturedFormats() {
    const seen = new Set();
    const out = [];
    let entries = [];
    try { entries = performance.getEntriesByType('resource') || []; } catch (e) { entries = []; }
    for (const entry of entries) {
      const url = String((entry && entry.name) || '');
      if (!/googlevideo\.com\/videoplayback/i.test(url)) continue;
      let parsed = null;
      try { parsed = new URL(url); } catch (e) { continue; }
      const itag = Number(parsed.searchParams.get('itag')) || 0;
      if (!itag || seen.has(itag)) continue;
      seen.add(itag);
      const mime = decodeURIComponent(String(parsed.searchParams.get('mime') || ''));
      const length = Number(parsed.searchParams.get('clen')) || 0;
      // Only the whole representation is useful; drop per-request ranges.
      const clean = new URL(parsed.toString());
      for (const key of ['range', 'rn', 'rbuf', 'ump', 'mh', 'mn', 'ms', 'mv', 'mvi', 'pl']) clean.searchParams.delete(key);
      out.push({
        itag,
        url: clean.toString(),
        mime,
        length,
        height: YT_ITAG_HEIGHT[itag] || 0,
        fps: YT_ITAG_FPS[itag] || 0,
        isAudio: /^audio\//i.test(mime)
      });
    }
    return out;
  }

  function youtubeSanitizeLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  function youtubePlaylistItems() {
    try {
      const hasList = /[?&]list=[\w-]+/i.test(location.href);
      const hasNodes = document.querySelector('ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer');
      if (!hasList && !hasNodes) return [];
    } catch (e) { /* continue */ }
    const items = [];
    const seen = new Set();
    const push = (videoId, title) => {
      const id = String(videoId || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      items.push({ index: items.length + 1, videoId: id, title: String(title || '').trim() });
    };
    try {
      const walk = (node, depth) => {
        if (!node || depth > 12 || items.length >= 60) return;
        if (Array.isArray(node)) { for (const child of node) walk(child, depth + 1); return; }
        if (typeof node !== 'object') return;
        if (node.playlistVideoRenderer) {
          const renderer = node.playlistVideoRenderer;
          const title = renderer.title && (renderer.title.simpleText || (renderer.title.runs || []).map(run => run.text).join(''));
          push(renderer.videoId, title);
        }
        if (node.playlistPanelVideoRenderer) {
          const renderer = node.playlistPanelVideoRenderer;
          const title = renderer.title && (renderer.title.simpleText || (renderer.title.runs || []).map(run => run.text).join(''));
          push(renderer.videoId, title);
        }
        for (const key of Object.keys(node)) {
          if (key === 'playlistVideoRenderer' || key === 'playlistPanelVideoRenderer') continue;
          const value = node[key];
          if (value && typeof value === 'object') walk(value, depth + 1);
          if (items.length >= 60) return;
        }
      };
      walk(window.ytInitialData, 0);
    } catch (e) { /* ignore */ }
    if (!items.length) {
      try {
        document.querySelectorAll('ytd-playlist-video-renderer a#video-title, ytd-playlist-panel-video-renderer a#video-title, a#video-title[href*="watch?v="]').forEach(anchor => {
          const href = String(anchor.getAttribute('href') || '');
          const match = href.match(/[?&]v=([\w-]{6,})/);
          if (match) push(match[1], String(anchor.getAttribute('title') || anchor.textContent || '').trim());
        });
      } catch (e) { /* ignore */ }
    }
    return items;
  }

  function youtubePlaylistTitle() {
    const readText = node => {
      if (!node) return '';
      if (typeof node === 'string') return node;
      if (typeof node.simpleText === 'string') return node.simpleText;
      if (Array.isArray(node.runs)) return node.runs.map(run => String((run && run.text) || '')).join('');
      if (typeof node.content === 'string') return node.content;
      return '';
    };
    let found = '';
    try {
      const visit = (node, depth) => {
        if (found || !node || typeof node !== 'object' || depth > 12) return;
        if (node.playlistHeaderRenderer) {
          const title = readText(node.playlistHeaderRenderer.title) || readText(node.playlistHeaderRenderer.titleForm);
          if (title) { found = title; return; }
        }
        if (node.playlistSidebarPrimaryInfoRenderer) {
          const title = readText(node.playlistSidebarPrimaryInfoRenderer.title);
          if (title) { found = title; return; }
        }
        const keys = Array.isArray(node) ? node : Object.keys(node);
        for (const key of keys) {
          const value = Array.isArray(node) ? key : node[key];
          if (value && typeof value === 'object') visit(value, depth + 1);
          if (found) return;
        }
      };
      visit(window.ytInitialData, 0);
    } catch (e) { /* ignore */ }
    if (!found) {
      try {
        const header = document.querySelector('ytd-playlist-header-renderer #title, ytd-playlist-panel-renderer #playlist-title, yt-formatted-string#title.ytd-playlist-header-renderer');
        if (header) found = String(header.getAttribute('title') || header.textContent || '').trim();
      } catch (e) { /* ignore */ }
    }
    if (!found) {
      try { found = String(document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim(); } catch (e) { /* ignore */ }
    }
    return String(found || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function youtubeCurrentVideoId() {
    try {
      const fromUrl = new URL(location.href).searchParams.get('v');
      if (fromUrl) return fromUrl;
    } catch (e) { /* ignore */ }
    try {
      const fromPath = /\/(?:shorts|live|embed)\/([\w-]{6,})/.exec(String(location.pathname || ''));
      if (fromPath) return fromPath[1];
    } catch (e) { /* ignore */ }
    const response = youtubePlayerResponse();
    return text(response && response.videoDetails && response.videoDetails.videoId);
  }

  function jsonObjectAfter(source, marker) {
    const index = String(source || '').indexOf(marker);
    if (index < 0) return null;
    const start = String(source).indexOf('{', index + marker.length);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let cursor = start; cursor < source.length; cursor += 1) {
      const ch = source[cursor];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (!depth) {
          try { return JSON.parse(source.slice(start, cursor + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  async function fetchYouTubePlaylistPlayer(videoId) {
    try {
      const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId) + '&hl=en&gl=US';
      const response = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } });
      if (!response.ok) return null;
      const html = await response.text();
      return jsonObjectAfter(html, 'ytInitialPlayerResponse');
    } catch (e) { return null; }
  }

  /** Last-resort YouTube resolver: the Android player API returns direct URLs
   * without the signature cipher most web-player formats now carry. */
  async function youtubeAndroidFormats(videoId) {
    const id = String(videoId || '').trim();
    if (!id || !/^[\w-]{6,}$/.test(id)) return null;
    let key = '';
    let context = null;
    try { key = window.ytcfg && window.ytcfg.get ? String(window.ytcfg.get('INNERTUBE_API_KEY') || '') : ''; } catch (e) { key = ''; }
    try { context = window.ytcfg && window.ytcfg.get ? window.ytcfg.get('INNERTUBE_CONTEXT') : null; } catch (e) { context = null; }
    if (!key) key = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
    try {
      const response = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + encodeURIComponent(key) + '&prettyPrint=false', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          context: {
            client: { clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, hl: 'en', gl: 'US' }
          },
          videoId: id
        })
      });
      if (!response.ok) return null;
      const data = await response.json();
      if (!data || !data.streamingData) return null;
      return data;
    } catch (e) { return null; }
  }

  /* ----------------------------------------------------------------------- */
  /* YouTube: VISIONOS innertube client                                      */
  /* ----------------------------------------------------------------------- */

  /**
   * The web player stopped publishing direct media URLs: `streamingData` from
   * `ytInitialPlayerResponse` now only carries `serverAbrStreamingUrl`
   * (SABR/UMP) and formats without a `url`, so parsing the page response can
   * never yield a downloadable link.  The VISIONOS innertube client — the
   * "no JS player" client yt-dlp falls back to — still answers with plain,
   * unsigned URLs for every rendition (8K included) and needs no PO token.
   * The request is same-origin with the watch page and reuses its cookies.
   */
  const YOUTUBE_VISIONOS_CLIENT = {
    name: '101',
    version: '1.02',
    context: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471'
    }
  };

  function youtubeVisitorData() {
    try {
      return String((window.ytcfg && typeof window.ytcfg.get === 'function' && window.ytcfg.get('VISITOR_DATA')) || '');
    } catch (e) { return ''; }
  }

  async function youtubeVisionosResponse(videoId) {
    const id = text(videoId);
    if (!id || !/^[\w-]{6,}$/.test(id)) return null;
    if (!/(^|\.)youtube\.com$/i.test(String(location.hostname || ''))) return null;
    const client = Object.assign({ hl: 'en', gl: 'US' }, YOUTUBE_VISIONOS_CLIENT.context);
    const visitorData = youtubeVisitorData();
    if (visitorData) client.visitorData = visitorData;
    // Keep the call same-origin: m./music. youtube.com have their own
    // innertube endpoint, and a cross-origin POST with custom headers would
    // need a CORS preflight YouTube does not allow.
    const endpoint = /(^|\.)youtube\.com$/i.test(String(location.hostname || ''))
      ? String(location.origin || 'https://www.youtube.com') + '/youtubei/v1/player?prettyPrint=false'
      : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => { try { controller.abort(); } catch (e) { /* ignore */ } }, 9000) : 0;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': YOUTUBE_VISIONOS_CLIENT.name,
          'X-YouTube-Client-Version': YOUTUBE_VISIONOS_CLIENT.version,
          'X-Goog-Visitor-Id': visitorData
        },
        body: JSON.stringify({
          context: { client },
          videoId: id,
          contentCheckOk: true,
          racyCheckOk: true,
          playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } }
        }),
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) return null;
      const data = await response.json();
      const status = text(data && data.playabilityStatus && data.playabilityStatus.status);
      if (status && status !== 'OK') return null;
      return data && data.streamingData ? data : null;
    } catch (e) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function youtubeFormatCodec(format) {
    const match = /codecs="?([^";]+)"?/i.exec(String((format && format.mimeType) || ''));
    return match ? match[1] : '';
  }

  function youtubeCodecRank(format) {
    const codec = youtubeFormatCodec(format).toLowerCase();
    if (/^avc|^h264/.test(codec)) return 3;
    if (/^av01/.test(codec)) return 2;
    if (/^vp0?9/.test(codec)) return 1;
    return 0;
  }

  /**
   * Turn a VISIONOS player response into dialog options: one card per height,
   * the best codec (H.264 first, then AV1, then VP9), with the best MP4 audio
   * track attached so the download engine can mux a played-everywhere MP4.
   */
  function youtubeVisionosOptions(streaming) {
    const data = streaming || {};
    const formats = (Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [])
      // YouTube lists a dubbed audio track again with the same itag and an
      // `xtags` marker; the plain entry is the original track, so it has to be
      // seen first (the dedupe below keeps the first one).
      .slice()
      .sort((a, b) => Number(Boolean(a && a.xtags)) - Number(Boolean(b && b.xtags)));
    const videos = [];
    const audios = [];
    const seen = new Set();
    for (const format of formats) {
      if (!format || !format.url) continue;
      const mime = String(format.mimeType || '');
      const track = format.audioTrack && format.audioTrack.id ? String(format.audioTrack.id) : '';
      const key = String(format.itag) + '|' + track + '|' + mime;
      if (seen.has(key)) continue;
      seen.add(key);
      if (/^video\/mp4/i.test(mime)) videos.push(format);
      else if (/^audio\/mp4/i.test(mime)) audios.push(format);
    }
    audios.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    const bestAudio = audios[0] || null;
    const byHeight = new Map();
    for (const format of videos) {
      const height = Number(format.height) || 0;
      if (!height) continue;
      const list = byHeight.get(height) || [];
      list.push(format);
      byHeight.set(height, list);
    }
    const options = [];
    for (const height of Array.from(byHeight.keys()).sort((a, b) => b - a).slice(0, 10)) {
      const list = byHeight.get(height).slice().sort((a, b) =>
        youtubeCodecRank(b) - youtubeCodecRank(a) || (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      const format = list[0];
      if (!format) continue;
      const fps = Number(format.fps) || 0;
      const codec = youtubeFormatCodec(format);
      const option = {
        id: 'yt-visionos-' + format.itag,
        label: pickHeightLabel(height) + (fps >= 50 ? String(Math.round(fps)) : '') + ' · ' + (codecName(codec) || 'MP4'),
        kind: 'video',
        height,
        width: Number(format.width) || 0,
        fps,
        codec: codecName(codec) || 'MP4',
        bandwidth: Number(format.bitrate) || 0,
        ext: 'mp4',
        video: { type: 'file', url: httpUrl(format.url), referer: 'https://www.youtube.com/', parallel: true }
      };
      if (bestAudio) {
        option.audio = { type: 'file', url: httpUrl(bestAudio.url), referer: 'https://www.youtube.com/', parallel: true };
        option.merge = true;
        option.audioLabel = codecName(youtubeFormatCodec(bestAudio)) || 'AAC';
      }
      options.push(option);
    }
    const audioOptions = audios.slice(0, 3).map((format, index) => ({
      id: 'yt-visionos-audio-' + index,
      label: '音频 ' + (codecName(youtubeFormatCodec(format)) || 'AAC') + ' ' + Math.round((Number(format.bitrate) || 0) / 1000) + 'K',
      kind: 'audio',
      bandwidth: Number(format.bitrate) || 0,
      ext: 'm4a',
      audio: { type: 'file', url: httpUrl(format.url), referer: 'https://www.youtube.com/', parallel: true }
    }));
    if (data.hlsManifestUrl) {
      options.push({
        id: 'yt-visionos-hls',
        label: 'HLS 视频流（最高画质）',
        kind: 'video',
        height: 0,
        codec: 'HLS',
        ext: 'mp4',
        video: { type: 'hls', url: httpUrl(data.hlsManifestUrl), referer: 'https://www.youtube.com/' }
      });
    }
    return { options, audioOptions };
  }

  function youtubeCaptionTracks(response) {
    const tracks = response && response.captions && response.captions.playerCaptionsTracklistRenderer
      && Array.isArray(response.captions.playerCaptionsTracklistRenderer.captionTracks)
      ? response.captions.playerCaptionsTracklistRenderer.captionTracks : [];
    return tracks.slice(0, 8).map(track => ({
      lang: String(track.languageCode || ''),
      label: String(track.name && (track.name.simpleText || track.name.runs && track.name.runs[0] && track.name.runs[0].text) || track.languageCode || '字幕'),
      url: httpUrl(track.baseUrl ? String(track.baseUrl) + (String(track.baseUrl).indexOf('?') >= 0 ? '&' : '?') + 'fmt=vtt' : ''),
      ext: 'vtt',
      kind: track.kind || ''
    })).filter(item => item.url);
  }

  function youtubeVisionosDescriptor(data, extras) {
    const built = youtubeVisionosOptions(data && data.streamingData);
    if (!built.options.length) return null;
    const details = (data && data.videoDetails) || {};
    const playlist = Array.isArray(extras && extras.playlist) ? extras.playlist : [];
    const partIndex = Math.max(0, Number(extras && extras.partIndex) || 0);
    const activeItem = (extras && extras.activeItem) || (partIndex && playlist[partIndex - 1]) || null;
    const thumbs = details.thumbnail && Array.isArray(details.thumbnail.thumbnails) ? details.thumbnail.thumbnails : [];
    const descriptor = {
      ok: true,
      site: 'youtube',
      title: text(activeItem && activeItem.title) || text(details.title) || document.title.replace(/\s*-\s*YouTube$/, ''),
      author: text(details.author),
      duration: Number(details.lengthSeconds) || 0,
      cover: httpUrl(thumbs.length ? thumbs[thumbs.length - 1].url : ''),
      pageUrl: location.href,
      videoId: text(details.videoId),
      options: built.options.concat(built.audioOptions),
      defaultOption: built.options[0].id,
      subtitles: [],
      danmaku: null
    };
    if (playlist.length > 1) {
      descriptor.parts = playlist;
      descriptor.partIndex = partIndex || Math.max(1, playlist.findIndex(item => item.videoId === (extras && extras.currentId)) + 1);
      const collectionTitle = text(extras && extras.collectionTitle);
      if (collectionTitle) descriptor.collectionTitle = collectionTitle;
    }
    return descriptor;
  }

  /**
   * Resolve a YouTube page for the download dialog.  VISIONOS first (it is the
   * only source of real URLs now), then the legacy page-response path so an
   * odd session (aged client, embed page, live stream) still falls back.
   */
  async function readYouTube(request) {
    const playlist = youtubePlaylistItems();
    const collectionTitle = playlist.length > 1 ? youtubePlaylistTitle() : '';
    const partIndex = Math.max(0, Number(request && request.partIndex) || 0);
    const currentId = youtubeCurrentVideoId();
    const activeItem = partIndex && playlist[partIndex - 1] ? playlist[partIndex - 1] : null;
    const targetId = text(activeItem && activeItem.videoId) || currentId;
    const visionos = await youtubeVisionosResponse(targetId);
    if (visionos) {
      const descriptor = youtubeVisionosDescriptor(visionos, { playlist, partIndex, currentId, activeItem, collectionTitle });
      if (descriptor) {
        const subtitles = youtubeCaptionTracks(youtubePlayerResponse());
        if (subtitles.length) descriptor.subtitles = subtitles;
        return descriptor;
      }
    }
    return readYouTubeFromPage(request);
  }

  async function readYouTubeFromPage(request) {
    const playlist = youtubePlaylistItems();
    const collectionTitle = playlist.length > 1 ? youtubePlaylistTitle() : '';
    const partIndex = Math.max(0, Number(request && request.partIndex) || 0);
    const currentId = youtubeCurrentVideoId();
    const activeItem = partIndex && playlist[partIndex - 1] ? playlist[partIndex - 1] : null;
    let response = youtubePlayerResponse();
    if (activeItem && activeItem.videoId && activeItem.videoId !== currentId) {
      const fetched = await fetchYouTubePlaylistPlayer(activeItem.videoId);
      if (fetched) response = fetched;
    }
    if (!response) return { ok: false, site: 'youtube', error: '还没有读取到 YouTube 播放器数据，请先开始播放视频' };
    const status = text(response.playabilityStatus && response.playabilityStatus.status);
    if (status && status !== 'OK') {
      const reason = text(response.playabilityStatus.reason) || status;
      return { ok: false, site: 'youtube', error: 'YouTube 不允许播放：' + reason + '（会员/年龄限制视频需要登录）' };
    }
    const streaming = response.streamingData || {};
    const video = response.videoDetails || {};
    const formats = Array.isArray(streaming.formats) ? streaming.formats : [];
    const adaptive = Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : [];
    const options = [];
    const progressive = [];
    for (const format of formats) {
      const info = youtubeFormatUrl(format);
      if (!info.url) continue;
      const height = Number(format.height) || 0;
      const mime = String(format.mimeType || '');
      progressive.push({
        id: 'yt-progressive-' + format.itag,
        label: (height ? pickHeightLabel(height) : 'MP4') + ' · 音视频一体',
        kind: 'video',
        height,
        width: Number(format.width) || 0,
        codec: codecName(mime.split(';')[0].split('/')[1]) || 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: info.url, referer: 'https://www.youtube.com/', parallel: true }
      });
    }
    const byHeight = new Map();
    for (const format of adaptive) {
      const mime = String(format.mimeType || '');
      if (!/^video\//i.test(mime)) continue;
      const info = youtubeFormatUrl(format);
      if (!info.url || info.cipher) continue;
      const height = Number(format.height) || 0;
      const codec = mime.split(';')[0].split('/')[1] || '';
      const entry = {
        url: info.url,
        height,
        width: Number(format.width) || 0,
        fps: Number(format.fps) || 0,
        codec,
        mime,
        bandwidth: Number(format.bitrate) || Number(format.averageBitrate) || 0,
        itag: format.itag
      };
      const list = byHeight.get(height) || [];
      list.push(entry);
      byHeight.set(height, list);
    }
    const audioFormats = adaptive.filter(format => /^audio\//i.test(String(format.mimeType || '')))
      .map(format => {
        const info = youtubeFormatUrl(format);
        const mime = String(format.mimeType || '');
        return {
          url: info.url,
          mime,
          codec: mime.split(';')[0].split('/')[1] || '',
          bandwidth: Number(format.bitrate) || 0
        };
      })
      .filter(item => item.url)
      .sort((a, b) => b.bandwidth - a.bandwidth);
    const bestAudio = audioFormats.find(item => /^audio\/mp4|mp4a/i.test(item.mime + item.codec)) || audioFormats[0] || null;
    const heights = Array.from(byHeight.keys()).filter(Boolean).sort((a, b) => b - a);
    for (const height of heights.slice(0, 9)) {
      const list = byHeight.get(height).slice().sort((a, b) => {
        const rank = value => (/avc/i.test(value.codec) ? 3 : (/av01/i.test(value.codec) ? 2 : 1));
        return rank(b) - rank(a) || b.bandwidth - a.bandwidth;
      });
      const format = list[0];
      if (!format) continue;
      const option = {
        id: 'yt-' + format.itag,
        label: pickHeightLabel(height) + (format.fps >= 50 ? String(Math.round(format.fps)) : '') + ' · ' + codecName(format.codec),
        kind: 'video',
        height,
        width: format.width,
        fps: format.fps,
        codec: codecName(format.codec),
        ext: 'mp4',
        video: { type: 'file', url: format.url, referer: 'https://www.youtube.com/', parallel: true }
      };
      if (bestAudio && !/vp9|vp09/i.test(format.codec)) {
        option.audio = { type: 'file', url: bestAudio.url, referer: 'https://www.youtube.com/', parallel: true };
        option.merge = true;
      }
      options.push(option);
    }
    if (!options.length) options.push(...progressive);
    else options.push(...progressive);
    const audioOnly = audioFormats.slice(0, 3).map((item, index) => ({
      id: 'yt-audio-' + index,
      label: '音频 ' + (item.codec ? codecName(item.codec) : '') + ' ' + Math.round(item.bandwidth / 1000) + 'K',
      kind: 'audio',
      ext: /opus/i.test(item.codec) ? 'opus' : 'm4a',
      audio: { type: 'file', url: item.url, referer: 'https://www.youtube.com/', parallel: true }
    }));

    // Add the formats the player itself has already resolved.  This is what
    // makes full-quality downloads possible when the manifest only carries
    // signature-ciphered entries: the player's own request URLs are signed and
    // carry the transformed `n` parameter, so they stream at full speed.
    const captured = youtubeCapturedFormats();
    const capturedAudio = captured.filter(item => item.isAudio)
      .sort((a, b) => (b.length || 0) - (a.length || 0));
    const bestCapturedAudio = capturedAudio[0] || null;
    for (const item of capturedAudio.slice(0, 3)) {
      if (audioOnly.some(option => option.audio && option.audio.url === item.url)) continue;
      audioOnly.push({
        id: 'yt-captured-audio-' + item.itag,
        label: '音频 ' + (item.mime.indexOf('mp4') >= 0 ? 'AAC' : 'Opus') + ' · 播放器已解析',
        kind: 'audio',
        ext: item.mime.indexOf('mp4') >= 0 ? 'm4a' : 'opus',
        audio: { type: 'file', url: item.url, referer: 'https://www.youtube.com/', parallel: true }
      });
    }
    for (const item of captured.filter(entry => !entry.isAudio).slice(0, 8)) {
      if (options.some(option => option.video && option.video.url === item.url)) continue;
      const option = {
        id: 'yt-captured-' + item.itag,
        label: (item.height ? pickHeightLabel(item.height) : '已解析流') + (item.fps >= 50 ? String(item.fps) : '') + ' · 播放器已解析',
        kind: 'video',
        height: item.height,
        fps: item.fps,
        codec: codecName(String(item.mime.split(';')[0].split('/')[1] || '')) || 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: item.url, referer: 'https://www.youtube.com/', parallel: true }
      };
      if (bestCapturedAudio) {
        option.audio = { type: 'file', url: bestCapturedAudio.url, referer: 'https://www.youtube.com/', parallel: true };
        option.merge = true;
        option.audioLabel = '播放器音轨';
      }
      options.push(option);
    }
    // Manifest fallbacks: even when every adaptive URL is signature-ciphered,
    // the player may expose an HLS/DASH manifest that the download engine can
    // parse itself.
    if (streaming.hlsManifestUrl) {
      options.push({
        id: 'yt-hls',
        label: 'HLS 视频流（播放器清单）',
        kind: 'video',
        height: 0,
        codec: 'HLS',
        ext: 'mp4',
        video: { type: 'hls', url: httpUrl(streaming.hlsManifestUrl), referer: 'https://www.youtube.com/' }
      });
    }
    if (streaming.dashManifestUrl) {
      options.push({
        id: 'yt-dash',
        label: 'DASH 视频流（播放器清单）',
        kind: 'video',
        height: 0,
        codec: 'DASH',
        ext: 'mp4',
        video: { type: 'dash', url: httpUrl(streaming.dashManifestUrl), referer: 'https://www.youtube.com/' }
      });
    }
    if (!options.length) {
      const android = await youtubeAndroidFormats(text(video.videoId));
      if (android && android.streamingData) {
        const androidOptions = [];
        const formats = (android.streamingData.formats || []).concat(android.streamingData.adaptiveFormats || []);
        for (const format of formats) {
          const info = youtubeFormatUrl(format);
          if (!info.url || info.cipher) continue;
          const mime = String(format.mimeType || '');
          const height = Number(format.height) || 0;
          const isAudio = /^audio\//i.test(mime);
          if (isAudio) {
            audioOnly.push({
              id: 'yt-android-audio-' + format.itag,
              label: '音频 ' + codecName(mime.split(';')[0].split('/')[1] || ''),
              kind: 'audio',
              ext: /opus/i.test(mime) ? 'opus' : 'm4a',
              audio: { type: 'file', url: info.url, referer: 'https://www.youtube.com/', parallel: true }
            });
          } else {
            androidOptions.push({
              id: 'yt-android-' + format.itag,
              label: (height ? pickHeightLabel(height) : 'MP4') + ' · ' + codecName(mime.split(';')[0].split('/')[1] || ''),
              kind: 'video',
              height,
              width: Number(format.width) || 0,
              codec: codecName(mime.split(';')[0].split('/')[1] || ''),
              ext: 'mp4',
              video: { type: 'file', url: info.url, referer: 'https://www.youtube.com/', parallel: true }
            });
          }
        }
        const androidAudio = audioOnly.filter(item => String(item.id || '').indexOf('yt-android-audio-') === 0);
        const bestAndroidAudio = androidAudio[androidAudio.length - 1] || null;
        if (bestAndroidAudio) {
          for (const option of androidOptions) {
            option.audio = { type: 'file', url: bestAndroidAudio.audio.url, referer: 'https://www.youtube.com/', parallel: true };
            option.merge = true;
          }
        }
        options.push(...androidOptions);
      }
    }
    if (!options.length && !audioOnly.length) {
      return { ok: false, site: 'youtube', error: 'YouTube 播放器没有暴露可下载地址（可能需要登录或使用受限播放器）' };
    }
    const tracks = response.captions && response.captions.playerCaptionsTracklistRenderer
      && Array.isArray(response.captions.playerCaptionsTracklistRenderer.captionTracks)
      ? response.captions.playerCaptionsTracklistRenderer.captionTracks : [];
    const subtitles = tracks.slice(0, 8).map(track => ({
      lang: String(track.languageCode || ''),
      label: String(track.name && (track.name.simpleText || track.name.runs && track.name.runs[0] && track.name.runs[0].text) || track.languageCode || '字幕'),
      url: httpUrl(track.baseUrl ? String(track.baseUrl) + (String(track.baseUrl).indexOf('?') >= 0 ? '&' : '?') + 'fmt=vtt' : ''),
      ext: 'vtt',
      kind: track.kind || ''
    })).filter(item => item.url);
    const descriptor = {
      ok: true,
      site: 'youtube',
      title: text(video.title) || document.title.replace(/\s*-\s*YouTube$/, ''),
      author: text(video.author),
      duration: Number(video.lengthSeconds) || 0,
      cover: httpUrl(video.thumbnail && video.thumbnail.thumbnails && video.thumbnail.thumbnails.slice(-1)[0] && video.thumbnail.thumbnails.slice(-1)[0].url),
      pageUrl: location.href,
      videoId: text(video.videoId),
      options: options.concat(audioOnly),
      defaultOption: options[0] && options[0].id,
      subtitles,
      danmaku: null,
      live: Boolean(streaming.hlsManifestUrl && !streaming.formats && !streaming.adaptiveFormats)
    };
    if (streaming.hlsManifestUrl) descriptor.liveHls = httpUrl(streaming.hlsManifestUrl);
    if (playlist.length > 1) {
      descriptor.parts = playlist;
      descriptor.partIndex = partIndex || Math.max(1, playlist.findIndex(item => item.videoId === currentId) + 1);
      if (collectionTitle) descriptor.collectionTitle = collectionTitle;
    }
    if (activeItem && activeItem.title) descriptor.title = activeItem.title;
    return descriptor;
  }

  /* ----------------------------------------------------------------------- */
  /* Douyin                                                                   */
  /* ----------------------------------------------------------------------- */

  function douyinAwemeId(url) {
    const match = String(url || '').match(/\/(?:video|note)\/(\d{8,})/i) || String(url || '').match(/[?&](?:modal_id|aweme_id|vid)=(\d{8,})/i);
    return match ? match[1] : '';
  }

  function douyinPageAweme() {
    try {
      const router = window._ROUTER_DATA && window._ROUTER_DATA.loaderData;
      if (router) {
        const found = findDeep(router, node => node && typeof node === 'object'
          && (node.aweme_detail || (Array.isArray(node.videoInfoRes && node.videoInfoRes.item_list) && node.videoInfoRes.item_list.length)), 4000);
        if (found) {
          if (found.aweme_detail) return found.aweme_detail;
          if (found.videoInfoRes && found.videoInfoRes.item_list) return found.videoInfoRes.item_list[0];
        }
      }
      const state = window.__INITIAL_SSR_STATE__ || window.__INITIAL_STATE__;
      if (state) {
        const found = findDeep(state, node => node && typeof node === 'object' && node.aweme_detail, 4000);
        if (found) return found.aweme_detail;
        const video = findDeep(state, node => node && typeof node === 'object' && node.video && node.desc, 4000);
        if (video) return video;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function douyinDescriptor(detail, url) {
    if (!detail) return { ok: false, site: 'douyin', error: '没有读取到抖音视频数据，请刷新页面或先播放视频' };
    const video = detail.video || {};
    const options = [];
    const pushVideo = (addr, label, height) => {
      if (!addr) return;
      const urls = [];
      for (const raw of (Array.isArray(addr.url_list) ? addr.url_list : [addr.url])) {
        const value = httpUrl(raw);
        if (value && urls.indexOf(value) < 0) urls.push(value.replace(/playwm/g, 'play'));
      }
      if (!urls.length) return;
      options.push({
        id: 'douyin-' + label + '-' + height,
        label: label + (height ? ' ' + height + 'P' : ''),
        kind: 'video',
        height: Number(height) || 0,
        codec: 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: urls[0], urls, referer: 'https://www.douyin.com/', parallel: true }
      });
    };
    // One card per RESOLUTION, not per internal gear.  Douyin exposes many
    // bitrates with opaque gear names (normal_1080_0, low_720_0, adapt_low_...)
    // and repeats the same height in play_addr / download_addr; showing them
    // raw produced ~20 identical-looking cards.  Keep the best bitrate for
    // each height and give it a plain quality name.
    // Douyin reports the LONG side for portrait videos (1080x1920), and the
    // same clip can appear as 1080x1920 in one field and 1920x1080 in another.
    // Tier by the SHORT side so both collapse to one "1080P" card.
    const tierOf = value => {
      const n = Number(value) || 0;
      if (n >= 1440) return 1440;
      if (n >= 1080) return 1080;
      if (n >= 720) return 720;
      if (n >= 540) return 540;
      if (n >= 480) return 480;
      if (n >= 360) return 360;
      return n ? 240 : 0;
    };
    const qualityName = tier => tier >= 1440 ? '1440P 超清'
      : tier >= 1080 ? '1080P 高清'
        : tier >= 720 ? '720P 准高清'
          : tier >= 540 ? '540P 标清'
            : tier >= 480 ? '480P 标清' : '360P 流畅';
    const byHeight = new Map();
    const addVideo = (addr, height, bitrate) => {
      if (!addr) return;
      const urls = [];
      for (const raw of (Array.isArray(addr.url_list) ? addr.url_list : [addr.url])) {
        const value = httpUrl(raw);
        if (value && urls.indexOf(value) < 0) urls.push(value.replace(/playwm/g, 'play'));
      }
      if (!urls.length) return;
      const width = Number(addr.width) || 0;
      const addrHeight = Number(addr.height) || 0;
      const declared = Number(height) || 0;
      // Short side = the real quality dimension, whichever orientation won.
      const sides = [width, addrHeight, declared].filter(value => value > 0);
      const shortSide = sides.length > 1 ? Math.min.apply(null, sides) : (sides[0] || 0);
      const tier = tierOf(shortSide);
      if (!tier) return;
      // Landscape and portrait are different cuts of the same video.  Keep both
      // and label them, instead of merging one of them away.
      const longSide = sides.length > 1 ? Math.max.apply(null, sides) : (sides[0] || 0);
      let orientation = '';
      if (width && addrHeight && width !== addrHeight) orientation = addrHeight > width ? '竖屏' : '横屏';
      else if (declared && shortSide && declared !== shortSide) orientation = declared > shortSide ? '竖屏' : '横屏';
      if (!orientation && longSide && shortSide && longSide !== shortSide) {
        orientation = '竖屏';
      }
      const score = (Number(bitrate) || 0) + width + addrHeight + (Number(addr.data_size) || 0) / 1e6;
      const key = tier + '|' + orientation;
      const previous = byHeight.get(key);
      if (previous && previous.score >= score) return;
      byHeight.set(key, {
        height: tier,
        width: longSide,
        orientation,
        score,
        label: qualityName(tier) + (orientation ? ' · ' + orientation : ''),
        urls
      });
    };
    if (Array.isArray(video.bit_rate) && video.bit_rate.length) {
      for (const item of video.bit_rate) {
        if (!item) continue;
        const play = item.play_addr || item.play_addr_h264 || item.play_addr_265;
        addVideo(play, item.height || (play && play.height), item.bit_rate);
      }
    }
    addVideo(video.play_addr_h264, video.play_addr_h264 && video.play_addr_h264.height, 0);
    addVideo(video.play_addr, video.play_addr && video.play_addr.height, 0);
    // download_addr is usually the watermarked copy; only keep it when no
    // clean source exists for that height.
    addVideo(video.download_addr, video.download_addr && video.download_addr.height, -1);
    const orderedHeights = Array.from(byHeight.values()).sort((a, b) => b.height - a.height || b.score - a.score);
    for (const entry of orderedHeights) {
      options.push({
        id: 'douyin-' + entry.height + (entry.orientation ? '-' + entry.orientation : ''),
        label: entry.label,
        kind: 'video',
        height: entry.height,
        width: entry.width,
        orientation: entry.orientation,
        codec: 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: entry.urls[0], urls: entry.urls, referer: 'https://www.douyin.com/', parallel: true }
      });
    }
    if (!options.length) {
      // Last resort: an unlabelled direct URL is still better than nothing.
      const fallback = video.play_addr_h264 || video.play_addr || video.download_addr;
      if (fallback) {
        const urls = allHttp(fallback.url_list || [fallback.url]);
        if (urls.length) {
          options.push({
            id: 'douyin-mp4', label: 'MP4 视频', kind: 'video', height: 0, codec: 'MP4', ext: 'mp4',
            video: { type: 'file', url: urls[0], urls, referer: 'https://www.douyin.com/', parallel: true }
          });
        }
      }
    }
    const audioOption = [];
    const bitRateAudio = Array.isArray(video.bit_rate_audio) ? video.bit_rate_audio : [];
    for (const item of bitRateAudio) {
      const meta = item && item.audio_meta;
      const urls = allHttp(meta && (meta.url_list || [meta.main_url, meta.backup_url, meta.fallback_url]));
      if (!urls.length) continue;
      audioOption.push({
        id: 'douyin-audio-' + (item.bit_rate || urls[0].length),
        label: '音频 M4A' + (meta && meta.bitrate ? ' ' + Math.round(Number(meta.bitrate) / 1000) + 'K' : ''),
        kind: 'audio',
        ext: 'm4a',
        audio: { type: 'file', url: urls[0], urls, referer: 'https://www.douyin.com/' }
      });
      break;
    }
    if (!audioOption.length && detail.music && detail.music.play_url && Array.isArray(detail.music.play_url.url_list)) {
      const urls = allHttp(detail.music.play_url.url_list);
      if (urls.length) {
        audioOption.push({
          id: 'douyin-music',
          label: '背景音乐',
          kind: 'audio',
          // Not the video's own audio track: the summary pipeline must never
          // transcribe it as if it were the speech.
          role: 'music',
          ext: 'mp3',
          audio: { type: 'file', url: urls[0], urls, referer: 'https://www.douyin.com/' }
        });
      }
    }
    const images = [];
    if (Array.isArray(detail.images)) {
      for (const image of detail.images) {
        const urls = allHttp(image && image.url_list);
        if (urls.length) images.push({ url: urls[0], urls });
      }
    }
    const cover = [];
    if (video.origin_cover && Array.isArray(video.origin_cover.url_list)) cover.push(...allHttp(video.origin_cover.url_list));
    if (video.cover && Array.isArray(video.cover.url_list)) cover.push(...allHttp(video.cover.url_list));
    if (!options.length && !images.length) {
      return { ok: false, site: 'douyin', error: '抖音没有返回可下载的视频地址（可能需要登录）' };
    }
    return {
      ok: true,
      site: 'douyin',
      title: text(detail.desc) || document.title,
      author: text(detail.author && detail.author.nickname),
      duration: Math.round((Number(video.duration) || 0) / 1000),
      cover: cover[0] || '',
      pageUrl: location.href,
      videoId: String(detail.aweme_id || douyinAwemeId(url)),
      options: options.concat(audioOption),
      defaultOption: options[0] && options[0].id,
      images,
      subtitles: [],
      danmaku: null
    };
  }

  async function readDouyin(request) {
    const url = String((request && request.url) || location.href);
    const partIndex = Math.max(0, Number(request && request.partIndex) || 0);
    // Collection / creator batches request one part at a time by 1-based index.
    // Resolve it against the mix or creator list instead of the page's current
    // clip, otherwise every P would download the same video.
    if (partIndex > 0 && typeof douyinReadPart === 'function') {
      try {
        const partResult = await douyinReadPart(request, url, partIndex);
        if (partResult) return partResult;
        return { ok: false, site: 'douyin', error: '没有找到第 ' + partIndex + ' 个作品' };
      } catch (e) {
        return { ok: false, site: 'douyin', error: '抖音合集解析失败：' + String((e && e.message) || e) };
      }
    }
    let awemeId = String((request && (request.videoId || request.awemeId)) || '').trim() || douyinAwemeId(url);
    if (!awemeId) {
      // The recommendation/selected feed (/jingxuan) carries no clip id in
      // the address bar.  douyin_hook records the aweme id of the media/detail
      // request the page itself just made for the active clip; without this
      // the hook fell back to SSR data of the wrong item or returned no
      // descriptor at all, forcing the summary into the slow sniffer path.
      try {
        const lastId = String(window.__LPS_DOUYIN_LAST_AWEME_ID__ || '');
        if (/^\d{10,}$/.test(lastId)) awemeId = lastId;
      } catch (e) { /* ignore */ }
    }
    let detail = douyinPageAweme();
    if (awemeId) {
      const pageId = String((detail && detail.aweme_id) || '').trim();
      const pageVideo = detail && detail.video;
      const pageComplete = !!(pageVideo && Array.isArray(pageVideo.bit_rate) && pageVideo.bit_rate.length);
      const pageMatches = !!(pageVideo && pageId === awemeId);
      // Search and recommendation pages are SPAs: the address bar describes
      // the list, not the clip the user pressed, and SSR data can belong to
      // another card (or be missing entirely).  Resolve the exact aweme id
      // from the API payloads douyin_hook captured, then from the detail API
      // with the page's own signed query, so the dialog still gets every
      // bit_rate rendition instead of the generic sniffer fallback.
      if (!pageMatches || !pageComplete) {
        const cached = douyinCachedAweme(awemeId);
        const cachedComplete = !!(cached && cached.video && Array.isArray(cached.video.bit_rate) && cached.video.bit_rate.length);
        if (cachedComplete) {
          detail = cached;
        } else {
          const fetched = await fetchDouyinDetail(awemeId);
          if (fetched) detail = fetched;
          else if (cached) detail = cached;
          else if (detail && String(detail.aweme_id || '') !== awemeId) detail = null;
        }
      }
    }
    let descriptor = douyinDescriptor(detail, url);
    if (descriptor && descriptor.ok && /^\d{10,}$/.test(awemeId)
      && !/^\d{10,}$/.test(String(descriptor.videoId || ''))) {
      descriptor.videoId = awemeId;
    }
    // Attach the surrounding collection (mix) or the creator's video list so
    // the dialog offers "download all".  Missing helpers (isolated test
    // harnesses) simply skip this step.
    if (typeof douyinAttachScope === 'function') {
      try { descriptor = await douyinAttachScope(detail, descriptor, url); } catch (e) { /* keep single clip */ }
    }
    return descriptor;
  }

  function douyinCachedAweme(awemeId) {
    try {
      const cache = window.__LPS_DOUYIN_AWEME_CACHE__;
      const detail = cache && cache[String(awemeId || '')];
      if (detail && typeof detail === 'object' && detail.video
        && (!detail.aweme_id || String(detail.aweme_id) === String(awemeId))) return detail;
    } catch (e) { /* ignore */ }
    return null;
  }

  function douyinCookie(name) {
    try {
      const prefix = String(name) + '=';
      for (const part of String(document.cookie || '').split(';')) {
        const trimmed = part.trim();
        if (trimmed.indexOf(prefix) === 0) return decodeURIComponent(trimmed.slice(prefix.length));
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  async function fetchDouyinDetail(awemeId) {
    const id = String(awemeId || '').trim();
    if (!/^\d{10,}$/.test(id)) return null;
    const base = 'https://www.douyin.com/aweme/v1/web/aweme/detail/';
    const params = new URLSearchParams({
      device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web',
      update_version_code: '170400', pc_client_type: '1', pc_libra_divert: 'Mac',
      support_h265: '1', support_dash: '1', version_code: '290100', version_name: '29.1.0',
      cookie_enabled: 'true', screen_width: '1536', screen_height: '864',
      browser_language: 'zh-CN', browser_platform: 'Win32', browser_name: 'Edge',
      browser_version: '131.0.0.0', browser_online: 'true', engine_name: 'Blink',
      engine_version: '131.0.0.0', os_name: 'Windows', os_version: '10',
      cpu_core_num: '16', device_memory: '8', platform: 'PC', downlink: '10',
      effective_type: '4g', round_trip_time: '200', aweme_id: id
    });
    for (const name of ['webid', 'uifid', 'msToken']) {
      const value = douyinCookie(name);
      if (value) params.set(name, value);
    }
    const query = params.toString();
    let aBogus = '';
    try {
      if (typeof window.__LPS_GENERATE_A_BOGUS__ === 'function') {
        aBogus = String(window.__LPS_GENERATE_A_BOGUS__(query, navigator.userAgent) || '');
      }
    } catch (e) { aBogus = ''; }
    const minimal = new URLSearchParams({
      aweme_id: id, device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web',
      pc_client_type: '1', version_code: '290100', version_name: '29.1.0',
      browser_language: 'zh-CN', browser_platform: 'Win32', browser_name: 'Edge', browser_version: '131.0.0.0'
    });
    const targets = [
      base + '?' + query + (aBogus ? '&a_bogus=' + encodeURIComponent(aBogus) : ''),
      base + '?' + minimal.toString()
    ];
    for (const target of targets) {
      try {
        const response = await fetch(target, {
          credentials: 'include', headers: { Accept: 'application/json, text/plain, */*' }
        });
        const raw = await response.text();
        if (/^\s*Blocked by/i.test(raw)) continue;
        const data = JSON.parse(raw);
        const detail = data && (data.aweme_detail || data.awemeDetail || data.detail);
        if (detail && detail.video && (!detail.aweme_id || String(detail.aweme_id) === id)) return detail;
      } catch (e) { /* try the minimal query next */ }
    }
    return null;
  }

  /* ---- Douyin collections (mix) and creator video lists ------------------ */

  const DOUYIN_WEB_API = 'https://www.douyin.com/aweme/v1/web';
  const douyinScopeCache = new Map();

  function douyinWebParams(extra) {
    const params = new URLSearchParams({
      device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web',
      update_version_code: '170400', pc_client_type: '1', pc_libra_divert: 'Mac',
      support_h265: '1', support_dash: '1', version_code: '290100', version_name: '29.1.0',
      cookie_enabled: 'true', screen_width: '1536', screen_height: '864',
      browser_language: 'zh-CN', browser_platform: 'Win32', browser_name: 'Edge',
      browser_version: '131.0.0.0', browser_online: 'true', engine_name: 'Blink',
      engine_version: '131.0.0.0', os_name: 'Windows', os_version: '10',
      cpu_core_num: '16', device_memory: '8', platform: 'PC', downlink: '10',
      effective_type: '4g', round_trip_time: '200'
    });
    for (const key of Object.keys(extra || {})) {
      if (extra[key] === undefined || extra[key] === null || extra[key] === '') continue;
      params.set(key, String(extra[key]));
    }
    for (const name of ['webid', 'uifid', 'msToken']) {
      const value = douyinCookie(name);
      if (value) params.set(name, value);
    }
    return params;
  }

  /** Signed request with the same signed -> minimal fallback as fetchDouyinDetail. */
  async function douyinApiGet(path, extra) {
    const base = DOUYIN_WEB_API + path;
    const params = douyinWebParams(extra);
    const query = params.toString();
    let aBogus = '';
    try {
      if (typeof window.__LPS_GENERATE_A_BOGUS__ === 'function') {
        aBogus = String(window.__LPS_GENERATE_A_BOGUS__(query, navigator.userAgent) || '');
      }
    } catch (e) { aBogus = ''; }
    const minimal = new URLSearchParams(Object.assign({
      device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web', pc_client_type: '1',
      version_code: '290100', version_name: '29.1.0', browser_language: 'zh-CN',
      browser_platform: 'Win32', browser_name: 'Edge', browser_version: '131.0.0.0'
    }, extra || {}));
    const targets = [
      base + '?' + query + (aBogus ? '&a_bogus=' + encodeURIComponent(aBogus) : ''),
      base + '?' + minimal.toString()
    ];
    for (const target of targets) {
      try {
        const response = await fetch(target, {
          credentials: 'include', headers: { Accept: 'application/json, text/plain, */*' }
        });
        const raw = await response.text();
        if (/^\s*Blocked by/i.test(raw)) continue;
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object') continue;
        const hasList = Array.isArray(data.aweme_list) || Array.isArray(data.awemeList)
          || data.mix_info || data.mix_detail || data.mixInfo || data.mixDetail
          || typeof data.has_more !== 'undefined' || typeof data.cursor !== 'undefined'
          || typeof data.max_cursor !== 'undefined';
        if (hasList) return data;
        if (data.status_code && data.status_code !== 0) continue;
        return data;
      } catch (e) { /* try the minimal query next */ }
    }
    return null;
  }

  /** Feed list payloads into the shared cache douyin_hook exposes on window. */
  function douyinRememberAweme(id, item) {
    try {
      const cache = window.__LPS_DOUYIN_AWEME_CACHE__;
      if (!cache || !item || typeof item !== 'object' || !item.video) return;
      const existing = cache[id];
      const nextHas = Array.isArray(item.video.bit_rate) && item.video.bit_rate.length > 0;
      const prevHas = !!(existing && existing.video && Array.isArray(existing.video.bit_rate) && existing.video.bit_rate.length);
      if (existing && (prevHas || !nextHas)) return;
      cache[id] = item.aweme_id ? item : Object.assign({ aweme_id: id }, item);
    } catch (e) { /* ignore */ }
  }

  function douyinScopeCached(cacheKey, loader) {
    const now = Date.now();
    const hit = douyinScopeCache.get(cacheKey);
    if (hit && now - hit.at < 120000) return hit.promise;
    const promise = Promise.resolve().then(loader).then(result => {
      if (!result || !Array.isArray(result.parts) || !result.parts.length) {
        const current = douyinScopeCache.get(cacheKey);
        if (current && current.promise === promise) douyinScopeCache.delete(cacheKey);
      }
      return result;
    }, () => {
      const current = douyinScopeCache.get(cacheKey);
      if (current && current.promise === promise) douyinScopeCache.delete(cacheKey);
      return null;
    });
    douyinScopeCache.set(cacheKey, { at: now, promise });
    if (douyinScopeCache.size > 8) {
      for (const stale of Array.from(douyinScopeCache.keys())) {
        if (douyinScopeCache.size <= 6) break;
        if (stale !== cacheKey) douyinScopeCache.delete(stale);
      }
    }
    return promise;
  }

  function douyinScopePart(item, position) {
    const id = String((item && (item.aweme_id || item.awemeId)) || '').trim();
    return {
      index: position + 1,
      title: text(item && item.desc) || ('作品 ' + (position + 1)),
      url: 'https://www.douyin.com/video/' + id,
      awemeId: id,
      duration: Math.round((Number(item && item.video && item.video.duration) || 0) / 1000)
    };
  }

  async function douyinMixName(mixId) {
    const data = await douyinApiGet('/mix/detail/', { mix_id: mixId });
    if (!data) return '';
    const info = data.mix_info || data.mix_detail || data.mixInfo || data.mixDetail || {};
    return text(info.mix_name || info.mixName);
  }

  function douyinMixParts(mixId, seed) {
    return douyinScopeCached('mix:' + mixId, async () => {
      const parts = [];
      const seen = new Set();
      let title = text(seed && seed.mix_info && (seed.mix_info.mix_name || seed.mix_info.mixName));
      let cursor = 0;
      for (let page = 0; page < 12; page++) {
        const data = await douyinApiGet('/mix/aweme/', { mix_id: mixId, cursor, count: 20 });
        if (!data) break;
        const list = Array.isArray(data.aweme_list) ? data.aweme_list : (Array.isArray(data.awemeList) ? data.awemeList : []);
        let added = 0;
        for (const item of list) {
          const id = String((item && (item.aweme_id || item.awemeId)) || '').trim();
          if (!/^\d{8,}$/.test(id) || seen.has(id)) continue;
          seen.add(id);
          parts.push(douyinScopePart(item, parts.length));
          douyinRememberAweme(id, item);
          added += 1;
        }
        if (!title && data.mix_info) title = text(data.mix_info.mix_name || data.mix_info.mixName);
        if (!title && data.mix_detail) title = text(data.mix_detail.mix_name || data.mix_detail.mixName);
        const rawNext = data.cursor !== undefined && data.cursor !== null ? data.cursor : data.max_cursor;
        const next = Number(rawNext);
        if (!added || !Number(data.has_more)) break;
        if (!Number.isFinite(next) || next === cursor) break;
        cursor = next;
      }
      if (!title) title = await douyinMixName(mixId);
      return { kind: 'mix', id: mixId, title: title || ('抖音合集 ' + mixId), parts };
    });
  }

  function douyinUserParts(secUid, seedTitle) {
    return douyinScopeCached('user:' + secUid, async () => {
      const parts = [];
      const seen = new Set();
      let title = text(seedTitle);
      // douyinUserTitle() already falls back to the generic label; clear it
      // so the first listed clip can still supply the real nickname.
      if (title === '博主全部视频') title = '';
      let cursor = 0;
      for (let page = 0; page < 25; page++) {
        const data = await douyinApiGet('/aweme/post/', {
          sec_user_id: secUid, max_cursor: cursor, count: 20, locate_query: 'false'
        });
        if (!data) break;
        const list = Array.isArray(data.aweme_list) ? data.aweme_list : (Array.isArray(data.awemeList) ? data.awemeList : []);
        let added = 0;
        for (const item of list) {
          const id = String((item && (item.aweme_id || item.awemeId)) || '').trim();
          if (!/^\d{8,}$/.test(id) || seen.has(id)) continue;
          seen.add(id);
          if (!title && item.author && item.author.nickname) title = text(item.author.nickname);
          parts.push(douyinScopePart(item, parts.length));
          douyinRememberAweme(id, item);
          added += 1;
        }
        const rawNext = data.max_cursor !== undefined && data.max_cursor !== null ? data.max_cursor : data.cursor;
        const next = Number(rawNext);
        if (!added || !Number(data.has_more)) break;
        if (!Number.isFinite(next) || next === cursor) break;
        cursor = next;
      }
      return { kind: 'user', id: secUid, title: title || '博主全部视频', parts };
    });
  }

  function douyinModalAwemeId(url) {
    try {
      const info = new URL(String(url || location.href), location.href);
      const raw = info.searchParams.get('modal_id') || info.searchParams.get('aweme_id') || info.searchParams.get('vid') || '';
      if (/^\d{8,}$/.test(String(raw))) return String(raw);
    } catch (e) { /* ignore */ }
    return douyinAwemeId(url);
  }

  function douyinUserTitle(detail, url) {
    let name = text(detail && detail.author && detail.author.nickname);
    if (name) return name;
    try {
      const states = [window._ROUTER_DATA && window._ROUTER_DATA.loaderData, window.__INITIAL_SSR_STATE__, window.__INITIAL_STATE__];
      for (const state of states) {
        if (!state) continue;
        const found = findDeep(state, node => !!(node && typeof node === 'object' && node.user && (node.user.sec_uid || node.user.secUid) && node.user.nickname), 4000);
        if (found && found.user) { name = text(found.user.nickname); if (name) break; }
      }
    } catch (e) { /* ignore */ }
    return name || '博主全部视频';
  }

  /** Decide whether the current Douyin URL is a collection (mix) or creator page. */
  function douyinScopeTarget(url, detail) {
    let info = null;
    try { info = new URL(String(url || location.href), location.href); } catch (e) { info = null; }
    if (!info) return null;
    const host = String(info.hostname || '').toLowerCase();
    if (host.indexOf('douyin.com') < 0) return null;
    const path = info.pathname || '';
    const params = info.searchParams;
    const userMatch = path.match(/\/user\/([A-Za-z0-9_-]{8,})/);
    const secUid = userMatch ? userMatch[1] : '';
    const subTab = String(params.get('showSubTab') || '').toLowerCase();
    // Creator feed tab ("TA 的作品"): every clip of this creator, not a mix.
    if (subTab === 'video' && secUid) return { kind: 'user', id: secUid, needsMix: false };
    let mixId = '';
    const mixMatch = path.match(/\/(?:collection|mix)\/(\d{8,})/);
    if (mixMatch) mixId = mixMatch[1];
    if (!mixId && params.get('mix_id')) mixId = String(params.get('mix_id'));
    if (!mixId && detail && detail.mix_info) mixId = String(detail.mix_info.mix_id || detail.mix_info.mixId || '');
    // Only look into hydrated page state on collection surfaces (a compilation
    // tab or a modal opened from one); on a plain /video/ page unrelated
    // recommendations also carry mix_info and must not hijack the clip.
    const collectionSurface = subTab === 'compilation' || !!mixMatch || !!params.get('mix_id') || !!params.get('modal_id');
    if (!mixId && collectionSurface) {
      const modalId = params.get('modal_id') || '';
      try {
        const states = [window._ROUTER_DATA, window.__INITIAL_SSR_STATE__, window.__INITIAL_STATE__];
        for (const state of states) {
          if (!state) continue;
          const found = findDeep(state, node => !!(node && typeof node === 'object' && node.mix_info
            && (node.mix_info.mix_id || node.mix_info.mixId)
            && (!modalId || String(node.aweme_id || node.awemeId || '') === String(modalId))), 4000);
          if (found) { mixId = String(found.mix_info.mix_id || found.mix_info.mixId || ''); break; }
        }
      } catch (e) { /* ignore */ }
    }
    if (mixId) return { kind: 'mix', id: mixId, needsMix: false };
    if (secUid) return { kind: 'user', id: secUid, needsMix: subTab === 'compilation' };
    return null;
  }

  async function douyinResolveScope(url, detail) {
    let seed = detail || null;
    let target = douyinScopeTarget(url, seed);
    if (target && target.needsMix) {
      // Compilation tab without mix info in hand: read the opened clip to
      // discover which collection (mix_id) it belongs to.
      const modalId = douyinModalAwemeId(url);
      let modalDetail = modalId ? douyinCachedAweme(modalId) : null;
      if (modalId && (!modalDetail || !modalDetail.mix_info)) {
        const fetched = await fetchDouyinDetail(modalId);
        if (fetched) { modalDetail = fetched; seed = fetched; }
      }
      const mixInfo = modalDetail && modalDetail.mix_info;
      if (mixInfo && (mixInfo.mix_id || mixInfo.mixId)) {
        target = { kind: 'mix', id: String(mixInfo.mix_id || mixInfo.mixId), needsMix: false };
        seed = modalDetail;
      }
    }
    if (!target || !target.id) return null;
    if (target.kind === 'mix') return douyinMixParts(target.id, seed);
    return douyinUserParts(target.id, douyinUserTitle(seed, url));
  }

  function douyinApplyScope(descriptor, scope, partIndex, currentId) {
    if (!descriptor || !descriptor.ok || !scope || !Array.isArray(scope.parts) || !scope.parts.length) return descriptor;
    const parts = scope.parts.slice();
    let index = Number(partIndex) || 0;
    if (!index) {
      const found = parts.findIndex(part => String(part.awemeId) === String(currentId || ''));
      if (found >= 0) index = found + 1;
      else if (currentId) {
        parts.unshift({
          index: 0,
          title: String(descriptor.title || '作品 1').slice(0, 120),
          url: 'https://www.douyin.com/video/' + currentId,
          awemeId: String(currentId),
          duration: Number(descriptor.duration) || 0
        });
        index = 1;
      } else {
        index = 1;
      }
    }
    if (index > parts.length) return descriptor;
    parts.forEach((part, i) => { part.index = i + 1; });
    descriptor.parts = parts;
    descriptor.partIndex = index;
    descriptor.collectionTitle = scope.title || descriptor.author || (scope.kind === 'user' ? '博主全部视频' : '抖音合集');
    descriptor.collectionKind = scope.kind;
    descriptor.collectionKey = (scope.kind === 'user' ? 'douyin-user:' : 'douyin-mix:') + scope.id;
    return descriptor;
  }

  async function douyinAttachScope(detail, descriptor, url) {
    if (!descriptor || !descriptor.ok) return descriptor;
    const scope = await douyinResolveScope(url, detail);
    if (!scope || !Array.isArray(scope.parts) || scope.parts.length < 2) return descriptor;
    return douyinApplyScope(descriptor, scope, 0, descriptor.videoId || (detail && detail.aweme_id) || '');
  }

  async function douyinReadPart(request, url, partIndex) {
    const pageDetail = douyinPageAweme();
    const scope = await douyinResolveScope(url, pageDetail);
    if (!scope || !Array.isArray(scope.parts) || !scope.parts.length) return null;
    const part = scope.parts[partIndex - 1];
    if (!part) return { ok: false, site: 'douyin', error: '合集里没有第 ' + partIndex + ' 个作品' };
    const partUrl = 'https://www.douyin.com/video/' + part.awemeId;
    let detail = null;
    const pageId = String((pageDetail && pageDetail.aweme_id) || '');
    if (pageDetail && pageId && pageId === String(part.awemeId)) detail = pageDetail;
    if (!detail) {
      const cached = douyinCachedAweme(part.awemeId);
      const cachedReady = !!(cached && cached.video && Array.isArray(cached.video.bit_rate) && cached.video.bit_rate.length);
      if (cachedReady) {
        detail = cached;
      } else {
        const fetched = await fetchDouyinDetail(part.awemeId);
        if (fetched) detail = fetched;
        else if (cached) detail = cached;
      }
    }
    if (!detail) return { ok: false, site: 'douyin', error: '没有读取到第 ' + partIndex + ' 个作品的视频数据' };
    const descriptor = douyinDescriptor(detail, partUrl);
    return douyinApplyScope(descriptor, scope, partIndex, part.awemeId);
  }

  /* ----------------------------------------------------------------------- */
  /* Kuaishou                                                                 */
  /* ----------------------------------------------------------------------- */

  async function readKuaishou(request) {
    const url = String((request && request.url) || location.href);
    const photoId = (url.match(/\/short-video\/([^?&#/]+)/i) || [])[1]
      || (url.match(/\/f\/([^?&#/]+)/i) || [])[1] || '';
    let detail = null;
    try {
      const state = window.__APOLLO_STATE__ || window.__INITIAL_STATE__;
      if (state) {
        detail = findDeep(state, node => node && typeof node === 'object' && node.photo && (node.photo.photoUrl || node.photo.manifest), 8000);
      }
    } catch (e) { /* ignore */ }
    if (!detail && photoId) {
      const query = 'query VisionVideoDetail($photoId: String) { visionVideoDetail(photoId: $photoId) { status photo { id duration caption coverUrl photoUrl photoH265Url manifest { adaptationSet { representation { url width height avgBitrate size } } } } } }';
      try {
        const response = await fetch('https://www.kuaishou.com/graphql', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationName: 'VisionVideoDetail', variables: { photoId }, query })
        });
        const data = await response.json();
        const photo = data && data.data && data.data.visionVideoDetail && data.data.visionVideoDetail.photo;
        if (photo) detail = { photo };
      } catch (e) { /* ignore */ }
    }
    const photo = detail && detail.photo;
    if (!photo) return { ok: false, site: 'kuaishou', error: '没有读取到快手视频数据，请先播放视频或登录' };
    const options = [];
    const sets = photo.manifest && photo.manifest.adaptationSet;
    for (const set of Array.isArray(sets) ? sets : (sets ? [sets] : [])) {
      for (const rep of (set && set.representation) || []) {
        const url = httpUrl(rep && rep.url);
        if (!url) continue;
        const height = Number(rep.height) || 0;
        options.push({
          id: 'ks-' + height + '-' + options.length,
          label: pickHeightLabel(height) + (rep.avgBitrate ? ' ' + Math.round(Number(rep.avgBitrate) / 1000) + 'K' : ''),
          kind: 'video',
          height,
          width: Number(rep.width) || 0,
          codec: 'MP4',
          ext: 'mp4',
          video: { type: 'file', url, urls: [url], referer: 'https://www.kuaishou.com/' }
        });
      }
    }
    for (const [label, raw] of [['MP4 原画', photo.photoUrl], ['MP4 H.265', photo.photoH265Url]]) {
      const url = httpUrl(raw);
      if (!url) continue;
      options.push({
        id: 'ks-' + label,
        label,
        kind: 'video',
        height: 0,
        codec: 'MP4',
        ext: 'mp4',
        video: { type: 'file', url, urls: [url], referer: 'https://www.kuaishou.com/' }
      });
    }
    if (!options.length) return { ok: false, site: 'kuaishou', error: '快手没有返回视频地址' };
    options.sort((a, b) => (b.height || 0) - (a.height || 0));
    return {
      ok: true,
      site: 'kuaishou',
      title: text(photo.caption) || document.title,
      author: '',
      duration: Math.round((Number(photo.duration) || 0) / 1000),
      cover: httpUrl(photo.coverUrl),
      pageUrl: location.href,
      videoId: String(photo.id || photoId),
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  /* ----------------------------------------------------------------------- */
  /* Xiaohongshu                                                              */
  /* ----------------------------------------------------------------------- */

  function readXiaohongshu(request) {
    const url = String((request && request.url) || location.href);
    let note = null;
    try {
      const state = window.__INITIAL_STATE__;
      if (state) {
        const map = findDeep(state, node => node && typeof node === 'object' && node.noteDetailMap, 4000);
        if (map && map.noteDetailMap) {
          const noteId = (url.match(/\/(?:explore|discovery\/item)\/([0-9a-z]+)/i) || [])[1] || '';
          const entry = (noteId && map.noteDetailMap[noteId]) || Object.values(map.noteDetailMap)[0];
          note = entry && entry.note;
        }
        if (!note) {
          const found = findDeep(state, node => node && typeof node === 'object' && node.note && node.note.video, 8000);
          if (found) note = found.note;
        }
      }
    } catch (e) { /* ignore */ }
    if (!note) return { ok: false, site: 'xiaohongshu', error: '没有读取到小红书笔记数据（页面可能要求登录）' };
    const options = [];
    const stream = note.video && note.video.media && note.video.media.stream;
    const pushStream = (list, label) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const urls = allHttp([item.masterUrl, item.master_url].concat(item.backupUrls || item.backup_urls || []));
        if (!urls.length) continue;
        options.push({
          id: 'xhs-' + label + '-' + options.length,
          label: label + (item.height ? ' ' + item.height + 'P' : ''),
          kind: 'video',
          height: Number(item.height) || 0,
          codec: label,
          ext: 'mp4',
          video: { type: 'file', url: urls[0], urls, referer: 'https://www.xiaohongshu.com/', parallel: true }
        });
      }
    };
    if (stream) {
      pushStream(stream.h264, 'H.264');
      pushStream(stream.h265, 'H.265');
      pushStream(stream.av1, 'AV1');
      const hls = stream.hls && httpUrl(stream.hls.masterUrl || stream.hls.master_url);
      if (hls) {
        options.push({
          id: 'xhs-hls',
          label: 'HLS 视频流',
          kind: 'video',
          height: 0,
          codec: 'HLS',
          ext: 'mp4',
          video: { type: 'hls', url: hls, referer: 'https://www.xiaohongshu.com/' }
        });
      }
    }
    const images = [];
    const imageList = Array.isArray(note.imageList) ? note.imageList : [];
    for (const image of imageList) {
      const urls = allHttp([image.urlDefault || image.url_default, image.urlPre || image.url_pre].concat(image.infoList || []).map(item => item && (item.url || item)));
      if (urls.length) images.push({ url: urls[0], urls });
    }
    if (!options.length && !images.length) return { ok: false, site: 'xiaohongshu', error: '小红书笔记没有可下载的视频' };
    options.sort((a, b) => (b.height || 0) - (a.height || 0));
    return {
      ok: true,
      site: 'xiaohongshu',
      title: text(note.title || note.desc) || document.title,
      author: text(note.user && note.user.nickname),
      duration: Math.round((Number(note.video && note.video.media && note.video.media.video && note.video.media.video.duration) || 0) / 1000),
      cover: allHttp([note.video && note.video.image && note.video.image.firstFrame])[0] || '',
      pageUrl: location.href,
      videoId: (url.match(/\/(?:explore|discovery\/item)\/([0-9a-z]+)/i) || [])[1] || '',
      options,
      defaultOption: options[0] && options[0].id,
      images,
      subtitles: [],
      danmaku: null
    };
  }

  /* ----------------------------------------------------------------------- */
  /* Xigua / 抖音国际版 / Instagram / X / Facebook                             */
  /* ----------------------------------------------------------------------- */

  function readXigua(request) {
    const url = String((request && request.url) || location.href);
    let video = null;
    try {
      const state = window._SSR_HYDRATED_DATA || window.__INITIAL_STATE__;
      if (state) {
        video = findDeep(state, node => node && typeof node === 'object'
          && (node.video_list || node.videoResource || (node.video_list && node.video_list.normal)), 20000);
      }
    } catch (e) { /* ignore */ }
    const options = [];
    const list = (video && video.video_list) || (video && video.videoResource
      && (video.videoResource.normal && video.videoResource.normal.video_list)) || null;
    if (list && typeof list === 'object') {
      for (const key of Object.keys(list)) {
        const item = list[key];
        if (!item || typeof item !== 'object') continue;
        const urls = allHttp([item.main_url, item.backup_url_1, item.backup_url_2].concat(item.url_list || []));
        if (!urls.length) continue;
        options.push({
          id: 'xigua-' + key,
          label: String(item.definition || key) + (item.vwidth ? ' ' + item.vwidth + 'x' + item.vheight : ''),
          kind: 'video',
          height: Number(item.vheight) || 0,
          codec: 'MP4',
          ext: 'mp4',
          video: { type: 'file', url: urls[0], urls, referer: 'https://www.ixigua.com/', parallel: true }
        });
      }
    }
    const og = metaContent('og:video') || metaContent('og:video:url');
    if (og) options.push({ id: 'xigua-og', label: '页面视频地址', kind: 'video', height: 0, codec: 'MP4', ext: 'mp4', video: { type: 'file', url: httpUrl(og), referer: 'https://www.ixigua.com/' } });
    if (!options.length) return readGeneric(request);
    return {
      ok: true,
      site: 'xigua',
      title: metaContent('og:title') || document.title,
      author: '',
      duration: 0,
      cover: httpUrl(metaContent('og:image')),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  function readTikTok(request) {
    const url = String((request && request.url) || location.href);
    let item = null;
    try {
      const data = window.__UNIVERSAL_DATA_FOR_REHYDRATION__;
      if (data) {
        item = findDeep(data, node => node && typeof node === 'object'
          && (node.itemStruct || (node.video && (node.video.playAddr || node.video.downloadAddr))), 20000);
        if (item && item.itemStruct) item = item.itemStruct;
      }
      if (!item) {
        const state = window.SIGI_STATE;
        if (state && state.ItemModule) item = Object.values(state.ItemModule)[0];
      }
    } catch (e) { /* ignore */ }
    const video = item && item.video;
    if (!video) return readGeneric(request);
    const options = [];
    const bitrate = Array.isArray(video.bitrateInfo) ? video.bitrateInfo.slice() : [];
    bitrate.sort((a, b) => (Number(b.Bitrate) || 0) - (Number(a.Bitrate) || 0));
    for (const info of bitrate) {
      const play = info && info.PlayAddr;
      const urls = allHttp(play && (play.UrlList || [play.Url]));
      if (!urls.length) continue;
      options.push({
        id: 'tt-' + (info.GearName || options.length),
        label: String(info.GearName || '高清') + (play.Height ? ' ' + play.Height + 'P' : ''),
        kind: 'video',
        height: Number(play.Height) || 0,
        codec: 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: urls[0], urls, referer: 'https://www.tiktok.com/', parallel: true }
      });
    }
    for (const [label, addr] of [['无水印 MP4', video.downloadAddr], ['播放地址', video.playAddr]]) {
      const url = httpUrl(addr);
      if (!url || options.some(option => option.video && option.video.url === url)) continue;
      options.push({ id: 'tt-' + label, label, kind: 'video', height: 0, codec: 'MP4', ext: 'mp4', video: { type: 'file', url, urls: [url], referer: 'https://www.tiktok.com/', parallel: true } });
    }
    if (!options.length) return readGeneric(request);
    const music = item.music && (item.music.playUrl || item.music.play_url);
    const audio = httpUrl(music);
    if (audio) {
      options.push({ id: 'tt-audio', label: '背景音乐', kind: 'audio', role: 'music', ext: 'mp3', audio: { type: 'file', url: audio, urls: [audio], referer: 'https://www.tiktok.com/' } });
    }
    return {
      ok: true,
      site: 'tiktok',
      title: text(item.desc || (video.video && video.video.title)) || document.title,
      author: text(item.author && (item.author.uniqueId || item.author.nickname)),
      duration: 0,
      cover: httpUrl(video.originCover || video.cover),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  function readInstagram(request) {
    const url = String((request && request.url) || location.href);
    const candidates = [];
    const og = metaContent('og:video') || metaContent('og:video:url');
    if (og) candidates.push(httpUrl(og));
    // The isolated content script also sniffs resource URLs; use them when the
    // React page did not expose og:video / a <video> source.
    for (const entry of (Array.isArray(request && request.candidates) ? request.candidates : [])) {
      const value = httpUrl(typeof entry === 'string' ? entry : (entry && entry.url));
      if (value && /video\.twimg\.com/i.test(value) && /\.(?:mp4|m3u8)(?:$|\?)/i.test(value)) candidates.push(value);
    }
    try {
      const shared = window._sharedData || null;
      if (shared) {
        const node = findDeep(shared, value => value && typeof value === 'object' && Array.isArray(value.video_versions), 30000);
        if (node) {
          for (const item of node.video_versions) {
            const candidate = httpUrl(item && item.url);
            if (candidate) candidates.push(candidate);
          }
        }
      }
    } catch (e) { /* ignore */ }
    for (const script of parseJsonScripts()) {
      try {
        const node = findDeep(script, value => value && typeof value === 'object' && Array.isArray(value.video_versions), 30000);
        if (node) for (const item of node.video_versions) {
          const candidate = httpUrl(item && item.url);
          if (candidate) candidates.push(candidate);
        }
      } catch (e) { /* ignore */ }
    }
    for (const candidate of performanceMediaUrls(/cdninstagram|fbcdn/i)) {
      if (/\.mp4(?:$|\?)/i.test(candidate)) candidates.push(candidate);
    }
    const unique = candidates.filter((item, index) => item && candidates.indexOf(item) === index);
    if (!unique.length) return readGeneric(request);
    const options = unique.map((candidate, index) => ({
      id: 'ig-' + index,
      label: index === 0 ? '视频 MP4' : '备用地址 ' + index,
      kind: 'video',
      height: 0,
      codec: 'MP4',
      ext: 'mp4',
      video: { type: 'file', url: candidate, urls: [candidate], referer: 'https://www.instagram.com/' }
    }));
    return {
      ok: true,
      site: 'instagram',
      title: metaContent('og:title') || document.title,
      author: '',
      duration: 0,
      cover: httpUrl(metaContent('og:image')),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  /** X titles read "NASA on X: \"tweet text\"" — keep the tweet text. */
  function twitterCleanTitle(value) {
    let title = String(value || '').replace(/\s+/g, ' ').trim();
    if (!title) return '';
    const onX = /^.+?\s+on\s+(?:X|Twitter)\s*:\s*["“]?([\s\S]+?)["”]?$/i.exec(title);
    if (onX && onX[1]) title = onX[1];
    title = title.replace(/https?:\/\/t\.co\/\w+/gi, ' ').replace(/\s+/g, ' ').trim();
    title = title.replace(/\s*[-–—|/]\s*(?:X|Twitter)\s*$/i, '');
    return title.trim();
  }

  async function readTwitter(request) {
    const url = String((request && request.url) || location.href);
    const mediaIdPattern = /(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|ext_tw_video|amplify_video|tweet_video)\/(\d{6,})/ig;
    const mediaIdsOf = value => {
      const found = [];
      const source = String(value || '');
      mediaIdPattern.lastIndex = 0;
      let match;
      while ((match = mediaIdPattern.exec(source))) {
        if (found.indexOf(match[1]) < 0) found.push(match[1]);
      }
      return found;
    };
    // A status page also renders recommended videos, and each of them loads its
    // own amplify_video HLS set.  Mixing them offers another tweet's video and
    // lets the wrong master win the quality expansion.  Tie the URLs to the
    // focal tweet through the media ids on its player posters / og:image.
    const tweetMediaIds = [];
    const addMediaIds = value => {
      for (const id of mediaIdsOf(value)) if (tweetMediaIds.indexOf(id) < 0) tweetMediaIds.push(id);
    };
    try {
      const statusId = (String(location.pathname || '').match(/\/status\/(\d{6,})/) || [])[1] || '';
      if (statusId) {
        for (const article of document.querySelectorAll('article')) {
          if (!article.querySelector('a[href*="/status/' + statusId + '"]')) continue;
          for (const video of article.querySelectorAll('video')) {
            // A quoted tweet nests its own <article>; only the focal player's
            // media belongs to this tweet.
            if (typeof video.closest === 'function' && video.closest('article') !== article) continue;
            const parts = [];
            for (const name of ['poster', 'data-poster', 'data-src']) {
              const attr = typeof video.getAttribute === 'function' ? video.getAttribute(name) : '';
              if (attr) parts.push(attr);
            }
            if (video.currentSrc) parts.push(video.currentSrc);
            if (video.src) parts.push(video.src);
            for (const source of video.querySelectorAll('source')) parts.push(source.src);
            addMediaIds(parts.join(' '));
          }
          break;
        }
      }
    } catch (e) { /* keep the URL list unscoped */ }
    addMediaIds(metaContent('og:image'));
    // X's HLS is fragmented MP4: the init maps (`…/vid/avc1/0/0/1280x720/x.mp4`,
    // `…/aud/mp4a/0/0/128000/x.mp4`) end in `.mp4` just like a progressive
    // rendition, and the subtitle playlist lives under `/pl/s0/`.  Offering
    // those as selectable MP4 qualities produced tiny unplayable cards that
    // also hid the real HLS renditions from the quality expansion.
    const isFmp4InitUrl = value => /\/amplify_video\/\d+\/(?:vid|aud)\/[^/?#]+\/\d+\/\d+\//i.test(String(value || ''))
      || /\/(?:vid|aud)\/[^/?#]+\/\d+\/\d+\/[^/?#]+\.(?:mp4|m4s)(?:$|[?#])/i.test(String(value || ''));
    const isSubtitlePlaylist = value => /\/pl\/s\d+\//i.test(String(value || ''))
      || /\.(?:vtt|srv[123])(?:$|[?#])/i.test(String(value || ''));
    const usableCandidate = value => {
      const text = String(value || '');
      if (!/^https?:\/\//i.test(text)) return false;
      if (isFmp4InitUrl(text) || isSubtitlePlaylist(text)) return false;
      if (tweetMediaIds.length && !tweetMediaIds.some(id => text.indexOf(id) >= 0)) return false;
      return true;
    };
    const candidates = [];
    const og = metaContent('og:video') || metaContent('og:video:url');
    if (og) candidates.push(httpUrl(og));
    // The isolated content script also sniffs resource URLs; use them when the
    // React page did not expose og:video / a <video> source.
    for (const entry of (Array.isArray(request && request.candidates) ? request.candidates : [])) {
      const value = httpUrl(typeof entry === 'string' ? entry : (entry && entry.url));
      if (value && /video\.twimg\.com/i.test(value) && /\.(?:mp4|m3u8)(?:$|\?)/i.test(value)) candidates.push(value);
    }
    for (const candidate of performanceMediaUrls(/video\.twimg\.com/i)) {
      if (/\.(?:m3u8|mp4)(?:$|\?)/i.test(candidate)) candidates.push(candidate);
    }
    for (const candidate of inlineMediaUrls()) {
      if (/video\.twimg\.com/i.test(candidate) && /\.(?:mp4|m3u8)(?:$|\?)/i.test(candidate)) candidates.push(candidate);
    }
    for (const video of document.querySelectorAll('video')) {
      for (const source of video.querySelectorAll('source')) {
        if (/video\.twimg\.com/i.test(String(source.src || ''))) candidates.push(httpUrl(source.src));
      }
      if (/video\.twimg\.com/i.test(String(video.currentSrc || ''))) candidates.push(httpUrl(video.currentSrc));
    }
    // Tweet pages do not expose og:video for every post, and the player may use
    // a blob URL.  The syndication endpoint returns the original video variants
    // and works without login; this is the same public metadata yt-dlp uses.
    if (!candidates.some(item => /\.(?:mp4|m3u8)(?:$|\?)/i.test(item))) {
      try {
        const statusId = (String(location.pathname || '').match(/\/status\/(\d{6,})/) || [])[1];
        if (statusId) {
          // `token` is derived from the id (the same value x.com's own embed
          // widget sends).  A made-up token makes the endpoint answer 4xx, so
          // the public metadata never arrived and X videos fell through to the
          // generic sniffer.  Cross-origin CORS still blocks reading it from
          // the page; the worker repeats this call with host permissions.
          const token = ((Number(statusId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
          const endpoint = 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(statusId)
            + '&lang=en&token=' + encodeURIComponent(token);
          const response = await fetch(endpoint, { credentials: 'omit', headers: { Accept: 'application/json' } });
          if (response.ok) {
            const data = await response.json();
            const variants = [];
            const collect = value => {
              if (!value || typeof value !== 'object') return;
              if (Array.isArray(value)) { value.forEach(collect); return; }
              if (value.video_info && Array.isArray(value.video_info.variants)) variants.push(...value.video_info.variants);
              for (const key of Object.keys(value)) {
                if (key === 'video_info') continue;
                const child = value[key];
                if (child && typeof child === 'object') collect(child);
              }
            };
            collect(data);
            for (const variant of variants) {
              const value = httpUrl(variant && variant.url);
              if (value) candidates.push(value);
            }
          }
        }
      } catch (e) { /* fall through to generic */ }
    }
    const unique = candidates.filter((item, index) => item && candidates.indexOf(item) === index && usableCandidate(item));
    // Playlists are ranked so the master (`/pl/<hash>.m3u8`) comes first, then
    // the video variants, then the audio renditions: the hook reply only
    // carries the first few URLs and the master is the one that also lists the
    // separate audio track.
    const hlsAudioHint = /(?:^|[/._-])(?:aud|audio|audio[-_]?only)(?:[/._-]|$)|mp4a|\.(?:m4a|aac)(?:$|[?#])/i;
    const hlsVariantHint = /\/pl\/(?:avc1|hev1|hvc1|vp9|vp09|av01)\//i;
    const hlsRank = value => {
      if (hlsAudioHint.test(value)) return 2;
      if (hlsVariantHint.test(String(value).split('?')[0])) return 1;
      return 0;
    };
    const hls = unique.filter(item => /\.m3u8/i.test(item))
      .map((value, index) => ({ url: value, index, rank: hlsRank(value) }))
      .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
      .map(item => item.url);
    const mp4 = unique.filter(item => /\.mp4/i.test(item)).map(url => {
      const match = /\/(\d+)x(\d+)\//.exec(url) || [];
      return { url, width: Number(match[1]) || 0, height: Number(match[2]) || 0 };
    }).sort((a, b) => (b.height - a.height) || (b.width - a.width));
    if (!hls.length && !mp4.length) return readGeneric(request);
    const options = [];
    for (const item of mp4) {
      options.push({
        id: 'x-mp4-' + options.length,
        label: (item.height ? pickHeightLabel(item.height) + ' · ' : '') + 'MP4' + (item.width && item.height ? ' ' + item.width + 'x' + item.height : ''),
        kind: 'video',
        height: item.height,
        width: item.width,
        bandwidth: 0,
        codec: 'MP4',
        ext: 'mp4',
        video: { type: 'file', url: item.url, urls: [item.url], referer: 'https://x.com/' }
      });
    }
    if (hls.length) {
      // Hand over every captured .m3u8: the first one is not always the master
      // playlist, and only the master links the separate audio rendition.
      options.push({ id: 'x-hls', label: 'HLS 视频流（最高画质）', kind: 'video', height: 0, codec: 'HLS', ext: 'mp4', video: { type: 'hls', url: hls[0], urls: hls, referer: 'https://x.com/' } });
    }
    return {
      ok: true,
      site: 'twitter',
      title: twitterCleanTitle(metaContent('og:description')) || twitterCleanTitle(metaContent('og:title')) || document.title,
      author: '',
      duration: 0,
      cover: httpUrl(metaContent('og:image')),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  function readFacebook(request) {
    const url = String((request && request.url) || location.href);
    const candidates = [];
    for (const property of ['og:video', 'og:video:url', 'og:video:secure_url']) {
      const value = httpUrl(metaContent(property));
      if (value) candidates.push(value);
    }
    for (const candidate of performanceMediaUrls(/fbcdn\.net/i)) {
      if (/\.(?:mp4|m3u8)(?:$|\?)/i.test(candidate)) candidates.push(candidate);
    }
    const unique = candidates.filter((item, index) => item && candidates.indexOf(item) === index);
    if (!unique.length) return readGeneric(request);
    const options = unique.map((candidate, index) => ({
      id: 'fb-' + index,
      label: index === 0 ? '视频 MP4' : '备用地址 ' + index,
      kind: 'video',
      height: 0,
      codec: 'MP4',
      ext: 'mp4',
      video: { type: 'file', url: candidate, urls: [candidate], referer: 'https://www.facebook.com/' }
    }));
    return {
      ok: true,
      site: 'facebook',
      title: metaContent('og:title') || document.title,
      author: '',
      duration: 0,
      cover: httpUrl(metaContent('og:image')),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  /* ----------------------------------------------------------------------- */
  /* Generic fallback: page metadata, DOM players and network entries          */
  /* ----------------------------------------------------------------------- */

  function readGeneric(request) {
    const candidates = [];
    const add = (url, type) => {
      const value = httpUrl(url);
      if (!value) return;
      if (/\.(?:ts|m4s|key)(?:$|[?#])/i.test(value)) return;
      if (/(?:^|\/)(?:init|seg|segment|chunk|frag)[-_]?\d*\.(?:mp4|m4s|ts)(?:$|[?#])/i.test(value)) return;
      if (candidates.some(item => item.url === value)) return;
      candidates.push({ url: value, type: type || '' });
    };
    for (const property of ['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream']) {
      add(metaContent(property), 'file');
    }
    for (const item of (request && Array.isArray(request.candidates) ? request.candidates : [])) {
      const hint = String(item && (item.srcKind || item.mediaKind || '')).toLowerCase();
      const type = hint === 'hls' ? 'hls' : (hint === 'dash' ? 'dash' : (hint === 'audio' ? 'audio' : ''));
      add(item && (item.url || item), type);
    }
    for (const url of domVideoSources()) add(url, '');
    for (const url of performanceMediaUrls()) add(url, '');
    // Inline scripts / page HTML carry the signed m3u8 on sites whose player
    // has not started yet (jable.tv and similar streaming pages).
    for (const url of inlineMediaUrls()) add(url, '');
    const options = [];
    const videos = [];
    const audios = [];
    for (const item of candidates) {
      if (/\.m3u8(?:$|[?#])/i.test(item.url) || item.type === 'hls') videos.push({ url: item.url, type: 'hls' });
      else if (/\.mpd(?:$|[?#])/i.test(item.url) || item.type === 'dash') videos.push({ url: item.url, type: 'dash' });
      else if (item.type === 'audio' || /\.(?:mp3|m4a|aac|opus|ogg|wav)(?:$|[?#])/i.test(item.url)) audios.push(item.url);
      else videos.push({ url: item.url, type: 'file' });
    }
    // Streams first: on a streaming page the HLS/DASH manifest is the complete
    // video, while a plain MP4 found in the DOM is usually a preview/ad clip.
    videos.sort((a, b) => {
      const rank = item => item.type === 'hls' ? 0 : (item.type === 'dash' ? 1 : 2);
      return rank(a) - rank(b);
    });
    // Every captured .m3u8 usually belongs to the same stream: the master,
    // each variant and the audio rendition.  Hand them all to the engine as
    // one option's candidates so it can pick the master (the only playlist
    // that links the separate audio) instead of the user guessing between
    // identically named "HLS 视频流" entries.
    const hlsUrls = [];
    for (const item of videos) {
      if (item.type === 'hls' && hlsUrls.indexOf(item.url) < 0) hlsUrls.push(item.url);
    }
    videos.forEach((item, index) => {
      if (item.type === 'hls' && item.url !== hlsUrls[0]) return;
      options.push({
        id: 'generic-video-' + index,
        label: item.type === 'hls' ? 'HLS 视频流' : (item.type === 'dash' ? 'DASH 视频流' : '视频文件'),
        kind: 'video',
        height: 0,
        codec: item.type.toUpperCase(),
        ext: 'mp4',
        video: { type: item.type, url: item.url, urls: item.type === 'hls' ? hlsUrls : [item.url], referer: location.href }
      });
    });
    audios.forEach((url, index) => {
      options.push({
        id: 'generic-audio-' + index,
        label: '音频文件',
        kind: 'audio',
        ext: /\.mp3/i.test(url) ? 'mp3' : 'm4a',
        audio: { type: 'file', url, urls: [url], referer: location.href }
      });
    });
    if (!options.length) {
      return {
        ok: false,
        site: 'generic',
        error: '这个页面没有找到可直接下载的媒体地址。请先播放视频，或者试试工具栏里的“抓取当前页资源”。'
      };
    }
    const video = document.querySelector('video');
    return {
      ok: true,
      site: 'generic',
      title: metaContent('og:title') || document.title,
      author: metaContent('author'),
      duration: Number(video && video.duration) || 0,
      cover: httpUrl(metaContent('og:image')),
      pageUrl: location.href,
      options,
      defaultOption: options[0].id,
      subtitles: [],
      danmaku: null
    };
  }

  /* ----------------------------------------------------------------------- */
  /* Dispatcher                                                               */
  /* ----------------------------------------------------------------------- */

  const HOSTS = {
    bilibili: /(^|\.)bilibili\.com$/i,
    youtube: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i,
    douyin: /(^|\.)(douyin\.com|iesdouyin\.com)$/i,
    kuaishou: /(^|\.)(kuaishou\.com|gifshow\.com|chenzhongtech\.com)$/i,
    xiaohongshu: /(^|\.)xiaohongshu\.com$/i,
    xigua: /(^|\.)(ixigua\.com|xiguavideo\.cn)$/i,
    tiktok: /(^|\.)tiktok\.com$/i,
    instagram: /(^|\.)instagram\.com$/i,
    twitter: /(^|\.)(twitter\.com|x\.com)$/i,
    facebook: /(^|\.)(facebook\.com|fb\.watch)$/i
  };

  function detectSite() {
    const host = String(location.hostname || '');
    for (const [site, pattern] of Object.entries(HOSTS)) {
      if (pattern.test(host)) return site;
    }
    return 'generic';
  }

  async function extract(request) {
    const site = detectSite();
    const url = String((request && request.url) || location.href);
    try {
      if (site === 'bilibili') return await readBilibili(request);
      if (site === 'youtube') return readYouTube(request);
      if (site === 'douyin') return await readDouyin(request);
      if (site === 'kuaishou') return await readKuaishou(request);
      if (site === 'xiaohongshu') return readXiaohongshu(request);
      if (site === 'xigua') return readXigua(request);
      if (site === 'tiktok') return readTikTok(request);
      if (site === 'instagram') return readInstagram(request);
      if (site === 'twitter') return readTwitter(request);
      if (site === 'facebook') return readFacebook(request);
      return readGeneric(request);
    } catch (error) {
      return { ok: false, site, error: String((error && error.message) || error).slice(0, 200) };
    }
  }

  let hookToken = '';

  function respond(id, token, descriptor) {
    try {
      window.postMessage({
        source: 'LPS_SITE_RESULT',
        id,
        token: String(token || ''),
        ok: !!(descriptor && descriptor.ok),
        descriptor: descriptor || null
      }, '*');
    } catch (e) { /* ignore */ }
  }

  /* ----------------------------------------------------------------------- */
  /* Message hardening                                                        */
  /* ----------------------------------------------------------------------- */
  // Messages posted on `window` are readable by every page script, so the
  // HELLO token is only a noise filter.  Everything crossing this boundary is
  // treated as untrusted input: request URLs must belong to the current origin,
  // media URLs must be public http(s) URLs on the current site's known CDNs,
  // and descriptors are rebuilt from a whitelist of plain JSON fields.

  const SITE_MEDIA_HOSTS = {
    bilibili: /(?:^|\.)(?:bilibili\.com|bilivideo\.com|bilivideo\.cn|hdslb\.com|biliapi\.net|biliapi\.com|akamaized\.net|biliimg\.com)$/i,
    youtube: /(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com|googleusercontent\.com|ytimg\.com|ggpht\.com)$/i,
    douyin: /(?:^|\.)(?:douyin\.com|iesdouyin\.com|douyinvod\.com|douyincdn\.com|byteicdn\.com|douyinpic\.com|zjcdn\.com|snssdk\.com|pstatp\.com|byteimg\.com|bytecdn\.cn)$/i,
    kuaishou: /(?:^|\.)(?:kuaishou\.com|gifshow\.com|chenzhongtech\.com|kwaicdn\.com|kwimgs\.com|yximgs\.com|kspkg\.com)$/i,
    xiaohongshu: /(?:^|\.)(?:xiaohongshu\.com|xhscdn\.com)$/i,
    xigua: /(?:^|\.)(?:ixigua\.com|xiguavideo\.cn|ixiguavideo\.com|byteimg\.com|byteicdn\.com|bytecdn\.cn|snssdk\.com|zjcdn\.com|pstatp\.com)$/i,
    tiktok: /(?:^|\.)(?:tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokv\.com|muscdn\.com|ibytedtos\.com|byteoversea\.com|byteicdn\.com)$/i,
    instagram: /(?:^|\.)(?:instagram\.com|cdninstagram\.com|fbcdn\.net)$/i,
    twitter: /(?:^|\.)(?:twitter\.com|x\.com|twimg\.com|t\.co)$/i,
    facebook: /(?:^|\.)(?:facebook\.com|fb\.watch|fbcdn\.net)$/i
  };

  function cleanText(value, max) {
    return text(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max || 200);
  }

  function isPublicHttpUrl(value) {
    let parsed = null;
    try { parsed = new URL(String(value || ''), location.href); } catch (e) { return false; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false;
    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host === '::1' || host === '0.0.0.0') return false;
    if (/(?:^|\.)(?:localhost|local|internal)$/i.test(host)) return false;
    if (/^127\.|^10\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return false;
    if (/^(?:fc|fd|fe8|fe9|fea|feb)/i.test(host)) return false;
    return true;
  }

  function allowedMediaUrl(value, site) {
    const url = httpUrl(value);
    if (!url || !isPublicHttpUrl(url)) return '';
    const rule = SITE_MEDIA_HOSTS[site];
    if (!rule) return url;
    try {
      const host = String(new URL(url).hostname || '').toLowerCase();
      return rule.test(host) ? url : '';
    } catch (e) { return ''; }
  }

  function sanitizeSource(source, site) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const urls = [];
    const add = value => {
      const url = allowedMediaUrl(value, site);
      if (url && urls.indexOf(url) < 0 && urls.length < 8) urls.push(url);
    };
    add(source.url);
    if (Array.isArray(source.urls)) source.urls.slice(0, 8).forEach(add);
    if (!urls.length) return null;
    const out = { url: urls[0] };
    if (source.urls !== undefined) out.urls = urls;
    if (source.type !== undefined) {
      const type = cleanText(source.type, 12).toLowerCase();
      if (/^[a-z][a-z0-9_-]*$/.test(type)) out.type = type;
    }
    if (source.variantUrl !== undefined) {
      const variant = allowedMediaUrl(source.variantUrl, site);
      if (variant) out.variantUrl = variant;
    }
    if (source.referer !== undefined && isPublicHttpUrl(source.referer)) out.referer = cleanText(source.referer, 1024);
    if (typeof source.parallel === 'boolean') out.parallel = source.parallel;
    return out;
  }

  function sanitizeOption(option, site, index) {
    if (!option || typeof option !== 'object' || Array.isArray(option)) return null;
    const kind = option.kind === 'audio' ? 'audio' : (option.kind === 'video' ? 'video' : '');
    if (!kind) return null;
    const video = sanitizeSource(option.video, site);
    const audio = sanitizeSource(option.audio, site);
    if (kind === 'video' ? !video : !(audio || video)) return null;
    const ext = cleanText(option.ext, 8).toLowerCase();
    const out = {
      id: cleanText(option.id, 80) || ('opt-' + index),
      kind,
      label: cleanText(option.label, 120),
      ext: /^[a-z0-9]{1,8}$/.test(ext) ? ext : '',
      codec: cleanText(option.codec, 24),
      height: Math.max(0, Math.round(Number(option.height) || 0)),
      width: Math.max(0, Math.round(Number(option.width) || 0)),
      bandwidth: Math.max(0, Math.round(Number(option.bandwidth) || 0)),
      merge: option.merge !== false,
      role: cleanText(option.role, 16),
      orientation: cleanText(option.orientation, 16),
      title: cleanText(option.title, 200)
    };
    if (video) out.video = video;
    if (audio) out.audio = audio;
    return out;
  }

  function sanitizeDescriptor(descriptor, site) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
      return { ok: false, site, pageUrl: location.href, error: 'empty descriptor', options: [], subtitles: [], danmaku: null, parts: [] };
    }
    const out = {
      ok: !!descriptor.ok,
      site,
      pageUrl: location.href,
      title: cleanText(descriptor.title, 300) || cleanText(document.title, 300),
      author: cleanText(descriptor.author, 120),
      duration: Math.max(0, Number(descriptor.duration) || 0),
      cover: allowedMediaUrl(descriptor.cover, site),
      defaultOption: cleanText(descriptor.defaultOption, 80),
      options: [],
      subtitles: [],
      danmaku: null,
      parts: []
    };
    if (descriptor.error) out.error = cleanText(descriptor.error, 300);
    if (Array.isArray(descriptor.options)) {
      descriptor.options.slice(0, 60).forEach((option, index) => {
        const clean = sanitizeOption(option, site, index);
        if (clean) out.options.push(clean);
      });
    }
    if (Array.isArray(descriptor.subtitles)) {
      descriptor.subtitles.slice(0, 30).forEach(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return;
        const url = allowedMediaUrl(item.url, site);
        if (!url) return;
        const ext = cleanText(item.ext, 8).toLowerCase();
        out.subtitles.push({
          lang: cleanText(item.lang, 24),
          label: cleanText(item.label, 120) || '字幕',
          url,
          ext: /^[a-z0-9]{1,8}$/.test(ext) ? ext : '',
          kind: cleanText(item.kind, 24)
        });
      });
    }
    if (descriptor.danmaku && typeof descriptor.danmaku === 'object' && !Array.isArray(descriptor.danmaku)) {
      const url = allowedMediaUrl(descriptor.danmaku.url, site);
      if (url) out.danmaku = { url, ext: 'xml', label: cleanText(descriptor.danmaku.label, 40) || '弹幕 XML' };
    }
    if (Array.isArray(descriptor.parts)) {
      descriptor.parts.slice(0, 200).forEach((part, index) => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return;
        out.parts.push({
          index: Math.max(1, Math.round(Number(part.index) || (index + 1))),
          title: cleanText(part.title, 120),
          duration: Math.max(0, Number(part.duration) || 0),
          videoId: cleanText(part.videoId, 64),
          cid: cleanText(part.cid, 40)
        });
      });
    }
    ['collectionTitle', 'collectionKey', 'collectionKind'].forEach(field => {
      if (descriptor[field] === undefined) return;
      const value = cleanText(descriptor[field], field === 'collectionTitle' ? 120 : 160);
      if (value) out[field] = value;
    });
    if (!out.defaultOption || !out.options.some(option => option.id === out.defaultOption)) {
      out.defaultOption = out.options[0] ? out.options[0].id : '';
    }
    return out;
  }

  function normalizeExtractRequest(data) {
    if (!data || typeof data !== 'object') return null;
    const id = cleanText(data.id, 64);
    if (!id) return null;
    // The content script only ever asks about the page it runs on.  A request
    // naming another origin can only come from a page script and is ignored.
    let requested = '';
    if (data.url !== undefined && data.url !== '') {
      try {
        const parsed = new URL(String(data.url), location.href);
        const here = new URL(location.href);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === here.host) requested = parsed.href;
      } catch (e) { requested = ''; }
      if (!requested) return null;
    }
    const candidates = [];
    if (Array.isArray(data.candidates)) {
      data.candidates.slice(0, 30).forEach(item => {
        const rawUrl = item && typeof item === 'object' ? item.url : item;
        const url = isPublicHttpUrl(rawUrl) ? httpUrl(rawUrl) : '';
        if (!url || candidates.length >= 30) return;
        candidates.push({
          url,
          kind: cleanText(item && typeof item === 'object' ? item.kind : '', 16),
          srcKind: cleanText(item && typeof item === 'object' ? item.srcKind : '', 16)
        });
      });
    }
    const videoId = cleanText(data.videoId || data.awemeId, 64);
    return {
      source: 'LPS_SITE_EXTRACT',
      id,
      url: requested || location.href,
      partIndex: Math.max(0, Math.min(10000, Math.floor(Number(data.partIndex) || 0))),
      videoId: /^[A-Za-z0-9_-]*$/.test(videoId) ? videoId : '',
      maxHeight: Math.max(0, Math.round(Number(data.maxHeight) || 0)),
      candidates
    };
  }

  window.addEventListener('message', event => {
    if (event.source !== window || !event.data) return;
    if (event.data.source === 'LPS_HOOK_HELLO') {
      if (typeof event.data.token === 'string' && event.data.token) hookToken = event.data.token;
      return;
    }
    if (event.data.source !== 'LPS_SITE_EXTRACT') return;
    const request = normalizeExtractRequest(event.data);
    if (!request) return;
    // A request may carry the token it expects echoed, but it must never
    // replace the session token: page scripts can post requests too, and
    // overwriting it would let them silence every later captured-media push.
    const token = hookToken || (typeof event.data.token === 'string' ? event.data.token : '');
    const site = detectSite();
    extract(request).then(descriptor => respond(request.id, token, sanitizeDescriptor(descriptor, site)),
      error => respond(request.id, token, { ok: false, site, pageUrl: location.href, error: cleanText((error && error.message) || error, 200), options: [], subtitles: [], danmaku: null, parts: [] }));
  });

  // Tell the isolated world that the hook is ready, so it does not have to
  // poll after injecting this file on demand.
  try {
    window.postMessage({ source: 'LPS_SITE_HOOK_READY' }, '*');
  } catch (e) { /* ignore */ }
})();
