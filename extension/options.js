'use strict';

const NAMESPACE = 'LPS_EXT';
const SETTINGS_KEY = 'FOX_QQQORANGE_PREVIEW_140_SETTINGS';
const AI_CONFIG_KEY = 'FOX_QQQORANGE_PREVIEW_140_AI';
const UPDATE_CONFIG_KEY = 'LINKDRAG_UPDATE_CONFIG';
const AI_PROVIDERS = [
  { id: 'deepseek', label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat' },
  { id: 'siliconflow', label: '硅基流动', endpoint: 'https://api.siliconflow.cn/v1/chat/completions', model: 'deepseek-ai/DeepSeek-V3' },
  { id: 'qwen', label: '通义千问', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-plus' },
  { id: 'kimi', label: 'Kimi', endpoint: 'https://api.moonshot.cn/v1/chat/completions', model: 'moonshot-v1-8k' },
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  { id: 'ollama', label: 'Ollama', endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'llama3.2' },
  { id: 'custom', label: '自定义接口', endpoint: '', model: '' }
];
const AI_DEFAULTS = { provider: 'deepseek', endpoint: AI_PROVIDERS[0].endpoint, model: AI_PROVIDERS[0].model, apiKey: '', apiKeys: {}, models: {}, providerConfigs: {}, selectedModels: {}, mediaApiKey: '', mediaModel: 'FunAudioLLM/SenseVoiceSmall', mediaEndpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions', summaryPrompt: '请总结下面网页正文的核心观点、关键事实和结论，控制在简洁的要点中。' };
const $ = id => document.getElementById(id);
const I18N = window.LinkDragI18N;
const tr = (zh, en) => (I18N && I18N.isEnglish ? I18N.isEnglish() ? en : zh : zh);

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

function storageSet(value) {
  return new Promise(resolve => {
    try {
      chrome.storage.local.set(value, () => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        resolve();
      });
    } catch (e) { resolve(); }
  });
}

function sendBackground(message) {
  return new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(Object.assign({ namespace: NAMESPACE }, message), response => {
        const err = chrome.runtime.lastError;
        resolve(err ? null : response);
      });
    } catch (e) { resolve(null); }
  });
}

function sendTab(tabId, message) {
  return new Promise(resolve => {
    try {
      chrome.tabs.sendMessage(tabId, Object.assign({ namespace: NAMESPACE }, message), { frameId: 0 }, response => {
        const err = chrome.runtime.lastError;
        resolve(err ? null : response);
      });
    } catch (e) { resolve(null); }
  });
}

function setState(id, text, tone) {
  const node = $(id);
  node.textContent = text || '';
  node.className = 'save-state' + (tone ? ' ' + tone : '');
}

async function parseAtomRelease() {
  const response = await fetch('https://github.com/QQQOrange/LinkDrag/releases.atom', {
    cache: 'no-store',
    headers: { 'Accept': 'application/atom+xml,application/xml,text/xml' }
  });
  if (!response.ok) throw new Error('GitHub Atom HTTP ' + response.status);
  const xml = await response.text();
  const entry = xml.match(/<entry>[\s\S]*?<\/entry>/i);
  if (!entry) throw new Error('GitHub Atom 没有发布记录');
  const body = entry[0];
  const link = body.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i);
  const title = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const updated = body.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
  const url = link ? link[1].replace(/&amp;/g, '&') : '';
  const tag = (url.match(/\/tag\/([^/?#]+)/) || [])[1] || '';
  if (!tag) throw new Error('GitHub Atom 没有版本号');
  return {
    tag: decodeURIComponent(tag),
    name: title ? title[1].replace(/<[^>]+>/g, '').trim() : '',
    url: url || 'https://github.com/QQQOrange/LinkDrag/releases',
    publishedAt: updated ? updated[1].trim() : ''
  };
}

function isNewerVersion(latest, current) {
  const parts = value => String(value).replace(/^v/i, '').split('.').map(x => Number((String(x).match(/^\d+/) || [0])[0]) || 0);
  const a = parts(latest), b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

async function directUpdateCheck() {
  const token = $('updateToken').dataset.clear === '1' ? '' : $('updateToken').value.trim();
  const headers = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  let response = await fetch('https://api.github.com/repos/QQQOrange/LinkDrag/releases/latest', {
    cache: 'no-store',
    headers
  });
  if (!response.ok && token) {
    const publicHeaders = Object.assign({}, headers);
    delete publicHeaders.Authorization;
    response = await fetch('https://api.github.com/repos/QQQOrange/LinkDrag/releases/latest', {
      cache: 'no-store',
      headers: publicHeaders
    });
  }
  let release = null;
  if (response.ok) {
    const data = await response.json();
    release = {
      tag: String(data.tag_name || ''),
      name: String(data.name || data.tag_name || ''),
      url: String(data.html_url || ''),
      publishedAt: String(data.published_at || '')
    };
  } else {
    release = await parseAtomRelease();
  }
  const latest = String(release.tag || '').replace(/^v/i, '').trim();
  if (!latest) throw new Error('GitHub 没有返回版本号');
    const newer = isNewerVersion(latest, chrome.runtime.getManifest().version);
  return {
    latestVersion: latest,
    latestName: release.name || release.tag,
    releaseUrl: release.url || 'https://github.com/QQQOrange/LinkDrag/releases',
    publishedAt: release.publishedAt,
    updateAvailable: newer
  };
}

function renderUpdateStatus(config, fallback) {
  const node = $('updateStatus');
  const open = $('openUpdate');
  if (!node) return;
  const c = config || {};
  const current = chrome.runtime.getManifest().version;
  const latest = String(c.latestVersion || '');
  const hasNewer = !!latest && isNewerVersion(latest, current);
  if (hasNewer) {
    node.className = 'update-status good';
    node.textContent = tr(`发现新版本 v${latest}（当前 v${current}）`, `New version v${latest} (current v${current})`);
    if (open) {
      open.hidden = false;
      open.dataset.url = c.releaseUrl || 'https://github.com/QQQOrange/LinkDrag/releases';
    }
  } else if (c.lastError) {
    node.className = 'update-status warn';
    node.textContent = c.lastError;
    if (open) open.hidden = true;
  } else if (latest) {
    node.className = 'update-status';
    node.textContent = tr(`已是最新版本 v${current}`, `Up to date: v${current}`);
    if (open) open.hidden = true;
  } else {
    node.className = 'update-status';
    node.textContent = fallback || '尚未检查';
    if (open) open.hidden = true;
  }
}

async function saveUpdateConfig() {
  const current = await storageGet(UPDATE_CONFIG_KEY);
  const prev = current[UPDATE_CONFIG_KEY] && typeof current[UPDATE_CONFIG_KEY] === 'object' ? current[UPDATE_CONFIG_KEY] : {};
  const tokenInput = $('updateToken');
  const token = tokenInput.dataset.clear === '1' ? '' : tokenInput.value.trim();
  await storageSet({
    [UPDATE_CONFIG_KEY]: Object.assign({}, prev, {
      enabled: $('updateEnabled').checked,
      token
    })
  });
  tokenInput.dataset.clear = '';
  setState('updateState', tr('更新设置已保存。', 'Update settings saved.'), 'good');
}

async function checkUpdateNow() {
  await saveUpdateConfig();
  const state = $('updateState');
  state.className = 'save-state';
  state.textContent = tr('正在检查 GitHub 最新版本…', 'Checking GitHub for the latest release…');
  let result = await sendBackground({ type: 'ldp:checkUpdate', force: true });
  if (!result) {
    // A service worker can be asleep or restarting right after installation.
    // Retry once before reporting a misleading network/token failure.
    await new Promise(resolve => setTimeout(resolve, 450));
    result = await sendBackground({ type: 'ldp:checkUpdate', force: true });
  }
  if (!result || !result.ok) {
    // The options page is a normal extension document with host permissions;
    // checking directly here also survives a broken/sleeping service worker.
    try {
      const direct = await directUpdateCheck();
      const all = await storageGet(UPDATE_CONFIG_KEY);
      const current = all[UPDATE_CONFIG_KEY] && typeof all[UPDATE_CONFIG_KEY] === 'object' ? all[UPDATE_CONFIG_KEY] : {};
      const saved = Object.assign({}, current, direct, {
        enabled: $('updateEnabled').checked,
        token: $('updateToken').dataset.clear === '1' ? '' : $('updateToken').value.trim(),
        lastCheck: Date.now(),
        lastError: ''
      });
      await storageSet({ [UPDATE_CONFIG_KEY]: saved });
      $('updateToken').dataset.clear = '';
      renderUpdateStatus(saved);
      const savedNewer = isNewerVersion(saved.latestVersion, chrome.runtime.getManifest().version);
      setState('updateState', savedNewer
        ? tr('发现新版本；点击「打开 GitHub 发布页」自行下载。', 'A new version is available. Open the GitHub release page to download it.')
        : tr('当前已是最新版本。', 'You are up to date.'), 'good');
      return;
    } catch (e) {
      renderUpdateStatus({ lastError: (e && e.message) || tr('检查失败，请检查网络或令牌。', 'Check failed. Verify your network or token.') });
      setState('updateState', '', 'bad');
      return;
    }
  }
  const all = await storageGet(UPDATE_CONFIG_KEY);
  const config = all[UPDATE_CONFIG_KEY] || result;
  renderUpdateStatus(config);
  if (config.lastError) {
    setState('updateState', config.lastError, 'bad');
    return;
  }
  const configNewer = isNewerVersion(config.latestVersion, chrome.runtime.getManifest().version);
  setState('updateState', configNewer
    ? tr('发现新版本；点击「打开 GitHub 发布页」自行下载。', 'A new version is available. Open the GitHub release page to download it.')
    : tr('当前已是最新版本。', 'You are up to date.'), 'good');
}

function isSupported(url) {
  return /^https?:/i.test(String(url || '')) || /^file:/i.test(String(url || ''));
}

async function findTargetTab() {
  const tabs = await new Promise(resolve => {
    try { chrome.tabs.query({ currentWindow: true }, value => resolve(Array.isArray(value) ? value : [])); }
    catch (e) { resolve([]); }
  });
  const usable = tabs.filter(tab => Number.isInteger(tab.id) && isSupported(tab.url));
  usable.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return usable[0] || null;
}

async function ensureContent(tabId) {
  const res = await sendBackground({ type: 'ldp:ensureContent', tabId });
  return !!(res && res.ok);
}

async function openPageSettings() {
  const tab = await findTargetTab();
  if (!tab) {
    setState('diagState', '没有可用的 http/https 页面，请先打开一个普通网页。', 'bad');
    return;
  }
  if (!(await ensureContent(tab.id))) {
    setState('diagState', '无法向该标签页注入内容脚本，请刷新页面后重试。', 'bad');
    return;
  }
  const res = await sendTab(tab.id, { type: 'ldp:open-settings' });
  if (res && res.ok) {
    setState('diagState', '已向当前网页发出打开设置请求。', 'good');
  } else {
    setState('diagState', '打开失败：' + ((res && res.reason) || '页面未响应'), 'bad');
  }
}

async function checkActiveTab() {
  const tab = await findTargetTab();
  if (!tab) {
    setState('diagState', '没有可检查的普通网页。', 'bad');
    return;
  }
  const ensured = await ensureContent(tab.id);
  if (!ensured) {
    setState('diagState', '当前页 ' + (tab.url || '') + ' 无法注入内容脚本。', 'bad');
    return;
  }
  const res = await sendTab(tab.id, { type: 'ldp:get-status' });
  if (res && res.ok) {
    const host = res.host || '未知站点';
    setState('diagState', `已连接：${host} · 运行中 ${res.enabled && !res.sitePaused ? '是' : '否'} · 已开 ${res.count || 0} 个预览`, 'good');
  } else {
    setState('diagState', '内容脚本已注入但未响应，建议刷新页面。', 'bad');
  }
}

async function load() {
  if (I18N) await I18N.init();
  const version = chrome.runtime.getManifest().version;
  $('version').textContent = 'v' + version;
  $('footerVersion').textContent = 'v' + version;
  $('factVersion').textContent = 'v' + version;
  $('welcome').hidden = new URLSearchParams(location.search).get('welcome') !== '1';

  const all = await storageGet(SETTINGS_KEY);
  const s = all[SETTINGS_KEY] && typeof all[SETTINGS_KEY] === 'object' ? all[SETTINGS_KEY] : {};
  // Extension-wide switches live in the shared schema below ("扩展集成"); the
  // header only keeps the language quick switch.
  $('language').value = s.language === 'en' ? 'en' : 'zh-CN';

  loadAllSettings().catch(() => {});

  const updateAll = await storageGet(UPDATE_CONFIG_KEY);
  const updateConfig = updateAll[UPDATE_CONFIG_KEY] && typeof updateAll[UPDATE_CONFIG_KEY] === 'object'
    ? updateAll[UPDATE_CONFIG_KEY] : {};
  $('updateEnabled').checked = updateConfig.enabled !== false;
  $('updateToken').value = String(updateConfig.token || '');
  $('updateToken').dataset.clear = '';
  renderUpdateStatus(updateConfig);

  const aiAll = await storageGet(AI_CONFIG_KEY);
  const ai = aiAll[AI_CONFIG_KEY] && typeof aiAll[AI_CONFIG_KEY] === 'object' ? aiAll[AI_CONFIG_KEY] : {};
  const providerSelect = $('aiProvider');
  providerSelect.innerHTML = '';
  for (const p of AI_PROVIDERS) {
    const option = document.createElement('option');
    option.value = p.id;
    option.textContent = p.label;
    providerSelect.appendChild(option);
  }
  const activeProvider = AI_PROVIDERS.find(p => p.id === ai.provider) || AI_PROVIDERS[0];
  const savedFor = id => (ai.providerConfigs && ai.providerConfigs[id]) || {};
  const modelFor = (id, fallback) => (ai.selectedModels && ai.selectedModels[id])
    || savedFor(id).model
    || (id === ai.provider ? ai.model : '')
    || fallback;
  providerSelect.value = activeProvider.id;
  $('aiEndpoint').value = String(savedFor(activeProvider.id).endpoint
    || (ai.provider === activeProvider.id ? ai.endpoint : '')
    || activeProvider.endpoint);
  $('aiModel').value = String(modelFor(activeProvider.id, activeProvider.model));
  $('aiKey').value = String((ai.apiKeys && ai.apiKeys[activeProvider.id]) || ai.apiKey || '');
  $('aiKey').dataset.clear = '';
  $('mediaApiKey').dataset.clear = '';
  $('mediaApiKey').value = String(ai.mediaApiKey || (ai.apiKeys && ai.apiKeys.siliconflow) || '');
  $('mediaModel').value = String(ai.mediaModel || AI_DEFAULTS.mediaModel || 'FunAudioLLM/SenseVoiceSmall');
  $('mediaEndpoint').value = String(ai.mediaEndpoint || AI_DEFAULTS.mediaEndpoint);
  $('mediaAudioPrompt').value = String(ai.mediaAudioPrompt || '');
  $('mediaVideoPrompt').value = String(ai.mediaVideoPrompt || '');
  $('aiModelState').textContent = '可手动输入，或填写 Key 后从云端拉取';
  $('aiModelSearch').hidden = true;
  $('aiModelPick').hidden = true;
  $('aiModelList').hidden = true;
  providerSelect.addEventListener('change', () => {
    const p = AI_PROVIDERS.find(x => x.id === providerSelect.value) || AI_PROVIDERS[0];
    // Switching away and back must not discard per-provider endpoint/model
    // values the user already saved.
    $('aiEndpoint').value = String(savedFor(p.id).endpoint
      || (ai.provider === p.id ? ai.endpoint : '')
      || p.endpoint);
    $('aiModel').value = String(modelFor(p.id, p.model));
    $('aiKey').value = String((ai.apiKeys && ai.apiKeys[p.id]) || (ai.provider === p.id ? ai.apiKey : '') || '');
    $('aiKey').dataset.clear = '';
    $('aiModelState').textContent = '已切换服务商，填写 Key 后可拉取模型';
    $('aiModelState').className = 'hint';
    $('aiModelSearch').hidden = true;
    $('aiModelPick').hidden = true;
    $('aiModelPick').innerHTML = '';
    $('aiModelList').hidden = true;
    $('aiModelList').innerHTML = '';
  });
  $('fetchModels').addEventListener('click', async () => {
    const selectedProvider = AI_PROVIDERS.find(x => x.id === providerSelect.value) || AI_PROVIDERS[0];
    const endpoint = $('aiEndpoint').value.trim() || selectedProvider.endpoint;
    const key = $('aiKey').value.trim();
    const state = $('aiModelState');
    state.className = 'hint';
    state.textContent = '正在拉取模型…';
    const res = await sendBackground({ type: 'ldp:listModels', endpoint, apiKey: key });
    if (!res || !res.ok) {
      state.className = 'hint bad';
      state.textContent = '拉取失败：' + (res && (res.detail || res.reason) || '后台没有响应');
      return;
    }
    const models = Array.isArray(res.models) ? res.models : [];
    const latestAll = await storageGet(AI_CONFIG_KEY);
    const latest = latestAll[AI_CONFIG_KEY] && typeof latestAll[AI_CONFIG_KEY] === 'object'
      ? latestAll[AI_CONFIG_KEY] : ai;
    const mergedModels = Object.assign({}, latest.models || {}, { [providerSelect.value]: models });
    await storageSet({ [AI_CONFIG_KEY]: Object.assign({}, latest, { models: mergedModels }) });
    ai.models = mergedModels;
    const list = $('aiModelOptions');
    const pick = $('aiModelPick');
    const modelList = $('aiModelList');
    list.innerHTML = '';
    pick.innerHTML = '';
    modelList.innerHTML = '';
    for (const id of models) {
      const option = document.createElement('option');
      option.value = id;
      list.appendChild(option);
      const row = document.createElement('option');
      row.value = id;
      row.textContent = id;
      pick.appendChild(row);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ai-model-chip';
      chip.dataset.aiModelChip = id;
      chip.textContent = id;
      chip.title = id;
      chip.addEventListener('click', () => {
        $('aiModel').value = id;
        pick.value = id;
        modelList.querySelectorAll('[data-ai-model-chip]').forEach(x => x.classList.toggle('active', x === chip));
      });
      if (id === $('aiModel').value) chip.classList.add('active');
      modelList.appendChild(chip);
    }
    if (models.length) {
      const current = $('aiModel').value.trim();
      const chosen = models.includes(current) ? current : models[0];
      $('aiModel').value = chosen;
      pick.value = chosen;
      pick.hidden = true;
      modelList.hidden = false;
      const search = $('aiModelSearch');
      search.hidden = false;
      search.value = '';
      search.oninput = () => {
        const q = search.value.trim().toLowerCase();
        pick.querySelectorAll('option').forEach(opt => {
          opt.hidden = !!q && !String(opt.textContent || '').toLowerCase().includes(q);
        });
        modelList.querySelectorAll('[data-ai-model-chip]').forEach(chip => {
          chip.hidden = !!q && !String(chip.textContent || '').toLowerCase().includes(q);
        });
      };
      pick.onchange = () => { $('aiModel').value = pick.value; };
      state.className = 'hint good';
      state.textContent = '已拉取 ' + models.length + ' 个模型，可搜索或选择';
    } else {
      pick.hidden = true;
      modelList.hidden = true;
      $('aiModelSearch').hidden = true;
      state.className = 'hint bad';
      state.textContent = '接口没有返回模型，可手动填写模型名';
    }
  });

  const bytes = await new Promise(resolve => {
    try { chrome.storage.local.getBytesInUse(null, value => resolve(Number(value) || 0)); }
    catch (e) { resolve(0); }
  });
  $('factStorage').textContent = bytes > 1024 * 1024
    ? (bytes / 1024 / 1024).toFixed(2) + ' MB'
    : (bytes / 1024).toFixed(1) + ' KB';

  $('saveAI').addEventListener('click', async () => {
    const provider = $('aiProvider').value || AI_DEFAULTS.provider;
    const providerMeta = AI_PROVIDERS.find(x => x.id === provider) || AI_PROVIDERS[0];
    const endpoint = $('aiEndpoint').value.trim() || providerMeta.endpoint;
    const model = $('aiModel').value.trim() || providerMeta.model;
    if (!endpoint || !model) {
      setState('aiState', '自定义接口必须填写接口地址和模型名。', 'bad');
      return;
    }
    if (!/^https?:\/\//i.test(endpoint)) {
      setState('aiState', '接口地址必须以 http:// 或 https:// 开头。', 'bad');
      return;
    }
    // Merge against the latest storage snapshot, not the load-time `ai` object:
    // the page-side AI panel may have changed a key/model/prompt meanwhile.
    const latestAll = await storageGet(AI_CONFIG_KEY);
    const latest = latestAll[AI_CONFIG_KEY] && typeof latestAll[AI_CONFIG_KEY] === 'object'
      ? latestAll[AI_CONFIG_KEY] : {};
    const clearKey = $('aiKey').dataset.clear === '1';
    const loadedKey = String((ai.apiKeys && ai.apiKeys[provider]) || (ai.provider === provider ? ai.apiKey : '') || '');
    const typedKey = $('aiKey').value.trim();
    const latestKey = String((latest.apiKeys && latest.apiKeys[provider]) || (latest.provider === provider ? latest.apiKey : '') || '');
    const apiKey = clearKey ? '' : (typedKey && typedKey !== loadedKey ? typedKey : latestKey);
    const apiKeys = Object.assign({}, ai.apiKeys || {}, latest.apiKeys || {});
    apiKeys[provider] = apiKey;
    const providerConfigs = Object.assign({}, ai.providerConfigs || {}, latest.providerConfigs || {});
    providerConfigs[provider] = { endpoint, model };
    const selectedModels = Object.assign({}, ai.selectedModels || {}, latest.selectedModels || {});
    selectedModels[provider] = model;
    const clearMediaKeyFlag = $('mediaApiKey').dataset.clear === '1';
    const loadedMediaKey = String(ai.mediaApiKey || (ai.apiKeys && ai.apiKeys.siliconflow) || '');
    const typedMediaKey = $('mediaApiKey').value.trim();
    const latestMediaKey = String(latest.mediaApiKey || (latest.apiKeys && latest.apiKeys.siliconflow) || '');
    const mediaApiKey = clearMediaKeyFlag ? '' : (typedMediaKey && typedMediaKey !== loadedMediaKey ? typedMediaKey : latestMediaKey);
    const nextConfig = Object.assign({}, latest, {
      provider,
      endpoint,
      model,
      apiKey,
      apiKeys,
      models: latest.models || ai.models || {},
      providerConfigs,
      selectedModels,
      mediaApiKey,
      mediaModel: $('mediaModel').value.trim() || latest.mediaModel || AI_DEFAULTS.mediaModel,
      mediaEndpoint: $('mediaEndpoint').value.trim() || latest.mediaEndpoint || AI_DEFAULTS.mediaEndpoint,
      mediaAudioPrompt: $('mediaAudioPrompt').value.trim(),
      mediaVideoPrompt: $('mediaVideoPrompt').value.trim(),
      summaryPrompt: latest.summaryPrompt || ai.summaryPrompt || AI_DEFAULTS.summaryPrompt
    });
    await storageSet({ [AI_CONFIG_KEY]: nextConfig });
    // Keep the local snapshot in sync so a provider switch in the same page
    // session sees the just-saved key/endpoint instead of the stale load-time
    // values.
    Object.assign(ai, nextConfig);
    $('aiKey').dataset.clear = '';
    $('mediaApiKey').dataset.clear = '';
    setState('aiState', 'AI 设置已保存，打开预览窗口即可使用。', 'good');
  });

  $('aiKey').addEventListener('input', () => { $('aiKey').dataset.clear = ''; });
  $('mediaApiKey').addEventListener('input', () => { $('mediaApiKey').dataset.clear = ''; });
  $('clearAIKey').addEventListener('click', () => {
    $('aiKey').value = '';
    $('aiKey').dataset.clear = '1';
    setState('aiState', '已标记清除当前服务商 Key；点击「保存 AI 设置」后生效。', '');
  });
  $('clearMediaKey').addEventListener('click', () => {
    $('mediaApiKey').value = '';
    $('mediaApiKey').dataset.clear = '1';
    setState('aiState', '已标记清除媒体 Key；点击「保存 AI 设置」后生效。', '');
  });

  $('testAI').addEventListener('click', async () => {
    const selectedProvider = AI_PROVIDERS.find(x => x.id === providerSelect.value) || AI_PROVIDERS[0];
    const endpoint = $('aiEndpoint').value.trim() || selectedProvider.endpoint;
    const model = $('aiModel').value.trim() || selectedProvider.model;
    const apiKey = $('aiKey').value.trim();
    setState('aiState', '正在测试连接…', '');
    const res = await sendBackground({ type: 'ldp:testAI', endpoint, model, apiKey });
    if (!res || !res.ok) {
      setState('aiState', '测试失败：' + (res && (res.reason === 'missing-key' ? '请先填写 API Key' : (res.detail || res.reason)) || '后台没有响应'), 'bad');
      return;
    }
    setState('aiState', '连接成功 · ' + Number(res.elapsed || 0).toFixed(1) + ' 秒 · ' + (res.model || model), 'good');
  });

  $('testAIKey').addEventListener('click', async () => {
    const selectedProvider = AI_PROVIDERS.find(x => x.id === providerSelect.value) || AI_PROVIDERS[0];
    const endpoint = $('aiEndpoint').value.trim() || selectedProvider.endpoint;
    const model = $('aiModel').value.trim() || selectedProvider.model;
    const apiKey = $('aiKey').value.trim();
    setState('aiState', '正在测试普通 API Key…', '');
    const res = await sendBackground({ type: 'ldp:testAI', endpoint, model, apiKey });
    if (!res || !res.ok) {
      setState('aiState', '普通 API Key 测试失败：' + (res && (res.reason === 'missing-key' ? '请先填写 API Key' : (res.detail || res.reason)) || '后台没有响应'), 'bad');
      return;
    }
    setState('aiState', '普通 API Key 可用 · ' + Number(res.elapsed || 0).toFixed(1) + ' 秒', 'good');
  });

  $('testMediaKey').addEventListener('click', async () => {
    const endpoint = $('mediaEndpoint').value.trim() || AI_DEFAULTS.mediaEndpoint;
    const model = $('mediaModel').value.trim() || AI_DEFAULTS.mediaModel;
    const apiKey = $('mediaApiKey').value.trim();
    setState('aiState', '正在测试媒体 API Key…', '');
    const res = await sendBackground({ type: 'ldp:testMediaAI', endpoint, model, apiKey });
    if (!res || !res.ok) {
      setState('aiState', '媒体 API Key 测试失败：' + (res && (res.reason === 'missing-key' ? '请先填写媒体 API Key' : (res.detail || res.reason)) || '后台没有响应'), 'bad');
      return;
    }
    setState('aiState', '媒体 API Key 可用 · ' + Number(res.elapsed || 0).toFixed(1) + ' 秒', 'good');
  });

  $('saveUpdate').addEventListener('click', saveUpdateConfig);
  $('checkUpdate').addEventListener('click', checkUpdateNow);
  $('clearUpdateToken').addEventListener('click', () => {
    $('updateToken').value = '';
    $('updateToken').dataset.clear = '1';
    setState('updateState', tr('已标记清除令牌；点击「保存更新设置」后生效。', 'Token will be cleared after saving.'), '');
  });
  $('updateToken').addEventListener('input', () => { $('updateToken').dataset.clear = ''; });
  $('openUpdate').addEventListener('click', () => {
    const url = $('openUpdate').dataset.url || 'https://github.com/QQQOrange/LinkDrag/releases';
    try {
      chrome.tabs.create({ url }, () => {
        if (chrome.runtime.lastError) {
          try { window.open(url, '_blank', 'noopener'); } catch (e) { /* ignore */ }
        }
      });
    } catch (e) {
      try { window.open(url, '_blank', 'noopener'); } catch (e2) { /* ignore */ }
    }
  });

  $('language').addEventListener('change', async () => {
    const value = $('language').value === 'en' ? 'en' : 'zh-CN';
    $('language').value = value;
    if (I18N) {
      resetFieldLabels();
      I18N.setLanguage(value, false);
      I18N.localizeDocument(document);
    }
    await saveSettingsField('language', value);
  });

  $('openPageSettings').addEventListener('click', openPageSettings);
  $('openActiveTab').addEventListener('click', checkActiveTab);

  $('openShortcuts').addEventListener('click', () => {
    try {
      chrome.tabs.create({ url: 'edge://extensions/shortcuts' }, () => {
        if (chrome.runtime.lastError) {
          chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }, () => {
            if (chrome.runtime.lastError) setState('diagState', '请在地址栏打开 edge://extensions/shortcuts 或 chrome://extensions/shortcuts。', 'bad');
          });
        }
      });
    } catch (e) {
      setState('diagState', '请在地址栏打开 edge://extensions/shortcuts 或 chrome://extensions/shortcuts。', 'bad');
    }
  });

  $('openExtensions').addEventListener('click', () => {
    try {
      chrome.tabs.create({ url: 'edge://extensions/?id=' + chrome.runtime.id }, () => {
        if (chrome.runtime.lastError) {
          chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id }, () => {
            if (chrome.runtime.lastError) setState('diagState', '请在地址栏打开扩展管理页。', 'bad');
          });
        }
      });
    } catch (e) {
      setState('diagState', '请在地址栏打开扩展管理页。', 'bad');
    }
  });

  $('clearData').addEventListener('click', async () => {
    if (!window.confirm(tr('会清除所有设置、布局、历史、会话、下载记录与站点暂停记录。确定继续？', 'This clears all settings, layouts, history, sessions, download records and paused sites. Continue?'))) return;
    if (!window.confirm(tr('此操作不可撤销，再次确认要清除全部扩展数据？', 'This cannot be undone. Click OK to erase all extension data.'))) return;
    await new Promise(resolve => {
      try { chrome.storage.local.clear(() => resolve()); }
      catch (e) { resolve(); }
    });
    await new Promise(resolve => {
      try {
        if (chrome.storage.session && typeof chrome.storage.session.clear === 'function') {
          chrome.storage.session.clear(() => resolve());
          return;
        }
      } catch (e) { /* ignore */ }
      resolve();
    });
    location.reload();
  });
}


/* ------------------------------------------------------------------------- *
 * Full settings (shared schema with the in-page panel)
 * ------------------------------------------------------------------------- */

const SECRET_KEYS = new Set(['ocrSiliconflowKey', 'ocrBaiduKey', 'ocrBaiduSecret', 'ocrCustomKey']);
const OCR_ENDPOINT = 'https://api.siliconflow.cn/v1/chat/completions';
const SCHEMA = Array.isArray(window.__LPS_SETTINGS_SCHEMA__) ? window.__LPS_SETTINGS_SCHEMA__ : [];
const SETTINGS_DEFAULTS = window.__LPS_SETTINGS_DEFAULTS__ || {};
let settingsCache = {};
let settingsSaveTimer = 0;
let ocrModels = [];
const fieldWraps = new Map();

function settingsValue(key) {
  if (key in settingsCache) return settingsCache[key];
  if (key in SETTINGS_DEFAULTS) return SETTINGS_DEFAULTS[key];
  return '';
}

/** Restore raw label text before re-localizing, so search highlights survive language switches. */
function resetFieldLabels() {
  document.querySelectorAll('.field-label[data-raw]').forEach(label => {
    label.textContent = label.dataset.raw;
    delete label.dataset.raw;
    label.classList.remove('hit');
  });
}

/** Mark a field row when its value differs from the schema default. */
function markFieldModified(key) {
  const wrap = fieldWraps.get(key);
  if (!wrap) return;
  const current = settingsValue(key);
  const hasDefault = Object.prototype.hasOwnProperty.call(SETTINGS_DEFAULTS, key);
  const def = SETTINGS_DEFAULTS[key];
  const modified = hasDefault && JSON.stringify(current) !== JSON.stringify(def);
  wrap.classList.toggle('modified', modified);
  let reset = wrap.querySelector('.field-reset');
  if (!modified) {
    if (reset) reset.remove();
    return;
  }
  if (reset) return;
  reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'field-reset';
  reset.textContent = tr('恢复默认', 'Reset');
  reset.title = tr('恢复默认值', 'Restore the default value');
  reset.setAttribute('aria-label', tr('恢复默认值', 'Restore the default value'));
  reset.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    resetFieldToDefault(key);
  });
  // Insert between the label and the control, so the row keeps label → reset → control order.
  wrap.insertBefore(reset, wrap.children[1] || null);
}

function resetFieldToDefault(key) {
  const wrap = fieldWraps.get(key);
  if (!wrap) return;
  const def = SETTINGS_DEFAULTS[key];
  const input = wrap.querySelector('input, select');
  if (input) {
    if (input.type === 'checkbox') input.checked = def !== false;
    else input.value = def == null ? '' : String(def);
  }
  saveSettingsField(key, def);
  markFieldModified(key);
  if (key === 'ocrProvider') applyOcrProviderVisibility();
}

/** Highlight the matched substring inside a field label while filtering. */
function highlightField(field, keyword) {
  const label = field.querySelector('.field-label');
  if (!label) return;
  if (!label.dataset.raw) label.dataset.raw = label.textContent;
  const raw = label.dataset.raw;
  const at = keyword ? raw.toLowerCase().indexOf(keyword) : -1;
  if (at < 0) {
    if (label.textContent !== raw) label.textContent = raw;
    label.classList.remove('hit');
    return;
  }
  label.classList.add('hit');
  label.textContent = '';
  const mark = document.createElement('mark');
  mark.textContent = raw.slice(at, at + keyword.length);
  label.append(document.createTextNode(raw.slice(0, at)), mark, document.createTextNode(raw.slice(at + keyword.length)));
}

async function saveSettingsField(key, value) {
  if (pendingSave && pendingSave.key === key) {
    clearTimeout(settingsSaveTimer);
    pendingSave = null;
  }
  settingsCache[key] = value;
  if (fieldWraps.has(key)) markFieldModified(key);
  if (key === 'language') {
    // Keep the header quick switch and the localized document in sync when
    // the language row inside the schema is edited.
    const lang = value === 'en' ? 'en' : 'zh-CN';
    const select = $('language');
    if (select) select.value = lang;
    if (I18N) {
      resetFieldLabels();
      I18N.setLanguage(lang, false);
      I18N.localizeDocument(document);
    }
  }
  try {
    // Merge through the worker's single-writer queue so a concurrent change in
    // a content script or the popup cannot be overwritten by this page's copy.
    const patched = await sendBackground({ type: 'ldp:patch-settings', patch: { [key]: value } });
    if (patched && patched.ok) {
      const state = $('settingsState');
      if (state) { state.textContent = '已保存 · ' + new Date().toLocaleTimeString(); state.className = 'save-state ok'; }
      return;
    }
    const all = await storageGet(SETTINGS_KEY);
    const current = all[SETTINGS_KEY] && typeof all[SETTINGS_KEY] === 'object' ? all[SETTINGS_KEY] : {};
    current[key] = value;
    await storageSet({ [SETTINGS_KEY]: current });
    const state = $('settingsState');
    if (state) { state.textContent = '已保存 · ' + new Date().toLocaleTimeString(); state.className = 'save-state ok'; }
  } catch (e) {
    const state = $('settingsState');
    if (state) { state.textContent = '保存失败：' + String((e && e.message) || e); state.className = 'save-state bad'; }
  }
}

let pendingSave = null;

function scheduleSave(key, value) {
  clearTimeout(settingsSaveTimer);
  pendingSave = { key, value };
  settingsSaveTimer = setTimeout(() => {
    pendingSave = null;
    saveSettingsField(key, value);
  }, 320);
}

/** One labelled control for a schema field. */
function buildField(key, label, type, options) {
  const wrap = document.createElement('label');
  wrap.className = 'field';
  wrap.dataset.key = String(key).toLowerCase();
  wrap.dataset.label = String(label || '').toLowerCase();
  const title = document.createElement('span');
  title.className = 'field-label';
  title.textContent = label || key;
  title.title = label || key;
  wrap.appendChild(title);

  if (type === 'note') {
    wrap.classList.add('field-note');
    const note = document.createElement('small');
    note.textContent = key;
    note.title = key;
    wrap.innerHTML = '';
    wrap.appendChild(note);
    return wrap;
  }

  const finish = () => {
    fieldWraps.set(key, wrap);
    markFieldModified(key);
    return wrap;
  };

  if (type === 'checkbox') {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = settingsValue(key) !== false;
    input.addEventListener('change', () => {
      saveSettingsField(key, input.checked);
      markFieldModified(key);
    });
    wrap.appendChild(input);
    return finish();
  }

  if (type === 'select') {
    const select = document.createElement('select');
    for (const item of options || []) {
      const option = document.createElement('option');
      option.value = Array.isArray(item) ? item[0] : item;
      option.textContent = Array.isArray(item) ? item[1] : item;
      select.appendChild(option);
    }
    select.value = String(settingsValue(key) || '');
    select.addEventListener('change', () => {
      saveSettingsField(key, select.value);
      markFieldModified(key);
      if (key === 'ocrProvider') applyOcrProviderVisibility();
    });
    wrap.appendChild(select);
    return finish();
  }

  if (type === 'number') {
    const input = document.createElement('input');
    input.type = 'number';
    input.value = String(settingsValue(key) === '' ? '' : settingsValue(key));
    input.addEventListener('input', () => {
      scheduleSave(key, Number(input.value) || 0);
      markFieldModified(key);
    });
    wrap.appendChild(input);
    return finish();
  }

  const input = document.createElement('input');
  input.type = SECRET_KEYS.has(key) ? 'password' : 'text';
  input.value = String(settingsValue(key) || '');
  input.autocomplete = 'off';
  input.spellcheck = false;
  if (SECRET_KEYS.has(key)) {
    input.dataset.secret = '1';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'secret-toggle';
    toggle.textContent = '显示';
    toggle.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.textContent = show ? '隐藏' : '显示';
    });
    const row = document.createElement('span');
    row.className = 'secret-row';
    row.appendChild(input);
    row.appendChild(toggle);
    wrap.appendChild(row);
  } else {
    wrap.appendChild(input);
  }
  input.addEventListener('input', () => {
    scheduleSave(key, input.value);
    markFieldModified(key);
  });
  return finish();
}

/** OCR helpers: pull the provider's model list, filter it, and test the setup. */
function ocrConfigFromForm() {
  return {
    provider: settingsValue('ocrProvider') || 'siliconflow',
    siliconflowKey: settingsValue('ocrSiliconflowKey') || '',
    siliconflowModel: settingsValue('ocrSiliconflowModel') || '',
    baiduKey: settingsValue('ocrBaiduKey') || '',
    baiduSecret: settingsValue('ocrBaiduSecret') || '',
    baiduEndpoint: settingsValue('ocrBaiduEndpoint') || 'https://aip.baidubce.com',
    customEndpoint: settingsValue('ocrCustomEndpoint') || '',
    customKey: settingsValue('ocrCustomKey') || '',
    customModel: settingsValue('ocrCustomModel') || ''
  };
}

function setOcrStatus(text, tone) {
  const node = $('ocrStatus');
  if (!node) return;
  node.textContent = text || '';
  node.className = 'save-state' + (tone ? ' ' + tone : '');
}

function renderOcrModels() {
  const list = $('ocrModelList');
  const input = $('ocrModelInput');
  if (!list) return;
  list.innerHTML = '';
  for (const name of ocrModels.slice(0, 400)) {
    const option = document.createElement('option');
    option.value = name;
    list.appendChild(option);
  }
  if (input && !input.value) input.value = String(settingsValue('ocrSiliconflowModel') || '');
  const count = $('ocrModelCount');
  if (count) count.textContent = ocrModels.length ? '已拉取 ' + ocrModels.length + ' 个模型，直接在输入框里输入即过滤' : '';
}

async function fetchOcrModels() {
  const button = $('ocrFetchModels');
  if (button) { button.disabled = true; button.textContent = '拉取中…'; }
  setOcrStatus('正在从硅基流动拉取模型列表…', '');
  const reply = await sendBackground({
    type: 'ldp:listModels',
    endpoint: OCR_ENDPOINT,
    apiKey: settingsValue('ocrSiliconflowKey') || ''
  });
  if (button) { button.disabled = false; button.textContent = '拉取模型'; }
  if (!reply || !reply.ok) {
    setOcrStatus('拉取失败：' + String((reply && (reply.detail || reply.reason)) || '没有返回'), 'bad');
    return;
  }
  ocrModels = Array.isArray(reply.models) ? reply.models : [];
  renderOcrModels();
  setOcrStatus('已拉取 ' + ocrModels.length + ' 个模型', 'ok');
}

async function testOcrConfig() {
  const button = $('ocrTestBtn');
  if (button) { button.disabled = true; button.textContent = '测试中…'; }
  setOcrStatus('正在测试连接…', '');
  const reply = await sendBackground({ type: 'ldp:testOCR', config: ocrConfigFromForm() });
  if (button) { button.disabled = false; button.textContent = '测试连接'; }
  if (!reply || !reply.ok) {
    setOcrStatus('连接失败：' + String((reply && (reply.detail || reply.reason)) || '没有返回'), 'bad');
    return;
  }
  const elapsed = Number.isFinite(Number(reply.elapsed)) ? ' · ' + Number(reply.elapsed).toFixed(1) + ' 秒' : '';
  setOcrStatus('连接成功' + elapsed + (reply.text ? ' · ' + String(reply.text).slice(0, 60) : ''), 'ok');
}

function buildOcrTools() {
  const box = document.createElement('div');
  box.className = 'ocr-tools';
  // One text box only: it holds the model and doubles as the search field.
  // "拉取模型" fills the datalist underneath, so typing filters the same field.
  box.innerHTML = ''
    + '<div class="ocr-tool-row ocr-model-row">'
    + '  <input type="text" id="ocrModelInput" list="ocrModelList" placeholder="模型，例如 Qwen/Qwen2.5-VL-32B-Instruct" autocomplete="off" spellcheck="false">'
    + '  <datalist id="ocrModelList"></datalist>'
    + '  <button type="button" class="primary" id="ocrFetchModels">拉取模型</button>'
    + '</div>'
    + '<div class="ocr-tool-row">'
    + '  <span id="ocrModelCount" class="muted"></span>'
    + '  <button type="button" id="ocrTestBtn">测试连接</button>'
    + '</div>'
    + '<div id="ocrStatus" class="save-state" role="status"></div>';
  return box;
}

/** Only the selected provider's fields stay visible. */
const OCR_PROVIDER_FIELDS = {
  siliconflow: ['ocrSiliconflowKey', 'ocrSiliconflowModel'],
  baidu: ['ocrBaiduKey', 'ocrBaiduSecret', 'ocrBaiduEndpoint'],
  custom: ['ocrCustomEndpoint', 'ocrCustomKey', 'ocrCustomModel']
};

function applyOcrProviderVisibility() {
  const provider = String(settingsValue('ocrProvider') || 'siliconflow');
  const lower = list => new Set(list.map(name => String(name).toLowerCase()));
  const visible = lower(OCR_PROVIDER_FIELDS[provider] || OCR_PROVIDER_FIELDS.siliconflow);
  const keys = lower(Object.values(OCR_PROVIDER_FIELDS).flat());
  const host = $('allSettings');
  if (!host) return;
  host.querySelectorAll('.field').forEach(field => {
    // dataset keys are lower-cased when the row is built.
    const key = String(field.dataset.key || '').toLowerCase();
    if (!keys.has(key)) return;
    field.hidden = !visible.has(key);
  });
  // The model picker only makes sense for a vision provider.
  const tools = $('ocrFetchModels');
  if (tools && tools.parentElement) tools.parentElement.parentElement.hidden = provider === 'baidu';
}

function renderAllSettings() {
  const host = $('allSettings');
  if (!host || !SCHEMA.length) return;
  fieldWraps.clear();
  host.innerHTML = '';
  const nav = document.createElement('nav');
  nav.className = 'settings-nav';
  const content = document.createElement('div');
  content.className = 'settings-content';
  host.appendChild(nav);
  host.appendChild(content);

  const groups = [];
  let group = null;
  let fields = [];
  let ocrTools = null;

  const flushGroup = () => {
    if (!group || !fields.length) return;
    const grid = document.createElement('div');
    grid.className = 'field-grid';
    for (const field of fields) grid.appendChild(field);
    group.body.appendChild(grid);
  };

  for (const entry of SCHEMA) {
    if (!Array.isArray(entry) || !entry.length) continue;
    if (entry.length === 1) {
      flushGroup();
      const section = document.createElement('section');
      section.className = 'settings-group';
      section.hidden = true;
      const head = document.createElement('h3');
      head.textContent = String(entry[0]);
      section.appendChild(head);
      const body = document.createElement('div');
      section.appendChild(body);
      content.appendChild(section);
      group = { title: String(entry[0]), node: section, body, count: 0 };
      groups.push(group);
      fields = [];
      if (String(entry[0]).indexOf('OCR') >= 0) {
        ocrTools = buildOcrTools();
        body.appendChild(ocrTools);
      }
      continue;
    }
    const [key, label, type, options] = entry;
    fields.push(buildField(key, label, type, options));
  }
  flushGroup();

  // One section at a time, with a clickable index on the left.
  let activeIndex = 0;
  const show = index => {
    activeIndex = Math.max(0, Math.min(groups.length - 1, index));
    groups.forEach((item, position) => { item.node.hidden = position !== activeIndex; });
    nav.querySelectorAll('.settings-nav-item').forEach((button, position) => {
      button.classList.toggle('active', position === activeIndex);
    });
    try { window.scrollTo({ top: host.getBoundingClientRect().top + window.scrollY - 16, behavior: 'smooth' }); } catch (e) { /* ignore */ }
  };

  groups.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'settings-nav-item' + (index === 0 ? ' active' : '');
    button.textContent = item.title;
    button.addEventListener('click', () => show(index));
    nav.appendChild(button);
  });

  if (ocrTools) {
    const input = ocrTools.querySelector('#ocrModelInput');
    if (input) {
      input.value = String(settingsValue('ocrSiliconflowModel') || '');
      input.addEventListener('input', () => scheduleSave('ocrSiliconflowModel', input.value));
      input.addEventListener('change', () => saveSettingsField('ocrSiliconflowModel', input.value));
    }
    const fetchBtn = ocrTools.querySelector('#ocrFetchModels');
    if (fetchBtn) fetchBtn.addEventListener('click', fetchOcrModels);
    const testBtn = ocrTools.querySelector('#ocrTestBtn');
    if (testBtn) testBtn.addEventListener('click', testOcrConfig);
    renderOcrModels();
  }
  applyOcrProviderVisibility();
  if (groups.length) show(0);

  const count = $('settingsCount');
  if (count) count.textContent = groups.length + ' 个分组 · ' + content.querySelectorAll('.field').length + ' 项设置';
  host.dataset.groups = String(groups.length);
}

function installSettingsFilter() {
  const input = $('settingsFilter');
  if (!input) return;
  input.addEventListener('input', () => {
    const keyword = input.value.trim().toLowerCase();
    const host = $('allSettings');
    if (!host) return;
    const navButtons = Array.from(host.querySelectorAll('.settings-nav-item'));
    let firstHit = -1;
    host.querySelectorAll('.settings-group').forEach((group, index) => {
      const heading = String((group.querySelector('h3') || {}).textContent || '').toLowerCase();
      const groupHit = !!keyword && heading.indexOf(keyword) >= 0;
      let visible = 0;
      group.querySelectorAll('.field').forEach(field => {
        const labelText = String((field.querySelector('.field-label') || {}).textContent || '').toLowerCase();
        const hit = !keyword || groupHit
          || String(field.dataset.key || '').indexOf(keyword) >= 0
          || String(field.dataset.label || '').indexOf(keyword) >= 0
          || (!!labelText && labelText.indexOf(keyword) >= 0);
        field.hidden = !hit;
        highlightField(field, keyword);
        if (hit) visible += 1;
      });
      const nav = navButtons[index];
      if (nav) nav.classList.toggle('has-hit', !!keyword && visible > 0);
      if (visible > 0 && firstHit < 0) firstHit = index;
    });
    if (!keyword) {
      // Clearing the search must not reveal the OCR fields of other providers.
      applyOcrProviderVisibility();
      return;
    }
    // Show the group of the first hit instead of leaving the reader on an
    // empty page.
    const buttons = navButtons;
    if (firstHit >= 0 && buttons[firstHit]) buttons[firstHit].click();
  });
}

async function loadAllSettings() {
  const all = await storageGet(SETTINGS_KEY);
  settingsCache = all[SETTINGS_KEY] && typeof all[SETTINGS_KEY] === 'object' ? all[SETTINGS_KEY] : {};
  renderAllSettings();
  // The field rows are built after I18N.init(), so localize the freshly
  // created labels and buttons too.
  if (I18N) I18N.localizeDocument(document);
  installSettingsFilter();
}


document.addEventListener('DOMContentLoaded', load);
