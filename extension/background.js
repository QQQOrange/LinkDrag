'use strict';

/* ============================================================================
 * LinkDrag — MV3 service worker
 * ----------------------------------------------------------------------------
 * The content-script core is deliberately self-contained.  This worker only
 * provides the capabilities that a content script cannot reliably provide:
 *   • privileged cross-origin fetch (host permissions, no page CORS)
 *   • tab creation without the page's opener
 *   • context menus, toolbar badge, commands and on-demand script injection
 *   • a single place to rebuild menus when extension-level settings change
 * ========================================================================== */

const VERSION = chrome.runtime.getManifest().version;
const NAMESPACE = 'LPS_EXT';
const SETTINGS_KEY = 'FOX_QQQORANGE_PREVIEW_140_SETTINGS';
const AI_CONFIG_KEY = 'FOX_QQQORANGE_PREVIEW_140_AI';
const UPDATE_CONFIG_KEY = 'LINKDRAG_UPDATE_CONFIG';
const UPDATE_REPO = 'QQQOrange/LinkDrag';
const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO}/releases`;
const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const UPDATE_NOTIFY_COOLDOWN = 10 * 60 * 1000;
let updateCheckPromise = null;
const DEFAULT_AI_CONFIG = {
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com/v1/chat/completions',
  model: 'deepseek-chat',
  apiKey: '',
  apiKeys: {},
  models: {},
  providerConfigs: {},
  selectedModels: {},
  mediaApiKey: '',
  mediaModel: 'FunAudioLLM/SenseVoiceSmall',
  mediaEndpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions'
};
const aiStreamControllers = new WeakMap();

const CONTEXT_MENU_IDS = ['ldp-preview-link', 'ldp-preview-image', 'ldp-preview-selection', 'ldp-open-settings'];
const MAX_FETCH_BYTES = 12 * 1024 * 1024;
const capturedMediaByTab = new Map();
/** Last chrome.tabs.captureVisibleTab time (rate limit is 2 calls/second). */
let lastCaptureAt = 0;
const MEDIA_URL_HINTS = ['douyinvod', 'video/tos', 'aweme/v1/play'];
const MEDIA_URL_EXTENSIONS = new Set(['mp4', 'm4s', 'flv', 'mp3', 'm4a', 'webm', 'ts', 'aac', 'm3u8', 'mpd']);
/**
 * Cheap pre-filter run on every webRequest in every tab.  Only URLs whose path
 * extension is a media extension, or that carry one of a few platform-specific
 * markers, are worth classifying.  The equivalent regex was scanned over every
 * URL; this keeps the common case to one lowercase pass plus a Set lookup.
 */
function looksLikeMediaRequest(url) {
  const target = String(url || '');
  if (!target) return false;
  const lower = target.toLowerCase();
  const query = lower.indexOf('?');
  const path = query >= 0 ? lower.slice(0, query) : lower;
  const dot = path.lastIndexOf('.');
  if (dot > path.lastIndexOf('/') && MEDIA_URL_EXTENSIONS.has(path.slice(dot + 1))) return true;
  for (let index = 0; index < MEDIA_URL_HINTS.length; index += 1) {
    if (lower.indexOf(MEDIA_URL_HINTS[index]) >= 0) return true;
  }
  const mime = lower.indexOf('mime_type=');
  if (mime >= 0) {
    const value = lower.slice(mime + 10);
    if (value.startsWith('video') || value.startsWith('audio')) return true;
  }
  return false;
}
const HLS_REQUEST_RE = /\.m3u8(?:$|\?)|[?&](?:format|type)=m3u8/i;
const DASH_REQUEST_RE = /\.mpd(?:$|\?)/i;
/**
 * Classify a captured media request so the content script can offer the right
 * button.  Extensionless CDN URLs are common, so the response content-type from
 * onHeadersReceived is the reliable signal; the URL pattern is the fallback.
 */
function classifyCapturedMedia(url, contentType) {
  const target = String(url || '');
  const type = String(contentType || '').toLowerCase();
  if (HLS_REQUEST_RE.test(target) || /mpegurl/.test(type)) return 'hls';
  if (DASH_REQUEST_RE.test(target) || /dash\+xml/.test(type)) return 'dash';
  // HLS/DASH segments and keys are pieces of a stream, not standalone files.
  // Returning them as `video` used to make the newest `.ts` segment win over
  // the playlist that actually describes the whole video.
  if (/\.(?:ts|m4s|key)(?:$|\?)/i.test(target)
    || /(?:^|\/)(?:init|seg|segment|chunk|frag|part)[-_]?\d*\.(?:mp4|m4s|ts)(?:$|\?)/i.test(target)) return 'segment';
  if (/^audio\//.test(type) || /\.(?:mp3|m4a|aac|oga|opus|wav)(?:$|\?)/i.test(target)) return 'audio';
  if (/^video\//.test(type) || /\.(?:mp4|flv|webm|mov|mkv)(?:$|\?)/i.test(target)) return 'video';
  return '';
}
// MV3 workers are evicted aggressively, which used to wipe the in-memory
// capture list; a user who waited a few seconds before opening the summary got
// "no downloadable media".  Mirror it into session storage (cleared when the
// browser closes) so the data survives a worker restart.
const CAPTURE_STORE_PREFIX = 'ldp:capturedMedia:';
let capturePersistTimer = 0;
const dirtyCaptureTabs = new Set();
function scheduleCapturePersist(tabId) {
  if (Number.isInteger(tabId) && tabId >= 0) dirtyCaptureTabs.add(tabId);
  if (capturePersistTimer) return;
  capturePersistTimer = setTimeout(() => {
    capturePersistTimer = 0;
    const dirty = Array.from(dirtyCaptureTabs);
    dirtyCaptureTabs.clear();
    if (!dirty.length) return;
    try {
      const payload = {};
      const removals = [];
      for (const id of dirty) {
        const list = capturedMediaByTab.get(id);
        if (Array.isArray(list) && list.length) payload[CAPTURE_STORE_PREFIX + id] = list.slice(0, 32);
        else removals.push(CAPTURE_STORE_PREFIX + id);
      }
      const storage = chrome.storage && chrome.storage.session;
      if (!storage) return;
      if (Object.keys(payload).length) storage.set(payload).catch(() => {});
      if (removals.length) storage.remove(removals).catch(() => {});
    } catch (e) { /* ignore */ }
  }, 700);
}
async function loadCapturedMedia(tabId) {
  const memory = capturedMediaByTab.get(tabId);
  if (Array.isArray(memory) && memory.length) return memory;
  try {
    if (!chrome.storage || !chrome.storage.session) return memory || [];
    const key = CAPTURE_STORE_PREFIX + tabId;
    const stored = await chrome.storage.session.get(key);
    const list = stored && Array.isArray(stored[key]) ? stored[key] : [];
    if (list.length) capturedMediaByTab.set(tabId, list);
    return list;
  } catch (e) { return memory || []; }
}
try {
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(tabId => {
      capturedMediaByTab.delete(tabId);
      try {
        if (chrome.storage && chrome.storage.session) chrome.storage.session.remove(CAPTURE_STORE_PREFIX + tabId).catch(() => {});
      } catch (e) { /* ignore */ }
    });
  }
} catch (e) { /* ignore */ }

function rememberCapturedMedia(tabId, url, requestType, contentType) {
  if (tabId < 0 || !/^https?:\/\//i.test(String(url || ''))) return;
  const kind = classifyCapturedMedia(url, contentType);
  // Segments would flood the 32-entry list and evict the playlist / file that
  // the user actually wants to download, so they are never remembered.
  if (kind === 'segment') return;
  const list = capturedMediaByTab.get(tabId) || [];
  const existing = list.find(entry => entry && entry.url === url);
  if (existing) {
    if (contentType && !existing.contentType) existing.contentType = String(contentType).slice(0, 80);
    if (kind) existing.kind = kind;
    scheduleCapturePersist(tabId);
    return;
  }
  list.unshift({
    url,
    at: Date.now(),
    type: requestType || '',
    kind,
    contentType: contentType ? String(contentType).slice(0, 80) : ''
  });
  if (list.length > 32) list.length = 32;
  capturedMediaByTab.set(tabId, list);
  scheduleCapturePersist(tabId);
}
function clearCapturedMedia(tabId) {
  if (!Number.isInteger(tabId)) return;
  capturedMediaByTab.delete(tabId);
  dirtyCaptureTabs.delete(tabId);
  try {
    if (chrome.storage && chrome.storage.session) chrome.storage.session.remove(CAPTURE_STORE_PREFIX + tabId).catch(() => {});
  } catch (e) { /* ignore */ }
}
try {
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(tabId => {
      clearCapturedMedia(tabId);
      disableHeaderSniffing(tabId);
      try { removeTabRefererRule(tabId); } catch (e) { /* ignore */ }
    });
  }
} catch (e) { /* ignore */ }
if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  chrome.webRequest.onBeforeRequest.addListener(details => {
    try {
      if (!looksLikeMediaRequest(details.url)) return;
      rememberCapturedMedia(details.tabId, details.url, details.type, '');
    } catch (e) { /* ignore */ }
  }, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }, []);
}
// Content-type sniffing: catches CDN URLs that carry no file extension, which is
// how most modern Chinese video sites serve their streams.
//
// Reading response headers for every request on every tab is expensive, so the
// header listener is attached per tab on demand: the content script asks for
// it as soon as a media element appears (`ldp:enableSniffing`) or when a
// summary / download dialog starts, and navigation / tab close removes it
// again.  URL-shaped media requests are still captured globally by the cheap
// regex listener above.
const headerSniffers = new Map(); // tabId -> listener
function enableHeaderSniffing(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  if (headerSniffers.has(tabId)) return true;
  if (!chrome.webRequest || !chrome.webRequest.onHeadersReceived) return false;
  const listener = details => {
    try {
      if (details.tabId !== tabId) return;
      const headers = details.responseHeaders || [];
      let contentType = '';
      for (const header of headers) {
        if (String(header.name || '').toLowerCase() !== 'content-type') continue;
        contentType = String(header.value || '');
        break;
      }
      if (!contentType) return;
      if (!/^(?:video|audio)\//i.test(contentType) && !/mpegurl/i.test(contentType) && !/dash\+xml/i.test(contentType)) return;
      rememberCapturedMedia(tabId, details.url, details.type, contentType);
    } catch (e) { /* ignore */ }
  };
  try {
    chrome.webRequest.onHeadersReceived.addListener(
      listener,
      { tabId, urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
      ['responseHeaders']
    );
    headerSniffers.set(tabId, listener);
    return true;
  } catch (e) {
    return false;
  }
}
function disableHeaderSniffing(tabId) {
  const listener = headerSniffers.get(tabId);
  if (!listener) return false;
  headerSniffers.delete(tabId);
  try {
    if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
      chrome.webRequest.onHeadersReceived.removeListener(listener);
    }
  } catch (e) { /* ignore */ }
  return true;
}
/** Let the page script know its sniffing request was dropped, so it can ask again. */
function notifySniffingReleased(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    if (!chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') return;
    chrome.tabs.sendMessage(tabId, { namespace: NAMESPACE, type: 'ldp:release-sniffing' }, { frameId: 0 }, () => {
      try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------------- */
/* Dynamic per-tab Referer rules for arbitrary sites                          */
/* ------------------------------------------------------------------------- */

// Chromium silently drops forbidden `Referer`/`Origin` values passed to
// fetch(), so a CDN that enforces hotlink protection rejects playlist, key and
// segment requests coming from the extension's offscreen document.  Static
// rules.json covers the known platforms only (and must stay that way); these
// session rules are created on demand for the page a download starts from and
// removed when the tab navigates away or closes.
const tabRefererRules = new Map(); // tabId -> { id, origin, domains, key }
// Deterministic per-tab rule id: survives worker restarts, so navigation /
// close can remove the rule without relying on in-memory state.
function refererRuleId(tabId) {
  return 20000 + (Math.abs(Number(tabId) || 0) % 8000);
}

/** Registrable-ish domain used for DNR `requestDomains` (matches subdomains). */
function siteDomain(host) {
  const value = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\.+|\.+$/g, '');
  if (!value) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) || value.indexOf(':') >= 0) return value;
  const parts = value.split('.');
  if (parts.length <= 2) return value;
  const last = parts[parts.length - 1];
  const second = parts[parts.length - 2];
  // Two-label public suffixes (ccTLD registries such as com.cn / co.uk).  The
  // old single rule only recognised a few ccTLD prefixes and mis-grouped
  // unrelated sites (e.g. every `*.com.cn` site shared one storage bucket and
  // one Referer rule).  Kept inside the function so it can be sliced out for
  // unit tests without module-level state.
  const multiLabelSuffix = {
    'co.uk': 1, 'org.uk': 1, 'ac.uk': 1, 'gov.uk': 1, 'me.uk': 1, 'net.uk': 1, 'ltd.uk': 1, 'plc.uk': 1,
    'com.cn': 1, 'net.cn': 1, 'org.cn': 1, 'gov.cn': 1, 'edu.cn': 1, 'ac.cn': 1,
    'com.hk': 1, 'org.hk': 1, 'edu.hk': 1, 'gov.hk': 1, 'net.hk': 1, 'idv.hk': 1,
    'com.tw': 1, 'org.tw': 1, 'edu.tw': 1, 'gov.tw': 1, 'net.tw': 1, 'idv.tw': 1,
    'com.mo': 1, 'org.mo': 1, 'edu.mo': 1, 'gov.mo': 1, 'net.mo': 1,
    'co.jp': 1, 'ne.jp': 1, 'or.jp': 1, 'ac.jp': 1, 'go.jp': 1, 'ed.jp': 1, 'gr.jp': 1, 'lg.jp': 1,
    'co.kr': 1, 'or.kr': 1, 'ne.kr': 1, 're.kr': 1, 'go.kr': 1, 'ac.kr': 1, 'pe.kr': 1,
    'com.au': 1, 'net.au': 1, 'org.au': 1, 'edu.au': 1, 'gov.au': 1, 'asn.au': 1, 'id.au': 1,
    'co.nz': 1, 'net.nz': 1, 'org.nz': 1, 'govt.nz': 1, 'ac.nz': 1, 'school.nz': 1,
    'com.sg': 1, 'net.sg': 1, 'org.sg': 1, 'edu.sg': 1, 'gov.sg': 1, 'per.sg': 1,
    'com.my': 1, 'net.my': 1, 'org.my': 1, 'edu.my': 1, 'gov.my': 1,
    'co.id': 1, 'or.id': 1, 'ac.id': 1, 'go.id': 1, 'web.id': 1, 'my.id': 1, 'biz.id': 1,
    'co.th': 1, 'or.th': 1, 'ac.th': 1, 'go.th': 1, 'in.th': 1, 'mi.th': 1,
    'com.vn': 1, 'net.vn': 1, 'org.vn': 1, 'edu.vn': 1, 'gov.vn': 1, 'info.vn': 1, 'biz.vn': 1,
    'com.ph': 1, 'net.ph': 1, 'org.ph': 1, 'edu.ph': 1, 'gov.ph': 1,
    'com.br': 1, 'net.br': 1, 'org.br': 1, 'gov.br': 1, 'edu.br': 1, 'ind.br': 1,
    'com.mx': 1, 'org.mx': 1, 'gob.mx': 1, 'edu.mx': 1, 'net.mx': 1,
    'com.ar': 1, 'org.ar': 1, 'gob.ar': 1, 'edu.ar': 1, 'net.ar': 1,
    'com.co': 1, 'org.co': 1, 'gov.co': 1, 'edu.co': 1, 'net.co': 1,
    'com.pe': 1, 'org.pe': 1, 'gob.pe': 1, 'edu.pe': 1, 'net.pe': 1,
    'com.tr': 1, 'org.tr': 1, 'gov.tr': 1, 'edu.tr': 1, 'net.tr': 1, 'gen.tr': 1,
    'co.za': 1, 'org.za': 1, 'gov.za': 1, 'ac.za': 1, 'net.za': 1,
    'com.eg': 1, 'org.eg': 1, 'gov.eg': 1, 'edu.eg': 1, 'net.eg': 1,
    'com.ng': 1, 'org.ng': 1, 'gov.ng': 1, 'edu.ng': 1, 'net.ng': 1,
    'com.pk': 1, 'org.pk': 1, 'gov.pk': 1, 'edu.pk': 1, 'net.pk': 1,
    'co.in': 1, 'net.in': 1, 'org.in': 1, 'gen.in': 1, 'firm.in': 1, 'ind.in': 1, 'ac.in': 1, 'edu.in': 1, 'res.in': 1, 'gov.in': 1, 'mil.in': 1,
    'com.sa': 1, 'org.sa': 1, 'gov.sa': 1, 'edu.sa': 1, 'net.sa': 1,
    'com.ua': 1, 'org.ua': 1, 'gov.ua': 1, 'edu.ua': 1, 'net.ua': 1, 'in.ua': 1, 'kiev.ua': 1,
    'com.pl': 1, 'net.pl': 1, 'org.pl': 1, 'edu.pl': 1, 'gov.pl': 1, 'info.pl': 1,
    'com.ru': 1, 'net.ru': 1, 'org.ru': 1, 'pp.ru': 1, 'spb.ru': 1, 'msk.ru': 1,
    'com.es': 1, 'nom.es': 1, 'org.es': 1, 'gob.es': 1, 'edu.es': 1,
    'com.fr': 1, 'asso.fr': 1, 'nom.fr': 1, 'prd.fr': 1, 'gouv.fr': 1, 'tm.fr': 1,
    'com.pt': 1, 'org.pt': 1, 'gov.pt': 1, 'edu.pt': 1, 'net.pt': 1,
    'com.gr': 1, 'org.gr': 1, 'gov.gr': 1, 'edu.gr': 1, 'net.gr': 1,
    'co.il': 1, 'org.il': 1, 'gov.il': 1, 'ac.il': 1, 'net.il': 1, 'muni.il': 1,
    'com.hr': 1, 'from.hr': 1, 'iz.hr': 1, 'org.hr': 1, 'net.hr': 1,
    'com.hu': 1, 'org.hu': 1, 'gov.hu': 1, 'edu.hu': 1, 'net.hu': 1,
    'com.ro': 1, 'org.ro': 1, 'gov.ro': 1, 'edu.ro': 1, 'net.ro': 1, 'tm.ro': 1,
    'com.bg': 1, 'org.bg': 1, 'gov.bg': 1, 'edu.bg': 1, 'net.bg': 1,
    'com.ch': 1, 'org.ch': 1, 'gov.ch': 1, 'edu.ch': 1, 'net.ch': 1,
    'co.at': 1, 'or.at': 1, 'gv.at': 1, 'ac.at': 1,
    'com.be': 1, 'org.be': 1, 'gov.be': 1, 'edu.be': 1, 'net.be': 1, 'ac.be': 1,
    'com.gh': 1, 'com.ke': 1, 'co.ke': 1, 'or.ke': 1, 'go.ke': 1, 'ac.ke': 1,
    'com.tn': 1, 'com.dz': 1, 'com.ma': 1, 'co.ma': 1,
    'com.ec': 1, 'com.uy': 1, 'com.py': 1, 'com.ve': 1, 'com.bo': 1, 'com.gt': 1, 'com.do': 1, 'com.pr': 1,
    'co.cr': 1, 'co.ve': 1, 'com.pa': 1, 'com.sv': 1, 'com.ni': 1,
    'com.bd': 1, 'com.np': 1, 'com.lk': 1, 'com.mm': 1, 'com.kh': 1, 'com.la': 1
  };
  const suffix = parts.slice(-2).join('.');
  if (multiLabelSuffix[suffix]) return parts.slice(-3).join('.');
  if (last.length === 2 && /^(?:com|co|net|org|gov|ac|edu|or|ne|go)$/.test(second)) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}

function pageOriginOf(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return parsed.origin;
  } catch (e) { return ''; }
}

function buildRefererRule(ruleId, origin, domains, extensionId) {
  return {
    id: ruleId,
    priority: 5,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'Referer', operation: 'set', value: String(origin || '').replace(/\/+$/, '') + '/' }]
    },
    condition: {
      // No initiatorDomains filter: requests come from the offscreen document
      // (chrome-extension://<id>), the service worker and chrome.downloads, and
      // not every one of those reports the extension as its initiator.  The
      // rule is scoped by requestDomains to the domains of the page that
      // started the download and only touches media request types.
      requestDomains: domains.slice(),
      resourceTypes: ['xmlhttprequest', 'other', 'media']
    }
  };
}

/** Rebuild the rule record from session storage after a worker restart. */
async function readExistingRefererRule(tabId, ruleId) {
  try {
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.getSessionRules !== 'function') return null;
    const rules = await dnr.getSessionRules();
    const rule = (Array.isArray(rules) ? rules : []).find(item => item && Number(item.id) === ruleId);
    if (!rule || !rule.condition || !Array.isArray(rule.condition.requestDomains)) return null;
    if (!rule.action || !Array.isArray(rule.action.requestHeaders)) return null;
    const referer = rule.action.requestHeaders.find(header => header && String(header.header || '').toLowerCase() === 'referer');
    const origin = referer ? pageOriginOf(String(referer.value || '')) : '';
    if (!origin) return null;
    const domains = rule.condition.requestDomains.slice();
    return { id: ruleId, origin, domains, key: origin + '|' + domains.join(',') };
  } catch (e) { return null; }
}

async function ensureTabRefererRule(tabId, pageUrl, extraUrls) {
  try {
    if (!Number.isInteger(tabId) || tabId < 0) return false;
    const dnr = chrome.declarativeNetRequest;
    if (!dnr || typeof dnr.updateSessionRules !== 'function') return false;
    const origin = pageOriginOf(pageUrl);
    if (!origin) return false;
    const domains = new Set();
    const collect = value => {
      try {
        const parsed = new URL(String(value || ''));
        if (!/^https?:$/i.test(parsed.protocol)) return;
        const domain = siteDomain(parsed.hostname);
        if (domain) domains.add(domain);
      } catch (e) { /* ignore */ }
    };
    collect(pageUrl);
    for (const value of (Array.isArray(extraUrls) ? extraUrls : [])) collect(value);
    if (!domains.size) return false;
    const id = refererRuleId(tabId);
    let existing = tabRefererRules.get(tabId) || null;
    if (!existing) {
      existing = await readExistingRefererRule(tabId, id);
      if (existing) tabRefererRules.set(tabId, existing);
    }
    let merged = Array.from(domains);
    if (existing && existing.origin === origin) merged = Array.from(new Set(existing.domains.concat(merged)));
    merged = merged.sort().slice(0, 32);
    const key = origin + '|' + merged.join(',');
    if (existing && existing.key === key) return true;
    if (existing) {
      try { await dnr.updateSessionRules({ removeRuleIds: [id] }); } catch (e) { /* ignore */ }
      tabRefererRules.delete(tabId);
    }
    const rule = buildRefererRule(id, origin, merged, chrome.runtime.id);
    await dnr.updateSessionRules({ addRules: [rule] });
    tabRefererRules.set(tabId, { id, origin, domains: merged, key });
    return true;
  } catch (e) { return false; }
}

async function removeTabRefererRule(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  tabRefererRules.delete(tabId);
  try {
    const dnr = chrome.declarativeNetRequest;
    if (dnr && typeof dnr.updateSessionRules === 'function') {
      // Removing an id that does not exist is a no-op; using the computed id
      // lets a freshly restarted worker clean up a previous worker's rule.
      await dnr.updateSessionRules({ removeRuleIds: [refererRuleId(tabId)] });
    }
  } catch (e) { /* ignore */ }
}

function collectJobUrls(job) {
  const urls = [];
  const add = source => {
    if (!source || typeof source !== 'object') return;
    if (source.url) urls.push(String(source.url));
    for (const item of (Array.isArray(source.urls) ? source.urls : [])) urls.push(String(item));
  };
  if (job && typeof job === 'object') {
    add(job.video);
    add(job.audio);
    for (const asset of (Array.isArray(job.assets) ? job.assets : [])) add(asset);
  }
  return urls;
}

function storageGet(keys) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.get(keys, value => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        resolve(value && typeof value === 'object' ? value : {});
      });
    } catch (e) { resolve({}); }
  });
}

async function getSettings() {
  const all = await storageGet(SETTINGS_KEY);
  const s = all[SETTINGS_KEY];
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
}

/** True when the user chose English for the extension UI. */
function isEnglishSettings(settings) {
  return !!(settings && settings.language === 'en');
}

/**
 * Single writer for the shared settings object.  Content scripts, the popup
 * and the options page all used to read-modify-write the whole object, so two
 * concurrent field edits could silently drop one of them.  Every field-level
 * change is now merged here, serialised through one promise queue, against the
 * latest stored value.
 */
let settingsPatchQueue = Promise.resolve();
function patchSettings(patch) {
  const apply = async () => {
    const all = await storageGet(SETTINGS_KEY);
    const stored = all[SETTINGS_KEY];
    const current = stored && typeof stored === 'object' && !Array.isArray(stored) ? Object.assign({}, stored) : {};
    Object.assign(current, patch);
    await storageSetLocal({ [SETTINGS_KEY]: current });
    return current;
  };
  settingsPatchQueue = settingsPatchQueue.then(apply, apply);
  return settingsPatchQueue;
}

/* ------------------------------------------------------------------------- */
/* Update checker                                                             */
/* ------------------------------------------------------------------------- */

function normalizeUpdateConfig(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const latestVersion = String(raw.latestVersion || '').replace(/^v/i, '');
  return {
    enabled: raw.enabled !== false,
    token: String(raw.token || '').trim(),
    lastCheck: Number(raw.lastCheck) || 0,
    latestVersion,
    latestName: String(raw.latestName || ''),
    releaseUrl: String(raw.releaseUrl || UPDATE_RELEASES_URL),
    publishedAt: String(raw.publishedAt || ''),
    lastError: String(raw.lastError || ''),
    // Never trust the persisted flag: it can be stale after LinkDrag itself
    // was updated.  Availability is always relative to the running version.
    updateAvailable: !!latestVersion && compareVersions(latestVersion, VERSION) > 0,
    lastNotifiedAt: Number(raw.lastNotifiedAt) || 0,
    lastNotifiedVersion: String(raw.lastNotifiedVersion || '')
  };
}

function storageSetLocal(value) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.set(value, () => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        resolve();
      });
    } catch (e) { resolve(); }
  });
}

function versionParts(value) {
  return String(value || '').replace(/^v/i, '').split('.').map(part => {
    const match = String(part).match(/^\d+/);
    return match ? Number(match[0]) : 0;
  });
}

function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function readUpdateConfig() {
  const all = await storageGet(UPDATE_CONFIG_KEY);
  return normalizeUpdateConfig(all[UPDATE_CONFIG_KEY]);
}

function publicUpdateStatus(config) {
  const latestVersion = config.latestVersion || '';
  return {
    ok: true,
    enabled: config.enabled !== false,
    hasToken: !!config.token,
    currentVersion: VERSION,
    latestVersion,
    latestName: config.latestName || '',
    releaseUrl: config.releaseUrl || UPDATE_RELEASES_URL,
    publishedAt: config.publishedAt || '',
    lastCheck: config.lastCheck || 0,
    lastError: config.lastError || '',
    updateAvailable: !!latestVersion && compareVersions(latestVersion, VERSION) > 0
  };
}

function openUpdateRelease() {
  return readUpdateConfig().then(config => {
    const candidate = String(config.releaseUrl || '');
    const url = /^https:\/\/github\.com\/QQQOrange\/LinkDrag\/releases(?:\/|$)/i.test(candidate)
      ? candidate
      : UPDATE_RELEASES_URL;
    try { chrome.tabs.create({ url }); } catch (e) { /* ignore */ }
    return url;
  });
}

async function fetchAtomRelease() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`https://github.com/${UPDATE_REPO}/releases.atom`, {
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Accept': 'application/atom+xml,application/xml,text/xml' },
      signal: controller.signal
    });
    if (!response.ok) return null;
    const xml = await response.text();
    const entry = xml.match(/<entry>[\s\S]*?<\/entry>/i);
    if (!entry) return null;
    const body = entry[0];
    const link = body.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i)
      || body.match(/<link[^>]+href=["']([^"']+)["']/i);
    const title = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const updated = body.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
    const url = link ? String(link[1]).replace(/&amp;/g, '&') : '';
    const tag = (url.match(/\/tag\/([^/?#]+)/) || [])[1] || '';
    if (!tag) return null;
    return {
      tag_name: decodeURIComponent(tag),
      html_url: url || `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`,
      name: title ? String(title[1]).replace(/<[^>]+>/g, '').trim() : '',
      published_at: updated ? String(updated[1]).trim() : ''
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function checkForUpdate(force, manual) {
  const config = await readUpdateConfig();
  if (!config.enabled && !manual) return publicUpdateStatus(config);
  if (!force && config.lastCheck && Date.now() - config.lastCheck < UPDATE_CHECK_INTERVAL) {
    return publicUpdateStatus(config);
  }
  if (updateCheckPromise) return updateCheckPromise;
  updateCheckPromise = (async () => {
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'LinkDrag/' + VERSION
    };
    if (config.token) headers.Authorization = 'Bearer ' + config.token;
    let next = Object.assign({}, config, { lastCheck: Date.now() });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      let response = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
        headers,
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      });
      // Fine-grained tokens sometimes have no repository selected, which
      // GitHub reports as 404 for this public repo.  Retry the public endpoint
      // without the token instead of failing a valid token setup outright.
      if (!response.ok && config.token && [401, 403, 404].includes(response.status)) {
        const publicHeaders = Object.assign({}, headers);
        delete publicHeaders.Authorization;
        response = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
          headers: publicHeaders,
          credentials: 'omit',
          cache: 'no-store',
          signal: controller.signal
        });
      }
      let release = null;
      if (response.ok) {
        release = await response.json();
      } else {
        // If the API is rate-limited or the token cannot access this public
        // repository, the public Atom feed still provides the latest tag.
        release = await fetchAtomRelease();
      }
      if (!release) {
        const detail = response.status === 401 || response.status === 403
          ? 'GitHub 令牌无效或 API 限流（HTTP ' + response.status + '）'
          : response.status === 404
            ? '没有找到 LinkDrag 的 GitHub 发布页'
            : 'GitHub 返回 HTTP ' + response.status;
        next.lastError = detail;
      } else {
        const latestVersion = String(release.tag_name || '').replace(/^v/i, '').trim();
        if (!latestVersion) {
          next.lastError = 'GitHub 发布信息缺少版本号';
        } else {
          const available = compareVersions(latestVersion, VERSION) > 0;
          next = Object.assign(next, {
            latestVersion,
            latestName: String(release.name || release.tag_name || ''),
            releaseUrl: String(release.html_url || (`https://github.com/${UPDATE_REPO}/releases/tag/${release.tag_name || latestVersion}`)),
            publishedAt: String(release.published_at || ''),
            lastError: '',
            updateAvailable: available
          });
          if (!available) {
            next.lastNotifiedVersion = '';
            next.lastNotifiedAt = 0;
            try {
              if (chrome.notifications && chrome.notifications.clear) {
                if (config.lastNotifiedVersion) {
                  chrome.notifications.clear('linkdrag-update-' + config.lastNotifiedVersion);
                }
                if (latestVersion) chrome.notifications.clear('linkdrag-update-' + latestVersion);
              }
            } catch (e) { /* ignore */ }
          } else if (force || config.lastNotifiedVersion !== latestVersion || Date.now() - config.lastNotifiedAt > UPDATE_NOTIFY_COOLDOWN) {
            next.lastNotifiedVersion = latestVersion;
            next.lastNotifiedAt = Date.now();
            try {
              if (chrome.notifications && chrome.notifications.create) {
                const uiSettings = await getSettings();
                const english = uiSettings.language === 'en';
                chrome.notifications.create('linkdrag-update-' + latestVersion, {
                  type: 'basic',
                  iconUrl: chrome.runtime.getURL('icons/128.png'),
                  title: english ? 'LinkDrag update available' : 'LinkDrag 有新版本',
                  message: english
                    ? `Current v${VERSION}, latest v${latestVersion}. Click to open the GitHub release page.`
                    : `当前 v${VERSION}，最新 v${latestVersion}。点击查看 GitHub 发布页。`,
                  buttons: [{ title: english ? 'View update' : '查看更新' }],
                  priority: 2
                });
              }
            } catch (e) { /* notifications may be disabled */ }
          }
        }
      }
    } catch (e) {
      next.lastError = '检查更新失败：' + (e && e.message ? String(e.message).slice(0, 160) : '网络错误');
    } finally {
      clearTimeout(timer);
    }
    await storageSetLocal({ [UPDATE_CONFIG_KEY]: next });
    return publicUpdateStatus(normalizeUpdateConfig(next));
  })().finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

function scheduleUpdateCheck(reason) {
  setTimeout(() => {
    checkForUpdate(reason === 'startup').catch(() => {});
  }, reason === 'startup' ? 2500 : 6000);
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    return /^https?:$/.test(u.protocol);
  } catch (e) { return false; }
}

function normalizeUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.href;
  } catch (e) { return ''; }
}

function isPublicHttpUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (!/^https?:$/.test(u.protocol)) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
      || host.endsWith('.internal') || host.endsWith('.home.arpa')
      || host === 'metadata.google.internal' || host === 'metadata') return false;
    if (host.includes(':')) {
      if (host === '::' || host === '::1') return false;
      const mapped = host.match(/^::ffff:(.+)$/);
      if (mapped) {
        if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped[1])) return false;
        const hex = mapped[1].match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (!hex) return false;
        const hi = parseInt(hex[1], 16);
        const a = (hi >> 8) & 255;
        const b = hi & 255;
        if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
          || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
          || (a === 100 && b >= 64 && b <= 127)) return false;
        return true;
      }
      if (/^(fc|fd)/i.test(host)) return false;
      if (/^fe[89ab]/i.test(host)) return false;
      if (/^ff/i.test(host)) return false;
      return true;
    }
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const a = Number(v4[1]);
      const b = Number(v4[2]);
      if (a === 0 || a === 10 || a === 127) return false;
      if (a === 100 && b >= 64 && b <= 127) return false;
      if (a === 169 && b === 254) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 192 && b === 168) return false;
      if (a === 192 && b === 0) return false;
      if (a === 198 && (b === 18 || b === 19)) return false;
      if (a >= 224) return false;
      return true;
    }
    // Browsers also accept hex (0x7f000001), octal and plain-decimal (2130706433)
    // spellings of an IPv4 address, which would slip past the dotted-quad checks.
    if (/^(?:0x[0-9a-f]+|\d{6,})$/i.test(host)) {
      const asNumber = /^0x/i.test(host) ? parseInt(host.slice(2), 16) : Number(host);
      if (Number.isFinite(asNumber) && asNumber >= 0 && asNumber <= 0xffffffff) {
        const a = (asNumber >>> 24) & 255;
        const b = (asNumber >>> 16) & 255;
        if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
          || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
          || (a === 100 && b >= 64 && b <= 127)) return false;
      }
    }
    return true;
  } catch (e) { return false; }
}

function urlFromSelection(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  let m = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (m) return normalizeUrl(m[0].replace(/[),.，。；;]+$/, ''));
  m = raw.match(/\b((?:[\w-]+\.)+[a-z]{2,})(\/[^\s"'<>]*)?/i);
  if (m) return normalizeUrl('https://' + m[0]);
  return '';
}

/* ------------------------------------------------------------------------- */
/* Context menus                                                              */
/* ------------------------------------------------------------------------- */

function removeAllMenus() {
  return new Promise(resolve => {
    try { chrome.contextMenus.removeAll(() => resolve()); }
    catch (e) { resolve(); }
  });
}

function createMenu(props) {
  return new Promise(resolve => {
    try {
      // Every entry uses the extension's own icon, so the right-click menu is
      // branded the same way as the toolbar button instead of showing a blank
      // or page-derived glyph.
      chrome.contextMenus.create(Object.assign({
        icons: { 16: 'icons/16.png', 32: 'icons/32.png' }
      }, props), () => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        resolve();
      });
    } catch (e) { resolve(); }
  });
}

/** Keep the toolbar action on the extension's own artwork. */
function applyActionIcon() {
  try {
    if (!chrome.action || !chrome.action.setIcon) return;
    chrome.action.setIcon({
      path: {
        16: 'icons/16.png',
        32: 'icons/32.png',
        48: 'icons/48.png',
        128: 'icons/128.png'
      }
    }, () => { try { void chrome.runtime.lastError; } catch (e) { /* ignore */ } });
  } catch (e) { /* ignore */ }
}

const MENU_SIG_KEY = 'ldp:contextMenuSig';
async function rebuildContextMenus(force) {
  const settings = await getSettings();
  const english = isEnglishSettings(settings);
  const enabled = settings.contextMenu !== false;
  const sig = VERSION + '|' + (enabled ? 'on' : 'off') + '|' + (english ? 'en' : 'zh-CN');
  if (!force) {
    try {
      if (chrome.storage && chrome.storage.session && typeof chrome.storage.session.get === 'function') {
        const stored = await chrome.storage.session.get(MENU_SIG_KEY);
        if (stored && stored[MENU_SIG_KEY] === sig) return;
      }
    } catch (e) { /* ignore */ }
  }
  await removeAllMenus();
  if (!enabled) {
    try { if (chrome.storage && chrome.storage.session) await chrome.storage.session.set({ [MENU_SIG_KEY]: sig }); } catch (e) { /* ignore */ }
    return;
  }
  await createMenu({
    id: 'ldp-preview-link',
    title: english ? 'Preview this link with LinkDrag' : '用 LinkDrag 预览此链接',
    contexts: ['link']
  });
  await createMenu({
    id: 'ldp-preview-image',
    title: english ? 'View HD image with LinkDrag' : '用 LinkDrag 查看高清图片',
    contexts: ['image']
  });
  await createMenu({
    id: 'ldp-preview-selection',
    title: english ? 'Preview selected URL with LinkDrag' : '用 LinkDrag 预览选中的网址',
    contexts: ['selection']
  });
  await createMenu({
    id: 'ldp-open-settings',
    title: english ? 'LinkDrag: Open settings' : 'LinkDrag：打开设置',
    contexts: ['page', 'frame']
  });
  try { if (chrome.storage && chrome.storage.session) await chrome.storage.session.set({ [MENU_SIG_KEY]: sig }); } catch (e) { /* ignore */ }
}

// Rebuilds can be requested by several lifecycle events at once (worker wake,
// install, startup, storage change).  Serialize them so removeAll() from a
// second request cannot wipe the menus created by the first one.
let menuQueue = Promise.resolve();
function scheduleMenuRebuild(force) {
  const run = () => rebuildContextMenus(!!force);
  menuQueue = menuQueue.then(run, run).catch(() => {});
  return menuQueue;
}

/* ------------------------------------------------------------------------- */
/* Tabs / content-script plumbing                                             */
/* ------------------------------------------------------------------------- */

function queryActiveTab() {
  return new Promise(resolve => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        resolve(Array.isArray(tabs) && tabs[0] ? tabs[0] : null);
      });
    } catch (e) { resolve(null); }
  });
}

function sendTabMessage(tabId, message, frameId) {
  return new Promise(resolve => {
    const callback = response => {
      const err = chrome.runtime.lastError;
      resolve({ ok: !err, response, error: err ? err.message : '' });
    };
    try {
      // Default to the top frame.  Without an explicit frameId Chrome may pick
      // a responding child frame, which made popup status show an iframe host.
      const targetFrame = Number.isInteger(frameId) ? frameId : 0;
      chrome.tabs.sendMessage(tabId, message, { frameId: targetFrame }, callback);
    } catch (e) {
      resolve({ ok: false, response: null, error: String(e && e.message || e) });
    }
  });
}

async function injectContent(tabId) {
  return new Promise(resolve => {
    try {
      chrome.scripting.executeScript({
        target: { tabId, allFrames: false },
        files: ['markdown.js', 'ai-prompts.js', 'content.js', 'ai-summary-format.js']
      }, () => {
        const err = chrome.runtime.lastError;
        resolve(!err);
      });
    } catch (e) { resolve(false); }
  });
}

async function ensureContent(tabId) {
  if (!Number.isInteger(tabId)) return false;
  const ping = await sendTabMessage(tabId, { namespace: NAMESPACE, type: 'ldp:ping' });
  if (ping.ok && ping.response && ping.response.ok) return true;
  const injected = await injectContent(tabId);
  if (!injected) return false;
  // executeScript resolves after the file has run; a short yield avoids a race
  // between the injected listener registration and the next message.
  await new Promise(resolve => setTimeout(resolve, 60));
  const again = await sendTabMessage(tabId, { namespace: NAMESPACE, type: 'ldp:ping' });
  return !!(again.ok && again.response && again.response.ok);
}

async function openPreviewInTab(tabId, frameId, url, title) {
  if (!Number.isInteger(tabId) || !isHttpUrl(url)) return { ok: false, reason: 'invalid-url' };
  const message = {
    namespace: NAMESPACE,
    type: 'ldp:open-preview',
    url: normalizeUrl(url),
    title: String(title || '').slice(0, 300)
  };
  let sent = await sendTabMessage(tabId, message, Number.isInteger(frameId) ? frameId : 0);
  if (!sent.ok || !sent.response || !sent.response.ok) {
    // The extension may have been reloaded while this tab stayed open.  Inject
    // the top-frame copy, then retry at frame 0.
    const ready = await ensureContent(tabId);
    if (ready) sent = await sendTabMessage(tabId, message, 0);
  }
  return (sent && sent.response) || { ok: false, reason: sent && sent.error || 'no-response' };
}

async function openImageInTab(tabId, frameId, url, title) {
  if (!Number.isInteger(tabId) || !isHttpUrl(url)) return { ok: false, reason: 'invalid-url' };
  const message = {
    namespace: NAMESPACE,
    type: 'ldp:open-image',
    image: {
      url: normalizeUrl(url),
      title: String(title || '').slice(0, 300),
      candidates: [normalizeUrl(url)]
    }
  };
  let sent = await sendTabMessage(tabId, message, Number.isInteger(frameId) ? frameId : 0);
  if (!sent.ok || !sent.response || !sent.response.ok) {
    const ready = await ensureContent(tabId);
    if (ready) sent = await sendTabMessage(tabId, message, 0);
  }
  return (sent && sent.response) || { ok: false, reason: sent && sent.error || 'no-response' };
}

async function openSettingsInTab(tabId) {
  if (!Number.isInteger(tabId)) return false;
  let sent = await sendTabMessage(tabId, { namespace: NAMESPACE, type: 'ldp:open-settings' }, 0);
  if (!sent.ok || !sent.response || !sent.response.ok) {
    const ready = await ensureContent(tabId);
    if (ready) sent = await sendTabMessage(tabId, { namespace: NAMESPACE, type: 'ldp:open-settings' }, 0);
  }
  return !!(sent && sent.response && sent.response.ok);
}

const badgeFlashTimers = new Map();

async function flashBadge(tabId, text) {
  if (!Number.isInteger(tabId)) return;
  clearTimeout(badgeFlashTimers.get(tabId));
  try {
    await chrome.action.setBadgeText({ tabId, text: String(text || '!') });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#d9485f' });
    const timer = setTimeout(() => {
      badgeFlashTimers.delete(tabId);
      try { chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { /* ignore */ }
    }, 2200);
    badgeFlashTimers.set(tabId, timer);
  } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------------- */
/* Badge                                                                      */
/* ------------------------------------------------------------------------- */

async function updateBadge(tabId, count) {
  if (!Number.isInteger(tabId)) return;
  clearTimeout(badgeFlashTimers.get(tabId));
  badgeFlashTimers.delete(tabId);
  const settings = await getSettings();
  const n = Math.max(0, Math.min(99, Number(count) || 0));
  const show = settings.badgeCount !== false && n > 0;
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#5577e8' });
    await chrome.action.setBadgeText({ tabId, text: show ? String(n) : '' });
    await chrome.action.setTitle({
      tabId,
      title: isEnglishSettings(settings)
        ? (show ? `LinkDrag — ${n} preview${n === 1 ? '' : 's'} open` : 'LinkDrag — Link Preview Suite')
        : (show ? `LinkDrag — 已开 ${n} 个预览` : 'LinkDrag — 链接预览完全体')
    });
  } catch (e) { /* tab may have closed */ }
}

/* ------------------------------------------------------------------------- */
/* Privileged fetch                                                           */
/* ------------------------------------------------------------------------- */

function charsetFromContentType(contentType) {
  const m = String(contentType || '').match(/charset\s*=\s*["']?([^;"'\s]+)/i);
  return m ? m[1].trim().toLowerCase() : '';
}

function sniffCharset(bytes) {
  try {
    const head = new TextDecoder('latin1').decode(bytes.slice(0, 4096));
    let m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([^"'\s/>]+)/i);
    if (m) return m[1].trim().toLowerCase();
    m = head.match(/<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;>]+)/i);
    if (m) return m[1].trim().toLowerCase();
  } catch (e) { /* ignore */ }
  return '';
}

function decodeHtmlBuffer(buffer, contentType) {
  const raw = String(contentType || '').toLowerCase();
  let label = charsetFromContentType(contentType) || sniffCharset(buffer) || 'utf-8';
  // WHATWG aliases.  GB2312/GBK pages are overwhelmingly served as GB18030 in
  // practice; TextDecoder('gb18030') handles the superset correctly.
  if (label === 'gb2312' || label === 'gbk' || label === 'x-gbk') label = 'gb18030';
  if (label === 'utf8') label = 'utf-8';
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer);
  } catch (e) {
    try { return new TextDecoder('utf-8', { fatal: false }).decode(buffer); }
    catch (e2) { return ''; }
  }
}

/* ------------------------------------------------------------------------- */
/* Media content summary (SiliconFlow Qwen3-Omni)                             */
/* ------------------------------------------------------------------------- */

const MEDIA_ASR_MODEL = 'FunAudioLLM/SenseVoiceSmall';
const MEDIA_CHAT_MODEL = 'Qwen/Qwen3-Omni-30B-A3B-Thinking';
const MEDIA_ENDPOINT = 'https://api.siliconflow.cn/v1/audio/transcriptions';
const MEDIA_CHAT_ENDPOINT = 'https://api.siliconflow.cn/v1/chat/completions';
const MEDIA_MAX_BYTES = 80 * 1024 * 1024;
const mediaBytesCache = new Map();

function cacheMediaBytes(url, value) {
  // Keeping multi-megabyte base64 data URLs (80 MB binary ≈ 107 MB string) in
  // the worker heap for three URLs was the single largest memory consumer in
  // the service worker.  Only small payloads that are cheap to re-fetch are
  // cached; large media is streamed to the consumer once and released.
  const size = Number(value && value.size) || 0;
  if (size > 8 * 1024 * 1024) { mediaBytesCache.delete(url); return; }
  mediaBytesCache.set(url, Object.assign({ time: Date.now() }, value));
  while (mediaBytesCache.size > 2) mediaBytesCache.delete(mediaBytesCache.keys().next().value);
}

async function transcribeMediaAudio(dataUrl, endpoint, key, model) {
  if (!dataUrl || !/^data:/i.test(dataUrl) || !key) return { ok: false, reason: 'no-audio' };
  if (dataUrl.length > 120 * 1024 * 1024) return { ok: false, reason: 'too-large', detail: '音频超过 90MB 转写上限' };
  let blob = null;
  try {
    const comma = dataUrl.indexOf(',');
    const header = comma >= 0 ? dataUrl.slice(0, comma) : '';
    const body = comma >= 0 ? dataUrl.slice(comma + 1) : '';
    const mime = (header.match(/^data:([^;]+)/i) || [])[1] || 'audio/wav';
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    blob = new Blob([bytes], { type: mime });
  } catch (e) { return { ok: false, reason: 'decode-media', detail: '音频数据无法读取' }; }
  if (!blob || !blob.size) return { ok: false, reason: 'empty-audio' };
  const base = String(endpoint || '').replace(/\/chat\/completions\/?$/i, '').replace(/\/audio\/transcriptions\/?$/i, '').replace(/\/+$/, '');
  const transcribeUrl = base ? base + '/audio/transcriptions' : 'https://api.siliconflow.cn/v1/audio/transcriptions';
  const form = new FormData();
  form.append('file', blob, 'audio.wav');
  form.append('model', String(model || 'FunAudioLLM/SenseVoiceSmall').trim() || 'FunAudioLLM/SenseVoiceSmall');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000);
  try {
    const res = await fetch(transcribeUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'ASR HTTP ' + res.status + (raw ? '：' + raw.slice(0, 180) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const text = String((data && data.text) || (!data ? raw : '') || '').trim();
    return text ? { ok: true, text, model: String(model || 'FunAudioLLM/SenseVoiceSmall') } : { ok: false, reason: 'empty-asr' };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  } finally {
    clearTimeout(timer);
  }
}

async function summarizeTranscribedAudio(transcript, request) {
  const result = await aiChat({
    action: 'video',
    text: String(transcript || '').slice(0, 24000),
    title: request && request.title || '',
    url: request && request.url || '',
    summaryPrompt: request && request.prompt || ''
  });
  if (result && result.ok && result.text) return result;
  return { ok: false, reason: result && result.reason || 'summary-failed' };
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function dataUrlFromBytes(bytes, mime) {
  return 'data:' + (mime || 'application/octet-stream') + ';base64,' + bytesToBase64(bytes);
}

async function fetchMediaBytes(url, timeoutMs, referer) {
  const target = String(url || '');
  if (!isPublicHttpUrl(target)) return { ok: false, reason: 'invalid-url' };
  const cached = mediaBytesCache.get(target);
  if (cached && Date.now() - cached.time < 120000) return Object.assign({}, cached, { cached: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5000, Math.min(120000, Number(timeoutMs) || 60000)));
  try {
    const isDouyin = /(^|\.)douyin\.com|douyinvod/i.test(target);
    const isBilibili = /bilivideo|bilibili\.com/i.test(target);
    let res;
    try {
      res = await fetch(target, {
        credentials: 'include',
        redirect: 'follow',
        signal: controller.signal,
        referrer: referer || (isDouyin ? 'https://www.douyin.com/' : isBilibili ? 'https://www.bilibili.com/' : undefined),
        headers: isDouyin
          ? { 'Accept': '*/*', 'Range': 'bytes=0-' }
          : isBilibili ? { 'Accept': '*/*', 'Range': 'bytes=0-', 'Referer': referer || 'https://www.bilibili.com/', 'Origin': 'https://www.bilibili.com' } : { 'Accept': '*/*', 'Range': 'bytes=0-' }
      });
    } catch (referrerError) {
      if (!isDouyin && !isBilibili) throw referrerError;
      res = await fetch(target, {
        credentials: 'include',
        redirect: 'follow',
        signal: controller.signal,
        headers: isBilibili ? { 'Accept': '*/*', 'Range': 'bytes=0-', 'Referer': referer || 'https://www.bilibili.com/', 'Origin': 'https://www.bilibili.com' } : { 'Accept': '*/*', 'Range': 'bytes=0-' }
      });
    }
    if (!res.ok) return { ok: false, reason: 'http', status: res.status, detail: 'HTTP ' + res.status };
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MEDIA_MAX_BYTES) return { ok: false, reason: 'too-large', detail: '媒体超过 ' + Math.round(MEDIA_MAX_BYTES / 1024 / 1024) + 'MB' };
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > MEDIA_MAX_BYTES) return { ok: false, reason: 'too-large', detail: '媒体超过 ' + Math.round(MEDIA_MAX_BYTES / 1024 / 1024) + 'MB' };
    const mime = String(res.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream';
    const result = { ok: true, dataUrl: dataUrlFromBytes(new Uint8Array(buffer), mime), size: buffer.byteLength, mime };
    cacheMediaBytes(target, result);
    return result;
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'cors', detail: e && e.message ? String(e.message).slice(0, 200) : '' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHlsDataUrl(url, depth) {
  const target = String(url || '');
  if (!isPublicHttpUrl(target)) return { ok: false, reason: 'invalid-url' };
  let playlist = '';
  try {
    const res = await fetch(target, { credentials: 'include', redirect: 'follow' });
    if (!res.ok) return { ok: false, reason: 'http', detail: '播放列表 HTTP ' + res.status };
    playlist = await res.text();
  } catch (e) { return { ok: false, reason: 'cors', detail: '播放列表跨域读取失败' }; }
  if (!/#EXTM3U/i.test(playlist)) return { ok: false, reason: 'invalid-hls', detail: '不是有效的 M3U8 播放列表' };
  if (/#EXT-X-KEY:METHOD=AES-128/i.test(playlist)) return { ok: false, reason: 'encrypted', detail: 'HLS 使用 AES-128 加密，无法在浏览器内解密' };
  const lines = playlist.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // Master playlists point at variant playlists, not media segments.  Pick an
  // audio rendition when available, otherwise the first variant.
  if (/#EXT-X-STREAM-INF/i.test(playlist) || /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(playlist)) {
    let variant = '';
    const audio = playlist.match(/#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO[^\r\n]*URI="([^"]+)"/i);
    if (audio) variant = audio[1];
    if (!variant) {
      for (let i = 0; i < lines.length - 1; i++) {
        if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
        const next = lines.slice(i + 1).find(line => !line.startsWith('#'));
        if (next) { variant = next; break; }
      }
    }
    if (!variant) return { ok: false, reason: 'empty-hls', detail: '主播放列表没有可用的码率或音轨' };
    const variantUrl = new URL(variant, target).toString();
    if (!isPublicHttpUrl(variantUrl)) return { ok: false, reason: 'invalid-url' };
    if ((Number(depth) || 0) >= 2) return { ok: false, reason: 'invalid-hls', detail: 'HLS 播放列表嵌套过深' };
    return fetchHlsDataUrl(variantUrl, (Number(depth) || 0) + 1);
  }
  const segmentUrls = [];
  let initUrl = '';
  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = line.match(/URI="([^"]+)"/i);
      if (match) initUrl = new URL(match[1], target).toString();
    } else if (!line.startsWith('#')) {
      segmentUrls.push(new URL(line, target).toString());
    }
  }
  if (!segmentUrls.length) return { ok: false, reason: 'empty-hls', detail: '播放列表没有媒体分片' };
  if (segmentUrls.every(url => /\.ts(?:$|\?)/i.test(url))) {
    return { ok: false, reason: 'unsupported-container', detail: 'HLS 使用 MPEG-TS 分片，浏览器需要先转封装为 MP4 才能解码' };
  }
  const all = [];
  let total = 0;
  const ordered = initUrl ? [initUrl].concat(segmentUrls) : segmentUrls;
  for (const segment of ordered) {
    if (!isPublicHttpUrl(segment)) return { ok: false, reason: 'invalid-url', detail: '播放列表包含本机或内网地址' };
    try {
      const res = await fetch(segment, { credentials: 'include', redirect: 'follow' });
      if (!res.ok) return { ok: false, reason: 'http', detail: '分片 HTTP ' + res.status };
      const buf = await res.arrayBuffer();
      total += buf.byteLength;
      if (total > MEDIA_MAX_BYTES) return { ok: false, reason: 'too-large', detail: 'HLS 媒体超过 ' + Math.round(MEDIA_MAX_BYTES / 1024 / 1024) + 'MB' };
      all.push(new Uint8Array(buf));
    } catch (e) { return { ok: false, reason: 'cors', detail: '分片下载失败：' + (e && e.message ? String(e.message).slice(0, 120) : '跨域或网络错误') }; }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of all) { merged.set(part, offset); offset += part.length; }
  const mime = /\.m4s?(?:$|\?)/i.test(segmentUrls[0]) ? 'video/mp4' : 'video/mp2t';
  return { ok: true, dataUrl: dataUrlFromBytes(merged, mime), size: total, mime, segments: segmentUrls.length };
}

function collectDouyinApiUrls(value, out, depth) {
  if (!value || depth > 12 || out.length >= 24) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDouyinApiUrls(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/^play_addr(?:_h264|_h265|_bytevc1|_264|_265)?$/i.test(key) || key === 'play_url') {
      const list = child && Array.isArray(child.url_list) ? child.url_list : [];
      for (const url of list.concat(child && typeof child === 'object' ? [child.url] : [child])) {
        if (typeof url === 'string' && /^https?:\/\//i.test(url) && !out.some(item => item.url === url)) {
          out.push({
            url,
            height: Number(child && child.height) || Number(value.height) || 0,
            width: Number(child && child.width) || Number(value.width) || 0
          });
        }
      }
    }
    collectDouyinApiUrls(child, out, depth + 1);
  }
}

// `bit_rate_audio[].audio_meta.url_list` is an object (main_url/backup_url/
// fallback_url), not the usual `url_list` array.  The old walker only read
// arrays, so the clean audio-only DASH track was always missed and the plugin
// downloaded a much larger muxed MP4 just to extract its AAC track.
function collectDouyinApiAudioUrls(value, out, depth) {
  if (!value || depth > 12 || out.length >= 8) return;
  const add = raw => {
    const url = String(raw || '').replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    if (/^https?:\/\//i.test(url) && !out.includes(url)) out.push(url);
  };
  if (typeof value === 'string') { add(value); return; }
  if (Array.isArray(value)) {
    for (const item of value) collectDouyinApiAudioUrls(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  if (value.audio_meta) collectDouyinApiAudioUrls(value.audio_meta, out, depth + 1);
  if (value.url_list) {
    if (Array.isArray(value.url_list)) collectDouyinApiAudioUrls(value.url_list, out, depth + 1);
    else collectDouyinApiAudioUrls(value.url_list, out, depth + 1);
  }
  for (const key of ['main_url', 'backup_url', 'fallback_url', 'url', 'play_url', 'play_addr']) {
    if (value[key]) collectDouyinApiAudioUrls(value[key], out, depth + 1);
  }
}

function douyinResultFromDetail(detail) {
  if (!detail || !detail.video) return null;
  const video = detail.video;
  const videos = [];
  const audios = [];
  collectDouyinApiUrls(video.bit_rate || [], videos, 0);
  collectDouyinApiUrls(video, videos, 0);
  collectDouyinApiAudioUrls(video.bit_rate_audio || [], audios, 0);
  collectDouyinApiAudioUrls(video.audio || {}, audios, 0);
  videos.sort((a, b) => (b.height || 0) - (a.height || 0));
  const urls = videos.map(item => item.url);
  if (!urls.length && !audios.length) return null;
  return {
    ok: true,
    url: urls[0] || audios[0] || '',
    urls,
    video: urls,
    audio: audios,
    audioUrls: audios,
    title: String(detail.desc || '').trim(),
    videoId: String(detail.aweme_id || ''),
    duration: Math.round((Number(video.duration) || 0) / 1000)
  };
}

async function resolveDouyinApi(videoId, timeoutMs) {
  const apiUrl = 'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=' + encodeURIComponent(videoId)
    + '&aid=6383&channel=channel_pc_web&detail_list=1';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, Number(timeoutMs) || 9000));
  let res;
  try {
    res = await fetch(apiUrl, {
      credentials: 'include',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.douyin.com/',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    });
  } catch (e) { clearTimeout(timer); return null; }
  clearTimeout(timer);
  if (!res.ok) return null;
  let data = null;
  try { data = await res.json(); } catch (e) { return null; }
  const detail = data && (data.aweme_detail || (Array.isArray(data.aweme_detail_list) ? data.aweme_detail_list[0] : null));
  if (!detail || !detail.video) return null;
  const result = douyinResultFromDetail(detail);
  if (result && !result.videoId) result.videoId = String(videoId);
  return result;
}

async function resolveDouyinItemInfo(videoId, timeoutMs) {
  const id = String(videoId || '');
  if (!/^\d{10,}$/.test(id)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, Number(timeoutMs) || 9000));
  try {
    const res = await fetch(`https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${encodeURIComponent(id)}`, {
      credentials: 'include',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Referer': 'https://www.iesdouyin.com/',
        'Accept': 'application/json, text/plain, */*'
      }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const item = data && Array.isArray(data.item_list) ? data.item_list[0] : null;
    if (!item || !item.video) return null;
    const result = douyinResultFromDetail(item);
    if (!result) return null;
    if (!result.videoId) result.videoId = String(id);
    return result;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveKuaishou(input) {
  const source = String(input || '').trim();
  if (!/^https?:\/\//i.test(source)) return { ok: false, reason: 'invalid-url' };
  try {
    let videoId = (source.match(/\/short-video\/([^?&#/]+)/i) || [])[1] || '';
    const shortCode = (source.match(/\/f\/([^?&#/]+)/i) || [])[1] || '';
    if (!videoId && shortCode) {
      const redirect = await fetch('https://www.kuaishou.com/f/' + encodeURIComponent(shortCode), {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' }
      });
      videoId = ((redirect.url || '').match(/\/short-video\/([^?&#/]+)/i) || [])[1] || '';
    }
    if (!videoId) return { ok: false, reason: 'invalid-url', detail: '无法识别快手视频 ID' };
    const query = 'query VisionVideoDetail($photoId: String!) { visionVideoDetail(photoId: $photoId) { status photo { id duration caption coverUrl photoUrl photoH265Url manifest { adaptationSet { representation { url width height avgBitrate size } } } } } }';
    const res = await fetch('https://www.kuaishou.com/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.kuaishou.com/'
      },
      body: JSON.stringify({ operationName: 'VisionVideoDetail', variables: { photoId: videoId }, query })
    });
    if (!res.ok) return { ok: false, reason: 'http', detail: '快手 HTTP ' + res.status };
    const data = await res.json();
    const photo = data && data.data && data.data.visionVideoDetail && data.data.visionVideoDetail.photo;
    if (!photo) return { ok: false, reason: 'no-media', detail: '快手没有返回视频数据' };
    const urls = [];
    const sets = photo.manifest && photo.manifest.adaptationSet;
    for (const set of Array.isArray(sets) ? sets : (sets ? [sets] : [])) {
      for (const rep of (set && set.representation) || []) {
        if (rep && /^https?:\/\//i.test(String(rep.url || ''))) urls.push({ url: rep.url, height: Number(rep.height) || 0 });
      }
    }
    for (const raw of [photo.photoUrl, photo.photoH265Url]) {
      if (/^https?:\/\//i.test(String(raw || ''))) urls.push({ url: raw, height: 0 });
    }
    urls.sort((a, b) => (b.height || 0) - (a.height || 0));
    if (!urls.length) return { ok: false, reason: 'no-media', detail: '快手没有可下载的视频地址' };
    return { ok: true, url: urls[0].url, title: String(photo.caption || '').trim(), duration: Math.round((Number(photo.duration) || 0) / 1000) };
  } catch (e) {
    return { ok: false, reason: 'network', detail: e && e.message ? String(e.message).slice(0, 180) : '' };
  }
}

/**
 * X/Twitter public metadata for one status.
 *
 * `cdn.syndication.twimg.com/tweet-result` is the endpoint x.com's own embed
 * widget uses.  It only answers when `token` is derived from the status id
 * (`((id / 1e15) * PI).toString(36)` with zeros and the dot stripped) and it
 * sends `Access-Control-Allow-Origin: https://platform.twitter.com`, so a page
 * context fetch can never read it — hence the request lives in the worker,
 * where the extension's host permissions bypass CORS.
 */
function twitterSyndicationToken(statusId) {
  const id = Number(String(statusId || '').replace(/\D/g, ''));
  if (!Number.isFinite(id) || id <= 0) return '';
  return ((id / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function resolveTwitter(input) {
  const raw = String(input || '').trim();
  const statusId = (/\/status(?:es)?\/(\d{6,})/.exec(raw) || /^(\d{6,})$/.exec(raw) || [])[1] || '';
  if (!statusId) return { ok: false, reason: 'invalid-url', detail: '无法识别推文 ID' };
  const token = twitterSyndicationToken(statusId);
  const cache = globalThis.__ldpTwitterCache || (globalThis.__ldpTwitterCache = new Map());
  const cached = cache.get(statusId);
  if (cached && cached.value && Date.now() - cached.at < 180000) {
    return Object.assign({}, cached.value, { variants: (cached.value.variants || []).map(item => Object.assign({}, item)) });
  }
  const endpoint = 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(statusId)
    + '&lang=en&token=' + encodeURIComponent(token);
  const extractVariants = data => {
    const variants = [];
    const seen = new Set();
    const pushInfo = info => {
      if (!info || !Array.isArray(info.variants)) return;
      for (const variant of info.variants) {
        const url = String((variant && variant.url) || '');
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        variants.push({
          url,
          type: String((variant && variant.content_type) || (/\.m3u8(?:$|\?)/i.test(url) ? 'application/x-mpegURL' : 'video/mp4')),
          bitrate: Number(variant && variant.bitrate) || 0
        });
      }
    };
    const media = item => {
      if (!item || typeof item !== 'object') return;
      if (item.video_info) pushInfo(item.video_info);
      if (item.videoInfo) pushInfo(item.videoInfo);
    };
    const walk = (tweet, depth) => {
      if (!tweet || typeof tweet !== 'object' || depth > 4) return;
      if (Array.isArray(tweet.mediaDetails)) tweet.mediaDetails.forEach(media);
      if (tweet.extended_entities && Array.isArray(tweet.extended_entities.media)) tweet.extended_entities.media.forEach(media);
      if (tweet.entities && Array.isArray(tweet.entities.media)) tweet.entities.media.forEach(media);
      if (tweet.quoted_tweet) walk(tweet.quoted_tweet, depth + 1);
      if (tweet.quotedTweet) walk(tweet.quotedTweet, depth + 1);
    };
    walk(data, 0);
    return variants;
  };
  // The public endpoint intermittently answers 429/403 or an empty body, and
  // X video tweets are the most affected.  Retry with a short backoff, a
  // per-request timeout and a final cache-busted attempt; successful replies
  // are cached briefly so reopening the dialog is instant.
  let last = { ok: false, reason: 'network', detail: '' };
  const attempts = 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const url = attempt === attempts - 1 && attempt > 0 ? endpoint + '&t=' + Date.now().toString(36) : endpoint;
    let controller = null;
    let timer = 0;
    try {
      if (typeof AbortController === 'function') {
        controller = new AbortController();
        timer = setTimeout(() => { try { controller.abort(); } catch (e) { /* ignore */ } }, 4000);
      }
      const init = { credentials: 'omit', headers: { Accept: 'application/json' }, cache: 'no-store' };
      if (controller) init.signal = controller.signal;
      const response = await fetch(url, init);
      const status = Number(response && response.status) || (response && response.ok ? 200 : 0);
      if (!response || !response.ok) {
        last = { ok: false, reason: 'http', detail: 'X HTTP ' + status };
        if (status === 400 || status === 404) break;
      } else {
        let data = null;
        if (typeof response.text === 'function') {
          const body = await response.text();
          if (body && body.trim()) { try { data = JSON.parse(body); } catch (e) { data = null; } }
        } else if (typeof response.json === 'function') {
          try { data = await response.json(); } catch (e) { data = null; }
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)
          || (!data.text && !data.user && !data.mediaDetails && !data.quoted_tweet && !data.entities && !data.extended_entities)) {
          last = { ok: false, reason: 'empty', detail: 'X 返回了空响应' };
        } else {
          const variants = extractVariants(data);
          if (!variants.length && !data.text && !data.user) {
            last = { ok: false, reason: 'empty', detail: 'X 返回了空响应' };
          } else {
            const reply = {
              ok: true,
              id: statusId,
              title: String(data.text || '').trim(),
              author: String((data.user && data.user.name) || '').trim(),
              screenName: String((data.user && data.user.screen_name) || '').trim(),
              cover: (Array.isArray(data.mediaDetails) && data.mediaDetails[0] && data.mediaDetails[0].media_url_https) || '',
              duration: Math.round((Number(data.video && data.video.durationMs) || 0) / 1000),
              variants
            };
            if (variants.length) cache.set(statusId, { at: Date.now(), value: reply });
            return reply;
          }
        }
      }
    } catch (e) {
      last = { ok: false, reason: 'network', detail: e && e.message ? String(e.message).slice(0, 180) : '' };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
  }
  return last;
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(listener); } catch (e) { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(finish, Math.max(1000, Number(timeoutMs) || 20000));
    const listener = (id, info) => { if (id === tabId && info && info.status === 'complete') finish(); };
    try { chrome.tabs.onUpdated.addListener(listener); } catch (e) { finish(); return; }
    try {
      chrome.tabs.get(tabId).then(tab => { if (tab && tab.status === 'complete') finish(); }, finish);
    } catch (e) { finish(); }
  });
}

async function resolveDouyinDetailInTab(tabId, videoId, attempts) {
  const id = String(videoId || '');
  let last = null;
  for (let attempt = 0; attempt < Math.max(1, Number(attempts) || 3); attempt++) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: async awemeId => {
          const query = new URLSearchParams({
            aweme_id: awemeId,
            device_platform: 'webapp',
            aid: '6383',
            channel: 'channel_pc_web',
            pc_client_type: '1',
            version_code: '290100',
            version_name: '29.1.0',
            browser_language: 'zh-CN',
            browser_platform: 'Win32',
            browser_name: 'Edge',
            browser_version: '131.0.0.0'
          });
          try {
            const response = await fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?' + query.toString(), {
              credentials: 'include',
              headers: { 'Accept': 'application/json, text/plain, */*' }
            });
            const text = await response.text();
            if (!response.ok || /^\s*Blocked by/i.test(text)) {
              return { ok: false, reason: 'http', detail: '抖音详情 HTTP ' + response.status + (text ? '：' + text.slice(0, 120) : '') };
            }
            const data = JSON.parse(text);
            const detail = data && data.aweme_detail;
            return detail ? { ok: true, detail } : { ok: false, reason: 'no-media', detail: '抖音详情没有返回 aweme_detail' };
          } catch (error) {
            return { ok: false, reason: 'network', detail: String(error && error.message || error).slice(0, 180) };
          }
        },
        args: [id]
      });
      const result = results && results[0] && results[0].result;
      if (result && result.ok && result.detail) {
        const parsed = douyinResultFromDetail(result.detail);
        if (parsed) return parsed;
      }
      last = result || last;
    } catch (e) {
      last = { ok: false, reason: 'inject', detail: String(e && e.message || e).slice(0, 180) };
    }
    if (attempt < Math.max(1, Number(attempts) || 3) - 1) await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return last;
}

// The detail endpoint requires first-party Douyin cookies (`UIFID` is
// SameSite=Lax), so an extension-origin fetch gets 403 even though the URL is
// public.  Use an already-open Douyin tab when possible; otherwise a
// short-lived inactive tab makes the request and is closed in `finally`.
async function resolveDouyinViaTab(videoId, options) {
  const id = String(videoId || '');
  const fast = !!(options && options.fast);
  if (!/^\d{10,}$/.test(id) || !chrome.tabs || !chrome.tabs.create || !chrome.scripting) return null;
  let created = null;
  try {
    let existing = [];
    try {
      existing = await chrome.tabs.query({ url: ['https://*.douyin.com/*', 'http://*.douyin.com/*'] });
    } catch (e) { existing = []; }
    for (const tab of (existing || []).filter(tab => tab && tab.id && tab.status === 'complete').slice(0, fast ? 1 : 3)) {
      const result = await resolveDouyinDetailInTab(tab.id, id, fast ? 1 : 2);
      if (result && result.ok) return result;
    }
    // Summary fallback is latency-sensitive: opening an inactive /video/<id>
    // tab and waiting for it used to add 20-40 s while the spinner was up.
    if (fast) return { ok: false, reason: 'no-media', detail: '现有抖音标签页没有返回视频详情' };
    created = await chrome.tabs.create({ url: 'https://www.douyin.com/video/' + id, active: false });
    if (!created || !created.id) return null;
    await waitForTabComplete(created.id, 22000);
    return (await resolveDouyinDetailInTab(created.id, id, 3)) || { ok: false, reason: 'no-media', detail: '抖音页面没有返回视频数据' };
  } catch (e) {
    return { ok: false, reason: 'network', detail: String(e && e.message || e).slice(0, 180) };
  } finally {
    if (created && created.id) {
      try { chrome.tabs.remove(created.id); } catch (e) { /* ignore */ }
    }
  }
}

async function resolveDouyinShare(input, options) {
  const source = String(input || '').trim();
  if (!/^https?:\/\//i.test(source)) return { ok: false, reason: 'invalid-url' };
  const fast = !!(options && options.fast);
  const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const apiTimeoutMs = fast ? 4000 : 9000;
  let apiTried = false;
  try {
    const directId = source.match(/\/(?:video|note)\/(\d+)/i);
    if (directId) {
      apiTried = true;
      // Both endpoints answer independently; racing them halves the worst
      // case from 18 s to 9 s (4 s in the summary fallback).
      const [apiResult, itemResult] = await Promise.all([
        Promise.resolve().then(() => resolveDouyinApi(directId[1], apiTimeoutMs)).catch(() => null),
        Promise.resolve().then(() => resolveDouyinItemInfo(directId[1], apiTimeoutMs)).catch(() => null)
      ]);
      const direct = [apiResult, itemResult].find(item => item && item.url);
      if (direct) return direct;
    }
    let idMatch = directId;
    if (!idMatch) {
      const shortRes = await fetch(source, { redirect: 'follow', headers: { 'User-Agent': mobileUA } });
      const finalUrl = shortRes.url || source;
      idMatch = finalUrl.match(/\/(?:video|note)\/(\d+)/i) || source.match(/\/(?:video|note)\/(\d+)/i);
      if (!idMatch) return { ok: false, reason: 'invalid-url', detail: '无法从分享链接识别视频 ID' };
    }
    // Direct detail API first: it returns the complete play_addr / bit_rate
    // list, including the audio-bearing MP4, without needing a share page.
    if (!apiTried) {
      const [apiResult, itemResult] = await Promise.all([
        Promise.resolve().then(() => resolveDouyinApi(idMatch[1], apiTimeoutMs)).catch(() => null),
        Promise.resolve().then(() => resolveDouyinItemInfo(idMatch[1], apiTimeoutMs)).catch(() => null)
      ]);
      const direct = [apiResult, itemResult].find(item => item && item.url);
      if (direct) return direct;
    }
    // The mobile share page used to embed the complete `videoInfoRes`; current
    // builds only ship layout metadata, so this is a compatibility path rather
    // than the primary resolver.
    let shareFailure = null;
    // The summary fallback cannot wait for a page HTML fetch that current
    // Douyin builds no longer populate with play_addr; go straight to tabs.
    if (!fast) try {
      const pageUrl = 'https://www.iesdouyin.com/share/video/' + idMatch[1];
      const res = await fetch(pageUrl, { redirect: 'follow', headers: { 'User-Agent': mobileUA, Referer: 'https://www.iesdouyin.com/' } });
      if (!res.ok) throw new Error('抖音分享页 HTTP ' + res.status);
      const html = await res.text();
      const marker = html.indexOf('window._ROUTER_DATA');
      const start = marker >= 0 ? html.indexOf('{', marker) : -1;
      if (start < 0) throw new Error('未找到 _ROUTER_DATA');
      let depth = 0, quote = '', escaped = false, end = -1;
      for (let i = start; i < html.length; i++) {
        const ch = html[i];
        if (quote) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
      }
      if (end < 0) throw new Error('抖音页面数据不完整');
      const data = JSON.parse(html.slice(start, end));
      const loader = data && data.loaderData || {};
      const page = loader['video_(id)/page'] || loader['note_(id)/page'] || Object.values(loader).find(value => value && value.videoInfoRes);
      const info = page && page.videoInfoRes;
      const item = info && Array.isArray(info.item_list) ? info.item_list[0] : null;
      const play = item && item.video && item.video.play_addr && Array.isArray(item.video.play_addr.url_list) ? item.video.play_addr.url_list : [];
      const url = play.find(value => /^https?:\/\//i.test(String(value || ''))) || '';
      if (!url) throw new Error('抖音页面没有 play_addr 地址');
      return { ok: true, url: url.replace(/playwm/g, 'play'), urls: [url.replace(/playwm/g, 'play')], audio: [], title: String(item.desc || '').trim(), videoId: idMatch[1], duration: Math.round((Number(item.video.duration) || 0) / 1000) };
    } catch (e) {
      shareFailure = e;
    }
    // The share page no longer contains play_addr.  Fetch the detail from a
    // first-party tab so SameSite cookies and page context are present.
    const viaTab = await resolveDouyinViaTab(idMatch[1], { fast });
    if (viaTab && viaTab.ok) return viaTab;
    return {
      ok: false,
      reason: (viaTab && viaTab.reason) || 'no-media',
      detail: (viaTab && viaTab.detail) || (shareFailure && shareFailure.message) || '抖音没有返回视频地址'
    };
  } catch (e) {
    return { ok: false, reason: 'network', detail: e && e.message ? String(e.message).slice(0, 180) : '' };
  }
}

let offscreenPromise = null;
async function ensureOffscreen() {
  if (!chrome.offscreen || !chrome.offscreen.createDocument) return false;
  if (offscreenPromise) return offscreenPromise;
  offscreenPromise = (async () => {
    try {
      const contexts = chrome.runtime.getContexts
        ? await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
        : [];
      if (!contexts || !contexts.length) {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Decode and transcribe long media audio in a DOM-capable offscreen document.'
        });
      }
      // createDocument() resolves before offscreen.js has registered its
      // message listener; posting immediately produced "no response" and the
      // download looked broken.  Wait until the context exists, then one tick.
      if (chrome.runtime.getContexts) {
        for (let i = 0; i < 12; i += 1) {
          const live = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
          if (live && live.length) break;
          await new Promise(resolve => setTimeout(resolve, 120));
        }
      }
      await new Promise(resolve => setTimeout(resolve, 180));
      return true;
    } catch (e) {
      return false;
    } finally {
      setTimeout(() => { offscreenPromise = null; }, 1200);
    }
  })();
  return offscreenPromise;
}

async function transcribeRemoteAudio(request) {
  const ready = await ensureOffscreen();
  if (!ready) return { ok: false, reason: 'offscreen-unavailable', detail: '浏览器不支持离线音频解码' };
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    // Long videos need time to download, decode and finish three parallel ASR
    // chunks; 210 s cut off legitimate direct-audio extractions.  The content
    // script still enforces its own shorter timeout per call site.
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', detail: '离线音频转写超过 300 秒没有返回' }), 300000);
    try {
      chrome.runtime.sendMessage({ target: 'ldp-offscreen', type: 'transcribe', request }, response => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        finish(response || { ok: false, reason: 'network', detail: '离线音频转写没有返回' });
      });
    } catch (e) {
      finish({ ok: false, reason: 'network', detail: e && e.message ? e.message : '离线音频转写失败' });
    }
  });
}

async function resolveBilibiliAudio(input) {
  const source = String(input || '');
  const match = source.match(/\/video\/(BV[0-9A-Za-z]+)/i) || source.match(/\b(BV[0-9A-Za-z]+)\b/);
  if (!match) return { ok: false, reason: 'invalid-url' };
  const bvid = match[1];
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/156.0 Safari/537.36', Referer: 'https://www.bilibili.com/' };
  let pageNo = 1;
  try { pageNo = Math.max(1, Number(new URL(source, 'https://www.bilibili.com').searchParams.get('p')) || 1); } catch (e) { pageNo = 1; }
  try {
    const viewRes = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), { headers, credentials: 'include' });
    const view = await viewRes.json();
    const pages = view && view.data && Array.isArray(view.data.pages) ? view.data.pages : [];
    const cid = (pages[pageNo - 1] && pages[pageNo - 1].cid) || (view && view.data && view.data.cid) || (pages[0] && pages[0].cid);
    if (!cid) return { ok: false, reason: 'no-cid' };
    const playRes = await fetch('https://api.bilibili.com/x/player/playurl?bvid=' + encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(cid) + '&fnval=4048&fnver=0&fourk=1', { headers, credentials: 'include' });
    const play = await playRes.json();
    const audioList = play && play.data && play.data.dash && Array.isArray(play.data.dash.audio) ? play.data.dash.audio.slice() : [];
    const audio = audioList.sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0))[0] || null;
    const url = audio ? String(audio.baseUrl || audio.base_url || '') : '';
    if (!url) return { ok: false, reason: 'no-audio' };
    return { ok: true, url, cid, bvid };
  } catch (e) {
    return { ok: false, reason: 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  }
}

// Bilibili's DASH streams are separate video/audio `.m4s` files; a browser
// cannot save them as one playable MP4 without remuxing.  The `platform=html5`
// progressive endpoint returns a single muxed MP4 (`durl`), which is exactly
// what "download video" should save.  Quality is capped by the account level,
// which is why it is asked with the highest commonly allowed qn.
async function resolveBilibiliVideo(input) {
  const source = String(input || '');
  const match = source.match(/\/video\/(BV[0-9A-Za-z]+)/i) || source.match(/\b(BV[0-9A-Za-z]+)\b/);
  if (!match) return { ok: false, reason: 'invalid-url' };
  const bvid = match[1];
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/156.0 Safari/537.36',
    'Referer': 'https://www.bilibili.com/',
    'Accept': 'application/json, text/plain, */*'
  };
  let pageNo = 1;
  try { pageNo = Math.max(1, Number(new URL(source, 'https://www.bilibili.com').searchParams.get('p')) || 1); } catch (e) { pageNo = 1; }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const viewRes = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), {
      headers, credentials: 'include', signal: controller.signal
    });
    const view = await viewRes.json();
    const data = view && view.data;
    if (!data) return { ok: false, reason: 'no-video', detail: view && view.message ? String(view.message) : 'B 站视频信息接口没有返回 data' };
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const page = pages[pageNo - 1] || pages[0] || null;
    const cid = (page && page.cid) || data.cid;
    if (!cid) return { ok: false, reason: 'no-cid' };
    const queries = [
      'platform=html5&high_quality=1&fnval=1&fnver=0&fourk=1&qn=116&bvid=' + encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(cid),
      'platform=html5&high_quality=1&fnval=0&fnver=0&fourk=1&qn=80&bvid=' + encodeURIComponent(bvid) + '&cid=' + encodeURIComponent(cid)
    ];
    for (const query of queries) {
      let play = null;
      try {
        const playRes = await fetch('https://api.bilibili.com/x/player/playurl?' + query, {
          headers, credentials: 'include', signal: controller.signal
        });
        play = await playRes.json();
      } catch (e) { continue; }
      const list = play && play.data && Array.isArray(play.data.durl) ? play.data.durl : [];
      const entry = list.find(item => item && /^https?:\/\//i.test(String(item.url || '')));
      if (!entry) continue;
      const url = String(entry.url).replace(/\\u002F/gi, '/');
      const size = Number(entry.size) || 0;
      const duration = Number(entry.length) ? Number(entry.length) / 1000 : (Number(page && page.duration) || Number(data.duration) || 0);
      return {
        ok: true,
        url,
        urls: list.map(item => String(item && item.url || '')).filter(Boolean),
        quality: Number(play.data.quality) || 0,
        acceptQuality: Array.isArray(play.data.accept_quality) ? play.data.accept_quality : [],
        size,
        duration,
        title: String(data.title || '').trim(),
        bvid,
        cid,
        part: String(page && page.part || '').trim(),
        pages: pages.length
      };
    }
    return { ok: false, reason: 'no-media', detail: 'B 站没有返回渐进式 MP4（可能需要登录或该视频仅提供 DASH 流）' };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  } finally {
    clearTimeout(timer);
  }
}

async function mediaSummary(request) {
  if (request && request.payloadKey) {
    const payloadKey = String(request.payloadKey);
    const stored = await storageGet(payloadKey);
    const payload = stored && stored[payloadKey];
    if (payload && typeof payload === 'object') {
      Object.assign(request, payload);
      request.payloadKey = '';
      try { chrome.storage.local.remove(payloadKey); } catch (e) { /* ignore */ }
    }
  }
  const all = await storageGet(AI_CONFIG_KEY);
  const cfg = Object.assign({}, DEFAULT_AI_CONFIG, all[AI_CONFIG_KEY] && typeof all[AI_CONFIG_KEY] === 'object' ? all[AI_CONFIG_KEY] : {});
  const endpoint = normalizeUrl(cfg.mediaEndpoint || MEDIA_ENDPOINT);
  const key = String(cfg.mediaApiKey || (cfg.apiKeys && cfg.apiKeys.siliconflow) || (cfg.provider === 'siliconflow' ? cfg.apiKey : '') || '').trim();
  const mediaModel = String(cfg.mediaModel || MEDIA_ASR_MODEL).trim() || MEDIA_ASR_MODEL;
  if (!endpoint) return { ok: false, reason: 'missing-config', detail: '没有配置媒体接口地址' };
  if (!key) return { ok: false, reason: 'missing-key', detail: '请到设置 → AI 接口填写硅基流动 API Key' };
  const kind = request.kind === 'audio' ? 'audio' : 'video';
  if (kind === 'audio' && request.transcript) {
    const transcript = String(request.transcript || '').trim();
    if (!transcript) return { ok: false, reason: 'empty-asr', detail: '音频转写结果为空' };
    if (request.returnTranscript) return {
      ok: true, transcript, model: 'ASR', kind,
      cues: Array.isArray(request.cues) ? request.cues : [],
      duration: Number(request.duration) || 0,
      chunks: Number(request.chunks) || 0,
      fallback: 'asr'
    };
    const summarized = await summarizeTranscribedAudio(transcript, request);
    return summarized && summarized.ok
      ? { ok: true, text: summarized.text, model: 'ASR + ' + (summarized.model || 'AI'), kind, fallback: 'asr' }
      : { ok: true, text: transcript, model: 'ASR', kind, fallback: 'asr-raw' };
  }
  const audioChunks = Array.isArray(request.audioChunks)
    ? request.audioChunks.map(value => String(value || '')).filter(value => /^data:/i.test(value))
    : [];
  let dataUrl = String(request.dataUrl || '');
  if (!dataUrl && audioChunks.length) dataUrl = audioChunks[0];
  let mime = String(request.mime || '');
  if (!dataUrl && request.url) {
    const fetched = /\.m3u8(?:$|\?)/i.test(String(request.url))
      ? await fetchHlsDataUrl(request.url)
      : await fetchMediaBytes(request.url, 60000, request.referer);
    if (!fetched.ok) return fetched;
    dataUrl = fetched.dataUrl;
    mime = fetched.mime || mime;
  }
  if (!dataUrl || !/^data:/i.test(dataUrl)) return { ok: false, reason: 'no-media', detail: '没有可发送的媒体数据' };
  const prompt = String(request.prompt || '').trim() || (kind === 'audio'
    ? '你是专业的内容分析助手。请完成两件事：1) 完整转写这段音频的文字内容；2) 输出结构化总结，包含：核心主题、3–5 条关键要点、结论或行动项、值得注意的细节。若音频含多人对话，请标注说话人。请用中文回答。'
    : '你是专业的视频内容分析助手。请结合画面与音轨，输出：1) 视频内容概述（不超过 200 字）；2) 分时间点的关键节点（格式：[mm:ss] 内容）；3) 核心结论或要点；4) 画面中出现的文字/字幕原文。若画面与语音信息冲突，以语音为准。请用中文回答。');
  // Audio is uploaded to the ASR endpoint, not the text chat endpoint.
  if (kind === 'audio') {
    const chunks = audioChunks.length ? audioChunks : [dataUrl];
    const transcriptParts = new Array(chunks.length).fill('');
    const transcribeModel = mediaModel.includes('Omni') ? MEDIA_ASR_MODEL : mediaModel;
    // ASR chunks are independent.  Run them in parallel (bounded to 3) so a
    // 10-minute video does not serialize three separate uploads.
    const workers = Math.min(3, chunks.length);
    let nextChunk = 0;
    let asrFailure = null;
    const runChunk = async () => {
      while (!asrFailure) {
        const index = nextChunk++;
        if (index >= chunks.length) return;
        const asr = await transcribeMediaAudio(chunks[index], endpoint, key, transcribeModel);
        if (!asr.ok || !asr.text) {
          asrFailure = Object.assign({ chunk: index + 1, total: chunks.length }, asr || { reason: 'empty-asr' });
          return;
        }
        transcriptParts[index] = asr.text;
      }
    };
    await Promise.all(Array.from({ length: workers }, runChunk));
    if (!asrFailure && transcriptParts.length) {
      const transcript = transcriptParts.join('\n');
      if (request.returnTranscript) return {
        ok: true, transcript, model: 'ASR', kind, mime, size: dataUrl.length, fallback: 'asr',
        // Chunk texts and their span let the content script place sentences on
        // the video timeline; without them ASR summaries had no timed cues.
        parts: transcriptParts,
        // A single part means the whole file was uploaded as one chunk (the
        // url fallback): its span is the real duration, not the nominal 300 s
        // chunk size, otherwise a 12-minute transcript squeezed into 5 minutes.
        chunkSeconds: transcriptParts.length === 1 && Number(request.duration) > 0
          ? Number(request.duration)
          : Math.max(30, Number(request.chunkSeconds) || 300),
        duration: Number(request.duration) || 0
      };
      const summarized = await summarizeTranscribedAudio(transcript, request);
      if (summarized && summarized.ok) {
        return { ok: true, text: summarized.text, model: 'ASR + ' + (summarized.model || 'AI'), kind, mime, size: dataUrl.length, fallback: 'asr' };
      }
      return { ok: true, text: transcript, model: 'ASR', kind, mime, size: dataUrl.length, fallback: 'asr-raw' };
    }
    return { ok: false, reason: 'asr', detail: '音频转写失败（第 ' + String(asrFailure && asrFailure.chunk || 1) + '/' + String(asrFailure && asrFailure.total || chunks.length) + ' 段，' + String(asrFailure && asrFailure.reason || 'unknown') + '）' + (asrFailure && asrFailure.detail ? '：' + asrFailure.detail : '') };
  }
  // A video must be converted to audio in the page before it reaches this
  // service.  Never send a video_url to Qwen: that path returns 50507 and
  // violates the audio-first contract.
  if (kind === 'video') {
    return { ok: false, reason: 'audio-required', detail: '视频必须先转为音频再总结；当前没有拿到可用音轨。' };
  }
  const chatEndpoint = /chat\/completions\/?$/i.test(endpoint)
    ? endpoint
    : endpoint.replace(/\/audio\/transcriptions\/?$/i, '').replace(/\/+$/, '') + '/chat/completions';
  const chatModel = /Omni/i.test(mediaModel) ? mediaModel : MEDIA_CHAT_MODEL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    const content = [{ type: 'text', text: prompt }];
    const mediaPart = {};
    mediaPart[kind + '_url'] = { url: dataUrl };
    content.push({ type: kind + '_url', [kind + '_url']: mediaPart[kind + '_url'] });
    const res = await fetch(chatEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({
        model: chatModel,
        messages: [{ role: 'user', content }],
        temperature: 0.2,
        max_tokens: Math.max(512, Math.min(8192, Number(request.maxTokens) || 4096)),
        stream: false
      }),
      signal: controller.signal
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!res.ok) {
      if (kind === 'audio' && (res.status >= 500 || /50507|unknown error/i.test(raw))) {
        const asr = await transcribeMediaAudio(dataUrl, endpoint, key, MEDIA_ASR_MODEL);
        if (asr && asr.ok && asr.text) {
          const summarized = await summarizeTranscribedAudio(asr.text, request);
          if (summarized && summarized.ok) {
            return { ok: true, text: summarized.text, model: 'SiliconFlow ASR + ' + (summarized.model || 'AI'), kind, mime, size: dataUrl.length, fallback: 'asr' };
          }
          return { ok: true, text: asr.text, model: 'SiliconFlow ASR', kind, mime, size: dataUrl.length, fallback: 'asr-raw' };
        }
      }
      return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 300) : '') };
    }
    const text = responseText(data);
    if (!text) return { ok: false, reason: 'empty', detail: '接口没有返回可读总结' };
    return { ok: true, text, model: chatModel, kind, mime, size: dataUrl.length };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 200) : '' };
  } finally { clearTimeout(timer); }
}

// Subtitle / manifest endpoints for these media sites are gated by the page's
// own cookies, so the privileged fetch may forward credentials only when both
// the requesting page and the target sit on the same media platform.  Every
// other preview fetch stays anonymous so it can never read authenticated pages.
const MEDIA_CREDENTIAL_HOST_RE = /(^|\.)(bilibili\.com|bilivideo\.com|hdslb\.com|youtube\.com|youtu\.be|googlevideo\.com)$/i;
function isTrustedMediaCredentialHost(pageUrl, targetUrl) {
  try {
    const page = new URL(String(pageUrl || ''));
    const target = new URL(String(targetUrl || ''));
    if (!/^https?:$/.test(page.protocol) || !/^https?:$/.test(target.protocol)) return false;
    return MEDIA_CREDENTIAL_HOST_RE.test(page.hostname) && MEDIA_CREDENTIAL_HOST_RE.test(target.hostname);
  } catch (e) { return false; }
}

async function fetchPage(url, timeoutMs, options) {  const target = normalizeUrl(url);
  if (!target) return { ok: false, reason: 'invalid', status: 0 };
  if (!isPublicHttpUrl(target)) return { ok: false, reason: 'blocked', status: 0 };
  const creds = options && options.withCredentials ? 'include' : 'omit';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(3000, Math.min(30000, Number(timeoutMs) || 20000)));
  try {
    const headers = {
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.7,*/*;q=0.5'
    };
    if (/bilibili\.com$/i.test(new URL(target).hostname)) headers.Referer = 'https://www.bilibili.com/';
    if (/(^|\.)youtube\.com$/i.test(new URL(target).hostname) || /(^|\.)youtu\.be$/i.test(new URL(target).hostname)) headers.Referer = 'https://www.youtube.com/';
    // Follow redirects manually so every hop is re-validated.  Chromium may
    // hand back an opaque redirect (status 0, no Location): in that case retry
    // once with automatic redirects and validate the final URL before reading
    // any body, so a public URL can never bounce the worker into a private
    // network target and leak its response.
    let current = target;
    let res = null;
    const MAX_HOPS = 5;
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const hopHeaders = Object.assign({}, headers);
      const hopUrl = new URL(current);
      const hopCreds = creds === 'include' && MEDIA_CREDENTIAL_HOST_RE.test(hopUrl.hostname) ? 'include' : 'omit';
      if (/bilibili\.com$/i.test(hopUrl.hostname)) hopHeaders.Referer = 'https://www.bilibili.com/';
      if (/(^|\.)youtube\.com$/i.test(hopUrl.hostname) || /(^|\.)youtu\.be$/i.test(hopUrl.hostname)) hopHeaders.Referer = 'https://www.youtube.com/';
      const response = await fetch(current, {
        method: 'GET',
        credentials: hopCreds,
        redirect: 'manual',
        signal: controller.signal,
        headers: hopHeaders
      });
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && !response.headers.get('location'))) {
        const followed = await fetch(current, {
          method: 'GET',
          credentials: hopCreds,
          redirect: 'follow',
          signal: controller.signal,
          headers: hopHeaders
        });
        if (!isPublicHttpUrl(followed.url)) return { ok: false, reason: 'blocked', status: 0 };
        res = followed;
        current = followed.url || current;
        break;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location') || '';
        let next = '';
        try { next = new URL(location, current).href; } catch (e) { next = ''; }
        if (!next || !isPublicHttpUrl(next)) return { ok: false, reason: 'blocked', status: response.status };
        current = next;
        if (hop === MAX_HOPS) return { ok: false, reason: 'too-many-redirects', status: response.status };
        continue;
      }
      res = response;
      break;
    }
    if (!res) return { ok: false, reason: 'network', status: 0 };
    if (!isPublicHttpUrl(res.url || current)) return { ok: false, reason: 'blocked', status: res.status };
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_FETCH_BYTES) {
      return { ok: false, reason: 'too-large', status: res.status, finalUrl: res.url || current };
    }
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > MAX_FETCH_BYTES) {
      return { ok: false, reason: 'too-large', status: res.status, finalUrl: res.url || current };
    }
    const contentType = res.headers.get('content-type') || '';
    const text = decodeHtmlBuffer(buffer, contentType);
    return {
      ok: true,
      status: res.status,
      text,
      finalUrl: res.url || current,
      contentType,
      byteLength: buffer.byteLength
    };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------- */
/* AI page assistant (OpenAI-compatible, user-configured endpoint)             */
/* ------------------------------------------------------------------------- */

function aiPrompt(request) {
  const title = String(request.title || '').slice(0, 300);
  const url = String(request.url || '').slice(0, 1000);
  const action = String(request.action || 'summary');
  // The content script sends up to 26000 characters of line-timestamped
  // subtitles.  Clipping them to 22000 here silently dropped the tail of the
  // video while the prompt still demanded a timestamp on every section, so the
  // model had to guess times for the last part of the video.  The non-streaming
  // video fallback (action 'summary' + timestamps) carries the same transcript
  // and needs the same budget.
  const videoTranscriptTask = action === 'video' || (action === 'summary' && request.timestamps);
  const textLimit = videoTranscriptTask ? 40000 : 22000;
  const text = String(request.text || '').slice(0, textLimit);
  const sys = action === 'video'
    ? '你是 LinkDrag 的视频内容助手。只根据提供的视频字幕/转写文本回答，不要编造字幕没有的信息。用简体中文输出结构化 Markdown 笔记。'
    : action === 'followup'
      ? '你是 LinkDrag 的总结追问助手。基于给定的总结、原始内容和对话历史回答追问；总结里没写但原文有的细节要答出来，原文也没有就明确说“原文未说明”。用简体中文，回答简洁但完整，必要时用 Markdown 小标题或要点。'
      : '你是 LinkDrag 的网页阅读助手。只根据提供的网页正文回答，不要编造正文没有的信息。用简体中文回答，结构清晰，适合快速阅读。';
  let user = '';
  if (action === 'translate') {
    user = '请把下面网页正文翻译成简体中文，保留段落层级和专有名词。\n\n标题：' + title + '\n网址：' + url + '\n\n正文：\n' + text;
  } else if (action === 'ask') {
    user = '请根据下面网页正文回答问题。问题是：' + String(request.question || '').slice(0, 2000)
      + '\n\n标题：' + title + '\n网址：' + url + '\n\n正文：\n' + text;
  } else if (action === 'video') {
    const videoPrompt = String(request.summaryPrompt || '').trim() || `你是专业的视频内容分析师。我会提供一段视频的字幕或语音转录文本，请总结这个视频讲了什么。

【输入说明】
文本来自自动语音识别，可能有错别字、标点缺失、口语重复，请自行理解修正；若带时间戳，请利用它定位关键内容。

【输出顺序与结构】
1. 总体概括（放在最前面）：先用一段约 200 字的完整段落，用直白的话说清这个视频大概讲了什么——核心主题、主要观点和结论（不超过 200 字）。这一段不要加标题、不要用列表、不要写时间戳。
2. 自动分段概括（紧接在总体概括之后）：根据视频内容自动划分成若干段落（按话题、章节或观点的大转折切分，不要按固定时长硬切，也不要按要点逐条拆分；章节要少而粗：短视频一般 2–3 段，普通视频 3–5 段，长视频也最多 6 段；同一话题下的多个要点、步骤和例子必须合并在同一段里概括，不要把每个要点、列表项或每一两句单独设成 ## 标题，也不要输出 ### 子标题），用 Markdown 的 ## 二级标题按时间顺序给每一段起一个简短的段落标题，标题开头用 [mm:ss] 标注该段对应时间，标题下用 1–3 句简短的话概括这一段大概讲了什么（主旨和关键结论），不要逐句复述原文。每个 ## 二级标题、每个独立段落和每个要点（列表项）的开头用 [mm:ss] 标注对应时间，句首标注时间戳（如 [03:12]）；时间只能放在标题或段落的最前面，不要写在句子或段落中间；时间必须直接照抄转写文本行首出现过的 [mm:ss]，不要自行换算、改写或编造。不要把后面的时间段漏掉，各段的时间戳必须覆盖视频从开头到结尾的完整时长，不能只标到前几分钟。

【要求】
- 只依据我提供的文本，不引入外部信息，不推测未提及的画面内容。
- 信息不足或含义模糊处，标注“原文未说明”，不要编造。
- 使用书面化中文，去除口语废话，不要逐句复述原文。

字幕如下：`;
    const timeRule = request.timestamps ? '\n\n【时间标注】字幕每行开头的 [mm:ss] 表示该句在视频中的时间。请在开头的总体概括之后，用 ## 二级标题按内容自动分段（章节要少而粗，一般 2–5 段、最多 6 段；同一话题的多个要点合并成一段，不要逐条分段，也不要使用 ### 子标题），并在每个二级标题（##）、每个独立段落和每个要点（列表项）的开头用 [mm:ss] 标注对应时间，句首标注时间戳（如 [03:12]）；时间只能放在标题或段落的最前面，不要写在句子或段落中间，也不要写进开头的总体概括段；时间必须直接照抄字幕行首出现过的 [mm:ss]，不要自行换算、改写或编造；各段的时间戳必须覆盖视频从开头到结尾的完整时长，不要只标到前几分钟，每个段落标题下用 1–3 句概括这一段大概讲了什么。' : '';
    user = videoPrompt + (request.style || '') + timeRule + '\n\n【字幕原文开始】\n' + text + '\n【字幕原文结束】\n\n视频标题：' + title + '\n视频网址：' + url;
  } else if (action === 'followup') {
    // 追问：优先依据刚生成的总结回答，同时带上原始字幕/正文，
    // 这样「总结里没展开的细节」也能被回答，而不是被上下文截断。
    const summary = String(request.summary || '').slice(0, 12000);
    const question = String(request.question || '').slice(0, 4000);
    const history = Array.isArray(request.history) ? request.history.slice(-6) : [];
    const historyText = history
      .filter(turn => turn && (turn.role === 'user' || turn.role === 'assistant'))
      .map(turn => (turn.role === 'user' ? '用户：' : '助手：') + String(turn.text || '').slice(0, 1200))
      .join('\n');
    user = '下面是这个' + (request.media ? '视频' : '网页') + '的已有总结，请在此基础上回答用户的追问。\n'
      + (summary ? '\n【已有总结】\n' + summary + '\n' : '')
      + (historyText ? '\n【此前的追问与回答】\n' + historyText + '\n' : '')
      + '\n【原始' + (request.media ? '字幕/转写' : '正文') + '（节选）】\n' + text + '\n'
      + '\n用户问题：' + question + '\n\n标题：' + title + '\n网址：' + url;
  } else {
    const summaryPrompt = String(request.summaryPrompt || '').trim();
    user = ((summaryPrompt || '请总结下面网页正文的核心观点、关键事实和结论，控制在简洁的要点中。') + (request.style || ''))
      + '\n\n标题：' + title + '\n网址：' + url + '\n\n正文：\n' + text;
  }
  return { system: sys, user };
}

function modelsUrl(endpoint) {
  try {
    const u = new URL(endpoint);
    u.pathname = u.pathname.replace(/\/chat\/completions\/?$/i, '/models').replace(/\/audio\/transcriptions\/?$/i, '/models');
    if (!/\/models\/?$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/?$/, '/models');
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch (e) { return ''; }
}

function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : (part && (part.text || part.content)) || '').join('');
  return '';
}

function responseText(data) {
  if (!data) return '';
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  let text = '';
  if (choice && choice.message) text = contentText(choice.message.content);
  if (!text && choice && typeof choice.text === 'string') text = choice.text;
  if (!text && typeof data.response === 'string') text = data.response;
  return String(text || '').trim();
}

function deltaText(data) {
  if (!data) return '';
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (choice && choice.delta) return contentText(choice.delta.content);
  if (choice && choice.message) return contentText(choice.message.content);
  if (choice && typeof choice.text === 'string') return choice.text;
  return '';
}

async function resolvedAIConfig() {
  const all = await storageGet(AI_CONFIG_KEY);
  const stored = all[AI_CONFIG_KEY] && typeof all[AI_CONFIG_KEY] === 'object' ? all[AI_CONFIG_KEY] : {};
  const cfg = Object.assign({}, DEFAULT_AI_CONFIG, stored);
  if (!cfg.apiKey && cfg.apiKeys && cfg.provider) cfg.apiKey = cfg.apiKeys[cfg.provider] || '';
  return cfg;
}

async function listModels(request) {
  const all = await storageGet(AI_CONFIG_KEY);
  const stored = all[AI_CONFIG_KEY] && typeof all[AI_CONFIG_KEY] === 'object' ? all[AI_CONFIG_KEY] : {};
  const cfg = Object.assign({}, DEFAULT_AI_CONFIG, stored);
  const endpoint = normalizeUrl(request.endpoint || cfg.endpoint);
  if (!endpoint) return { ok: false, reason: 'missing-config' };
  const key = String(request.apiKey || cfg.apiKey || (cfg.apiKeys && cfg.apiKeys[cfg.provider]) || '').trim();
  const url = modelsUrl(endpoint);
  if (!url) return { ok: false, reason: 'invalid-url' };
  const controller = new AbortController();
  // 40s: long enough for a busy vision model, short enough to retry instead of
  // hanging.  The progress card shows elapsed seconds meanwhile.
  const timer = setTimeout(() => controller.abort(), 40000);
  try {
    const headers = { 'Accept': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 220) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const bag = data && (Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : (data.data && Array.isArray(data.data.models) ? data.data.models : [])));
    const models = [];
    for (const item of bag || []) {
      const id = typeof item === 'string' ? item : (item && (item.id || item.name || item.model));
      if (id) models.push(String(id));
    }
    const unique = Array.from(new Set(models)).sort();
    return { ok: true, models: unique.slice(0, 300), endpoint: url };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

async function testAIConnection(request) {
  const endpoint = normalizeUrl(request.endpoint || DEFAULT_AI_CONFIG.endpoint);
  if (!endpoint) return { ok: false, reason: 'missing-config' };
  const key = String(request.apiKey || '').trim();
  if (!key && /api\.(?:deepseek|openai)\.com/i.test(endpoint)) return { ok: false, reason: 'missing-key' };
  const model = String(request.model || DEFAULT_AI_CONFIG.model).slice(0, 120);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const started = Date.now();
  try {
    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '这是一次连接测试，请只回复 OK。' }],
        temperature: 0,
        max_tokens: 8,
        stream: false
      })
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 240) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const text = responseText(data);
    return { ok: true, elapsed: (Date.now() - started) / 1000, model, text: text.slice(0, 120) };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 180) : '' };
  } finally {
    clearTimeout(timer);
  }
}

function makeSilentWav() {
  const sampleRate = 8000;
  const samples = 800;
  const dataSize = samples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataSize, true);
  return new Blob([buffer], { type: 'audio/wav' });
}

async function testMediaConnection(request) {
  const endpoint = normalizeUrl(request.endpoint || DEFAULT_AI_CONFIG.mediaEndpoint || MEDIA_ENDPOINT);
  if (!endpoint) return { ok: false, reason: 'missing-config' };
  const key = String(request.apiKey || '').trim();
  if (!key) return { ok: false, reason: 'missing-key' };
  const model = String(request.model || DEFAULT_AI_CONFIG.mediaModel || MEDIA_ASR_MODEL).trim();
  const asrBase = endpoint.replace(/\/chat\/completions\/?$/i, '').replace(/\/audio\/transcriptions\/?$/i, '').replace(/\/+$/, '');
  const asrUrl = asrBase ? asrBase + '/audio/transcriptions' : MEDIA_ENDPOINT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const started = Date.now();
  try {
    const form = new FormData();
    form.append('file', makeSilentWav(), 'test-audio.wav');
    form.append('model', /Omni/i.test(model) ? MEDIA_ASR_MODEL : (model || MEDIA_ASR_MODEL));
    const res = await fetch(asrUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'ASR HTTP ' + res.status + (raw ? '：' + raw.slice(0, 200) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    return { ok: true, elapsed: (Date.now() - started) / 1000, model, text: String((data && data.text) || (!data ? raw : '') || '').slice(0, 80) };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 160) : '' };
  } finally { clearTimeout(timer); }
}

async function streamAI(request, port) {
  const cfg = await resolvedAIConfig();
  const provider = String(request.provider || cfg.provider || '');
  const endpoint = normalizeUrl(request.endpoint !== undefined ? request.endpoint : cfg.endpoint);
  const key = String((cfg.apiKeys && provider && cfg.apiKeys[provider]) || (provider === cfg.provider ? cfg.apiKey : '') || '').trim();
  let timer = 0;
  let keepAliveTimer = 0;
  const stopTimers = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = 0; }
  };
  const fail = (reason, detail) => {
    stopTimers();
    try { aiStreamControllers.delete(port); port.postMessage({ type: 'error', reason, detail: detail || '' }); } catch (e) { /* disconnected */ }
  };
  if (!endpoint) { fail('missing-config'); return; }
  if (!key && /api\.(?:deepseek|openai)\.com/i.test(endpoint)) { fail('missing-key'); return; }
  const prompt = aiPrompt(request || {});
  const model = String(request.model || cfg.model || DEFAULT_AI_CONFIG.model).slice(0, 120);
  const controller = new AbortController();
  aiStreamControllers.set(port, controller);
  const started = Date.now();
  const startedAt = started;
  // The provider can pause for tens of seconds after a partial answer.  A
  // heartbeat keeps the MV3 worker and its message port alive during that gap.
  keepAliveTimer = setInterval(() => {
    try { port.postMessage({ type: 'ping', elapsed: (Date.now() - started) / 1000 }); } catch (e) { /* disconnected */ }
  }, 15000);
  const armTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), 120000);
  };
  armTimer();
  let sent = false;
  let full = '';
  const sendDelta = text => {
    if (!text) return;
    full += text;
    sent = true;
    armTimer();
    try { port.postMessage({ type: 'delta', text, elapsed: (Date.now() - started) / 1000 }); } catch (e) { /* disconnected */ }
  };
  const finish = usage => {
    stopTimers();
    aiStreamControllers.delete(port);
    try { port.postMessage({ type: 'done', elapsed: (Date.now() - startedAt) / 1000, model, usage: usage || null, chars: full.length }); } catch (e) { /* disconnected */ }
  };
  // Output budget: 1400 tokens cut a 30-minute video summary in half.  The
  // model simply ran out of room mid-sentence with finish_reason="length".
  const maxTokens = Math.max(512, Math.min(8192, Number(request.maxTokens) || 4096));
  const MAX_CONTINUATIONS = 2;
  const messagesFor = turn => {
    if (turn === 0) return [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user }
    ];
    return [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
      { role: 'assistant', content: full.slice(-6000) },
      { role: 'user', content: '请接着上面中断的地方继续写完，不要重复已经输出的内容，也不要重新开头。' }
    ];
  };
  // Providers sometimes restart a sentence after a continuation; drop the
  // repeated head so the reader does not see the same lines twice.
  const appendDelta = text => {
    if (!text) return;
    if (!full) { sendDelta(text); return; }
    const max = Math.min(240, full.length, text.length);
    for (let size = max; size >= 12; size -= 1) {
      if (full.slice(-size) === text.slice(0, size)) { sendDelta(text.slice(size)); return; }
    }
    sendDelta(text);
  };
  try {
    for (let turn = 0; turn <= MAX_CONTINUATIONS; turn += 1) {
      const headers = { 'Content-Type': 'application/json', 'Accept': 'text/event-stream, application/json' };
      if (key) headers.Authorization = 'Bearer ' + key;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: messagesFor(turn),
          temperature: 0.2,
          max_tokens: maxTokens,
          stream: true
        })
      });
      if (!res.ok) {
        const raw = await res.text();
        if (turn > 0 && full) break;   // keep what we already streamed
        stopTimers();
        fail('http', 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 240) : ''));
        return;
      }
      const ctype = String(res.headers.get('content-type') || '');
      if (!res.body || !/text\/event-stream/i.test(ctype)) {
        const raw = await res.text();
        let data = null;
        try { data = JSON.parse(raw); } catch (e) { data = null; }
        const text = responseText(data);
        if (!text) {
          if (turn > 0 && full) break;
          stopTimers();
          fail('invalid-response', '接口没有返回可读文本');
          return;
        }
        appendDelta(text);
        finish(data && data.usage);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let usage = null;
      let finishReason = '';
      const handleLine = line => {
        const value = String(line || '').trim();
        if (!value.startsWith('data:')) return;
        const payload = value.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let data = null;
        try { data = JSON.parse(payload); } catch (e) { return; }
        if (data && data.usage) usage = data.usage;
        const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
        if (choice && choice.finish_reason) finishReason = String(choice.finish_reason);
        appendDelta(deltaText(data));
      };
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) handleLine(line);
      }
      buffer += decoder.decode();
      for (const line of buffer.split(/\r?\n/)) handleLine(line);
      if (finishReason === 'length' && turn < MAX_CONTINUATIONS) {
        try { port.postMessage({ type: 'notice', text: '输出达到长度上限，正在自动续写…' }); } catch (e) { /* disconnected */ }
        armTimer();
        continue;
      }
      stopTimers();
      if (!sent) { fail('invalid-response', '接口没有返回可读文本'); return; }
      finish(usage);
      return;
    }
    stopTimers();
    if (!sent) { fail('invalid-response', '接口没有返回可读文本'); return; }
    finish(null);
  } catch (e) {
    stopTimers();
    if (e && e.name === 'AbortError') fail('timeout', '流式输出已 120 秒没有新内容');
    else fail('network', e && e.message ? String(e.message).slice(0, 180) : '');
  }
}

/* ------------------------------------------------------------------------- */
/* Image OCR                                                                  */
/* ------------------------------------------------------------------------- */

const DEFAULT_OCR_CONFIG = {
  provider: 'siliconflow',
  siliconflowEndpoint: 'https://api.siliconflow.cn/v1/chat/completions',
  siliconflowKey: '',
  siliconflowModel: 'Qwen/Qwen2.5-VL-32B-Instruct',
  baiduKey: '',
  baiduSecret: '',
  baiduEndpoint: 'https://aip.baidubce.com',
  baiduVersion: 'general',
  customEndpoint: '',
  customKey: '',
  customModel: ''
};

const OCR_PROMPT = [
  '你是 OCR 引擎。识别图片里的所有文字，逐行输出。',
  '只输出一个 JSON 数组，不要解释、不要代码块，格式：',
  '[{"text":"识别到的这一行文字","box":[x,y,w,h]}]',
  'box 是这一行在整张图里的归一化坐标：x/y 为左上角，w/h 为宽高，取值 0~1，保留三位小数。',
  '按从上到下的阅读顺序排列；看不清的行不要编造。'
].join('\n');

/**
 * PaddleOCR-style answers give a quad: [[x1,y1],[x2,y2],[x3,y3],[x4,y4]].
 * The referenced article converts it to a box with points[0] and points[2];
 * here we take the true min/max so rotated lines still land correctly.
 */
function quadToBox(value) {
  if (!Array.isArray(value)) return null;
  // [[x,y],[x,y],[x,y],[x,y]] or [x,y,x,y,x,y,x,y]
  const points = [];
  if (value.length >= 4 && Array.isArray(value[0])) {
    for (const point of value) {
      if (!Array.isArray(point) || point.length < 2) return null;
      points.push([Number(point[0]), Number(point[1])]);
    }
  } else if (value.length >= 8 && value.every(item => Number.isFinite(Number(item)))) {
    for (let index = 0; index + 1 < value.length; index += 2) {
      points.push([Number(value[index]), Number(value[index + 1])]);
    }
  } else {
    return null;
  }
  if (points.length < 4) return null;
  if (points.some(point => !Number.isFinite(point[0]) || !Number.isFinite(point[1]))) return null;
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
}

/** Extract the first JSON array from a model answer (tolerates code fences). */
function parseOcrJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let data = null;
  try { data = JSON.parse(body.slice(start, end + 1)); } catch (e) { return []; }
  if (data && !Array.isArray(data)) {
    data = data.lines || data.regions || data.blocks || data.items || data.result || null;
  }
  if (!Array.isArray(data)) return [];
  const blocks = [];
  for (const item of data) {
    if (!item) continue;
    const text = String(item.text || item.words || '').trim();
    if (!text) continue;
    let box = item.box || item.bbox || item.location || item.rect || item.polygon || item.points
      || item.quad || null;
    // A quad (PaddleOCR / some VLMs) is converted to its bounding box.
    if (Array.isArray(box) && box.length && Array.isArray(box[0])) {
      box = quadToBox(box) || box;
    } else if (Array.isArray(box) && box.length >= 8) {
      box = quadToBox(box) || box;
    }
    if (!box && [item.x, item.y, item.width != null ? item.width : item.w, item.height != null ? item.height : item.h].every(v => v != null)) {
      box = [item.x, item.y, item.width != null ? item.width : item.w, item.height != null ? item.height : item.h];
    }
    if (box && !Array.isArray(box) && typeof box === 'object') {
      box = [
        Number(box.left != null ? box.left : box.x),
        Number(box.top != null ? box.top : box.y),
        Number(box.width != null ? box.width : box.w),
        Number(box.height != null ? box.height : box.h)
      ];
    }
    if (!Array.isArray(box) || box.length < 4) continue;
    const nums = box.slice(0, 4).map(value => Number(value));
    if (nums.some(value => !Number.isFinite(value))) continue;
    blocks.push({ text, box: nums });
  }
  return blocks;
}

/** Scale boxes to 0..1 whatever unit the provider used. */
function normalizeOcrBlocks(blocks, width, height) {
  const w = Number(width) > 0 ? Number(width) : 0;
  const h = Number(height) > 0 ? Number(height) : 0;
  const maxValue = blocks.reduce((max, block) => Math.max(max, ...block.box), 0);
  const looksPixel = maxValue > 1.5;
  // Providers answer in pixels; the picture size is normally known, but a lazy
  // <img> can report 0×0.  Fall back to the extent of the boxes themselves so a
  // Baidu result is never thrown away as "no coordinates".
  const extentW = blocks.reduce((max, block) => Math.max(max, block.box[0] + block.box[2]), 0);
  const extentH = blocks.reduce((max, block) => Math.max(max, block.box[1] + block.box[3]), 0);
  const scaleW = w || extentW;
  const scaleH = h || extentH;
  const out = [];
  for (const block of blocks) {
    let [x, y, bw, bh] = block.box;
    if (looksPixel) {
      if (!scaleW || !scaleH) continue;
      x /= scaleW; y /= scaleH; bw /= scaleW; bh /= scaleH;
    }
    const clamp01 = value => Math.max(0, Math.min(1, value));
    const item = {
      text: block.text,
      x: clamp01(x),
      y: clamp01(y),
      w: clamp01(bw),
      h: clamp01(bh)
    };
    if (item.w <= 0.002 || item.h <= 0.002) continue;
    out.push(item);
  }
  return out.sort((a, b) => (a.y - b.y) || (a.x - b.x));
}

async function ocrViaVision(dataUrl, config) {
  const endpoint = normalizeUrl(config.endpoint);
  if (!endpoint) return { ok: false, reason: 'missing-endpoint' };
  const model = String(config.model || DEFAULT_OCR_CONFIG.siliconflowModel).slice(0, 120);
  const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  if (config.key) headers.Authorization = 'Bearer ' + config.key;
  const controller = new AbortController();
  // Vision models on large pictures can take a while, but a minute of silence
  // means the request is stuck: fail fast so the caller can retry smaller.
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 4000,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: OCR_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }]
      })
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 240) : '') };
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    const text = responseText(data);
    if (!text) return { ok: false, reason: 'empty', detail: '模型没有返回内容' };
    const blocks = parseOcrJson(text);
    if (blocks.length) return { ok: true, blocks, raw: String(text).slice(0, 2000), model };
    // Some models answer with prose instead of JSON: ask once more, harder.
    const retried = await requestOcrJson(dataUrl, config, true);
    if (retried && retried.length) {
      return { ok: true, blocks: retried, raw: String(text).slice(0, 2000), model, retried: true };
    }
    return { ok: true, blocks: [], raw: String(text).slice(0, 2000), model };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 200) : '' };
  } finally { clearTimeout(timer); }
}

/** Readable text for the Baidu OCR error codes people actually hit. */
const BAIDU_ERRORS = {
  6: '没有该接口权限，请检查应用是否开通「通用文字识别」',
  17: '今日调用量已用尽',
  18: 'QPS 超限，请稍后重试',
  19: '请求总量超限',
  100: 'Access Token 无效',
  110: 'Access Token 已过期',
  111: 'Access Token 校验失败',
  216201: '图片尺寸或体积超出限制（最长边 ≤ 4096px、base64 ≤ 4MB）',
  216202: '图片尺寸过小（短边需 ≥ 15px）',
  216630: '识别失败，请换一张更清晰的图片',
  282000: '百度服务端内部错误，请稍后重试'
};

function baiduErrorText(code, fallback) {
  const key = String(code == null ? '' : code);
  const mapped = BAIDU_ERRORS[key] || BAIDU_ERRORS[Number(key)];
  if (mapped) return mapped + (fallback ? '（' + fallback + '）' : '');
  return String(fallback || key || '未知错误');
}

async function ocrViaBaidu(dataUrl, config) {
  const key = String(config.baiduKey || '').trim();
  const secret = String(config.baiduSecret || '').trim();
  if (!key || !secret) return { ok: false, reason: 'missing-config', detail: '百度 OCR 需要 API Key 与 Secret Key' };
  const base64 = String(dataUrl).replace(/^data:[^;]+;base64,/, '');
  // Configurable so the flow can be pointed at a mirror (or a test server).
  const base = String(config.baiduEndpoint || 'https://aip.baidubce.com').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const tokenRes = await fetch(base + '/oauth/2.0/token?grant_type=client_credentials&client_id='
      + encodeURIComponent(key) + '&client_secret=' + encodeURIComponent(secret), { method: 'POST', signal: controller.signal });
    const tokenRaw = await tokenRes.text();
    let tokenData = null;
    try { tokenData = JSON.parse(tokenRaw); } catch (e) { tokenData = null; }
    const token = tokenData && tokenData.access_token;
    if (!token) return { ok: false, reason: 'baidu-token', detail: String(tokenRaw).slice(0, 200) };
    const body = new URLSearchParams();
    body.set('image', base64);
    body.set('language_type', 'CHN_ENG');
    body.set('detect_direction', 'true');
    body.set('paragraph', 'false');
    // `general_basic` returns words WITHOUT location; `general` adds the box —
    // without it every line collapses into one lump.
    const versionPath = { general: '/general', accurate: '/accurate', general_basic: '/general_basic' }[String(config.baiduVersion || 'general')]
      || '/general';
    const res = await fetch(base + '/rest/2.0/ocr/v1' + versionPath + '?access_token=' + encodeURIComponent(token), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: controller.signal
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!res.ok || !data) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 240) : '') };
    if (data.error_code) {
      const detail = baiduErrorText(data.error_code, data.error_msg);
      // 6 = 无权限：the app may only have the basic OCR permission.
      if (String(data.error_code) === '6' || /permission/i.test(String(data.error_msg || ''))) {
        const basic = await fetch(base + '/rest/2.0/ocr/v1/general_basic?access_token=' + encodeURIComponent(token), {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: controller.signal
        });
        const basicRaw = await basic.text();
        let basicData = null;
        try { basicData = JSON.parse(basicRaw); } catch (e) { basicData = null; }
        if (basicData && !basicData.error_code) {
          const wordsBasic = Array.isArray(basicData.words_result) ? basicData.words_result : [];
          return {
            ok: true,
            blocks: wordsBasic.map(item => ({ text: String(item && item.words || '').trim(), box: [0, 0, 0, 0] })).filter(item => item.text),
            raw: basicRaw.slice(0, 2000),
            model: 'baidu-ocr-basic',
            noGeometry: true
          };
        }
      }
      return { ok: false, reason: 'baidu-error', detail };
    }
    const words = Array.isArray(data.words_result) ? data.words_result : [];
    const blocks = words.map(item => {
      const location = item && item.location;
      let box = location
        ? [Number(location.left) || 0, Number(location.top) || 0,
          Number(location.width) || 0, Number(location.height) || 0]
        : null;
      if (!box && item && Array.isArray(item.polygon)) {
        box = quadToBox(item.polygon.map(point => [Number(point.x) || 0, Number(point.y) || 0]));
      }
      return { text: String(item && item.words || '').trim(), box: box || [0, 0, 0, 0] };
    }).filter(item => item.text);
    return { ok: true, blocks, raw: raw.slice(0, 2000), model: 'baidu-ocr' };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: e && e.message ? String(e.message).slice(0, 200) : '' };
  } finally { clearTimeout(timer); }
}

async function testOcrConfig(config) {
  const cfg = Object.assign({}, DEFAULT_OCR_CONFIG, config || {});
  const provider = String(cfg.provider || 'siliconflow').toLowerCase();
  if (provider === 'baidu') {
    const key = String(cfg.baiduKey || '').trim();
    const secret = String(cfg.baiduSecret || '').trim();
    if (!key || !secret) return { ok: false, reason: 'missing-key', detail: '请先填写百度 API Key 与 Secret Key' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const base = String(cfg.baiduEndpoint || 'https://aip.baidubce.com').replace(/\/+$/, '');
      const res = await fetch(base + '/oauth/2.0/token?grant_type=client_credentials&client_id='
        + encodeURIComponent(key) + '&client_secret=' + encodeURIComponent(secret), { method: 'POST', signal: controller.signal });
      const raw = await res.text();
      let data = null;
      try { data = JSON.parse(raw); } catch (e) { data = null; }
      if (data && data.access_token) return { ok: true, provider, model: 'baidu-ocr', text: '百度 OCR 授权成功' };
      const code = data && data.error;
      return {
        ok: false,
        reason: 'baidu-token',
        detail: (code === 'invalid_client' ? 'API Key 或 Secret Key 不正确' : String((data && (data.error_description || data.error)) || raw)).slice(0, 220)
      };
    } catch (e) {
      return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: String((e && e.message) || '') };
    } finally { clearTimeout(timer); }
  }
  const endpoint = provider === 'custom' ? cfg.customEndpoint : (cfg.siliconflowEndpoint || DEFAULT_OCR_CONFIG.siliconflowEndpoint);
  const key = provider === 'custom' ? cfg.customKey : cfg.siliconflowKey;
  const model = provider === 'custom' ? cfg.customModel : cfg.siliconflowModel;
  return testAIConnection({ endpoint, apiKey: key, model });
}

/** Detect the real image type from magic bytes (servers lie about content-type). */
function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return '';
}

/** Accept data: URLs that carry image bytes even when the declared type is wrong. */
function coerceImageDataUrl(value) {
  const raw = String(value || '');
  if (/^data:image\//i.test(raw)) return raw;
  const match = raw.match(/^data:[^;,]*;base64,([\s\S]*)$/i);
  if (!match) return '';
  try {
    const head = atob(match[1].slice(0, 96).replace(/[^A-Za-z0-9+/=]/g, ''));
    const bytes = [];
    for (let index = 0; index < head.length; index += 1) bytes.push(head.charCodeAt(index));
    const mime = sniffImageMime(bytes);
    return mime ? 'data:' + mime + ';base64,' + match[1] : '';
  } catch (e) { return ''; }
}

/** Second pass with a hard "JSON only" instruction. */
async function requestOcrJson(dataUrl, config, strict) {
  const endpoint = normalizeUrl(config.endpoint);
  if (!endpoint) return [];
  const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
  if (config.key) headers.Authorization = 'Bearer ' + config.key;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: String(config.model || DEFAULT_OCR_CONFIG.siliconflowModel).slice(0, 120),
        temperature: 0,
        max_tokens: 4000,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'text',
              text: strict
                ? '只输出一个 JSON 数组，不要任何解释、不要代码块标记。格式严格为：'
                  + '[{"text":"这一行的文字","box":[x,y,w,h]}]，坐标是相对整图的 0~1 小数。没有文字就输出 []。'
                : OCR_PROMPT
            },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }]
      })
    });
    if (!res.ok) return [];
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { return []; }
    return parseOcrJson(responseText(data));
  } catch (e) {
    return [];
  } finally { clearTimeout(timer); }
}

async function runOcr(request) {
  const config = Object.assign({}, DEFAULT_OCR_CONFIG, request && request.config ? request.config : {});
  const dataUrl = coerceImageDataUrl(request && request.imageDataUrl);
  if (!dataUrl) return { ok: false, reason: 'bad-image', detail: '拿到的数据不是图片' };
  const provider = String(config.provider || 'siliconflow').toLowerCase();
  let result;
  if (provider === 'baidu') {
    result = await ocrViaBaidu(dataUrl, config);
  } else if (provider === 'custom') {
    result = await ocrViaVision(dataUrl, {
      endpoint: config.customEndpoint,
      key: config.customKey,
      model: config.customModel
    });
  } else {
    result = await ocrViaVision(dataUrl, {
      endpoint: config.siliconflowEndpoint || DEFAULT_OCR_CONFIG.siliconflowEndpoint,
      key: config.siliconflowKey,
      model: config.siliconflowModel
    });
  }
  if (!result.ok) return result;
  const width = Number(request && request.width) || 0;
  const height = Number(request && request.height) || 0;
  const normalized = normalizeOcrBlocks(result.blocks || [], width, height);
  const noGeometry = !!result.noGeometry || !normalized.length;
  return {
    ok: true,
    provider,
    model: result.model || '',
    blocks: normalized,
    // When the provider gives words but no boxes, hand the caller the raw
    // lines so the window can still list them one per row.
    linesOnly: noGeometry ? (result.blocks || []).map(item => String(item.text || '')).filter(Boolean) : [],
    raw: result.raw || '',
    noGeometry
  };
}

async function fetchImageAsDataUrl(url) {
  const target = normalizeUrl(url);
  if (!target || !/^https?:/i.test(target)) return { ok: false, reason: 'invalid' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(target, { signal: controller.signal, credentials: 'omit', headers: { Accept: 'image/*' } });
    if (!res.ok) return { ok: false, reason: 'http', detail: 'HTTP ' + res.status };
    const type = String(res.headers.get('content-type') || '').split(';')[0] || 'image/png';
    if (!/^image\//i.test(type)) return { ok: false, reason: 'not-image', detail: type };
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > 12 * 1024 * 1024) return { ok: false, reason: 'too-large' };
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return { ok: true, dataUrl: 'data:' + type + ';base64,' + btoa(binary), type };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
  } finally { clearTimeout(timer); }
}

async function aiChat(request) {
  const cfg = await resolvedAIConfig();
  const provider = String(request.provider || cfg.provider || '');
  const endpoint = normalizeUrl(request.endpoint || cfg.endpoint);
  if (!endpoint) return { ok: false, reason: 'missing-config' };
  const key = String((cfg.apiKeys && provider && cfg.apiKeys[provider]) || (provider === cfg.provider ? cfg.apiKey : '') || '').trim();
  if (!key && /api\.(?:deepseek|openai)\.com/i.test(endpoint)) {
    return { ok: false, reason: 'missing-key' };
  }
  const prompt = aiPrompt(request || {});
  const model = String(request.model || cfg.model || DEFAULT_AI_CONFIG.model).slice(0, 120);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user }
        ],
        temperature: 0.2,
        max_tokens: Math.max(512, Math.min(8192, Number(request.maxTokens) || 4096)),
        stream: false
      })
    });
    const raw = await res.text();
    if (!res.ok) {
      return { ok: false, reason: 'http', detail: 'HTTP ' + res.status + (raw ? '：' + raw.slice(0, 240) : '') };
    }
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    let text = '';
    if (data) {
      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      if (choice && choice.message) {
        if (typeof choice.message.content === 'string') text = choice.message.content;
        else if (Array.isArray(choice.message.content)) {
          text = choice.message.content.map(part => typeof part === 'string' ? part : (part && part.text) || '').join('');
        }
      }
      if (!text && choice && typeof choice.text === 'string') text = choice.text;
      if (!text && typeof data.response === 'string') text = data.response;
    }
    text = String(text || '').trim();
    if (!text) return { ok: false, reason: 'invalid-response', detail: '接口没有返回可读文本' };
    return { ok: true, text: text.slice(0, 30000) };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------- */
/* Messages                                                                   */
/* ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------- */
/* Download jobs                                                              */
/* ------------------------------------------------------------------------- */

/** jobId -> { tabId, startedAt, cancelled } */
const downloadJobs = new Map();

function downloadEvent(tabId, payload) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    chrome.tabs.sendMessage(tabId, Object.assign({ namespace: NAMESPACE, type: 'ldp:downloadEvent' }, payload), { frameId: 0 }, () => {
      try { void chrome.runtime.lastError; } catch (e) { /* tab closed */ }
    });
  } catch (e) { /* tab closed */ }
}

function offscreenRequest(message, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', detail: '后台下载通道无响应' }), Math.max(5000, Number(timeoutMs) || 30000));
    try {
      chrome.runtime.sendMessage(Object.assign({ target: 'ldp-offscreen' }, message), response => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        finish(response || { ok: false, reason: 'no-response' });
      });
    } catch (e) {
      finish({ ok: false, reason: 'exception', detail: String(e && e.message || e) });
    }
  });
}

/** Blob URLs handed to chrome.downloads, keyed by download id. */
const downloadObjectUrls = new Map();

function releaseObjectUrl(url) {
  const target = String(url || '');
  if (!target) return;
  try {
    chrome.runtime.sendMessage({ target: 'ldp-offscreen', type: 'revoke', url: target }, () => {
      try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
}

function rememberDownloadObjectUrl(downloadId, objectUrl) {
  if (!Number.isInteger(downloadId) || !objectUrl) return;
  downloadObjectUrls.set(downloadId, objectUrl);
  // Survives a service-worker restart between starting the download and its
  // completion event, so the blob URL is still released afterwards.
  try {
    chrome.storage.session.set({ ['ldp:dlurl:' + downloadId]: { url: objectUrl, at: Date.now() } }).catch(() => {});
  } catch (e) { /* session storage is best-effort */ }
}

async function takeDownloadObjectUrl(downloadId) {
  let url = downloadObjectUrls.get(downloadId) || '';
  downloadObjectUrls.delete(downloadId);
  const key = 'ldp:dlurl:' + downloadId;
  if (!url) {
    try {
      const stored = await chrome.storage.session.get(key);
      const entry = stored && stored[key];
      url = typeof entry === 'string' ? entry : String((entry && entry.url) || '');
    } catch (e) { url = ''; }
  }
  try { await chrome.storage.session.remove(key); } catch (e) { /* ignore */ }
  return url;
}

// Only free a blob URL once the browser has finished reading it.  Revoking right
// after downloads.download() is called can truncate large files that are still
// being copied out of the offscreen document's blob store.
if (chrome.downloads && chrome.downloads.onChanged && typeof chrome.downloads.onChanged.addListener === 'function') {
  chrome.downloads.onChanged.addListener(delta => {
    if (!delta || !Number.isInteger(delta.id)) return;
    const state = delta.state && delta.state.current;
    if (state !== 'complete' && state !== 'interrupted') return;
    takeDownloadObjectUrl(delta.id).then(url => { if (url) releaseObjectUrl(url); });
  });
}

/**
 * File names we asked the browser to use, keyed by source URL.
 *
 * `chrome.downloads.download({ filename })` is ignored as soon as ANY
 * extension listens to downloads.onDeterminingFilename, and download managers
 * (IDM Integration Module and friends) answer that event with an empty
 * suggestion that wipes our name: blob URLs then get saved as `<uuid>.mp4`.
 * Engine files therefore go through an `<a download>` click in the offscreen
 * document — the `download` attribute becomes the download's suggested
 * filename, which the browser keeps using even when another extension
 * overrides the filename with nothing.  For downloads still started through
 * chrome.downloads.download() we answer onDeterminingFilename with this name
 * as well, so a competitor without a suggestion cannot rename them.
 */
const pendingDownloadNames = new Map();
const PENDING_DOWNLOAD_NAME_TTL = 60 * 1000;

function rememberDownloadName(url, filename) {
  const key = String(url || '');
  const name = String(filename || '').trim();
  if (!key || !name) return;
  const now = Date.now();
  for (const [urlKey, entry] of pendingDownloadNames) {
    if (now - Number((entry && entry.at) || 0) > PENDING_DOWNLOAD_NAME_TTL) pendingDownloadNames.delete(urlKey);
  }
  pendingDownloadNames.set(key, { filename: name, at: now });
}

// Anchor downloads do not hand their download id back to the caller, so bind
// the blob URL to the id as soon as the download appears.  This is also what
// lets the onChanged listener above revoke the URL when the save finishes.
if (chrome.downloads && chrome.downloads.onCreated && typeof chrome.downloads.onCreated.addListener === 'function') {
  chrome.downloads.onCreated.addListener(item => {
    if (!item || !Number.isInteger(item.id)) return;
    const url = String(item.url || '');
    if (!url) return;
    if (pendingDownloadNames.has(url)) rememberDownloadObjectUrl(item.id, url);
  });
}

if (chrome.downloads && chrome.downloads.onDeterminingFilename && typeof chrome.downloads.onDeterminingFilename.addListener === 'function') {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const url = String((item && (item.url || item.finalUrl)) || '');
    const pending = url ? pendingDownloadNames.get(url) : null;
    if (!pending) return;
    pendingDownloadNames.delete(url);
    if (item && Number.isInteger(item.id)) rememberDownloadObjectUrl(item.id, url);
    try {
      // conflictAction keeps the browser's "(1)" suffix for duplicate names.
      suggest({ filename: pending.filename, conflictAction: 'uniquify' });
    } catch (e) {
      try { suggest(); } catch (e2) { /* ignore */ }
    }
  });
}

async function saveDownloadUrl(objectUrl, filename) {
  const name = String(filename || '').trim() || 'media';
  try {
    rememberDownloadName(objectUrl, name);
    // Preferred path: <a download> click inside the offscreen document (the
    // origin that owns the blob URL).
    const viaAnchor = await offscreenRequest({ type: 'anchorDownload', url: objectUrl, filename: name }, 5000);
    if (viaAnchor && viaAnchor.ok) return { ok: true, id: null };
  } catch (e) { /* fall back to the downloads API */ }
  // Offscreen document unavailable (e.g. worker restarted long after the job):
  // use the downloads API; rememberDownloadName() already covers the name.
  return new Promise(resolve => {
    try {
      chrome.downloads.download({
        url: objectUrl,
        filename: name,
        saveAs: false,
        conflictAction: 'uniquify'
      }, id => {
        const error = chrome.runtime.lastError;
        if (id) {
          rememberDownloadObjectUrl(id, objectUrl);
          resolve({ ok: true, id });
        } else {
          resolve({ ok: false, detail: error && error.message ? String(error.message).slice(0, 160) : '' });
        }
      });
    } catch (e) {
      resolve({ ok: false, detail: String(e && e.message || e).slice(0, 160) });
    }
  });
}

/* ------------------------------------------------------------------------- */
/* Download history + native save hand-off                                    */
/* ------------------------------------------------------------------------- */

/**
 * Saving no longer uses a LinkDrag-branded popup.  The page asks for the
 * Windows folder picker (File System Access API) directly in its own click
 * handler, keeps the directory handle, and streams the finished blobs from
 * the offscreen document into the chosen folder chunk by chunk.  This worker
 * only coordinates the hand-off: it parks the pending save in session
 * storage, tells the page the files are ready, and records the final result
 * in the persistent download history.  When the picker is unavailable (or
 * the job was started programmatically) the old offscreen `<a download>` path
 * still saves into the browser's downloads folder so nothing regresses.
 */
const DOWNLOAD_HISTORY_KEY = 'ldp:downloadHistory';
const DOWNLOAD_HISTORY_LIMIT = 200;
const NATIVE_SAVE_PREFIX = 'ldp:native:';
const nativeSavePending = new Map();

function sanitizeHistoryJob(job) {
  if (!job || typeof job !== 'object') return null;
  try {
    const clone = JSON.parse(JSON.stringify(job));
    if (!clone || typeof clone !== 'object') return null;
    if (JSON.stringify(clone).length > 60000) return null;
    return clone;
  } catch (e) { return null; }
}

function historyFilesMeta(files) {
  return (Array.isArray(files) ? files : []).filter(file => file && file.name).slice(0, 32).map(file => ({
    name: String(file.name).slice(0, 240),
    size: Math.max(0, Number(file.size) || 0),
    kind: String(file.kind || 'file').slice(0, 24),
    sha256: String(file.sha256 || '').slice(0, 128)
  }));
}

async function loadDownloadHistory() {
  try {
    if (!chrome.storage || !chrome.storage.local) return [];
    const stored = await chrome.storage.local.get(DOWNLOAD_HISTORY_KEY);
    const list = stored && stored[DOWNLOAD_HISTORY_KEY];
    return Array.isArray(list) ? list.filter(entry => entry && typeof entry === 'object' && entry.id) : [];
  } catch (e) { return []; }
}

async function saveDownloadHistory(list) {
  try {
    if (!chrome.storage || !chrome.storage.local) return false;
    await chrome.storage.local.set({
      [DOWNLOAD_HISTORY_KEY]: (Array.isArray(list) ? list : []).slice(0, DOWNLOAD_HISTORY_LIMIT)
    });
    return true;
  } catch (e) { return false; }
}

async function appendDownloadHistory(record) {
  if (!record || typeof record !== 'object') return null;
  const folderInput = record.folder && typeof record.folder === 'object' ? record.folder : {};
  const entry = {
    id: String(record.id || ('dlh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7))),
    jobId: String(record.jobId || '').slice(0, 120),
    title: String(record.title || '下载视频').slice(0, 200),
    pageUrl: String(record.pageUrl || '').slice(0, 2000),
    qualityId: String(record.qualityId || '').slice(0, 60),
    qualityLabel: String(record.qualityLabel || '').slice(0, 80),
    note: String(record.note || '').slice(0, 120),
    createdAt: Number(record.createdAt) || Date.now(),
    finishedAt: Date.now(),
    files: historyFilesMeta(record.files),
    folder: {
      kind: String(folderInput.kind || '') === 'custom' ? 'custom' : 'downloads',
      name: String(folderInput.name || '').slice(0, 120)
        || (String(folderInput.kind || '') === 'custom' ? '所选文件夹' : '下载文件夹')
    },
    job: sanitizeHistoryJob(record.job)
  };
  if (!entry.files.length) return null;
  try {
    const list = await loadDownloadHistory();
    const next = list.filter(item => !(entry.jobId && item.jobId === entry.jobId));
    next.unshift(entry);
    await saveDownloadHistory(next);
  } catch (e) { /* history is best-effort */ }
  return entry;
}

function historyRecordFrom(jobId, job, info, note, files, folder, createdAt) {
  const meta = info || {};
  const list = Array.isArray(files) ? files : [];
  const first = list[0] || {};
  return {
    jobId: String(jobId || ''),
    title: String(meta.title || first.name || (job && job.base) || '下载视频').replace(/\.[a-z0-9]{1,6}$/i, '').slice(0, 200),
    pageUrl: String(meta.pageUrl || '').slice(0, 2000),
    qualityId: String(meta.qualityId || '').slice(0, 60),
    qualityLabel: String(meta.qualityLabel || '').slice(0, 80),
    note: String(note || ''),
    createdAt: Number(createdAt) || Date.now(),
    files: list,
    folder: folder || { kind: 'downloads', name: '下载文件夹' },
    job: job
  };
}

function beginNativePickerSave(jobId, tabId, files, note, info, job) {
  const pending = {
    jobId: String(jobId),
    tabId: Number.isInteger(tabId) ? tabId : -1,
    note: String(note || ''),
    createdAt: Date.now(),
    meta: info || { title: '', qualityId: '', qualityLabel: '', pageUrl: '', qualities: [] },
    job: sanitizeHistoryJob(job),
    files: (Array.isArray(files) ? files : []).filter(file => file && file.name).map((file, index) => ({
      index: index,
      name: String(file.name || 'media'),
      size: Math.max(0, Number(file.size) || 0),
      kind: String(file.kind || 'file').slice(0, 24),
      sha256: String(file.sha256 || '')
    }))
  };
  nativeSavePending.set(pending.jobId, pending);
  try {
    if (chrome.storage && chrome.storage.session) {
      chrome.storage.session.set({ [NATIVE_SAVE_PREFIX + pending.jobId]: pending }).catch(() => {});
    }
  } catch (e) { /* session storage is best-effort */ }
  downloadEvent(pending.tabId, {
    event: 'ready',
    jobId: pending.jobId,
    files: pending.files.map(file => ({
      index: file.index, name: file.name, size: file.size, kind: file.kind, sha256: file.sha256
    })),
    note: pending.note,
    title: String((pending.meta && pending.meta.title) || '')
  });
  return true;
}

async function handleSaveFinished(message, sender) {
  const jobId = String((message && message.jobId) || '');
  if (!jobId) return { ok: false, reason: 'no-job' };
  const key = NATIVE_SAVE_PREFIX + jobId;
  let pending = nativeSavePending.get(jobId) || null;
  try {
    if (chrome.storage && chrome.storage.session) {
      const got = await chrome.storage.session.get(key);
      if (got && got[key]) pending = got[key];
    }
  } catch (e) { /* fall back to memory */ }
  if (!pending || pending.settled) return { ok: false, reason: 'not-found' };
  pending.settled = true;
  nativeSavePending.delete(jobId);
  try { if (chrome.storage && chrome.storage.session) await chrome.storage.session.remove(key); } catch (e) { /* ignore */ }
  const tabId = Number.isInteger(pending.tabId) ? pending.tabId
    : (sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1);
  const note = String(pending.note || '');
  if (message.ok) {
    const incoming = new Map();
    for (const entry of (Array.isArray(message.files) ? message.files : [])) {
      incoming.set(Number(entry && entry.index) || 0, entry);
    }
    const saved = [];
    (Array.isArray(pending.files) ? pending.files : []).forEach((file, index) => {
      const entry = incoming.get(index) || incoming.get(Number(file.index) || index);
      const finalName = String((entry && entry.name) || file.name || 'media');
      saved.push({
        name: finalName,
        id: null,
        kind: String(file.kind || 'file'),
        size: Math.max(0, Number((entry && entry.size) || file.size) || 0),
        sha256: String(file.sha256 || '')
      });
    });
    const folderInput = message.folder && typeof message.folder === 'object' ? message.folder : {};
    const folder = {
      kind: String(folderInput.kind || '') === 'custom' ? 'custom' : 'downloads',
      name: String(folderInput.name || '').slice(0, 120)
        || (String(folderInput.kind || '') === 'custom' ? '所选文件夹' : '下载文件夹')
    };
    await appendDownloadHistory(historyRecordFrom(
      jobId, pending.job || null, pending.meta || {}, note,
      saved.map(file => ({ name: file.name, size: file.size, kind: file.kind, sha256: file.sha256 })),
      folder, pending.createdAt
    ));
    downloadEvent(tabId, { event: 'done', jobId, files: saved, note, percent: 100, label: '完成', folder });
  } else if (message.cancelled) {
    downloadEvent(tabId, { event: 'cancelled', jobId, reason: 'cancelled', message: '已取消保存' });
  } else {
    downloadEvent(tabId, {
      event: 'error', jobId, reason: String(message.reason || 'save-failed'),
      message: String(message.message || '保存失败').slice(0, 200)
    });
  }
  try {
    if (typeof offscreenRequest === 'function') offscreenRequest({ type: 'releaseDownloadResult', jobId }, 5000);
  } catch (e) { /* ignore */ }
  return { ok: true };
}

async function recordAutoSaveHistory(jobId, job, info, note, savedFiles, createdAt) {
  const okFiles = (Array.isArray(savedFiles) ? savedFiles : []).filter(file => file && file.name && !file.error);
  if (!okFiles.length) return null;
  return appendDownloadHistory(historyRecordFrom(
    jobId, job, info, note, okFiles, { kind: 'downloads', name: '下载文件夹' }, createdAt
  ));
}

/** Open the original page for a history re-download whose direct URLs expired. */
async function requestHistoryRedownload(message) {
  const url = String((message && message.url) || '');
  const record = message && message.record && typeof message.record === 'object' ? message.record : null;
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: 'invalid-url' };
  if (!record) return { ok: false, reason: 'no-record' };
  return new Promise(resolve => {
    try {
      chrome.tabs.create({ url: url, active: true }, tab => {
        const err = chrome.runtime.lastError;
        if (err || !tab || !Number.isInteger(tab.id)) { resolve({ ok: false, reason: 'open-failed' }); return; }
        try {
          if (chrome.storage && chrome.storage.session) {
            chrome.storage.session.set({ ['ldp:redl:' + tab.id]: { record: record, at: Date.now() } }).catch(() => {});
          }
        } catch (e) { /* ignore */ }
        resolve({ ok: true, tabId: tab.id });
      });
    } catch (e) { resolve({ ok: false, reason: 'exception' }); }
  });
}

const pendingHistoryDelivery = new Set();
function maybeDeliverPendingHistoryRedownload(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const key = 'ldp:redl:' + tabId;
  if (pendingHistoryDelivery.has(tabId)) return;
  pendingHistoryDelivery.add(tabId);
  (async () => {
    try {
      if (!chrome.storage || !chrome.storage.session) return;
      const got = await chrome.storage.session.get(key);
      const entry = got && got[key];
      if (!entry || !entry.record) return;
      if (Date.now() - Number(entry.at || 0) > 15 * 60 * 1000) {
        try { await chrome.storage.session.remove(key); } catch (e) { /* ignore */ }
        return;
      }
      // The content script may not be ready the instant the tab reports
      // "complete" (SPA boot, deferred script).  Retry a few times and only
      // drop the pending record once the page has actually acknowledged it.
      const delays = [700, 1600, 3200, 5500];
      for (const delay of delays) {
        await new Promise(resolve => setTimeout(resolve, delay));
        const delivered = await new Promise(resolve => {
          try {
            chrome.tabs.sendMessage(tabId, {
              namespace: NAMESPACE, type: 'ldp:historyAutoRedownload', record: entry.record
            }, { frameId: 0 }, response => {
              const error = chrome.runtime.lastError;
              resolve(!error && !!(response && response.ok));
            });
          } catch (e) { resolve(false); }
        });
        if (delivered) {
          try { await chrome.storage.session.remove(key); } catch (e) { /* ignore */ }
          return;
        }
      }
    } catch (e) { /* ignore */ }
    finally { pendingHistoryDelivery.delete(tabId); }
  })();
}

/**
 * Save the files an offscreen job produced and tell the page it finished.
 *
 * This runs both from the `downloadJob` response and from the standalone
 * `downloadFilesReady` message the offscreen document sends after it finishes.
 * The second path matters for multi-minute downloads: an MV3 worker can be
 * restarted while a job is running, in which case the promise that awaited the
 * offscreen RPC is gone, but the message still wakes a fresh worker and saves
 * the file.  A per-job marker in session storage keeps the two paths from
 * saving the same file twice.
 */
const finalizingDownloads = new Set();

/**
 * Keep only the small amount of page metadata the save dialog needs: the
 * video title, which quality produced this file (so the dialog can highlight
 * it and let the user switch) and the list of qualities that were offered.
 */
function normalizeDownloadMeta(meta) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const qualities = (Array.isArray(source.qualities) ? source.qualities : [])
    .filter(item => item && typeof item === 'object' && item.id)
    .slice(0, 40)
    .map(item => ({
      id: String(item.id).slice(0, 60),
      label: String(item.label || item.id).slice(0, 80),
      kind: String(item.kind || 'video').slice(0, 16),
      height: Math.max(0, Number(item.height) || 0),
      codec: String(item.codec || '').slice(0, 24),
      ext: String(item.ext || '').slice(0, 8)
    }));
  return {
    title: String(source.title || '').slice(0, 300),
    qualityId: String(source.qualityId || '').slice(0, 60),
    qualityLabel: String(source.qualityLabel || '').slice(0, 80),
    pageUrl: String(source.pageUrl || '').slice(0, 2000),
    qualities: qualities
  };
}

async function finalizeDownload(jobId, files, note, tabIdHint) {
  if (!jobId || finalizingDownloads.has(jobId)) return false;
  finalizingDownloads.add(jobId);
  try {
    // Snapshot the job's tab and metadata synchronously, before any await: both
    // the RPC response and the autonomous `downloadFilesReady` message call this
    // function, and the losing call must still see the tab id and meta even if
    // the winner's caller has already deleted the in-memory job / marker.
    let tabId = Number.isInteger(tabIdHint) ? tabIdHint : -1;
    let meta = null;
    let saveMode = 'downloads';
    let jobSnapshot = null;
    const activeJob = downloadJobs.get(jobId);
    if (activeJob) {
      if (tabId < 0) tabId = activeJob.tabId;
      if (activeJob.meta) meta = activeJob.meta;
      if (activeJob.saveMode === 'picker') saveMode = 'picker';
      if (activeJob.job) jobSnapshot = activeJob.job;
    }
    const marker = 'ldp:dldone:' + jobId;
    try {
      const stored = await chrome.storage.session.get(marker);
      if (stored && stored[marker]) return false;
      await chrome.storage.session.set({ [marker]: Date.now() });
    } catch (e) { /* session storage is best-effort */ }
    if (tabId < 0 || !meta || saveMode === 'downloads') {
      try {
        const key = 'ldp:dljob:' + jobId;
        const stored = await chrome.storage.session.get(key);
        const entry = stored && stored[key];
        if (entry) {
          if (tabId < 0 && Number.isInteger(entry.tabId)) tabId = entry.tabId;
          if (!meta && entry.meta) meta = entry.meta;
          if (entry.saveMode === 'picker') saveMode = 'picker';
          if (!jobSnapshot && entry.job) jobSnapshot = entry.job;
        }
      } catch (e) { /* ignore */ }
    }
    const info = typeof normalizeDownloadMeta === 'function' ? normalizeDownloadMeta(meta) : null;
    const saved = [];
    const list = Array.isArray(files) ? files : [];
    const saveable = list.filter(file => file && file.objectUrl);
    if (saveable.length && saveMode === 'picker' && tabId >= 0 && typeof beginNativePickerSave === 'function') {
      // The page holds the Windows folder handle chosen in its click handler and
      // streams the blobs from the offscreen document itself.  Wait for its
      // `ldp:saveFinished` message (which may arrive after a worker restart).
      beginNativePickerSave(jobId, tabId, list, note, info, jobSnapshot);
      try { await chrome.storage.session.remove('ldp:dljob:' + jobId); } catch (e) { /* ignore */ }
      return true;
    }
    const historyStartedAt = (activeJob && Number(activeJob.startedAt)) || Date.now();
    for (let index = 0; index < list.length; index++) {
      const file = list[index] || {};
      if (!file.objectUrl) continue;
      downloadEvent(tabId, {
        event: 'progress',
        jobId,
        percent: 96 + Math.round((index / Math.max(1, list.length)) * 4),
        label: list.length > 1 ? ('保存 ' + (index + 1) + '/' + list.length) : '保存中'
      });
      const write = await saveDownloadUrl(file.objectUrl, String(file.name || 'media'));
      // On success the blob URL is released by the downloads.onChanged listener
      // once the browser finishes reading it; if the download could not even be
      // started there is nothing to wait for, so free it immediately.
      if (!write.ok) releaseObjectUrl(file.objectUrl);
      if (write.ok) saved.push({ name: file.name, id: write.id, sha256: String(file.sha256 || ''), size: Math.max(0, Number(file.size) || 0), kind: String(file.kind || 'file') });
      else saved.push({ name: file.name, error: write.detail || 'saved-failed', sha256: String(file.sha256 || '') });
    }
    try {
      if (typeof recordAutoSaveHistory === 'function') {
        await recordAutoSaveHistory(jobId, jobSnapshot, info, note, saved, historyStartedAt);
      }
    } catch (e) { /* history is best-effort */ }
    downloadEvent(tabId, {
      event: 'done',
      jobId,
      files: saved.map(file => ({ name: file.name, id: file.id, error: file.error, sha256: file.sha256 })),
      note: String(note || ''),
      percent: 100,
      label: '完成'
    });
    try {
      await chrome.storage.session.remove('ldp:dljob:' + jobId);
    } catch (e) { /* ignore */ }
    // `ldp:dldone:<jobId>` stays behind on purpose: the RPC response and the
    // autonomous `downloadFilesReady` message can arrive seconds apart, and the
    // done marker is what stops the second one from saving a duplicate file.
    // Old markers are pruned when the worker starts.
    return true;
  } finally {
    // The session-storage done marker guards duplicates; this in-memory set
    // only needs to cover concurrent calls, so always release the slot.
    finalizingDownloads.delete(jobId);
  }
}

/** Drop done-markers from previous sessions so session storage stays small. */
async function pruneDownloadMarkers() {
  try {
    // Reading the whole session area (get(null)) on every worker wake pulled
    // every captured-media list and in-flight job snapshot into the worker
    // heap just to find expired markers.  Prune at most once per 12 hours per
    // browser session instead.
    const gateKey = 'ldp:markersPrunedAt';
    const gate = await chrome.storage.session.get(gateKey);
    const lastPruned = Number(gate && gate[gateKey]) || 0;
    if (lastPruned && Date.now() - lastPruned < 12 * 60 * 60 * 1000) return;
    await chrome.storage.session.set({ [gateKey]: Date.now() });
    const all = await chrome.storage.session.get(null);
    const stale = Object.keys(all || {}).filter(key => key.startsWith('ldp:dldone:')
      && Date.now() - Number(all[key] || 0) > 24 * 60 * 60 * 1000);
    // Object-URL hand-offs from long-gone downloads (worker was restarted and
    // the completion event was missed) are freed here.  Recent ones are left
    // alone: the download may still be in progress.
    const staleUrls = Object.keys(all || {}).filter(key => key.startsWith('ldp:dlurl:')
      && Date.now() - Number((all[key] && all[key].at) || 0) > 24 * 60 * 60 * 1000);
    for (const key of staleUrls) releaseObjectUrl(String((all[key] && all[key].url) || ''));
    // Abandoned native-save hand-offs (tab closed or worker died before the
    // page reported back) and stale history re-download tickets.
    const staleNative = Object.keys(all || {}).filter(key => (key.startsWith(NATIVE_SAVE_PREFIX) || key.startsWith('ldp:redl:'))
      && Date.now() - Number((all[key] && (all[key].createdAt || all[key].at)) || 0) > 24 * 60 * 60 * 1000);
    for (const key of staleNative) {
      if (key.startsWith(NATIVE_SAVE_PREFIX)) {
        try {
          offscreenRequest({ type: 'releaseDownloadResult', jobId: key.slice(NATIVE_SAVE_PREFIX.length) }, 5000);
        } catch (e) { /* ignore */ }
      }
    }
    if (stale.length || staleUrls.length || staleNative.length) {
      await chrome.storage.session.remove(stale.concat(staleUrls, staleNative));
    }
  } catch (e) { /* ignore */ }
}

async function startDownloadJob(jobId, tabId, job, pageUrl, meta) {
  const info = normalizeDownloadMeta(Object.assign({ pageUrl: String(pageUrl || '') }, meta || {}));
  let targetPage = String(pageUrl || info.pageUrl || '');
  if (!targetPage && tabId >= 0 && chrome.tabs && typeof chrome.tabs.get === 'function') {
    try {
      targetPage = await new Promise(resolve => {
        try { chrome.tabs.get(tabId).then(tab => resolve(tab && tab.url ? tab.url : ''), () => resolve('')); } catch (e) { resolve(''); }
      });
    } catch (e) { /* ignore */ }
  }
  const rawMeta = meta && typeof meta === 'object' ? meta : {};
  const saveMode = rawMeta.saveMode === 'picker' ? 'picker' : 'downloads';
  const jobSnapshot = saveMode === 'picker' ? sanitizeHistoryJob(job) : null;
  const state = { tabId, startedAt: Date.now(), cancelled: false, pageUrl: targetPage, meta: info, saveMode, job: jobSnapshot };
  downloadJobs.set(jobId, state);
  try {
    await chrome.storage.session.set({
      ['ldp:dljob:' + jobId]: {
        tabId, startedAt: state.startedAt, pageUrl: targetPage, meta: info,
        saveMode: state.saveMode, job: jobSnapshot
      }
    });
  } catch (e) { /* session storage is best-effort */ }
  // The engine runs in the offscreen document (extension origin).  Give its
  // playlist / key / segment requests the page's Referer so hotlink-protected
  // CDNs on arbitrary sites accept them.  Further CDN hosts discovered while
  // parsing the playlist extend the same rule through prepareMediaRequest.
  try {
    if (tabId >= 0) await ensureTabRefererRule(tabId, targetPage, collectJobUrls(job));
  } catch (e) { /* best-effort */ }
  downloadEvent(tabId, { event: 'start', jobId, label: '准备中' });
  let result = null;
  try {
    const ready = await ensureOffscreen();
    if (!ready) throw new Error('无法建立后台下载通道');
    for (let attempt = 0; attempt < 4; attempt++) {
      result = await offscreenRequest({ type: 'downloadJob', jobId, request: { job } }, 30 * 60 * 1000);
      if (!result || result.ok || (result.reason && result.reason !== 'timeout' && result.reason !== 'no-response')) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!result || !result.ok) {
      const cancelled = state.cancelled || (result && result.cancelled);
      downloadEvent(tabId, {
        event: cancelled ? 'cancelled' : 'error',
        jobId,
        reason: cancelled ? 'cancelled' : String((result && result.reason) || 'failed'),
        message: cancelled ? '下载已取消' : String((result && result.detail) || '下载失败')
      });
      return;
    }
    await finalizeDownload(jobId, result.files, result.note, tabId);
  } catch (error) {
    downloadEvent(tabId, {
      event: 'error',
      jobId,
      reason: 'exception',
      message: String((error && error.message) || error || '下载失败').slice(0, 200)
    });
  } finally {
    downloadJobs.delete(jobId);
    try { await chrome.storage.session.remove('ldp:dljob:' + jobId); } catch (e) { /* ignore */ }
  }
}

/**
 * Offscreen → worker channel.
 *
 * The offscreen document reports download progress here.  This listener must
 * be separate from the namespace-guarded content-script bridge below: the
 * offscreen document is an extension context without a sender tab and does not
 * prefix messages with the page namespace.  Keeping the old branch inside the
 * namespace listener meant progress messages were silently dropped.
 */
const contentInjectionTabs = new Map();
async function ensureContentInjected(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  if (contentInjectionTabs.has(tabId)) return true;
  // The manifest content script is usually already alive: ping first instead
  // of re-parsing the 1 MB bundle into the tab on every extension reload.
  const ping = await sendTabMessage(tabId, { namespace: NAMESPACE, type: 'ldp:ping' }, 0);
  if (ping.ok && ping.response && ping.response.ok) {
    contentInjectionTabs.set(tabId, Date.now());
    return true;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['markdown.js', 'ai-prompts.js', 'content.js', 'ai-summary-format.js'] });
    contentInjectionTabs.set(tabId, Date.now());
    return true;
  } catch (e) {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  // Only this extension's own scripts / pages may drive privileged helpers.
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (message.type === 'captureStop') {
    const captureId = String(message.captureId || '');
    if (captureId) fullPageCaptureCancelled.add(captureId);
    else if (fullPageCaptureActive) fullPageCaptureCancelled.add(fullPageCaptureActive.captureId);
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'ldp:ensure-content') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    ensureContentInjected(tabId).then(ok => sendResponse({ ok: !!ok }));
    return true;
  }
  if (message.type === 'ldp:replay-message') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    const payload = message.message;
    if (tabId < 0 || !payload || typeof payload !== 'object') { sendResponse({ ok: false }); return false; }
    ensureContentInjected(tabId).then(() => {
      setTimeout(() => {
        try {
          chrome.tabs.sendMessage(tabId, Object.assign({}, payload, { __ldpReplay: true }), { frameId: 0 }, () => {
            try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
          });
        } catch (e) { /* ignore */ }
      }, 420);
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener(tabId => { contentInjectionTabs.delete(tabId); });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'ldp-background') return false;
  if (sender && sender.id && sender.id !== chrome.runtime.id) return false;
  if (message.type === 'downloadHeartbeat') { sendResponse({ ok: true }); return false; }
  if (message.type === 'prepareMediaRequest') {
    // The offscreen engine discovered another host (segment CDN, key server):
    // extend the tab's Referer rule before its fetch goes out.
    const jobId = String(message.jobId || '');
    const reqUrl = String(message.url || '');
    (async () => {
      try {
        let job = downloadJobs.get(jobId);
        if (!job) {
          const key = 'ldp:dljob:' + jobId;
          const stored = await chrome.storage.session.get(key);
          const marker = stored && stored[key];
          if (marker && Number.isInteger(marker.tabId)) job = { tabId: marker.tabId, pageUrl: String(marker.pageUrl || '') };
        }
        if (job && job.tabId >= 0 && job.pageUrl && /^https?:\/\//i.test(reqUrl)) {
          await ensureTabRefererRule(job.tabId, job.pageUrl, [reqUrl]);
        }
      } catch (e) { /* best-effort */ }
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (message.type === 'downloadFilesReady') {
    finalizeDownload(String(message.jobId || ''), message.files, message.note, Number.isInteger(message.tabId) ? message.tabId : -1)
      .then(done => sendResponse({ ok: !!done }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'downloadFailed') {
    const jobId = String(message.jobId || '');
    const job = downloadJobs.get(jobId);
    downloadEvent(job ? job.tabId : -1, {
      event: message.cancelled ? 'cancelled' : 'error',
      jobId,
      reason: String(message.reason || 'failed'),
      message: String(message.message || '下载失败')
    });
    sendResponse({ ok: true });
    return false;
  }
  if (message.type !== 'downloadProgress') return false;
  const jobId = String(message.jobId || '');
  const job = jobId ? downloadJobs.get(jobId) : null;
  const tabId = job ? job.tabId : -1;
  downloadEvent(tabId, {
    event: 'progress',
    jobId,
    percent: Math.max(0, Math.min(100, Number(message.percent) || 0)),
    label: String(message.label || ''),
    received: Number(message.received) || 0,
    total: Number(message.total) || 0
  });
  sendResponse({ ok: true });
  return false;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.namespace !== NAMESPACE) return false;
  // Only this extension's own content scripts / pages may use the privileged
  // bridge.  This also keeps a compromised or spoofed sender from reaching
  // host-permission fetches and downloads.
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const type = String(message.type || '');

  if (type === 'ldp:saveFinished') {
    handleSaveFinished(message, sender).then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
    return true;
  }

  if (type === 'ldp:downloadChunk') {
    const jobId = String(message.jobId || '');
    const index = Math.max(0, Number(message.index) || 0);
    const offset = Math.max(0, Number(message.offset) || 0);
    const size = Math.min(8 * 1024 * 1024, Math.max(1, Number(message.size) || 4 * 1024 * 1024));
    if (!jobId) { sendResponse({ ok: false, reason: 'no-job' }); return false; }
    (async () => {
      const ready = await ensureOffscreen();
      if (!ready) { sendResponse({ ok: false, reason: 'offscreen-unavailable' }); return; }
      const response = await offscreenRequest({ type: 'downloadChunk', jobId, index, offset, size }, 120000);
      sendResponse(response || { ok: false, reason: 'no-response' });
    })().catch(error => sendResponse({ ok: false, reason: 'exception', detail: String((error && error.message) || error) }));
    return true;
  }

  if (type === 'ldp:historyList') {
    loadDownloadHistory().then(list => sendResponse({ ok: true, history: list }), () => sendResponse({ ok: false, history: [] }));
    return true;
  }

  if (type === 'ldp:historyRemove') {
    const id = String(message.id || '');
    loadDownloadHistory().then(async list => {
      const next = list.filter(entry => entry && entry.id !== id);
      await saveDownloadHistory(next);
      sendResponse({ ok: true, history: next });
    }, () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:historyClear') {
    saveDownloadHistory([]).then(ok => sendResponse({ ok: !!ok, history: [] }), () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:historyRedownload') {
    requestHistoryRedownload(message).then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
    return true;
  }

  if (type === 'ldp:listModels') {
    listModels(message).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:testAI') {
    testAIConnection(message).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:testMediaAI') {
    testMediaConnection(message).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:getUpdateStatus') {
    readUpdateConfig().then(config => sendResponse(publicUpdateStatus(config)), () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:patch-settings') {
    const patch = message.patch && typeof message.patch === 'object' && !Array.isArray(message.patch) ? message.patch : null;
    if (!patch || !Object.keys(patch).length) { sendResponse({ ok: false, reason: 'invalid-patch' }); return false; }
    patchSettings(patch).then(settings => sendResponse({ ok: true, settings }), () => sendResponse({ ok: false, reason: 'write-failed' }));
    return true;
  }

  if (type === 'ldp:getDownloadStatus') {
    // Lightweight counter for the toolbar popup badge: count jobs that are
    // still running (cancelled jobs are winding down and no longer "active").
    let active = 0;
    for (const job of downloadJobs.values()) {
      if (job && !job.cancelled) active += 1;
    }
    sendResponse({ ok: true, active });
    return false;
  }

  if (type === 'ldp:checkUpdate') {
    checkForUpdate(message.force === true, message.force === true).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:openUpdate') {
    openUpdateRelease().then(url => sendResponse({ ok: true, url }), () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:resolveDouyin') {
    resolveDouyinShare(message.url, { fast: !!message.fast }).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:resolveKuaishou') {
    resolveKuaishou(message.url).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:resolveTwitter') {
    resolveTwitter(message.url || message.statusId).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:resolveBilibili') {
    resolveBilibiliAudio(message.url).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:resolveBilibiliVideo') {
    resolveBilibiliVideo(message.url).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:transcribeRemote') {
    transcribeRemoteAudio(message).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:ai') {
    aiChat(message.request || {}).then(sendResponse, () => {
      sendResponse({ ok: false, reason: 'network' });
    });
    return true;
  }

  if (type === 'ldp:testOCR') {
    testOcrConfig(message.config).then(sendResponse, () => sendResponse({ ok: false, reason: 'network' }));
    return true;
  }

  if (type === 'ldp:ocr') {
    runOcr(message).then(sendResponse, error => sendResponse({
      ok: false, reason: 'exception', detail: String((error && error.message) || error)
    }));
    return true;
  }

  if (type === 'ldp:fetchImage') {
    fetchImageAsDataUrl(message.url).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:copyImage') {
    const dataUrl = String(message.dataUrl || '');
    if (!/^data:image\//i.test(dataUrl)) { sendResponse({ ok: false, reason: 'bad-data' }); return false; }
    ensureOffscreen().then(ready => {
      if (!ready) { sendResponse({ ok: false, reason: 'offscreen-unavailable' }); return; }
      try {
        chrome.runtime.sendMessage({ target: 'ldp-offscreen', type: 'copyImage', dataUrl }, response => {
          try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
          sendResponse(response || { ok: false, reason: 'no-response' });
        });
      } catch (e) {
        sendResponse({ ok: false, reason: 'exception', detail: String((e && e.message) || e) });
      }
    });
    return true;
  }

  if (type === 'ldp:saveImage') {
    const dataUrl = String(message.dataUrl || '');
    const filename = String(message.filename || 'screenshot.png').slice(0, 180);
    if (!/^data:image\//i.test(dataUrl)) { sendResponse({ ok: false, reason: 'bad-data' }); return false; }
    try {
      rememberDownloadName(dataUrl, filename);
      chrome.downloads.download({ url: dataUrl, filename, saveAs: false }, id => {
        const err = chrome.runtime.lastError;
        sendResponse(err || !id ? { ok: false, reason: 'download-failed', detail: String((err && err.message) || '') } : { ok: true, id });
      });
    } catch (e) {
      sendResponse({ ok: false, reason: 'download-failed', detail: String((e && e.message) || e) });
    }
    return true;
  }

/* ------------------------------------------------------------------------- */
/* Full-page long screenshot                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Captures the whole page from the worker: it scrolls the tab itself with
 * chrome.scripting and snapshots it with captureVisibleTab, so a long capture
 * needs ONE message instead of one round trip per frame (the per-frame path
 * could be starved by worker eviction or a busy page script).
 *
 * `plan` is a list of scroll offsets computed by the content script; the
 * captured offset is read back from the page so a clamped / sticky scroll can
 * never shift the stitched image.
 */
const fullPageCaptureCancelled = new Set();
let fullPageCaptureActive = null;

async function captureTabOnce(windowId) {
  return new Promise(resolve => {
    try {
      chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, dataUrl => {
        const err = chrome.runtime.lastError;
        resolve(err || !dataUrl ? '' : dataUrl);
      });
    } catch (e) { resolve(''); }
  });
}

/**
 * Scroll the tab and hide the extension's own overlay in the same call, so the
 * progress card can never be photographed into the long image.
 */
async function scrollTabTo(tabId, y, hideOverlay) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (targetY, hide) => {
        try { window.scrollTo({ left: 0, top: targetY, behavior: 'instant' }); }
        catch (e) { window.scrollTo(0, targetY); }
        if (hide) {
          const host = document.querySelector('[data-ldp-host]');
          // The host carries `all:initial!important`, so hiding needs an inline
          // !important declaration.
          if (host) host.style.setProperty('visibility', 'hidden', 'important');
        }
        return Math.round(window.scrollY || 0);
      },
      args: [y, !!hideOverlay]
    });
    const value = Array.isArray(results) && results[0] ? results[0].result : null;
    return typeof value === 'number' && Number.isFinite(value) ? value : y;
  } catch (e) { return y; }
}

async function showExtensionOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: () => {
        const host = document.querySelector('[data-ldp-host]');
        if (host) host.style.removeProperty('visibility');
      }
    });
  } catch (e) { /* ignore */ }
}

async function runFullPageCapture(tabId, windowId, plan, captureId) {
  const frames = [];
  let failure = '';
  let consecutive = 0;
  const points = Array.isArray(plan) ? plan.filter(value => Number.isFinite(Number(value))).slice(0, 60) : [];
  fullPageCaptureActive = { captureId, tabId };
  try {
    for (let index = 0; index < points.length; index += 1) {
      if (fullPageCaptureCancelled.has(captureId)) break;
      // Only the very first frame hides the progress card: later frames stay
      // outside the card's band so it can remain permanently visible.
      const hideOverlay = index === 0;
      const actualY = await scrollTabTo(tabId, Math.max(0, Math.round(Number(points[index]) || 0)), hideOverlay);
      await new Promise(resolve => setTimeout(resolve, 240));
      if (fullPageCaptureCancelled.has(captureId)) break;
      // captureVisibleTab is limited to two calls per second.
      const wait = Math.max(0, 560 - (Date.now() - lastCaptureAt));
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      lastCaptureAt = Date.now();
      let dataUrl = await captureTabOnce(windowId);
      for (let retry = 0; !dataUrl && retry < 2; retry += 1) {
        await new Promise(resolve => setTimeout(resolve, 420 + retry * 480));
        lastCaptureAt = Date.now();
        dataUrl = await captureTabOnce(windowId);
      }
      if (hideOverlay) await showExtensionOverlay(tabId);
      if (!dataUrl) {
        failure = 'captureVisibleTab 返回空（窗口可能不在前台）';
        consecutive += 1;
        if (consecutive >= 2) break;
        continue;
      }
      consecutive = 0;
      frames.push({ y: actualY, dataUrl });
      try {
        chrome.tabs.sendMessage(tabId, {
          namespace: NAMESPACE,
          type: 'ldp:captureProgress',
          captureId,
          index: index + 1,
          total: points.length
        }, { frameId: 0 }, () => { try { void chrome.runtime.lastError; } catch (e) { /* ignore */ } });
      } catch (e) { /* ignore */ }
    }
    return { ok: frames.length > 0, frames, lastFailure: failure, cancelled: fullPageCaptureCancelled.has(captureId) };
  } finally {
    await showExtensionOverlay(tabId);
    fullPageCaptureCancelled.delete(captureId);
    fullPageCaptureActive = null;
  }
}

  if (type === 'ldp:captureFullPage') {
    const tab = sender && sender.tab;
    if (!tab || !Number.isInteger(tab.id)) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    const captureId = String(message.captureId || 'cap-' + Date.now().toString(36));
    const tabWindowId = Number.isInteger(tab.windowId) ? tab.windowId : null;
    (async () => {
  
      try {
        const result = await runFullPageCapture(tab.id, tabWindowId, message.plan || [], captureId);
        sendResponse(Object.assign({ captureId }, result));
      } catch (e) {
        sendResponse({ ok: false, reason: 'exception', detail: String((e && e.message) || e) });
      }
    })();
    return true;
  }

  if (type === 'captureStop' || type === 'ldp:captureStop') {
    const captureId = String(message.captureId || '');
    if (captureId) fullPageCaptureCancelled.add(captureId);
    else if (fullPageCaptureActive) fullPageCaptureCancelled.add(fullPageCaptureActive.captureId);
    sendResponse({ ok: true });
    return false;
  }

  if (type === 'ldp:captureVisibleTab') {
    if (!chrome.tabs || typeof chrome.tabs.captureVisibleTab !== 'function') {
      sendResponse({ ok: false, reason: 'unsupported', detail: '当前浏览器没有 captureVisibleTab' });
      return false;
    }
    const tab = sender && sender.tab;
    const windowId = tab && Number.isInteger(tab.windowId) ? tab.windowId : null;
    const shoot = attempt => {
      // captureVisibleTab is limited to two calls per second per extension.
      const wait = Math.max(0, 560 - (Date.now() - lastCaptureAt));
      if (wait > 0) { setTimeout(() => shoot(attempt), wait); return; }
      lastCaptureAt = Date.now();
      try {
        chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, dataUrl => {
          const err = chrome.runtime.lastError;
          if (!err && dataUrl) { sendResponse({ ok: true, dataUrl }); return; }
          const detail = String((err && err.message) || '截图返回空数据');
          // A single transient failure (window not focused yet, compositor not
          // ready) should not abort the whole long screenshot.
          if (attempt < 2) { setTimeout(() => shoot(attempt + 1), 420 + attempt * 500); return; }
          sendResponse({ ok: false, reason: 'capture-failed', detail });
        });
      } catch (e) {
        const detail = String((e && e.message) || e);
        if (attempt < 2) { setTimeout(() => shoot(attempt + 1), 420); return; }
        sendResponse({ ok: false, reason: 'capture-failed', detail });
      }
    };
    shoot(0);
    return true;
  }

  if (type === 'ldp:inject-tools-panel') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    if (tabId < 0) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['tools-panel.js']
    }, () => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, reason: 'inject-failed', detail: err.message } : { ok: true });
    });
    return true;
  }

  if (type === 'ldp:inject-summary-library') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    if (tabId < 0) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['summary-library.js']
    }, () => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, reason: 'inject-failed', detail: err.message } : { ok: true });
    });
    return true;
  }

  if (type === 'ldp:inject-download-center') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    if (tabId < 0) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['download-center.js']
    }, () => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, reason: 'inject-failed', detail: err.message } : { ok: true });
    });
    return true;
  }

  if (type === 'ldp:installSiteHook') {
    // Some pages are not in the static content_scripts list (or the hook was
    // injected after navigation).  Inject it on demand into the sender frame's
    // tab so the download dialog always has a resolver available.
    const siteTabId = sender && sender.tab && Number.isInteger(sender.tab.id)
      ? sender.tab.id
      : (Number.isInteger(message.tabId) ? message.tabId : -1);
    if (siteTabId < 0) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    const siteFrameId = sender && Number.isInteger(sender.frameId) ? sender.frameId : 0;
    chrome.scripting.executeScript({
      target: { tabId: siteTabId, frameIds: [siteFrameId] },
      files: ['site_hook.js'],
      world: 'MAIN'
    }, () => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, reason: 'inject-failed', detail: err.message } : { ok: true });
    });
    return true;
  }

  if (type === 'ldp:installMediaHook') {
    const tab = sender.tab;
    if (!tab || !Number.isInteger(tab.id)) { sendResponse({ ok: false, reason: 'no-tab' }); return false; }
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      files: ['media_hook.js'],
      world: 'MAIN'
    }, () => {
      const err = chrome.runtime.lastError;
      sendResponse(err ? { ok: false, reason: 'inject-failed', detail: err.message } : { ok: true });
    });
    return true;
  }

  if (type === 'ldp:mediaClear') {
    mediaBytesCache.clear();
    sendResponse({ ok: true });
    return false;
  }

  if (type === 'downloadProgress' && message.target === 'ldp-background') {
    // Progress relayed from the offscreen document to the page that asked.
    const jobId = String(message.jobId || '');
    const job = jobId ? downloadJobs.get(jobId) : null;
    const tabId = job ? job.tabId : -1;
    downloadEvent(tabId, {
      event: 'progress',
      jobId,
      percent: Number(message.percent) || 0,
      label: String(message.label || ''),
      received: Number(message.received) || 0,
      total: Number(message.total) || 0
    });
    sendResponse({ ok: true });
    return false;
  }

  if (type === 'ldp:downloadJob') {
    const job = message.job && typeof message.job === 'object' ? message.job : null;
    if (!job) { sendResponse({ ok: false, reason: 'no-job' }); return false; }
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id)
      ? sender.tab.id
      : (Number.isInteger(message.tabId) ? message.tabId : -1);
    const jobId = 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
    const pageUrl = String(message.pageUrl || (sender && sender.tab && sender.tab.url) || '');
    const meta = Object.assign({ pageUrl: pageUrl }, message.meta && typeof message.meta === 'object' ? message.meta : {});
    // Answer immediately: a full video can take minutes, and the page keeps
    // receiving progress events while the worker continues in the background.
    sendResponse({ ok: true, jobId });
    startDownloadJob(jobId, tabId, job, pageUrl, meta);
    return false;
  }

  if (type === 'ldp:notionExport') {
    const token = String(message.token || '').trim();
    const databaseId = String(message.databaseId || '').trim();
    const record = message.record || {};
    if (!token || !databaseId) { sendResponse({ ok: false, reason: 'missing-config' }); return false; }
    (async () => {
      const headers = { Authorization: 'Bearer ' + token, 'Notion-Version': '2022-06-28', 'content-type': 'application/json' };
      const database = await fetch('https://api.notion.com/v1/databases/' + encodeURIComponent(databaseId), { headers }).then(r => r.json());
      const properties = database && database.properties ? database.properties : {};
      const titleKey = Object.keys(properties).find(key => properties[key] && properties[key].type === 'title') || 'Name';
      const paragraphs = String(record.answer || '').split(/\n{2,}/).map(text => text.trim()).filter(Boolean).slice(0, 90);
      const children = paragraphs.map(text => ({
        object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: text.slice(0, 1800) } }] }
      }));
      const body = {
        parent: { database_id: databaseId },
        properties: { [titleKey]: { title: [{ type: 'text', text: { content: String(record.title || '总结').slice(0, 120) } }] } },
        children
      };
      const response = await fetch('https://api.notion.com/v1/pages', { method: 'POST', headers, body: JSON.stringify(body) });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        sendResponse({ ok: false, reason: 'notion-' + response.status, detail: detail.slice(0, 300) });
        return;
      }
      sendResponse({ ok: true });
    })().catch(error => sendResponse({ ok: false, detail: String(error && error.message || error) }));
    return true;
  }

  if (type === 'ldp:readwiseExport') {
    const token = String(message.token || '').trim();
    const record = message.record || {};
    if (!token) { sendResponse({ ok: false, reason: 'missing-token' }); return false; }
    fetch('https://readwise.io/api/v2/save/', {
      method: 'POST',
      headers: { Authorization: 'Token ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ url: record.url || '', title: record.title || 'LinkDrag 总结', summary: String(record.answer || '').slice(0, 20000) })
    }).then(async response => {
      if (response.ok) { sendResponse({ ok: true }); return; }
      const detail = await response.text().catch(() => '');
      sendResponse({ ok: false, reason: 'readwise-' + response.status, detail: detail.slice(0, 300) });
    }).catch(error => sendResponse({ ok: false, detail: String(error && error.message || error) }));
    return true;
  }

  if (type === 'ldp:exportWebhook') {
    const url = String(message.url || '');
    if (!/^https?:\/\//i.test(url)) { sendResponse({ ok: false, reason: 'invalid-url' }); return false; }
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(message.payload || {})
    }).then(response => sendResponse({ ok: response.ok, status: response.status }))
      .catch(error => sendResponse({ ok: false, reason: String(error && error.message || error) }));
    return true;
  }

  if (type === 'ldp:downloadReveal') {
    const action = String(message.action || 'file');
    if (action === 'folder') {
      try { chrome.downloads.showDefaultFolder(); sendResponse({ ok: true }); }
      catch (e) { sendResponse({ ok: false, reason: 'show-failed' }); }
      return false;
    }
    const folderKind = String(message.folderKind || '').trim();
    const name = String(message.name || '').trim();
    const folderName = String(message.folderName || '').trim();
    const openDefaultFolder = () => {
      const knownDownloads = folderKind === 'downloads' || /^(downloads|下载|下载文件夹)$/i.test(folderName);
      if (!knownDownloads) return false;
      try { chrome.downloads.showDefaultFolder(); sendResponse({ ok: true, folder: true }); return true; }
      catch (e) { return false; }
    };
    if (!name) {
      if (!openDefaultFolder()) sendResponse({ ok: false, reason: 'not-found' });
      return false;
    }
    chrome.downloads.search({ limit: 100, orderBy: ['-startTime'] }, items => {
      const found = (items || []).find(item => {
        const filename = String(item.filename || '').replace(/\\/g, '/');
        const base = filename.split('/').pop();
        return base === name || filename.endsWith(name) || filename.endsWith(name.replace(/[\\/]/g, '/'));
      });
      if (!found) {
        if (!openDefaultFolder()) sendResponse({ ok: false, reason: 'not-found' });
        return;
      }
      try { chrome.downloads.show(found.id); sendResponse({ ok: true }); }
      catch (e) { sendResponse({ ok: false, reason: 'show-failed' }); }
    });
    return true;
  }

  if (type === 'ldp:downloadCancel') {
    const jobId = String(message.jobId || '');
    const job = downloadJobs.get(jobId);
    if (job) job.cancelled = true;
    offscreenRequest({ type: 'downloadCancel', jobId }, 8000).then(response => {
      sendResponse(response || { ok: false });
    }, () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:downloadPause' || type === 'ldp:downloadResume') {
    const jobId = String(message.jobId || '');
    if (!jobId) { sendResponse({ ok: false, reason: 'no-job' }); return false; }
    const command = type === 'ldp:downloadPause' ? 'downloadPause' : 'downloadResume';
    const job = downloadJobs.get(jobId);
    if (job) job.paused = command === 'downloadPause';
    offscreenRequest({ type: command, jobId }, 8000).then(response => sendResponse(response || { ok: false }), () => sendResponse({ ok: false }));
    return true;
  }

  if (type === 'ldp:downloadProbe') {
    const url = String(message.url || '');
    if (!/^https?:\/\//i.test(url)) { sendResponse({ ok: false, reason: 'invalid-url' }); return false; }
    (async () => {
      const ready = await ensureOffscreen();
      if (!ready) { sendResponse({ ok: false, reason: 'offscreen-unavailable' }); return; }
      const response = await offscreenRequest({ type: 'downloadProbe', url }, 30000);
      sendResponse(response || { ok: false, reason: 'no-response' });
    })();
    return true;
  }

  if (type === 'ldp:hlsVariants') {
    const url = String(message.url || '');
    if (!/^https?:\/\//i.test(url)) { sendResponse({ ok: false, reason: 'invalid-url' }); return false; }
    (async () => {
      const ready = await ensureOffscreen();
      if (!ready) { sendResponse({ ok: false, reason: 'offscreen-unavailable' }); return; }
      const response = await offscreenRequest({ type: 'hlsVariants', url, referer: String(message.referer || '') }, 30000);
      sendResponse(response || { ok: false, reason: 'no-response' });
    })();
    return true;
  }

  if (type === 'ldp:enableSniffing') {
    // Attach the content-type header sniffing listener for this tab only.
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    sendResponse({ ok: enableHeaderSniffing(tabId) });
    return false;
  }

  if (type === 'ldp:getCapturedMedia') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id)
      ? sender.tab.id
      : (Number.isInteger(message.tabId) ? message.tabId : -1);
    if (tabId < 0) { sendResponse({ ok: true, urls: [] }); return false; }
    loadCapturedMedia(tabId).then(urls => sendResponse({ ok: true, urls: urls || [] }),
      () => sendResponse({ ok: true, urls: [] }));
    return true;
  }

  if (type === 'ldp:downloadMedia') {
    const url = String(message.url || '');
    if (!/^https?:\/\//i.test(url)) { sendResponse({ ok: false, reason: 'invalid-url' }); return false; }
    const filename = String(message.filename || 'media-download').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    const pageTarget = String(message.pageUrl || (sender && sender.tab && sender.tab.url) || message.referer || '');
    (async () => {
      // Downloads initiated by the API are "other" requests.  Static DNR rules
      // cover the known platform CDNs, and the dynamic per-tab rule adds the
      // current page's Referer for arbitrary sites the same way.
      if (tabId >= 0) { try { await ensureTabRefererRule(tabId, pageTarget, [url]); } catch (e) { /* ignore */ } }
      const error = await new Promise(resolve => {
        try {
          rememberDownloadName(url, filename);
          chrome.downloads.download({
            url,
            filename,
            saveAs: false
          }, id => {
            const err = chrome.runtime.lastError;
            if (id) { sendResponse({ ok: true, id }); resolve(null); return; }
            resolve(err || new Error('download-failed'));
          });
        } catch (e) { resolve(e || new Error('download-failed')); }
      });
      if (error) {
        sendResponse({ ok: false, reason: 'download-failed', detail: error && error.message ? String(error.message).slice(0, 160) : '' });
      }
    })();
    return true;
  }

  if (type === 'ldp:mediaBytes') {
    const source = String(message.url || '');
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : -1;
    const pageTarget = String(message.pageUrl || (sender && sender.tab && sender.tab.url) || message.referer || '');
    (async () => {
      if (tabId >= 0) { try { await ensureTabRefererRule(tabId, pageTarget, [source]); } catch (e) { /* ignore */ } }
      return /\.m3u8(?:$|\?)/i.test(source)
        ? fetchHlsDataUrl(source)
        : fetchMediaBytes(source, message.timeoutMs, message.referer);
    })().then(sendResponse, () => sendResponse({ ok: false, reason: 'network', detail: '媒体读取失败' }));
    return true;
  }

  if (type === 'ldp:media') {
    mediaSummary(message).then(sendResponse, () => {
      sendResponse({ ok: false, reason: 'network', detail: '媒体请求失败' });
    });
    return true;
  }

  if (type === 'ldp:fetch') {
    const pageUrl = sender && sender.tab && sender.tab.url ? String(sender.tab.url) : '';
    fetchPage(message.url, message.timeoutMs, { withCredentials: isTrustedMediaCredentialHost(pageUrl, message.url) }).then(sendResponse, () => {
      sendResponse({ ok: false, reason: 'network', status: 0 });
    });
    return true;
  }

  if (type === 'ldp:openTab') {
    const target = normalizeUrl(message.url);
    if (!target) { sendResponse({ ok: false, reason: 'invalid-url' }); return false; }
    try {
      chrome.tabs.create({ url: target, active: message.active !== false }, tab => {
        const err = chrome.runtime.lastError;
        if (err || !tab || !Number.isInteger(tab.id)) {
          sendResponse({ ok: false, reason: 'open-failed', detail: err ? err.message : '' });
          return;
        }
        sendResponse({ ok: true, tabId: tab.id });
      });
    } catch (e) { sendResponse({ ok: false, reason: 'open-failed', detail: String(e && e.message || e) }); }
    return true;
  }

  if (type === 'ldp:ensureContent') {
    const tabId = Number.isInteger(message.tabId) ? message.tabId : (sender.tab && sender.tab.id);
    ensureContent(tabId).then(ok => sendResponse({ ok, tabId }));
    return true;
  }

  if (type === 'ldp:getActiveTab') {
    queryActiveTab().then(tab => {
      sendResponse({
        ok: !!tab,
        tab: tab ? { id: tab.id, url: tab.url || '', title: tab.title || '', active: !!tab.active } : null
      });
    });
    return true;
  }

  if (type === 'ldp:openOptions') {
    try { chrome.runtime.openOptionsPage(); sendResponse({ ok: true }); }
    catch (e) { sendResponse({ ok: false }); }
    return false;
  }

  if (type === 'ldp:badge') {
    if (sender.tab && Number.isInteger(sender.tab.id)) {
      updateBadge(sender.tab.id, message.count).then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (type === 'ldp:flashBadge') {
    const tabId = Number.isInteger(message.tabId) ? message.tabId : (sender.tab && sender.tab.id);
    flashBadge(tabId, message.text).then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});

/* ------------------------------------------------------------------------- */
/* Streaming AI port                                                          */
/* ------------------------------------------------------------------------- */

chrome.runtime.onConnect.addListener(port => {
  if (!port || port.name !== 'ldp-ai-stream') return;
  let started = false;
  port.onMessage.addListener(message => {
    if (!message || message.type !== 'start' || started) return;
    started = true;
    streamAI(message.request || {}, port);
  });
  port.onDisconnect.addListener(() => {
    const controller = aiStreamControllers.get(port);
    if (controller) {
      try { controller.abort(); } catch (e) { /* ignore */ }
      aiStreamControllers.delete(port);
    }
  });
});

/* ------------------------------------------------------------------------- */
/* Context menu clicks                                                        */
/* ------------------------------------------------------------------------- */

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !Number.isInteger(tab.id)) return;
  const frameId = Number.isInteger(info.frameId) ? info.frameId : 0;
  if (info.menuItemId === 'ldp-preview-link') {
    if (isHttpUrl(info.linkUrl)) openPreviewInTab(tab.id, frameId, info.linkUrl, info.linkText || '');
    return;
  }
  if (info.menuItemId === 'ldp-preview-image') {
    if (isHttpUrl(info.srcUrl)) openImageInTab(tab.id, frameId, info.srcUrl, info.alt || info.title || '');
    return;
  }
  if (info.menuItemId === 'ldp-preview-selection') {
    const url = urlFromSelection(info.selectionText);
    if (url) openPreviewInTab(tab.id, frameId, url, '');
    else flashBadge(tab.id, '?');
    return;
  }
  if (info.menuItemId === 'ldp-open-settings') {
    openSettingsInTab(tab.id);
  }
});

/* ------------------------------------------------------------------------- */
/* Commands                                                                   */
/* ------------------------------------------------------------------------- */

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'toggle-site') return;
  const tab = await queryActiveTab();
  if (!tab || !Number.isInteger(tab.id)) return;
  if (!/^https?:|^file:/.test(String(tab.url || ''))) { flashBadge(tab.id, '!'); return; }
  const ready = await ensureContent(tab.id);
  if (!ready) { flashBadge(tab.id, '!'); return; }
  const res = await sendTabMessage(tab.id, { namespace: NAMESPACE, type: 'ldp:toggle-site' }, 0);
  if (!res.ok) flashBadge(tab.id, '!');
  else if (res.response && res.response.sitePaused) flashBadge(tab.id, 'P');
});

/* ------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* ------------------------------------------------------------------------- */

chrome.runtime.onInstalled.addListener(() => {
  applyActionIcon();
  scheduleMenuRebuild();
  scheduleUpdateCheck('installed');
});

chrome.runtime.onStartup.addListener(() => {
  applyActionIcon();
  scheduleMenuRebuild();
  // The user asked for one check each time the browser starts.  GitHub API
  // throttling is avoided by the persisted lastCheck guard for worker restarts.
  scheduleUpdateCheck('startup');
});

if (chrome.notifications && chrome.notifications.onClicked) {
  const handleUpdateNotification = id => {
    if (!String(id || '').startsWith('linkdrag-update-')) return;
    try { chrome.notifications.clear(id); } catch (e) { /* ignore */ }
    openUpdateRelease();
  };
  chrome.notifications.onClicked.addListener(handleUpdateNotification);
  if (chrome.notifications.onButtonClicked) {
    chrome.notifications.onButtonClicked.addListener((id, buttonIndex) => {
      if (buttonIndex === 0) handleUpdateNotification(id);
    });
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!changes[SETTINGS_KEY]) return;
  const oldValue = changes[SETTINGS_KEY].oldValue || {};
  const next = changes[SETTINGS_KEY].newValue || {};
  if (oldValue.contextMenu !== next.contextMenu || oldValue.language !== next.language) scheduleMenuRebuild(true);
  // If badge display was just disabled, clear every visible badge.
  if (oldValue.badgeCount !== next.badgeCount && next.badgeCount === false) {
    chrome.tabs.query({}, tabs => {
      for (const tab of tabs) {
        if (Number.isInteger(tab.id)) {
          try { chrome.action.setBadgeText({ tabId: tab.id, text: '' }); } catch (e) { /* ignore */ }
        }
      }
    });
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    try { chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { /* ignore */ }
    // A real navigation starts a fresh document: drop the previous page's
    // sniffed URLs and its dynamic Referer rule so stale media never leaks
    // into the new page's download dialog.
    clearCapturedMedia(tabId);
    const sniffed = disableHeaderSniffing(tabId);
    if (sniffed) notifySniffingReleased(tabId);
    try { removeTabRefererRule(tabId); } catch (e) { /* ignore */ }
  } else if (changeInfo.url) {
    clearCapturedMedia(tabId);
    const sniffed = disableHeaderSniffing(tabId);
    if (sniffed) notifySniffingReleased(tabId);
    try { removeTabRefererRule(tabId); } catch (e) { /* ignore */ }
  }
  if (changeInfo.status === 'complete') {
    // A history "re-download" whose direct URLs expired opens the original
    // page in a new tab; nudge its content script once it has finished loading.
    try { maybeDeliverPendingHistoryRedownload(tabId); } catch (e) { /* ignore */ }
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  contentInjectionTabs.delete(tabId);
  try { chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { /* ignore */ }
  clearCapturedMedia(tabId);
  disableHeaderSniffing(tabId);
  try { removeTabRefererRule(tabId); } catch (e) { /* ignore */ }
});

// Create menus on worker startup as well.  onInstalled/onStartup do not fire
// when the service worker is woken by a message after the browser restarted.
applyActionIcon();
pruneDownloadMarkers();
scheduleMenuRebuild();
// Worker wake-up fallback: no network call if the six-hour guard is fresh.
scheduleUpdateCheck('worker');

