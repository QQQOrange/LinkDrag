/* LinkDrag bootstrap — keeps a ~2 KB listener on every page and loads the
 * full content bundle only when the page is actually used (hover/drag/key or
 * a toolbar/context-menu command).  The full bundle is injected by the
 * background worker via chrome.scripting. */
(() => {
  'use strict';
  if (window.__LPS_BOOTSTRAP_LOADED__) return;
  window.__LPS_BOOTSTRAP_LOADED__ = true;

  let requested = false;
  let requestedAt = 0;
  function ensure(reason) {
    if (window.__LPS_EXTENSION_V21_LOADED__) return;
    const now = Date.now();
    if (requested && now - requestedAt < 4000) return;
    requested = true;
    requestedAt = now;
    try {
      chrome.runtime.sendMessage({ type: 'ldp:ensure-content', reason: String(reason || '') }, () => {
        try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
      });
    } catch (e) { /* extension reloading */ }
  }

  const OPENERS = 'a[href],img,video,picture,canvas';
  let lastPointer = { x: -1, y: -1, target: null };
  const rememberPointer = event => {
    try {
      lastPointer = { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0, target: event.target || null };
    } catch (e) { /* ignore */ }
  };
  const replayHover = () => {
    setTimeout(() => {
      if (!window.__LPS_EXTENSION_V21_LOADED__ || !lastPointer.target || !lastPointer.target.isConnected) return;
      try {
        lastPointer.target.dispatchEvent(new MouseEvent('mouseover', {
          bubbles: true, cancelable: true, view: window,
          clientX: lastPointer.x, clientY: lastPointer.y
        }));
      } catch (e) { /* ignore */ }
    }, 850);
  };
  const onOpenIntent = event => {
    try {
      if (!event || event.defaultPrevented) return;
      rememberPointer(event);
      const target = event.target;
      const overOpener = target && target.closest && target.closest(OPENERS);
      if ((event.type === 'pointerover' || event.type === 'mousedown' || event.type === 'mouseover' || event.type === 'mousemove') && !overOpener) return;
      const first = !requested;
      ensure(event.type);
      if (first) replayHover();
    } catch (e) { /* ignore */ }
  };
  for (const type of ['pointerover', 'mouseover', 'mousemove', 'mousedown', 'touchstart', 'dragstart', 'keydown']) {
    document.addEventListener(type, onOpenIntent, { capture: true, passive: true });
  }

  // Commands from the popup/context menu arrive before the bundle exists.
  // Ask the worker to inject, then replay the same command once the content
  // script has registered its own listener.
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || message.namespace !== 'LPS_EXT') return false;
      if (message.__ldpReplay) return false;
      if (window.__LPS_EXTENSION_V21_LOADED__) return false;
      ensure('command');
      if (message.type === 'ldp:ping') {
        try { sendResponse({ ok: true, ready: true, bootstrap: true, version: '' }); } catch (e) { /* ignore */ }
        return false;
      }
      if (message.type === 'ldp:get-status') {
        try {
          sendResponse({ ok: true, host: location.hostname, enabled: true, sitePaused: false, bootstrap: true, windowCount: 0 });
        } catch (e) { /* ignore */ }
        return false;
      }
      try {
        chrome.runtime.sendMessage({ type: 'ldp:replay-message', message }, () => {
          try { void chrome.runtime.lastError; } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
      try { sendResponse({ ok: true, queued: true, reason: 'loading' }); } catch (e) { /* ignore */ }
      return false;
    });
  } catch (e) { /* ignore */ }
})();
