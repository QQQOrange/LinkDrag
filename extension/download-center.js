/* LinkDrag download task center + download history — injected on first use so
 * the main content bundle does not carry the panel UI until the user opens it. */
(() => {
  'use strict';
  const deps = window.__LPS_DC_DEPS__;
  if (!deps) return;
  const {
    el, panelFrame, openWindow, focusWindow, toastStandalone,
    downloadStandaloneItem, startDownloadJob, pauseDownloadJob,
    resumeDownloadJob, cancelDownloadJob, revealDownloadFile,
    downloadStateLabel, records, getItem, setItem, refresh
  } = deps;

  function formatHistoryTime(value) {
    const stamp = Number(value) || 0;
    if (!stamp) return '';
    try {
      const date = new Date(stamp);
      const pad = number => String(number).padStart(2, '0');
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    } catch (e) { return ''; }
  }

  function formatFileSize(bytes) {
    const size = Number(bytes) || 0;
    if (!size) return '';
    if (size >= 1073741824) return (size / 1073741824).toFixed(2) + ' GB';
    if (size >= 1048576) return (size / 1048576).toFixed(1) + ' MB';
    if (size >= 1024) return Math.round(size / 1024) + ' KB';
    return size + ' B';
  }

  function historyList() {
    try { return typeof deps.history === 'function' ? (deps.history() || []) : []; }
    catch (e) { return []; }
  }

  function renderHistorySection() {
    const section = el('div', 'ldp-dl-history');
    section.setAttribute('role', 'list');
    const list = historyList();
    const head = el('div', 'ldp-dl-center-head ldp-dl-history-head');
    head.appendChild(el('span', 'ldp-dl-center-count', list.length ? '下载历史 · ' + list.length + ' 条' : '下载历史'));
    if (list.length) {
      const clear = el('button', 'text-button', '清空历史');
      clear.type = 'button';
      clear.addEventListener('click', () => {
        if (typeof deps.clearHistory === 'function') {
          Promise.resolve(deps.clearHistory()).catch(() => {});
        }
      });
      head.appendChild(clear);
    }
    section.appendChild(head);
    if (!list.length) {
      section.appendChild(el('p', 'ldp-dl-empty', '还没有下载历史。下载完成的视频会记录在这里，可重新下载或打开所在文件夹。'));
      return section;
    }
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const files = Array.isArray(entry.files) ? entry.files : [];
      const firstName = String((files[0] && files[0].name) || '');
      const row = el('div', 'ldp-dl-task ldp-dl-hist');
      row.setAttribute('role', 'listitem');
      const top = el('div', 'ldp-dl-task-top');
      const name = el('strong', 'ldp-dl-task-name', String(entry.title || firstName || '下载记录'));
      name.title = files.map(file => String((file && file.name) || '')).filter(Boolean).join('\n') || name.textContent;
      top.appendChild(name);
      top.appendChild(el('span', 'ldp-dl-task-state', String(entry.qualityLabel || '已保存')));
      row.appendChild(top);
      const folder = entry.folder && typeof entry.folder === 'object' ? entry.folder : {};
      const metaParts = [
        files.map(file => String((file && file.name) || '')).filter(Boolean).join('、'),
        folder.name ? '位置：' + String(folder.name) : '',
        formatHistoryTime(entry.finishedAt || entry.createdAt),
        formatFileSize(files.reduce((sum, file) => sum + (Number(file && file.size) || 0), 0))
      ].filter(Boolean);
      if (metaParts.length) row.appendChild(el('div', 'ldp-dl-task-detail', metaParts.join(' · ')));
      const actions = el('div', 'ldp-dl-task-actions');
      const redownload = el('button', 'ldp-dl-action', '重新下载');
      redownload.type = 'button';
      redownload.addEventListener('click', () => {
        if (typeof deps.redownloadHistory !== 'function') { toastStandalone('无法重新下载：功能不可用'); return; }
        redownload.disabled = true;
        // redownloadHistory() asks for the system folder dialog synchronously
        // before its first await, so the click's user activation is preserved.
        let pending;
        try { pending = deps.redownloadHistory(entry); }
        catch (error) { pending = Promise.resolve({ ok: false }); }
        Promise.resolve(pending).then(result => {
          if (result && result.ok) toastStandalone('已按历史记录重新下载');
        }).catch(() => {}).finally(() => { redownload.disabled = false; });
      });
      actions.appendChild(redownload);
      const openFolder = el('button', 'ldp-dl-action', '打开所在文件夹');
      openFolder.type = 'button';
      openFolder.addEventListener('click', () => {
        if (typeof deps.revealHistoryFolder === 'function') deps.revealHistoryFolder(entry);
        else if (typeof revealDownloadFile === 'function') revealDownloadFile(firstName, false);
      });
      actions.appendChild(openFolder);
      const remove = el('button', 'ldp-dl-action', '删除');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        if (typeof deps.removeHistory === 'function') Promise.resolve(deps.removeHistory(entry.id)).catch(() => {});
      });
      actions.appendChild(remove);
      row.appendChild(actions);
      section.appendChild(row);
    }
    return section;
  }

  /* ---- task rows -------------------------------------------------------- */

  const expandedCollections = new Set();

  function renderTaskRow(record) {
    const row = el('div', 'ldp-dl-task');
    row.setAttribute('role', 'listitem');
    row.dataset.state = record.state || 'running';
    const top = el('div', 'ldp-dl-task-top');
    const name = el('strong', 'ldp-dl-task-name', record.base || record.title || '下载任务');
    name.title = record.base || '';
    top.appendChild(name);
    top.appendChild(el('span', 'ldp-dl-task-state', downloadStateLabel(record)));
    row.appendChild(top);
    const value = Math.max(0, Math.min(100, Number(record.percent) || 0));
    const bar = el('div', 'ldp-dl-task-bar');
    const fill = el('i', 'ldp-dl-task-fill');
    fill.style.width = value + '%';
    bar.appendChild(fill);
    row.appendChild(bar);
    const detail = record.error || record.label || '';
    if (detail) row.appendChild(el('div', 'ldp-dl-task-detail', detail + (record.state === 'running' && value > 0 ? ' · ' + Math.round(value) + '%' : '')));
    if (record.hashes && record.hashes.length) row.appendChild(el('div', 'ldp-dl-task-detail', 'SHA-256: ' + String(record.hashes[0]).slice(0, 32) + '…'));
    const actions = el('div', 'ldp-dl-task-actions');
    if (record.state === 'running') {
      const pause = el('button', 'ldp-dl-action', '暂停');
      pause.type = 'button';
      pause.addEventListener('click', () => pauseDownloadJob(record.jobId));
      actions.appendChild(pause);
      const cancel = el('button', 'ldp-dl-action', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => { cancelDownloadJob(record.jobId); });
      actions.appendChild(cancel);
    }
    if (record.state === 'queued') {
      const cancel = el('button', 'ldp-dl-action', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => { cancelDownloadJob(record.jobId); });
      actions.appendChild(cancel);
    }
    if (record.state === 'paused') {
      const resume = el('button', 'ldp-dl-action', '继续');
      resume.type = 'button';
      resume.addEventListener('click', () => resumeDownloadJob(record.jobId));
      actions.appendChild(resume);
      const cancel = el('button', 'ldp-dl-action', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => { cancelDownloadJob(record.jobId); });
      actions.appendChild(cancel);
    }
    if (record.state === 'failed' || record.state === 'cancelled') {
      const retry = el('button', 'ldp-dl-action', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (!record.job) { toastStandalone('这条任务没有可重试的参数'); return; }
        if (typeof deps.retryRecord !== 'function') {
          const oldIndex = records().indexOf(record);
          if (oldIndex >= 0) records().splice(oldIndex, 1);
          const target = downloadStandaloneItem();
          startDownloadJob(target, record.job, null);
          refresh();
          return;
        }
        // retryRecord() asks for the destination folder synchronously before
        // its first await, keeping the click's user activation alive.
        retry.disabled = true;
        let pending;
        try { pending = deps.retryRecord(record); }
        catch (error) { pending = Promise.resolve({ ok: false }); }
        Promise.resolve(pending).catch(() => {}).finally(() => { retry.disabled = false; });
      });
      actions.appendChild(retry);
    }
    if (record.files && record.files.length) {
      const open = el('button', 'ldp-dl-action', '打开文件');
      open.type = 'button';
      open.addEventListener('click', () => revealDownloadFile(record.files[0], false));
      actions.appendChild(open);
      const folder = el('button', 'ldp-dl-action', '所在文件夹');
      folder.type = 'button';
      folder.addEventListener('click', () => revealDownloadFile(record.files[0], true));
      actions.appendChild(folder);
    }
    if (actions.childElementCount) row.appendChild(actions);
    return row;
  }

  function summarizeCollection(list) {
    const total = list.length;
    const counts = { done: 0, running: 0, queued: 0, paused: 0, failed: 0, cancelled: 0 };
    let sum = 0;
    for (const record of list) {
      const state = record.state || 'running';
      counts[state] = (counts[state] || 0) + 1;
      sum += Math.max(0, Math.min(100, Number(record.percent) || 0));
    }
    const percent = total ? Math.round(sum / total) : 0;
    const active = counts.running + counts.queued + counts.paused;
    const progress = '已完成 ' + counts.done + '/' + total;
    if (active > 0) {
      const state = (counts.running + counts.queued) > 0 ? 'running' : 'paused';
      const label = (state === 'paused' ? '已暂停 · ' : '下载中 · ') + progress
        + (counts.failed ? ' · 失败 ' + counts.failed : '');
      return { state, percent: Math.min(99, percent), label };
    }
    if (counts.failed > 0 || counts.cancelled > 0) {
      return {
        state: counts.failed > 0 ? 'failed' : 'cancelled',
        percent,
        label: progress
          + (counts.failed ? ' · 失败 ' + counts.failed : '')
          + (counts.cancelled ? ' · 已取消 ' + counts.cancelled : '')
      };
    }
    return { state: 'done', percent: 100, label: progress };
  }

  function renderCollectionGroup(key, list) {
    const expanded = expandedCollections.has(key);
    const title = String((list[0] && list[0].collectionTitle) || '合集');
    const summary = summarizeCollection(list);
    const section = el('div', 'ldp-dl-task ldp-dl-collection');
    section.setAttribute('role', 'listitem');
    section.dataset.state = summary.state;
    section.dataset.collection = key;
    section.dataset.expanded = expanded ? '1' : '0';
    const toggle = el('button', 'ldp-dl-collection-head');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggle.title = expanded ? '收起合集任务' : '展开查看合集内的 ' + list.length + ' 个任务';
    toggle.appendChild(el('span', 'ldp-dl-collection-caret', expanded ? '▾' : '▸'));
    const name = el('strong', 'ldp-dl-task-name', title);
    name.title = title;
    toggle.appendChild(name);
    toggle.appendChild(el('span', 'ldp-dl-collection-count', list.length + ' 项'));
    toggle.appendChild(el('span', 'ldp-dl-task-state', summary.label));
    toggle.addEventListener('click', () => {
      if (expandedCollections.has(key)) expandedCollections.delete(key);
      else expandedCollections.add(key);
      const item = getItem();
      if (item && !item.closed) renderDownloadCenter(item);
      else refresh();
    });
    section.appendChild(toggle);
    const bar = el('div', 'ldp-dl-task-bar');
    const fill = el('i', 'ldp-dl-task-fill');
    fill.style.width = Math.max(0, Math.min(100, Number(summary.percent) || 0)) + '%';
    bar.appendChild(fill);
    section.appendChild(bar);
    if (expanded) {
      const items = el('div', 'ldp-dl-collection-items');
      items.setAttribute('role', 'group');
      for (const record of list) items.appendChild(renderTaskRow(record));
      section.appendChild(items);
    }
    return section;
  }

  function renderDownloadCenter(item) {
    if (!item || item.closed) return;
    item.panelMode = 'downloads';
    // Single-layer task window: hide the empty outer window chrome and let the
    // task panel itself fill the window (see .window.download-standalone).
    if (item.ui && item.ui.win) item.ui.win.classList.add('download-standalone');
    const body = panelFrame(item, '下载任务', 'close');
    item.ui.panel.classList.add('ldp-download-center-panel');
    const wrap = el('div', 'ldp-download-center');
    wrap.setAttribute('role', 'list');
    const head = el('div', 'ldp-dl-center-head');
    head.appendChild(el('span', 'ldp-dl-center-count', records().length ? records().length + ' 个任务' : '暂无任务'));
    const clear = el('button', 'text-button', '清除已结束');
    clear.type = 'button';
    clear.addEventListener('click', () => {
      for (let index = records().length - 1; index >= 0; index -= 1) {
        const record = records()[index];
        if (record.state === 'done' || record.state === 'failed' || record.state === 'cancelled') records().splice(index, 1);
      }
      refresh();
    });
    head.appendChild(clear);
    wrap.appendChild(head);
    if (!records().length) {
      wrap.appendChild(el('p', 'ldp-dl-empty', '还没有下载任务。开始下载后，这里会显示进度，并支持取消、重试和打开文件。'));
    }
    // Tasks that belong to the same collection fold into one parent row
    // (collapsed by default); single downloads keep their own flat row.
    const entries = [];
    const grouped = new Map();
    for (const record of records()) {
      const key = String((record && record.collectionKey) || '');
      if (!key) { entries.push({ record }); continue; }
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { key, list: [] };
        grouped.set(key, bucket);
        entries.push({ group: bucket });
      }
      bucket.list.push(record);
    }
    for (const entry of entries) {
      if (entry.record) wrap.appendChild(renderTaskRow(entry.record));
      else wrap.appendChild(renderCollectionGroup(entry.group.key, entry.group.list));
    }
    wrap.appendChild(renderHistorySection());
    const tools = el('div', 'ldp-dl-center-tools');
    const folderAll = el('button', 'text-button', '打开下载文件夹');
    folderAll.type = 'button';
    folderAll.addEventListener('click', () => revealDownloadFile('', true));
    tools.appendChild(folderAll);
    wrap.appendChild(tools);
    body.appendChild(wrap);
    item.ui.panel.hidden = false;
    if (item.ui.shield) item.ui.shield.hidden = false;
    try { if (window.LinkDragI18N) window.LinkDragI18N.localizeTree(item.ui.panel); } catch (e) { /* ignore */ }
    try { if (typeof deps.loadHistory === 'function' && !historyList().length) deps.loadHistory(false); } catch (e) { /* ignore */ }
  }

  function openDownloadCenter() {
    try { if (typeof deps.loadHistory === 'function') deps.loadHistory(true); } catch (e) { /* ignore */ }
    if (getItem() && !getItem().closed) {
      renderDownloadCenter(getItem());
      try { focusWindow(getItem()); } catch (e) { /* ignore */ }
      return getItem();
    }
    const item = openWindow('', '下载任务', null, undefined, { bare: true });
    if (!item) return null;
    item.summaryProtected = true;
    setItem(item);
    renderDownloadCenter(item);
    return item;
  }



  window.__LPS_DC__ = { renderDownloadCenter, openDownloadCenter };
})();
