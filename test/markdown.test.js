'use strict';
/**
 * The summary renderer must handle the Markdown an AI actually emits:
 * headings (ATX + setext), lists (nested, ordered, tasks), tables, fenced and
 * indented code, blockquotes, links (inline/reference/autolink/bare), images,
 * emphasis, escapes, hard breaks and footnotes — while escaping raw HTML and
 * refusing javascript: URLs.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'extension', 'markdown.js'), 'utf8');
const start = source.indexOf('function markdownToHtml(source) {');
const end = source.indexOf('/* __LPS_MARKDOWN_END__ */');
assert.ok(start > 0 && end > start, 'markdownToHtml must exist');

// The function is self-contained; evaluate it as an expression for direct tests.
// eslint-disable-next-line no-new-func
const markdownToHtml = new Function('return (' + source.slice(start, end).trim() + ');')();

test('headings: ATX, setext, hr', () => {
  const html = markdownToHtml('# 一级\n\n## 二级 ##\n\n三级\n===\n\n四级\n---\n\n***');
  assert.match(html, /<h1>一级<\/h1>/);
  assert.match(html, /<h2>二级<\/h2>/);
  assert.match(html, /<h1>三级<\/h1>/);
  assert.match(html, /<h2>四级<\/h2>/);
  assert.match(html, /<hr>/);
});

test('inline: strong, em, del, code, escapes', () => {
  const html = markdownToHtml('**粗体** __也是粗体__ *斜体* _也斜体_ ~~删除~~ `a < b` \\*不是斜体\\*');
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<strong>也是粗体<\/strong>/);
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<em>也斜体<\/em>/);
  assert.match(html, /<del>删除<\/del>/);
  assert.match(html, /<code>a &lt; b<\/code>/);
  assert.match(html, /\*不是斜体\*/);
  assert.doesNotMatch(html, /<em>不是斜体<\/em>/);
});

test('fenced code: language class, backticks, tildes, escaped content', () => {
  const html = markdownToHtml('```js\nconst a = `x`;\nif (a) { b(); }\n```\n\n~~~python\nprint("<ok>")\n~~~');
  assert.match(html, /<pre><code class="language-js">const a = `x`;\nif \(a\) \{ b\(\); \}<\/code><\/pre>/);
  assert.match(html, /<pre><code class="language-python">print\(&quot;&lt;ok&gt;&quot;\)<\/code><\/pre>/);
});

test('indented code block', () => {
  const html = markdownToHtml('    line 1\n    line 2\n');
  assert.match(html, /<pre><code>line 1\nline 2<\/code><\/pre>/);
});

test('lists: nested, ordered start, tasks', () => {
  const html = markdownToHtml('- a\n  - b\n  - c\n- d\n\n3. three\n4. four\n\n- [x] done\n- [ ] todo');
  assert.match(html, /<ul><li>a<ul><li>b<\/li><li>c<\/li><\/ul><\/li><li>d<\/li><\/ul>/);
  assert.match(html, /<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/);
  assert.match(html, /<ul class="md-tasks"><li class="md-task md-task-done"><input type="checkbox" disabled checked>/);
  assert.match(html, /<li class="md-task"><input type="checkbox" disabled>/);
});

test('table: alignment and escaped pipes', () => {
  const html = markdownToHtml('| A | B | C |\n| :--- | :---: | ---: |\n| 1 | a \\| b | 3 |');
  assert.match(html, /<div class="md-table-wrap"><table>/);
  assert.match(html, /<th style="text-align:left">A<\/th>/);
  assert.match(html, /<th style="text-align:center">B<\/th>/);
  assert.match(html, /<th style="text-align:right">C<\/th>/);
  assert.match(html, /<td[^>]*>a \| b<\/td>/);
});

test('blockquotes: multiple lines and nesting', () => {
  const html = markdownToHtml('> first\n> second\n>\n> > nested');
  assert.match(html, /<blockquote><p>first\nsecond<\/p><blockquote><p>nested<\/p><\/blockquote><\/blockquote>/);
});

test('links and images: inline, reference, autolink, bare', () => {
  const html = markdownToHtml([
    '[site](https://example.com "t")',
    '',
    '[ref][id]',
    '',
    '[id]: https://ref.example/a?b=1&c=2 "Ref"',
    '',
    '<https://auto.example>',
    '',
    'see https://bare.example/x.',
    '',
    '![alt](https://img.example/a.png "pic")'
  ].join('\n'));
  assert.match(html, /<a href="https:\/\/example\.com" title="t" target="_blank" rel="noopener noreferrer">site<\/a>/);
  assert.match(html, /<a href="https:\/\/ref\.example\/a\?b=1&amp;c=2" title="Ref"[^>]*>ref<\/a>/);
  assert.match(html, /<a href="https:\/\/auto\.example"[^>]*>https:\/\/auto\.example<\/a>/);
  assert.match(html, /<a href="https:\/\/bare\.example\/x"[^>]*>https:\/\/bare\.example\/x<\/a>\./);
  assert.match(html, /<img src="https:\/\/img\.example\/a\.png" alt="alt" title="pic" loading="lazy" decoding="async">/);
});

test('security: raw HTML is escaped and javascript: URLs are refused', () => {
  const html = markdownToHtml('<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n![i](javascript:alert(1))');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.doesNotMatch(html, /src="javascript:/);
});

test('hard break vs soft wrap', () => {
  const html = markdownToHtml('line one  \nline two\nline three');
  assert.match(html, /<p>line one<br>line two\nline three<\/p>/);
});

test('footnotes are collected, linked, and get a back reference', () => {
  const html = markdownToHtml('text[^a]\n\n[^a]: note');
  assert.match(html, /<sup class="md-footnote-ref"><a href="#fn-a" id="fnref-a">\[a\]<\/a><\/sup>/);
  assert.match(html, /<section class="md-footnotes"><h4>脚注<\/h4><ol><li id="fn-a">note <a class="md-footnote-back" href="#fnref-a" aria-label="返回">↩<\/a><\/li><\/ol><\/section>/);
});

test('HTML entities decode exactly once', () => {
  const html = markdownToHtml('AT&amp;T &copy; &nbsp; &#169; &#x1F600;');
  assert.match(html, /AT&amp;T ©   © 😀/);
  assert.doesNotMatch(html, /&amp;amp;/);
});

test('autolinks: email, www, bare URL with parentheses', () => {
  const html = markdownToHtml('mail <foo@example.com> or foo@example.com and www.example.com and https://en.wikipedia.org/wiki/Foo_(bar).');
  assert.match(html, /<a href="mailto:foo@example.com"[^>]*>foo@example.com<\/a>/);
  assert.match(html, /<a href="mailto:foo@example.com"[^>]*>foo@example.com<\/a>/);
  assert.match(html, /<a href="https:\/\/www.example.com"[^>]*>www.example.com<\/a>/);
  assert.match(html, /<a href="https:\/\/en.wikipedia.org\/wiki\/Foo_\(bar\)"[^>]*>https:\/\/en.wikipedia.org\/wiki\/Foo_\(bar\)<\/a>\./);
});

test('bare links stop at Chinese punctuation and work inside Chinese sentences', () => {
  const html = markdownToHtml('链接：https://example.com/a，邮箱：foo@example.com。');
  assert.match(html, /<a href="https:\/\/example.com\/a"[^>]*>https:\/\/example.com\/a<\/a>，/);
  assert.match(html, /<a href="mailto:foo@example.com"[^>]*>foo@example.com<\/a>。/);
});

test('reference-style images and formatted labels', () => {
  const html = markdownToHtml('![alt][pic]\n\n[pic]: https://img.example/a.png "T"\n\n[**bold** label][id]\n\n[id]: https://e.example');
  assert.match(html, /<img src="https:\/\/img.example\/a.png" alt="alt" title="T" loading="lazy" decoding="async">/);
  assert.match(html, /<a href="https:\/\/e.example"[^>]*><strong>bold<\/strong> label<\/a>/);
});

test('nested emphasis around strong text', () => {
  const html = markdownToHtml('***both*** **bold *italic*** *italic **bold*** *a **b** c*');
  assert.match(html, /<strong><em>both<\/em><\/strong>/);
  assert.match(html, /<strong>bold <em>italic<\/em><\/strong>/);
  assert.match(html, /<em>italic <strong>bold<\/strong><\/em>/);
  assert.match(html, /<em>a <strong>b<\/strong> c<\/em>/);
});

test('inline link destinations may contain balanced parentheses', () => {
  const html = markdownToHtml('[wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and [t](https://e.example "a (b)")');
  assert.match(html, /href="https:\/\/en.wikipedia.org\/wiki\/Foo_\(bar\)"/);
  assert.match(html, /title="a \(b\)"/);
});

test('table cells keep code spans containing pipes', () => {
  const html = markdownToHtml('| a | b |\n|---|---|\n| `x|y` | z |');
  assert.match(html, /<td><code>x\|y<\/code><\/td><td>z<\/td>/);
});

test('blockquotes support lazy continuation', () => {
  const html = markdownToHtml('> first\nsecond\n\n> quote\n- list');
  assert.match(html, /<blockquote><p>first\nsecond<\/p><\/blockquote>/);
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote><ul><li>list<\/li><\/ul>/);
});

test('safe inline HTML passes through, everything else is escaped', () => {
  const html = markdownToHtml('a<br>b <kbd>Ctrl</kbd> <mark>hl</mark> <sub>2</sub> <script>x</script>');
  assert.match(html, /a<br>b <kbd>Ctrl<\/kbd> <mark>hl<\/mark> <sub>2<\/sub>/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('task items keep the checkbox inline', () => {
  const html = markdownToHtml('- [x] done\n- [ ] todo');
  assert.match(html, /<li class="md-task md-task-done"><input type="checkbox" disabled checked> done<\/li>/);
  assert.doesNotMatch(html, /<li[^>]*><input[^>]*> <p>/);
});

test('attribute escaping also neutralises single quotes', () => {
  const html = markdownToHtml('[t](https://e.example/a\'b "it\'s")');
  assert.match(html, /href="https:\/\/e\.example\/a&#39;b"/);
  assert.match(html, /title="it&#39;s"/);
  assert.ok(html.indexOf("a'b") === -1);
});

test('inline images refuse svg data urls but keep raster data urls', () => {
  const svg = markdownToHtml('![x](data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+)');
  assert.doesNotMatch(svg, /<img/);
  const png = markdownToHtml('![x](data:image/png;base64,iVBORw0KGgo=)');
  assert.match(png, /<img src="data:image\/png;base64,iVBORw0KGgo="/);
  const remote = markdownToHtml('![x](https://img.example/a.webp)');
  assert.match(remote, /<img src="https:\/\/img\.example\/a\.webp"/);
});
