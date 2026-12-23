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
  const recordKeys = new WeakMap();
  let recordKeySeq = 0;

  /** Stable identity for a record across refreshes (jobId when available). */
  function keyForRecord(record) {
    if (record && record.jobId) return 'job:' + String(record.jobId);
    let key = recordKeys.get(record);
    if (!key) {
      recordKeySeq += 1;
      key = 'rec:' + recordKeySeq;
      recordKeys.set(record, key);
    }
    return key;
  }

  /**
   * Everything that changes the row's DOM shape (action buttons, hash line).
   * Progress (percent / label) is deliberately excluded: those update in place
   * on every 180 ms tick without rebuilding the row.
   */
  function rowSignature(record) {
    return [
      record.state || 'running',
      String(record.base || record.title || '下载任务'),
      record.job ? '1' : '0',
      Array.isArray(record.hashes) && record.hashes.length ? '1' : '0'
    ].join('\u0001');
  }

  function rowDetailText(record) {
    const detail = record.error || record.label || '';
    const value = Math.max(0, Math.min(100, Number(record.percent) || 0));
    return detail + (record.state === 'running' && value > 0 ? ' · ' + Math.round(value) + '%' : '');
  }

  function renderTaskRow(record) {
    const row = el('div', 'ldp-dl-task');
    row.setAttribute('role', 'listitem');
    if (record.jobId) row.dataset.jobId = String(record.jobId);
    row.dataset.state = record.state || 'running';
    const top = el('div', 'ldp-dl-task-top');
    const name = el('strong', 'ldp-dl-task-name', record.base || record.title || '下载任务');
    name.title = record.base || '';
    top.appendChild(name);
    const stateLabel = el('span', 'ldp-dl-task-state', downloadStateLabel(record));
    top.appendChild(stateLabel);
    row.appendChild(top);
    const value = Math.max(0, Math.min(100, Number(record.percent) || 0));
    const bar = el('div', 'ldp-dl-task-bar');
    const fill = el('i', 'ldp-dl-task-fill');
    fill.style.width = value + '%';
    bar.appendChild(fill);
    row.appendChild(bar);
    const detailText = rowDetailText(record);
    const detail = el('div', 'ldp-dl-task-detail', detailText);
    detail.style.display = detailText ? '' : 'none';
    row.appendChild(detail);
    const hashes = Array.isArray(record.hashes) && record.hashes.length ? record.hashes : [];
    const hashLine = el('div', 'ldp-dl-task-detail', hashes.length ? 'SHA-256: ' + String(hashes[0]).slice(0, 32) + '…' : '');
    hashLine.style.display = hashes.length ? '' : 'none';
    row.appendChild(hashLine);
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
    row._dlSig = rowSignature(record);
    // In-place progress tick: no node is created or replaced here.
    row._dlUpdate = next => {
      if (row._dlSig !== rowSignature(next)) return false;
      row.dataset.state = next.state || 'running';
      stateLabel.textContent = downloadStateLabel(next);
      const percent = Math.max(0, Math.min(100, Number(next.percent) || 0));
      fill.style.width = percent + '%';
      const text = rowDetailText(next);
      detail.textContent = text;
      detail.style.display = text ? '' : 'none';
      return true;
    };
    return row;
  }

  /* ---- keyed reconciliation ---------------------------------------------- */

  /** Remove a child in both real DOMs and the lightweight test doubles. */
  function detachNode(parent, child) {
    if (!parent || !child) return;
    if (typeof parent.removeChild === 'function') {
      try { if (child.parentNode === parent) parent.removeChild(child); } catch (e) { /* ignore */ }
      return;
    }
    if (Array.isArray(parent.children)) {
      const index = parent.children.indexOf(child);
      if (index >= 0) parent.children.splice(index, 1);
      parent.childElementCount = parent.children.length;
    }
  }

  /** Place `ordered` directly after `anchor` in `parent`, leaving other children in place. */
  function placeChildrenAfter(parent, anchor, ordered) {
    if (typeof parent.insertBefore === 'function' && anchor && anchor.parentNode === parent) {
      let cursor = anchor.nextSibling;
      for (const node of ordered) {
        if (node === cursor) { cursor = cursor.nextSibling; continue; }
        parent.insertBefore(node, cursor || null);
      }
      return;
    }
    if (Array.isArray(parent.children)) {
      const rest = parent.children.filter(child => ordered.indexOf(child) < 0);
      const at = anchor ? rest.indexOf(anchor) : -1;
      rest.splice(at >= 0 ? at + 1 : 0, 0, ...ordered);
      parent.children = rest;
      parent.childElementCount = rest.length;
    }
  }

  /** Put `ordered` children first in `parent`, preserving any extra trailing nodes. */
  function placeChildren(parent, ordered) {
    if (typeof parent.insertBefore === 'function') {
      let cursor = parent.firstChild;
      for (const node of ordered) {
        if (node === cursor) { cursor = cursor.nextSibling; continue; }
        parent.insertBefore(node, cursor || null);
      }
      return;
    }
    if (Array.isArray(parent.children)) {
      const rest = parent.children.filter(child => ordered.indexOf(child) < 0);
      parent.children = ordered.concat(rest);
      parent.childElementCount = parent.children.length;
    }
  }

  /** Reconcile flat task rows inside `container` by jobId, reusing nodes. */
  function reconcileTaskRows(container, rows, list) {
    const wanted = new Set();
    const ordered = [];
    let changed = false;
    for (const record of list || []) {
      if (!record || typeof record !== 'object') continue;
      const key = keyForRecord(record);
      if (wanted.has(key)) continue;
      wanted.add(key);
      let row = rows.get(key);
      if (row && row._dlSig === rowSignature(record)) {
        row._dlUpdate(record);
      } else {
        if (row) detachNode(container, row);
        row = renderTaskRow(record);
        rows.set(key, row);
        changed = true;
      }
      ordered.push(row);
    }
    for (const [key, row] of Array.from(rows)) {
      if (wanted.has(key)) continue;
      detachNode(container, row);
      rows.delete(key);
      changed = true;
    }
    placeChildren(container, ordered);
    return changed;
  }

  /** Clear every child of a container in both real DOMs and test doubles. */
  function clearNode(node) {
    if (!node) return;
    if (typeof node.removeChild === 'function') {
      try { while (node.firstChild) node.removeChild(node.firstChild); } catch (e) { /* ignore */ }
      return;
    }
    if (Array.isArray(node.children)) node.children = [];
    node.childElementCount = 0;
    node.textContent = '';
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

  function renderCollectionGroup(key, list, onToggle) {
    const section = el('div', 'ldp-dl-task ldp-dl-collection');
    section.setAttribute('role', 'listitem');
    section.dataset.collection = key;
    const toggle = el('button', 'ldp-dl-collection-head');
    toggle.type = 'button';
    const caret = el('span', 'ldp-dl-collection-caret', '▸');
    toggle.appendChild(caret);
    const name = el('strong', 'ldp-dl-task-name', '合集');
    toggle.appendChild(name);
    const count = el('span', 'ldp-dl-collection-count', '');
    toggle.appendChild(count);
    const stateLabel = el('span', 'ldp-dl-task-state', '');
    toggle.appendChild(stateLabel);
    toggle.addEventListener('click', () => {
      if (expandedCollections.has(key)) expandedCollections.delete(key);
      else expandedCollections.add(key);
      if (typeof onToggle === 'function') { onToggle(); return; }
      const item = getItem();
      if (item && !item.closed) renderDownloadCenter(item);
      else refresh();
    });
    section.appendChild(toggle);
    const bar = el('div', 'ldp-dl-task-bar');
    const fill = el('i', 'ldp-dl-task-fill');
    fill.style.width = '0%';
    bar.appendChild(fill);
    section.appendChild(bar);
    let items = null;
    let itemRows = new Map();
    section._dlUpdate = nextList => {
      const listNow = Array.isArray(nextList) ? nextList : [];
      const expanded = expandedCollections.has(key);
      const title = String((listNow[0] && listNow[0].collectionTitle) || '合集');
      const summary = summarizeCollection(listNow);
      section.dataset.state = summary.state;
      section.dataset.expanded = expanded ? '1' : '0';
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggle.title = expanded ? '收起合集任务' : '展开查看合集内的 ' + listNow.length + ' 个任务';
      caret.textContent = expanded ? '▾' : '▸';
      name.textContent = title;
      name.title = title;
      count.textContent = listNow.length + ' 项';
      stateLabel.textContent = summary.label;
      fill.style.width = Math.max(0, Math.min(100, Number(summary.percent) || 0)) + '%';
      let changed = false;
      if (expanded) {
        if (!items) {
          items = el('div', 'ldp-dl-collection-items');
          items.setAttribute('role', 'group');
          itemRows = new Map();
          section.appendChild(items);
          changed = true;
        }
        if (reconcileTaskRows(items, itemRows, listNow)) changed = true;
      } else if (items) {
        detachNode(section, items);
        items = null;
        itemRows = new Map();
        changed = true;
      }
      return changed;
    };
    section._dlUpdate(list);
    return section;
  }

  function historySignature(list) {
    return (list || []).map(entry => (entry && typeof entry === 'object')
      ? [entry.id || '', entry.finishedAt || entry.createdAt || '', entry.title || '', entry.qualityLabel || '',
        Array.isArray(entry.files) ? entry.files.length : 0].join('~')
      : '').join('|');
  }

  /**
   * Reconcile the top-level task rows (flat downloads + collection parents)
   * by key.  Existing nodes keep their identity and listeners; only progress
   * text is refreshed in place.
   */
  function reconcileEntries(container, anchor, map, entries, onToggle) {
    const wanted = new Set();
    const ordered = [];
    let changed = false;
    for (const entry of entries) {
      if (entry.group) {
        const key = 'group:' + entry.group.key;
        if (wanted.has(key)) continue;
        wanted.add(key);
        let node = map.get(key);
        if (!node || typeof node._dlUpdate !== 'function') {
          if (node) detachNode(container, node);
          node = renderCollectionGroup(entry.group.key, entry.group.list, onToggle);
          map.set(key, node);
          changed = true;
        } else if (node._dlUpdate(entry.group.list)) {
          changed = true;
        }
        ordered.push(node);
        continue;
      }
      const record = entry.record;
      if (!record || typeof record !== 'object') continue;
      const key = keyForRecord(record);
      if (wanted.has(key)) continue;
      wanted.add(key);
      let row = map.get(key);
      if (row && row._dlSig === rowSignature(record)) {
        row._dlUpdate(record);
      } else {
        if (row) detachNode(container, row);
        row = renderTaskRow(record);
        map.set(key, row);
        changed = true;
      }
      ordered.push(row);
    }
    for (const [key, node] of Array.from(map)) {
      if (wanted.has(key)) continue;
      detachNode(container, node);
      map.delete(key);
      changed = true;
    }
    placeChildrenAfter(container, anchor, ordered);
    return changed;
  }

  function buildDownloadCenterView(item) {
    const body = panelFrame(item, '下载任务', 'close');
    item.ui.panel.classList.add('ldp-download-center-panel');
    const wrap = el('div', 'ldp-download-center');
    wrap.setAttribute('role', 'list');
    const head = el('div', 'ldp-dl-center-head');
    const count = el('span', 'ldp-dl-center-count', '');
    head.appendChild(count);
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
    const empty = el('p', 'ldp-dl-empty', '还没有下载任务。开始下载后，这里会显示进度，并支持取消、重试和打开文件。');
    wrap.appendChild(empty);
    const historySlot = el('div', 'ldp-dl-history-slot');
    wrap.appendChild(historySlot);
    const tools = el('div', 'ldp-dl-center-tools');
    const folderAll = el('button', 'text-button', '打开下载文件夹');
    folderAll.type = 'button';
    folderAll.addEventListener('click', () => revealDownloadFile('', true));
    tools.appendChild(folderAll);
    wrap.appendChild(tools);
    body.appendChild(wrap);
    return {
      item,
      panel: item.ui.panel,
      wrap,
      count,
      empty,
      historySlot,
      rows: new Map(),
      historySig: null
    };
  }

  function updateDownloadCenterView(view) {
    const item = view && view.item;
    if (!item || item.closed) return false;
    let changed = false;
    const list = records();
    const countText = list.length ? list.length + ' 个任务' : '暂无任务';
    if (view.count.textContent !== countText) view.count.textContent = countText;
    const emptyDisplay = list.length ? 'none' : '';
    if (view.empty.style.display !== emptyDisplay) view.empty.style.display = emptyDisplay;
    // Tasks that belong to the same collection fold into one parent row
    // (collapsed by default); single downloads keep their own flat row.
    const entries = [];
    const grouped = new Map();
    for (const record of list) {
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
    const onToggle = () => { updateDownloadCenterView(view); };
    if (reconcileEntries(view.wrap, view.empty, view.rows, entries, onToggle)) changed = true;
    const history = historyList();
    const signature = historySignature(history);
    if (signature !== view.historySig) {
      view.historySig = signature;
      clearNode(view.historySlot);
      view.historySlot.appendChild(renderHistorySection());
      changed = true;
    }
    return changed;
  }

  function renderDownloadCenter(item) {
    if (!item || item.closed) return;
    item.panelMode = 'downloads';
    // Single-layer task window: hide the empty outer window chrome and let the
    // task panel itself fill the window (see .window.download-standalone).
    if (item.ui && item.ui.win) item.ui.win.classList.add('download-standalone');
    const panel = item.ui && item.ui.panel;
    let view = item._dlCenterView || null;
    const reusable = !!view && view.item === item && view.panel === panel && !!view.wrap
      && (typeof panel.contains !== 'function' || panel.contains(view.wrap));
    let changed = true;
    if (reusable) {
      // Subsequent 180 ms progress ticks reconcile rows in place instead of
      // clearing the panel and rebuilding every button on each tick.
      changed = updateDownloadCenterView(view);
    } else {
      view = buildDownloadCenterView(item);
      item._dlCenterView = view;
      updateDownloadCenterView(view);
    }
    item.ui.panel.hidden = false;
    if (item.ui.shield) item.ui.shield.hidden = false;
    if (changed) {
      try { if (window.LinkDragI18N) window.LinkDragI18N.localizeTree(item.ui.panel); } catch (e) { /* ignore */ }
    }
    if (!reusable) {
      try { if (typeof deps.loadHistory === 'function' && !historyList().length) deps.loadHistory(false); } catch (e) { /* ignore */ }
    }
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
