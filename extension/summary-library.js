/* LinkDrag summary library — history, Markdown export and third-party
 * destinations.  Injected only when the user opens the library. */
(() => {
  'use strict';
  const deps = window.__LPS_SL_DEPS__;
  if (!deps) return;
  const {
    el, panelFrame, openWindow, downloadBlob, clampDownloadName, toastStandalone, exportSummaryLongImageRecord,
    summaryMarkdownDocument, summaryHistoryList, writeStore, SUMMARY_HISTORY_KEY, deleteSummaryRecord,
    markdownToHtml, T, settings, EXT
  } = deps;

  function exportSummaryRecord(record) {
    const name = clampDownloadName(record && record.title, 'summary') + '.md';
    const ok = downloadBlob(new Blob([summaryMarkdownDocument(record || {})], { type: 'text/markdown;charset=utf-8' }), name);
    if (ok) toastStandalone('Markdown 已开始下载');
    return ok;
  }

  function sendSummaryToWebhook(record) {
    const url = String(settings.exportWebhook || '').trim();
    if (!/^https?:\/\//i.test(url)) { toastStandalone('请先在设置里填写 Webhook 地址'); return; }
    if (!EXT || !EXT.runtime) { toastStandalone('当前环境不支持 Webhook'); return; }
    EXT.runtime.sendMessage({ namespace: 'LPS_EXT', type: 'ldp:exportWebhook', url, payload: {
      title: record.title, url: record.url, date: record.date, markdown: record.answer, generator: 'LinkDrag'
    } }, reply => {
      try { void EXT.runtime.lastError; } catch (e) { /* ignore */ }
      toastStandalone(reply && reply.ok ? '已发送到 Webhook' : 'Webhook 发送失败');
    });
  }

  function sendSummaryToNotion(record) {
    if (!settings.notionToken || !settings.notionDatabaseId) { toastStandalone('请先在设置里填写 Notion Token 和数据库 ID'); return; }
    EXT.runtime.sendMessage({ namespace: 'LPS_EXT', type: 'ldp:notionExport', token: settings.notionToken, databaseId: settings.notionDatabaseId, record }, reply => {
      try { void EXT.runtime.lastError; } catch (e) { /* ignore */ }
      toastStandalone(reply && reply.ok ? '已保存到 Notion' : ('Notion 保存失败：' + String((reply && (reply.detail || reply.reason)) || '未知原因')));
    });
  }

  function sendSummaryToReadwise(record) {
    if (!settings.readwiseToken) { toastStandalone('请先在设置里填写 Readwise Token'); return; }
    EXT.runtime.sendMessage({ namespace: 'LPS_EXT', type: 'ldp:readwiseExport', token: settings.readwiseToken, record }, reply => {
      try { void EXT.runtime.lastError; } catch (e) { /* ignore */ }
      toastStandalone(reply && reply.ok ? '已保存到 Readwise' : ('Readwise 保存失败：' + String((reply && (reply.detail || reply.reason)) || '未知原因')));
    });
  }

  function openInObsidian(record) {
    try {
      const name = String(record.title || 'summary').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'summary';
      const content = summaryMarkdownDocument(record);
      const uri = 'obsidian://new?file=' + encodeURIComponent(name) + '&content=' + encodeURIComponent(content.slice(0, 12000));
      const link = document.createElement('a');
      link.href = uri;
      link.style.display = 'none';
      (document.body || document.documentElement).appendChild(link);
      link.click();
      link.remove();
      toastStandalone('已尝试在 Obsidian 中新建笔记');
    } catch (e) { toastStandalone('打开 Obsidian 失败'); }
  }

  function openSummaryRecord(parent, record) {
    if (!parent || parent.closed) return;
    const body = panelFrame(parent, record.title || '总结历史', 'closePanel');
    body.classList.add('ldp-history-detail');
    const meta = el('div', 'ldp-history-meta', (record.type === 'video' ? '视频' : record.type === 'media' ? '音视频' : '网页') + ' · ' + String(record.date || '').slice(0, 19).replace('T', ' '));
    body.appendChild(meta);
    const link = el('a', 'ldp-history-link', record.url || '');
    if (record.url) { link.href = record.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    body.appendChild(link);
    const answer = el('div', 'markdown ldp-history-answer summary-answer-card');
    answer.innerHTML = markdownToHtml(record.answer || '');
    body.appendChild(answer);
    const tools = el('div', 'ldp-dl-center-tools');
    const copy = el('button', 'text-button', '复制 Markdown');
    copy.type = 'button';
    copy.addEventListener('click', () => toastStandalone(T.copy(summaryMarkdownDocument(record)) ? '已复制 Markdown' : '复制失败'));
    const save = el('button', 'text-button', '导出 .md');
    save.type = 'button';
    save.addEventListener('click', () => exportSummaryRecord(record));
    const obsidian = el('button', 'text-button', '在 Obsidian 打开');
    obsidian.type = 'button';
    obsidian.addEventListener('click', () => openInObsidian(record));
    const webhook = el('button', 'text-button', '发送到 Webhook');
    webhook.type = 'button';
    webhook.addEventListener('click', () => sendSummaryToWebhook(record));
    const notion = el('button', 'text-button', '保存到 Notion');
    notion.type = 'button';
    notion.addEventListener('click', () => sendSummaryToNotion(record));
    const readwise = el('button', 'text-button', '保存到 Readwise');
    readwise.type = 'button';
    readwise.addEventListener('click', () => sendSummaryToReadwise(record));
    const back = el('button', 'text-button', '返回列表');
    back.type = 'button';
    back.addEventListener('click', () => openSummaryLibrary());
    tools.appendChild(copy); tools.appendChild(save); tools.appendChild(obsidian); tools.appendChild(webhook); tools.appendChild(notion); tools.appendChild(readwise); tools.appendChild(back);
    body.appendChild(tools);
  }

  function openSummaryLibrary() {
    const item = openWindow('', '总结历史', null, undefined, { bare: true });
    if (!item) return null;
    item.summaryProtected = true;
    const draw = query => {
      if (item.closed) return;
      const body = panelFrame(item, '总结历史', 'close');
      body.classList.add('ldp-history');
      const input = el('input', 'ldp-history-search');
      input.type = 'search';
      input.placeholder = '搜索标题或网址…';
      input.value = query || '';
      input.addEventListener('input', () => draw(input.value.trim().toLowerCase()));
      body.appendChild(input);
      const list = summaryHistoryList();
      const filtered = query ? list.filter(record => (record.title + ' ' + record.url).toLowerCase().includes(query)) : list;
      if (!filtered.length) {
        body.appendChild(el('p', 'ldp-dl-empty', list.length ? '没有匹配的总结。' : '还没有保存的总结。生成一次网页/视频总结后会自动出现在这里。'));
        return;
      }
      for (const record of filtered) {
        const row = el('button', 'ldp-history-row');
        row.type = 'button';
        row.appendChild(el('strong', 'ldp-history-title', record.title || '未命名总结'));
        row.appendChild(el('span', 'ldp-history-sub', (record.type === 'video' ? '视频' : record.type === 'media' ? '音视频' : '网页') + ' · ' + String(record.date || '').slice(0, 10)));
        row.addEventListener('click', () => openSummaryRecord(item, record));
        const del = el('button', 'ldp-history-del', '删除');
        del.type = 'button';
        del.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (typeof deleteSummaryRecord === 'function') {
            deleteSummaryRecord(record.id);
          } else {
            writeStore(SUMMARY_HISTORY_KEY, summaryHistoryList().filter(entry => entry.id !== record.id));
          }
          draw(query);
        });
        row.appendChild(del);
        body.appendChild(row);
      }
      const tools = el('div', 'ldp-dl-center-tools');
      const exportAll = el('button', 'text-button', '导出全部（JSON）');
      exportAll.type = 'button';
      exportAll.addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
        downloadBlob(blob, 'LinkDrag-summaries.json');
      });
      tools.appendChild(exportAll);
      body.appendChild(tools);
      item.ui.panel.hidden = false;
      if (item.ui.shield) item.ui.shield.hidden = false;
      try { if (window.LinkDragI18N) window.LinkDragI18N.localizeTree(item.ui.panel); } catch (e) { /* ignore */ }
    };
    item._renderSummaryLibrary = draw;
    draw('');
    return item;
  }



  window.__LPS_SL__ = { openSummaryLibrary, exportSummaryRecord };
})();
