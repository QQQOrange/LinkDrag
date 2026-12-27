'use strict';
/**
 * Douyin-style AI summary layout:
 *   1) the paragraph before the first heading is an overview card
 *      ("这个视频大概讲了什么", <= 200 characters),
 *   2) every auto chapter (heading + its blocks) becomes a segment card whose
 *      heading carries the clickable timestamp chip.
 * Article/plain answers keep their flat DOM, and streaming stays flat until the
 * final render.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const formatSource = fs.readFileSync(path.join(ROOT, 'extension', 'ai-summary-format.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

/* -------------------------------------------------------------------------- */
/* tiny DOM                                                                    */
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
  return {
    nodeType: 3,
    nodeValue: value == null ? '' : String(value),
    parentNode: null,
    get textContent() { return this.nodeValue; },
    cloneNode() { return makeTextNode(this.nodeValue); }
  };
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
      // Moving a node between parents detaches it from its previous parent,
      // like the real DOM (the card pass moves headings into <section>s).
      if (child.parentNode && child.parentNode !== this && child.parentNode.childNodes) {
        const old = child.parentNode.childNodes.indexOf(child);
        if (old >= 0) child.parentNode.childNodes.splice(old, 1);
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
      copy.textContent = this._text;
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
    classList: { add() {}, remove() {}, contains() { return false; } }
  };
  return node;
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
  const document = {
    createElement: tag => makeElement(tag),
    createTextNode: value => makeTextNode(value)
  };
  const window = {
    __LPS_SF_DEPS__: {
      toast() {},
      findActiveVideoElement() { return null; },
      collectSummaryHeadings() { return []; }
    }
  };
  const context = vm.createContext({ window, document, setTimeout, clearTimeout });
  vm.runInContext(formatSource, context, { filename: 'ai-summary-format.js' });
  return window.__LPS_SF__;
}

function decorate(out, cues) {
  const formatter = loadFormatter();
  formatter.decorateSummaryTimestamps({ videoState: { transcriptCues: cues || [], transcriptDuration: 300 } }, out);
  return out;
}

const CUES = [
  { start: 5, end: 9, text: '开场先介绍这个视频的主题' },
  { start: 65, end: 70, text: '第一部分讲行业背景' },
  { start: 180, end: 190, text: '第二部分讲具体做法' }
];

function buildVideoCard() {
  const out = el('div',
    el('p', '这个视频主要讲了三件事：行业背景、具体做法和最后的结论。'),
    el('h2', '[01:05] 行业背景'),
    el('p', '这一段介绍了行业过去一年的变化。'),
    el('h2', '[03:00] 具体做法'),
    el('p', '这一段给出了三个可执行的步骤。')
  );
  out.className = 'video-summary-answer markdown summary-answer-card';
  return out;
}

/* -------------------------------------------------------------------------- */
/* tests                                                                       */
/* -------------------------------------------------------------------------- */

test('a video summary becomes an overview card followed by chapter cards', () => {
  const out = buildVideoCard();
  decorate(out, CUES);
  assert.equal(out.children.length, 3, 'overview + two chapters');
  const [overview, chapterA, chapterB] = out.children;
  assert.match(overview.className, /summary-overview/);
  assert.match(chapterA.className, /summary-segment/);
  assert.match(chapterB.className, /summary-segment/);
  // Overview card: badge + hint + the 200-character overview paragraph.
  assert.equal(overview.querySelector('.summary-overview-tag').textContent, 'AI 总结');
  assert.equal(overview.querySelector('.summary-overview-hint').textContent, '全片概览');
  assert.match(overview.querySelector('p').textContent, /这个视频主要讲了三件事/);
  // Chapter card: heading with its clickable time chip, then its own summary.
  assert.equal(chapterA.querySelectorAll('p').length, 1);
  assert.match(chapterA.querySelector('p').textContent, /行业过去一年的变化/);
  assert.equal(chapterB.querySelectorAll('p').length, 1);
  assert.match(chapterB.querySelector('p').textContent, /三个可执行的步骤/);
  const chipA = chapterA.querySelector('h2').firstChild;
  assert.equal(chipA.className, 'md-time');
  assert.equal(chipA.dataset.seconds, '65');
  const chipB = chapterB.querySelector('h2').firstChild;
  assert.equal(chipB.className, 'md-time');
  assert.equal(chipB.dataset.seconds, '180');
});

test('media summaries share the card layout and repeated passes stay stable', () => {
  const out = buildVideoCard();
  out.className = 'media-summary-answer markdown summary-answer-card';
  const formatter = loadFormatter();
  formatter.structureSummaryCards(out);
  assert.equal(out.children.length, 3);
  assert.equal(formatter.structureSummaryCards(out), 3);
  assert.equal(out.children.length, 3, 're-running does not duplicate cards');
  assert.equal(out.querySelectorAll('.summary-overview').length, 1);
  assert.equal(out.querySelectorAll('.summary-segment').length, 2);
  assert.equal(out.querySelectorAll('.summary-overview-tag').length, 1);
});

test('flat prose and article answers are left untouched', () => {
  const prose = el('div', el('p', '只有一段话，没有任何分段标题。'));
  prose.className = 'video-summary-answer markdown summary-answer-card';
  decorate(prose, []);
  assert.equal(prose.children.length, 1);
  assert.equal(prose.children[0].tagName, 'P');

  const article = buildVideoCard();
  article.className = 'ai-answer markdown summary-answer-card';
  decorate(article, CUES);
  assert.equal(article.querySelectorAll('.summary-overview').length, 0);
  assert.equal(article.querySelectorAll('.summary-segment').length, 0);
  assert.equal(article.querySelectorAll('.md-time').length, 2, 'time chips still decorate the article');
});

test('sub-headings stay inside the chapter card they belong to', () => {
  const out = el('div',
    el('p', '全片概览：讲了三件事。'),
    el('h2', '[01:05] 行业背景'),
    el('p', '这一段介绍了行业过去一年的变化。'),
    el('h3', '关键变化'),
    el('p', '变化一和变化二。'),
    el('h2', '[03:00] 具体做法'),
    el('p', '三个步骤。')
  );
  out.className = 'video-summary-answer markdown summary-answer-card';
  decorate(out, CUES);
  assert.equal(out.children.length, 3, 'overview + two chapters; h3 does not split a chapter');
  assert.match(out.children[1].className, /summary-segment/);
  assert.equal(out.children[1].querySelectorAll('h3').length, 1);
  assert.equal(out.children[1].querySelectorAll('.md-time').length, 2, 'h2 and h3 both carry chips');
});

test('too many tiny chapters are merged into at most five chapter cards', () => {
  const out = el('div', el('p', '全片概览：这个视频讲了几件事。'));
  for (let i = 0; i < 9; i += 1) {
    out.appendChild(el('h2', '[0' + (i + 1) + ':00] 第' + (i + 1) + '点'));
    out.appendChild(el('p', '第' + (i + 1) + '个要点的简短说明。'));
  }
  out.className = 'video-summary-answer markdown summary-answer-card';
  decorate(out, CUES);
  assert.equal(out.children.length, 6, 'overview + at most five chapter cards');
  assert.equal(out.querySelectorAll('.summary-overview').length, 1);
  const segments = out.querySelectorAll('.summary-segment');
  assert.equal(segments.length, 5);
  // Merged chapters keep every heading (and its time chip) inside the card.
  const headingCount = segments.reduce((sum, card) => sum + card.querySelectorAll('h2').length, 0);
  const chipCount = segments.reduce((sum, card) => sum + card.querySelectorAll('.md-time').length, 0);
  assert.equal(headingCount, 9);
  assert.equal(chipCount, 9);
  // A repeated pass stays capped and stable.
  const formatter = loadFormatter();
  assert.equal(formatter.structureSummaryCards(out), 6);
  assert.equal(out.children.length, 6);
});

test('summary card styling and wiring exist', () => {
  assert.match(formatSource, /function structureSummaryCards\(out\)/);
  assert.match(formatSource, /structureSummaryCards\(out\);/);
  assert.match(formatSource, /out\.classList\.contains\('streaming'\)/);
  assert.match(CSS, /\.summary-window \.markdown \.summary-overview/);
  assert.match(CSS, /\.summary-window \.markdown \.summary-segment\{/);
  assert.match(CSS, /\.summary-overview-tag\{/);
  assert.match(CSS, /\.summary-segment::before\{/);
  // The built answer carries the new prompt contract used by the model.
  assert.match(built, /自动分段概括（紧接在总体概括之后）/);
  assert.match(built, /不超过 200 字/);
  assert.match(background, /自动划分成若干段落/);
});
