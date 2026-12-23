/* LinkDrag command palette and site diagnostics — injected only when one
 * of those tools is opened. */
(() => {
  'use strict';
  const deps = window.__LPS_TP_DEPS__;
  if (!deps) return;
  const {
    getShell, ensureShell, el, openWindow, panelFrame, T, toastStandalone,
    requestSiteDescriptor, getSiteHookRequested, getDiagnosticStats,
    openPageSummary, summarizeSelection, openPageOrMediaSummary,
    openDownloadDialog, openDownloadCenter, openSummaryLibrary, captureFullPageScreenshot,
    openSettingsStandalone, openHelpStandalone
  } = deps;

  function openSiteDiagnostics() {
    const item = openWindow('', '站点解析诊断', null, undefined, { bare: true });
    if (!item) return null;
    item.summaryProtected = true;
    const draw = () => {
      if (item.closed) return;
      const body = panelFrame(item, '站点解析诊断', 'close');
      body.classList.add('ldp-diag');
      const card = el('div', 'ldp-diag-card');
      const rows = [
        ['当前地址', location.href],
        ['站点 Hook', getSiteHookRequested() ? '已请求注入' : '未注入'],
        ['解析状态', getDiagnosticStats().ok ? '成功' : (getDiagnosticStats().at ? '失败' : '尚未解析')],
        ['耗时', getDiagnosticStats().duration ? getDiagnosticStats().duration + ' ms' : '—'],
        ['媒体候选', String(getDiagnosticStats().candidates || 0)],
        ['可选轨道', String((getDiagnosticStats().options || []).length)],
        ['错误', getDiagnosticStats().error || '—']
      ];
      for (const [label, value] of rows) {
        const row = el('div', 'ldp-diag-row');
        row.appendChild(el('span', 'ldp-diag-label', label));
        row.appendChild(el('span', 'ldp-diag-value', String(value)));
        card.appendChild(row);
      }
      body.appendChild(card);
      if ((getDiagnosticStats().options || []).length) {
        const list = el('div', 'ldp-diag-options');
        for (const option of getDiagnosticStats().options) {
          list.appendChild(el('span', 'ldp-diag-chip', String(option.kind || 'media') + ' · ' + String(option.label || option.height || option.ext || '') + (option.merge ? ' · 合并' : '')));
        }
        body.appendChild(list);
      }
      const pre = el('pre', 'ldp-diag-json', JSON.stringify(getDiagnosticStats(), null, 2));
      body.appendChild(pre);
      const actions = el('div', 'ldp-dl-center-tools');
      const refresh = el('button', 'text-button', '重新检测');
      refresh.type = 'button';
      refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        try { await requestSiteDescriptor(item, { force: true }); } catch (e) { /* ignore */ }
        refresh.disabled = false;
        draw();
      });
      const copy = el('button', 'text-button', '复制诊断信息');
      copy.type = 'button';
      copy.addEventListener('click', () => {
        const ok = T.copy(JSON.stringify({ url: location.href, ua: navigator.userAgent, stats: getDiagnosticStats() }, null, 2));
        toastStandalone(ok ? '诊断信息已复制' : '复制失败');
      });
      actions.appendChild(refresh); actions.appendChild(copy);
      body.appendChild(actions);
      try { if (window.LinkDragI18N) window.LinkDragI18N.localizeTree(item.ui.panel); } catch (e) { /* ignore */ }
    };
    draw();
    requestSiteDescriptor(item, { force: true }).then(() => { if (!item.closed) draw(); }).catch(() => { if (!item.closed) draw(); });
    return item;
  }

  function openCommandPalette() {
    try { if (!getShell() || !getShell().host || !getShell().host.isConnected) ensureShell(); } catch (e) { /* ignore */ }
    const root = getShell() && getShell().root;
    if (!root) return false;
    const old = root.querySelector('.ldp-cmd-backdrop');
    if (old) old.remove();
    const commands = [
      { label: '总结当前网页', hint: 'AI 总结', run: () => openPageSummary() },
      { label: '总结选中内容', hint: '只总结选中的文字', run: () => summarizeSelection() },
      { label: '音视频总结', hint: '字幕 / ASR', run: () => openPageOrMediaSummary() },
      { label: '下载页面视频', hint: '打开下载弹层', run: () => openDownloadDialog(null, 'video') },
      { label: '下载任务中心', hint: '进度 / 取消 / 重试', run: () => openDownloadCenter() },
      { label: '站点解析诊断', hint: 'Hook / 轨道 / 错误', run: () => openSiteDiagnostics() },
      { label: '整页长截图', hint: '从头到尾截成一张长图', run: () => captureFullPageScreenshot() },
      { label: '总结历史', hint: '搜索 / 导出 Markdown', run: () => openSummaryLibrary() },
      { label: '打开设置', hint: 'LinkDrag 设置', run: () => openSettingsStandalone() },
      { label: '使用说明', hint: '快捷键与功能', run: () => openHelpStandalone() }
    ];
    const backdrop = el('div', 'ldp-cmd-backdrop');
    const box = el('div', 'ldp-cmd-box');
    const input = el('input', 'ldp-cmd-input');
    input.type = 'text';
    input.placeholder = '搜索命令：总结 / 下载 / 诊断 / 设置…';
    const list = el('div', 'ldp-cmd-list');
    let filtered = commands.slice();
    let active = 0;
    const close = () => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const run = command => {
      close();
      setTimeout(() => {
        try { const result = command.run(); if (result && result.catch) result.catch(() => {}); }
        catch (e) { toastStandalone('命令执行失败：' + String((e && e.message) || e)); }
      }, 0);
    };
    const render = () => {
      list.textContent = '';
      filtered.forEach((command, index) => {
        const button = el('button', 'ldp-cmd-item');
        button.type = 'button';
        button.dataset.active = index === active ? 'true' : 'false';
        button.appendChild(el('span', 'ldp-cmd-label', command.label));
        button.appendChild(el('span', 'ldp-cmd-hint', command.hint));
        button.addEventListener('click', () => run(command));
        button.addEventListener('pointerenter', () => { active = index; render(); });
        list.appendChild(button);
      });
      if (!filtered.length) list.appendChild(el('div', 'ldp-cmd-empty', '没有匹配的命令'));
    };
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key === 'ArrowDown') { event.preventDefault(); active = Math.min(filtered.length - 1, active + 1); render(); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); active = Math.max(0, active - 1); render(); return; }
      if (event.key === 'Enter') { event.preventDefault(); if (filtered[active]) run(filtered[active]); }
    };
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      filtered = commands.filter(command => (command.label + ' ' + command.hint).toLowerCase().includes(query));
      active = 0;
      render();
    });
    backdrop.addEventListener('pointerdown', event => { if (event.target === backdrop) close(); });
    document.addEventListener('keydown', onKey, true);
    box.appendChild(input);
    box.appendChild(list);
    backdrop.appendChild(box);
    root.appendChild(backdrop);
    try { if (window.LinkDragI18N) window.LinkDragI18N.localizeTree(backdrop); } catch (e) { /* ignore */ }
    render();
    setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 0);
    return true;
  }



  window.__LPS_TP__ = { openCommandPalette, openSiteDiagnostics };
})();
