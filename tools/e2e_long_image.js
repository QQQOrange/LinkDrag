'use strict';
/**
 * Renders an AI summary long image from fixed markdown, saves the PNG to
 * test/long-image.png and checks the markdown layout rules.
 *
 * Usage: node tools/e2e_long_image.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION = path.join(ROOT, 'extension');
const DEBUG_PORT = 9517;
const WEB_PORT = 9521;
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function browserPath() { for (const candidate of BROWSERS) if (fs.existsSync(candidate)) return candidate; throw new Error('no browser'); }

const MARKDOWN = [
  '## 核心观点：AI 通过代码与审判，正在重塑创作边界',
  '',
  '- **Claude Fable 5.2** 引发广泛关注，其核心突破在于实现 AI 不仅能拥有强大的代码能力，更能在复杂场景中直接审阅并输出可执行的产出，这一点值得展开说明。',
  '- 作者通过现实案例对比，呈现了同样问题交给 Gemini 4 Carbon、Fable 5.2 等模型后所生成的差异。',
  '  1. 以实时证据推导模型辅助的价值',
  '  2. 以可扩展的推理能力重塑「手艺人」的边界',
  '  - 嵌套的子项也会正确缩进',
  '',
  '## 惊鸿案例：Fable 5.2 的多模态创作能力',
  '',
  '1. 视频创作：基于 Sora 生成的 4K 片段，配合精准时间轴的剪辑（如 ChatGPT 生成的 4K 视频）',
  '2. 3D 大导演级音：',
  '   - 示意图：用 Adobe 字派 2.0k 参与协调 4800 行 Python 代码，完成「空中巴士 3D 场景」的机械操作流程。',
  '',
  '> 代码作品的价值取决于它的用途——在一切可被编码的世界里，创造力的边界正被重新定义。',
  '',
  '### 底层逻辑：代码是数字世界的通用语言',
  '',
  '| 维度 | 传统方式 | 代码方式 |',
  '| :--- | :---: | ---: |',
  '| 成本 | 高（需要人力与时间） | 低（一次性投入） |',
  '| 可复用性 | 几乎为零 | 一次编写、反复调用 |',
  '| 迭代速度 | 依赖人工排期 | 分钟级 |',
  '',
  '这句话常被引用：`snake_case` 与 `2*3` 都不该被吃掉，**加粗**也要正确。',
  '',
  '```',
  'function build(page) {',
  '  return page.map(item => item.id);',
  '}',
  '```',
  '',
  '---',
  '',
  '最后，我们用一句话收尾：AI 让人类从繁复的劳作中解放出来。'
].join('\n');

const PAYLOAD = {
  title: 'Claude Fable 5.2 证明了，AI 可以靠代码吞吃一切。- 知乎',
  originalUrl: 'https://zhuanlan.zhihu.com/p/123456',
  aiAnswer: MARKDOWN,
  type: 'text'
};

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  };
  return {
    ws,
    ready: new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }),
    send(method, params) {
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => reject(new Error('timeout ' + method)), 90000);
        pending.set(requestId, {
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }
        });
        ws.send(JSON.stringify({ id: requestId, method, params: params || {} }));
      });
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 400));
      return result.result ? result.result.value : undefined;
    }
  };
}

async function targets() { return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json(); }

async function main() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><meta charset="utf-8"><title>long image</title><body style="font:16px sans-serif">sample page</body>');
  });
  await new Promise(resolve => server.listen(WEB_PORT, '127.0.0.1', resolve));

  const profile = path.join(os.tmpdir(), 'linkdrag-long-' + Date.now().toString(36));
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(browserPath(), [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900',
    `--load-extension=${EXTENSION}`, `--disable-extensions-except=${EXTENSION}`, 'about:blank'
  ], { stdio: 'ignore' });

  let passed = 0;
  const check = (ok, message, detail) => {
    if (ok) { passed += 1; console.log('PASS ' + message); }
    else console.log('FAIL ' + message + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  };

  try {
    for (let attempt = 0; attempt < 60; attempt++) { try { await targets(); break; } catch (e) { await sleep(300); } }
    await sleep(1200);
    let worker = null;
    for (const target of await targets()) {
      if (target.type !== 'service_worker' || !String(target.url).startsWith('chrome-extension://')) continue;
      const conn = connect(target.webSocketDebuggerUrl);
      await conn.ready;
      await conn.send('Runtime.enable').catch(() => {});
      try { if (await conn.evaluate('chrome.runtime.getManifest().name') === 'LinkDrag') { worker = conn; break; } } catch (e) { /* ignore */ }
    }
    if (!worker) throw new Error('extension not loaded');

    const target = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?` + encodeURIComponent(`http://127.0.0.1:${WEB_PORT}/`), { method: 'PUT' })).json();
    await sleep(2600);
    const page = connect(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Runtime.enable').catch(() => {});
    await page.send('Browser.grantPermissions', {
      origin: `http://127.0.0.1:${WEB_PORT}`,
      permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
    }).catch(() => {});
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await sleep(1000);

    const tabId = await worker.evaluate(`new Promise(resolve => chrome.tabs.query({}, tabs => {
      const tab = (tabs || []).find(item => item.url && item.url.indexOf('127.0.0.1:${WEB_PORT}') >= 0);
      resolve(tab ? tab.id : -1);
    }))`);
    check(Number.isInteger(tabId) && tabId > 0, 'the sample tab is found', tabId);

    const markdownJson = JSON.stringify(MARKDOWN);
    const payloadJson = JSON.stringify(PAYLOAD);
    const rendered = await worker.evaluate(`(async () => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: ${tabId}, frameIds: [0] },
        func: (markdown, payload) => {
          try {
          if (!window.__LPS_TEST__) return { ok: false, reason: 'no-hook', keys: Object.keys(window).filter(key => key.indexOf('LPS') >= 0) };
          const blocks = window.__LPS_TEST__.summaryLongImageBlocks(markdown);
          window.__LPS_TEST__.exportSummaryLongImage(payload, 'text');
          return {
            ok: true,
            kinds: blocks.map(block => block.type + (block.ordinal ? block.ordinal : '') + (block.depth ? '@' + block.depth : '')),
            listTexts: blocks.filter(block => block.type === 'li').slice(0, 3).map(block => block.text.slice(0, 24)),
            paragraph: String((blocks.find(block => block.type === 'p' && block.text.indexOf('snake') >= 0) || {}).text || '')
          };
          } catch (error) { return { ok: false, reason: 'throw', detail: String((error && error.stack) || error).slice(0, 300) }; }
        },
        args: [${markdownJson}, ${payloadJson}]
      });
      if (!results || !results[0] || !results[0].result) {
        return { ok: false, reason: 'empty', raw: JSON.stringify(results || null).slice(0, 300) };
      }
      return results[0].result;
    })().catch(error => ({ ok: false, reason: 'throw', detail: String((error && error.message) || error) }))`);

    const parsed = rendered && rendered.ok ? rendered : null;
    check(!!parsed, 'the long-image parser runs in the content world', rendered);
    check(!!parsed && parsed.kinds.includes('li1@1'), 'nested list depth is parsed', parsed && parsed.kinds);
    check(!!parsed && parsed.listTexts.every(text => text.indexOf('*') < 0), 'inline emphasis markers are stripped', parsed && parsed.listTexts);
    check(!!parsed && parsed.paragraph.indexOf('snake_case') >= 0 && parsed.paragraph.indexOf('2*3') >= 0,
      'identifiers and maths survive markdown stripping', parsed && parsed.paragraph);

    await sleep(4200);
    const downloads = await worker.evaluate(`new Promise(resolve => chrome.downloads.search({ limit: 4, orderBy: ['-startTime'] }, items => resolve((items || []).map(item => ({ name: String(item.filename || ''), state: item.state })))))`);
    const clip = await page.evaluate(`(async () => {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.indexOf('image/') !== 0) continue;
            const blob = await item.getType(type);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let binary = '';
            for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
            return { type: type, data: btoa(binary) };
          }
        }
        return { type: '' };
      } catch (error) { return { type: '', error: String((error && error.message) || error) }; }
    })()`);
    check(!!clip && /^image\//.test(String(clip.type || '')), 'the long image is on the clipboard', { clip: clip && (clip.error || clip.type), downloads });
    if (clip && clip.data) {
      const buffer = Buffer.from(clip.data, 'base64');
      fs.writeFileSync(path.join(ROOT, 'test', 'long-image.png'), buffer);
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      check(width === 2160, 'the long image is 1080 CSS px wide at 2x', { width });
      check(height > 2000, 'the long image is taller than a screen', { height });
    }
  } catch (error) {
    console.error('LONG IMAGE E2E ERROR', (error && error.stack) || error);
    process.exitCode = 1;
  } finally {
    try { child.kill(); } catch (e) { /* ignore */ }
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { server.close(); } catch (e) { /* ignore */ }
  }
  console.log('\n' + passed + ' checks passed');
  if (passed < 7) process.exitCode = 1;
}

main();
