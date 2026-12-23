'use strict';
/**
 * Summary timestamps are labels for the text that those seconds actually
 * cover.  A timestamp written inside a sentence must move in front of that
 * sentence, and a paragraph carrying several timestamps must be split so
 * each segment starts with its own time — never all times piled up at the
 * top of the paragraph, and never a time left in the middle of its text.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const formatSource = fs.readFileSync(path.join(ROOT, 'extension', 'ai-summary-format.js'), 'utf8');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

/* -------------------------------------------------------------------------- */
/* tiny DOM                                                                   */
/* -------------------------------------------------------------------------- */

function hasClass(node, name) {
  return String(node.className || '').split(/\s+/).indexOf(name) >= 0;
}

function matchesSelector(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  return selector.split(',').some(raw => {
    const part = raw.trim();
    if (!part) return false;
    if (part.charAt(0) === '.') return hasClass(node, part.slice(1));
    return String(node.tagName || '').toUpperCase() === part.toUpperCase();
  });
}

function makeTextNode(value) {
  const node = {
    nodeType: 3,
    nodeValue: value == null ? '' : String(value),
    parentNode: null,
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; },
    get textContent() { return this.nodeValue; },
    cloneNode() { return makeTextNode(this.nodeValue); }
  };
  return node;
}

function makeElement(tag) {
  const node = {
    nodeType: 1,
    tagName: String(tag || 'DIV').toUpperCase(),
    childNodes: [],
    parentNode: null,
    className: '',
    title: '',
    type: '',
    dataset: {},
    attributes: {},
    listeners: {},
    _text: null,
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; },
    get firstChild() { return this.childNodes[0] || null; },
    get children() { return this.childNodes.filter(child => child.nodeType === 1); },
    get textContent() {
      if (this._text != null && !this.childNodes.length) return this._text;
      return this.childNodes.map(child => child.textContent || '').join('');
    },
    set textContent(value) {
      this.childNodes.forEach(child => { child.parentNode = null; });
      this.childNodes = [];
      this._text = value == null ? '' : String(value);
    },
    appendChild(child) {
      return this.insertBefore(child, null);
    },
    insertBefore(child, ref) {
      if (child.nodeType === 11) {
        const moving = child.childNodes.slice();
        for (const item of moving) this.insertBefore(item, ref);
        return child;
      }
      const existing = this.childNodes.indexOf(child);
      if (existing >= 0) this.childNodes.splice(existing, 1);
      child.parentNode = this;
      if (ref == null) {
        this.childNodes.push(child);
      } else {
        const at = this.childNodes.indexOf(ref);
        if (at < 0) this.childNodes.push(child);
        else this.childNodes.splice(at, 0, child);
      }
      return child;
    },
    replaceChild(next, old) {
      const at = this.childNodes.indexOf(old);
      if (at < 0) return old;
      next.parentNode = this;
      this.childNodes.splice(at, 1, next);
      old.parentNode = null;
      return old;
    },
    removeChild(child) {
      const at = this.childNodes.indexOf(child);
      if (at >= 0) this.childNodes.splice(at, 1);
      child.parentNode = null;
      return child;
    },
    cloneNode() {
      const copy = makeElement(this.tagName);
      copy.className = this.className;
      copy.title = this.title;
      copy.type = this.type;
      copy.dataset = Object.assign({}, this.dataset);
      copy.attributes = Object.assign({}, this.attributes);
      return copy;
    },
    matches(selector) { return matchesSelector(this, selector); },
    closest(selector) {
      let current = this;
      while (current) {
        if (current.nodeType === 1 && matchesSelector(current, selector)) return current;
        current = current.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const found = [];
      const walk = parent => {
        for (const child of parent.childNodes) {
          if (child.nodeType !== 1) continue;
          if (matchesSelector(child, selector)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    classList: {
      add() {}, remove() {}, contains(name) { return hasClass(this._owner || {}, name); }
    }
  };
  return node;
}

function makeDocument() {
  return {
    createElement: tag => makeElement(tag),
    createTextNode: value => makeTextNode(value),
    createDocumentFragment: () => ({
      nodeType: 11,
      childNodes: [],
      appendChild(child) { this.childNodes.push(child); return child; }
    })
  };
}

function el(tag, ...children) {
  const node = makeElement(tag);
  for (const child of children) {
    if (typeof child === 'string') node.appendChild(makeTextNode(child));
    else node.appendChild(child);
  }
  return node;
}

function loadFormatter() {
  const document = makeDocument();
  const window = {
    __LPS_SF_DEPS__: {
      toast() {},
      findActiveVideoElement() { return null; },
      collectSummaryHeadings() { return []; }
    }
  };
  const context = vm.createContext({
    window,
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(formatSource, context, { filename: 'ai-summary-format.js' });
  return window.__LPS_SF__;
}

function decorate(out, cues) {
  const formatter = loadFormatter();
  const item = { videoState: { transcriptCues: cues, transcriptDuration: 300 } };
  formatter.decorateSummaryTimestamps(item, out);
  return out;
}

const CUES = [
  { start: 12, end: 16, text: '作者先回顾了行业过去一年的变化' },
  { start: 90, end: 95, text: '接着他指出三个关键趋势' }
];

function chipSeconds(node) {
  return node.querySelectorAll('.md-time').map(chip => chip.dataset.seconds);
}

function ownText(node) {
  return node.childNodes.filter(child => child.nodeType === 3).map(child => child.nodeValue).join('');
}

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

test('a timestamp inside a sentence moves to the front of that sentence', () => {
  const p = el('p', '作者回顾了[00:12]过去一年的行业变化。');
  const out = el('div', p);
  decorate(out, CUES);
  assert.equal(out.children.length, 1, 'single-sentence paragraph stays one block');
  const next = out.children[0];
  assert.equal(next.firstChild.className, 'md-time');
  assert.equal(next.firstChild.dataset.seconds, '12');
  assert.equal(ownText(next), '作者回顾了过去一年的行业变化。');
});

test('each timestamped sentence becomes its own segment starting with its time', () => {
  const p = el('p', '作者先回顾了行业变化。[00:12] 接着他指出三个趋势。[01:30] 最后给出建议。');
  const out = el('div', p);
  decorate(out, CUES);
  const blocks = out.children;
  assert.equal(blocks.length, 3, 'one segment per timestamped sentence plus leading prose');
  // Leading unlabeled sentence stays untouched without dragging times to its top.
  assert.deepEqual(chipSeconds(blocks[0]), []);
  assert.equal(ownText(blocks[0]).trim(), '作者先回顾了行业变化。');
  // Each 10-second chunk is led by its own timestamp, never all times together.
  assert.deepEqual(chipSeconds(blocks[1]), ['12']);
  assert.equal(blocks[1].firstChild.className, 'md-time');
  assert.equal(ownText(blocks[1]).trim(), '接着他指出三个趋势。');
  assert.deepEqual(chipSeconds(blocks[2]), ['90']);
  assert.equal(blocks[2].firstChild.className, 'md-time');
  assert.equal(ownText(blocks[2]).trim(), '最后给出建议。');
});

test('a trailing citation time is moved to the start of its own sentence', () => {
  const p = el('p', '作者介绍了三个趋势。[00:12]');
  const out = el('div', p);
  decorate(out, CUES);
  assert.equal(out.children.length, 1);
  const next = out.children[0];
  assert.deepEqual(chipSeconds(next), ['12']);
  assert.equal(next.firstChild.className, 'md-time');
  assert.equal(ownText(next), '作者介绍了三个趋势。');
  assert.equal(ownText(next).indexOf('['), -1);
});

test('mid-sentence time in a multi-sentence paragraph splits at its sentence', () => {
  const p = el('p', '开场白先介绍背景。作者认为[00:12]人工智能会改变行业。最后是总结。');
  const out = el('div', p);
  decorate(out, CUES);
  const blocks = out.children;
  assert.equal(blocks.length, 2);
  assert.deepEqual(chipSeconds(blocks[0]), []);
  assert.equal(ownText(blocks[0]).trim(), '开场白先介绍背景。');
  assert.deepEqual(chipSeconds(blocks[1]), ['12']);
  assert.equal(blocks[1].firstChild.className, 'md-time');
  // Later unlabeled sentences stay with the timestamped segment above them.
  assert.equal(ownText(blocks[1]).trim(), '作者认为人工智能会改变行业。最后是总结。');
});

test('heading timestamps lead the heading instead of sitting inside it', () => {
  const h2 = el('h2', '核心观点[01:30]');
  const out = el('div', h2);
  decorate(out, CUES);
  assert.equal(out.children.length, 1);
  const next = out.children[0];
  assert.deepEqual(chipSeconds(next), ['90']);
  assert.equal(next.firstChild.className, 'md-time');
  assert.equal(ownText(next), '核心观点');
});

test('inline formatting survives the split and nested li > p keeps its own text', () => {
  const strong = el('strong', '重点：');
  const p = el('p', strong, '第一句。[00:12] 第二句。');
  const out = el('div', p);
  decorate(out, CUES);
  assert.equal(out.children.length, 2);
  assert.equal(out.children[0].querySelector('strong').textContent, '重点：');
  assert.deepEqual(chipSeconds(out.children[0]), []);
  assert.equal(out.children[0].textContent.trim(), '重点：第一句。');
  assert.deepEqual(chipSeconds(out.children[1]), ['12']);
  assert.equal(ownText(out.children[1]).trim(), '第二句。');

  const nestedP = el('p', '嵌套段落里写了[00:12]时间戳');
  const li = el('li', nestedP);
  const nested = el('div', el('ul', li));
  decorate(nested, CUES);
  const nextP = nested.querySelector('p');
  assert.ok(nextP, 'nested p is still there');
  assert.equal(nextP.firstChild.className, 'md-time');
  assert.deepEqual(chipSeconds(nextP), ['12']);
  assert.equal(ownText(nextP), '嵌套段落里写了时间戳');
});

test('fabricated mid-sentence timestamps are dropped instead of left in the prose', () => {
  const p = el('p', '这段话没有对应字幕[09:59]因此时间不可信。');
  const out = el('div', p);
  decorate(out, CUES);
  const blocks = out.children;
  assert.equal(blocks.length, 1);
  assert.deepEqual(chipSeconds(blocks[0]), []);
  assert.equal(ownText(blocks[0]), '这段话没有对应字幕因此时间不可信。');
});

test('prompts and decorator keep timestamps at the start of their own segment', () => {
  assert.match(background, /句首标注时间戳（如 \[03:12\]）/);
  assert.doesNotMatch(background, /句末标注时间戳/);
  assert.match(background, /时间只能放在标题或段落的最前面，不要写在句子或段落中间/);
  assert.match(CONTENT, /时间只能放在标题或段落的最前面，不要写在句子或段落中间/);
  assert.match(formatSource, /function summarySentenceSpans\(text\)/);
  assert.match(formatSource, /segments = \[\{ chips: headChips, start: 0, end: cleanText\.length \}\];/);
  assert.match(formatSource, /parentNode\.insertBefore\(buildShell\(segment\), block\);/);
  assert.match(formatSource, /parentNode\.removeChild\(block\);/);
});

test('a missing duration falls back to the last cue so late sections still get a time', () => {
  const formatter = loadFormatter();
  const cues = [
    { start: 0, end: 10, text: '开场先介绍背景' },
    { start: 600, end: 720, text: '后半段讨论具体做法' }
  ];
  const out = el('div', el('h2', '后半段讨论[10:00]'), el('h3', '还没标注时间的小节'));
  formatter.decorateSummaryTimestamps({ videoState: { transcriptCues: cues, transcriptDuration: 0 } }, out);
  const headings = out.children;
  assert.equal(headings.length, 2);
  assert.deepEqual(chipSeconds(headings[0]), ['600']);
  const late = chipSeconds(headings[1]);
  assert.equal(late.length, 1, 'late section must still receive a derived chip');
  assert.ok(Number(late[0]) > 600, 'derived chip must sit inside the fallback duration');
  assert.ok(Number(late[0]) <= 720);
});
