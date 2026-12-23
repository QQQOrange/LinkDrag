/* LinkDrag Markdown renderer — loaded before content.js so the large
 * summary UI bundle does not have to carry/parse it on every injection. */
(() => {
  'use strict';
function markdownToHtml(source) {
  const esc = value => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
    middot: '·', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”',
    lsquo: '‘', rsquo: '’', times: '×', divide: '÷', micro: 'µ', deg: '°',
    plusmn: '±', euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§',
    para: '¶', bull: '•', rarr: '→', larr: '←', uarr: '↑', darr: '↓',
    harr: '↔', check: '✓', star: '★', hearts: '♥'
  };
  const decodeEntities = value => String(value == null ? '' : value)
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch (e) { return match; }
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      try { return String.fromCodePoint(Number(dec)); } catch (e) { return match; }
    })
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => {
      const key = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
    });
  const safeHref = href => {
    const value = String(href || '').trim();
    return /^(https?:\/\/|mailto:)/i.test(value) ? value : '';
  };
  // Inline SVG data URLs are scripts-capable documents; only raster images may
  // be embedded.  Remote images must be plain http(s).
  const safeSrc = src => {
    const value = String(src || '').trim();
    return /^(https?:\/\/|data:image\/(?:png|jpe?g|gif|webp);base64,)/i.test(value) ? value : '';
  };
  const imageTag = (src, alt, title) => {
    const safe = safeSrc(src);
    if (!safe) return '';
    return '<img src="' + esc(safe) + '" alt="' + esc(alt) + '"'
      + (title ? ' title="' + esc(title) + '"' : '') + ' loading="lazy" decoding="async">';
  };
  const anchor = (href, label, title) => {
    const safe = safeHref(href);
    if (!safe) return label;
    return '<a href="' + esc(safe) + '"'
      + (title ? ' title="' + esc(title) + '"' : '')
      + ' target="_blank" rel="noopener noreferrer">' + label + '</a>';
  };

  const refs = new Map();
  const footnotes = new Map();
  const footnoteOrder = [];
  const lines = [];
  let fenceOpen = '';
  for (const rawLine of String(source || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')) {
    const fence = rawLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (!fenceOpen) fenceOpen = fence[1][0];
      else if (fence[1][0] === fenceOpen) fenceOpen = '';
      lines.push(rawLine);
      continue;
    }
    if (!fenceOpen) {
      const ref = rawLine.match(/^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))(?:\s+["'(]([^"')]*)["')])?\s*$/);
      if (ref && !/^\^/.test(ref[1])) {
        refs.set(ref[1].trim().toLowerCase().replace(/\s+/g, ' '), { href: ref[2] || ref[3], title: ref[4] || '' });
        continue;
      }
      const footnote = rawLine.match(/^ {0,3}\[\^([^\]]+)\]:\s*(.+)$/);
      if (footnote) {
        const id = footnote[1].trim();
        if (!footnotes.has(id)) { footnotes.set(id, footnote[2]); footnoteOrder.push(id); }
        continue;
      }
    }
    lines.push(rawLine);
  }

  const splitRow = line => {
    const guards = [];
    let text = String(line || '');
    text = text.replace(/\\\|/g, () => { guards.push('|'); return '\u0002' + (guards.length - 1) + '\u0002'; });
    text = text.replace(/(`+)([\s\S]*?)\1/g, match => {
      guards.push(match);
      return '\u0002' + (guards.length - 1) + '\u0002';
    });
    return text.trim()
      .replace(/^\|/, '').replace(/\|$/, '')
      .split('|')
      .map(cell => cell.replace(/\u0002(\d+)\u0002/g, (m, index) => guards[Number(index)] || '').trim());
  };
  const isDivider = line => /\|/.test(String(line || ''))
    && splitRow(line).every(cell => /^:?-{2,}:?$/.test(cell.replace(/\s/g, '')));
  const alignsOf = line => splitRow(line).map(cell => {
    const value = cell.replace(/\s/g, '');
    const left = /^:/.test(value);
    const right = /:$/.test(value);
    return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
  });

  function inline(text) {
    const bag = [];
    const stash = html => { bag.push(html); return '\u0000' + (bag.length - 1) + '\u0000'; };
    let value = String(text == null ? '' : text);
    // 1) Backslash escapes and code spans are protected before anything else.
    value = value.replace(/\\([\\`*_{}\[\]()#+\-.!|~>:])/g, (_, ch) => stash(esc(ch)));
    value = value.replace(/(`+)([\s\S]*?)\1/g, (match, ticks, code) => {
      let body = String(code).replace(/\n/g, ' ');
      if (body.length > 1 && body.startsWith(' ') && body.endsWith(' ') && body.trim()) {
        body = body.slice(1, -1);
      }
      return stash('<code>' + esc(body) + '</code>');
    });
    // 2) Autolinks (before the raw text is escaped).
    value = value.replace(/<((?:https?|mailto):[^<>\s]+)>/gi, (_, url) => stash(anchor(url, esc(url))));
    value = value.replace(/<([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})>/gi, (_, email) => stash(anchor('mailto:' + email, esc(email))));
    // Reference-style images must be handled before inline links, otherwise
    // the leading "!" is left behind and the image becomes a text link.
    value = value.replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (match, alt, id) => {
      const ref = refs.get(String(id || alt).trim().toLowerCase());
      if (!ref) return esc(match);
      return stash(imageTag(ref.href, alt, ref.title));
    });
    value = value.replace(/!\[([^\]]*)\](?![\[(])/g, (match, alt) => {
      const ref = refs.get(String(alt).trim().toLowerCase());
      return ref ? stash(imageTag(ref.href, alt, ref.title)) : esc(match);
    });
    // 3) Images and inline links while quotes are still real quotes.  The
    //    label is rendered recursively so emphasis/code inside links works.
    value = value.replace(/(!?)\[([^\]]*)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))*)>?(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*\)/g,
      (match, bang, label, href, doubleQuoted, singleQuoted, parenTitle) => {
        const title = doubleQuoted != null ? doubleQuoted
          : (singleQuoted != null ? singleQuoted : (parenTitle != null ? parenTitle : ''));
        if (bang) {
          const safe = safeSrc(href);
          return safe ? stash(imageTag(href, label, title)) : esc(label || '');
        }
        return stash(anchor(href, inline(label), title));
      });
    // 3b) A small whitelist of inline HTML is part of Markdown.  Only bare
    //     tags with no attributes are allowed; everything else is escaped.
    value = value.replace(/<\/?(?:br|hr|b|strong|i|em|u|s|del|code|kbd|mark|small|sub|sup)\s*\/?>/gi,
      tag => stash(tag.replace(/\s+/g, '').toLowerCase()));
    // 4) Everything left is plain text; decode entities, then escape it.
    value = esc(decodeEntities(value));
    // 5) Reference links, shortcut links, footnotes, bare URLs.
    value = value.replace(/\[([^\]]*)\]\[([^\]]*)\]/g, (match, label, id) => {
      const ref = refs.get(String(id || label).trim().toLowerCase());
      return ref ? stash(anchor(ref.href, inline(label), ref.title)) : esc('[' + label + '][' + id + ']');
    });
    value = value.replace(/\[([^\]]+)\](?![\[(])/g, (match, label) => {
      const ref = refs.get(String(label).trim().toLowerCase());
      return ref ? stash(anchor(ref.href, inline(label), ref.title)) : esc('[' + label + ']');
    });
    if (footnotes.size) {
      value = value.replace(/\[\^([^\]]+)\]/g, (match, id) => {
        const key = String(id).trim();
        const slug = key.replace(/\s+/g, '-');
        return footnotes.has(key)
          ? stash('<sup class="md-footnote-ref"><a href="#fn-' + esc(slug) + '" id="fnref-' + esc(slug) + '">[' + esc(key) + ']</a></sup>')
          : match;
      });
    }
    value = value.replace(/(^|[\s(（:：,，;；])([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})(?![\w.-])/gi,
      (match, lead, email) => lead + stash(anchor('mailto:' + email, esc(email))));
    const trimBareUrl = url => {
      let clean = String(url);
      let tail = '';
      while (/[.,;:!?。，；：！？]$/.test(clean)) { tail = clean.slice(-1) + tail; clean = clean.slice(0, -1); }
      // Keep balanced parentheses (".../Foo_(bar)") but not the closing
      // bracket of a surrounding sentence.
      while (clean.endsWith(')') && (clean.match(/\(/g) || []).length < (clean.match(/\)/g) || []).length) {
        tail = ')' + tail;
        clean = clean.slice(0, -1);
        while (/[.,;:!?。，；：！？]$/.test(clean)) { tail = clean.slice(-1) + tail; clean = clean.slice(0, -1); }
      }
      return { clean, tail };
    };
    value = value.replace(/(^|[\s(（:：,，;；])(www\.[^\s<>\u0000\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)/gi, (match, lead, url) => {
      const { clean, tail } = trimBareUrl(url);
      return lead + stash(anchor('https://' + clean, esc(clean))) + esc(tail);
    });
    value = value.replace(/(^|[\s(（:：,，;；])((?:https?:\/\/)[^\s<>\u0000\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)/g, (match, lead, url) => {
      const { clean, tail } = trimBareUrl(url);
      return lead + stash(anchor(clean.replace(/&amp;/g, '&'), esc(clean))) + esc(tail);
    });
    // 6) Emphasis: `***x***` first, then strong (which may contain `*em*`),
    //    then strikethrough and single emphasis.
    value = value.replace(/\*\*\*(?!\s)([\s\S]*?[^\s*])\*\*\*/g, '<strong><em>$1</em></strong>');
    // Inline emphasis around strong text ("*a **b** c*" and "*a **b***")
    // must be folded before the plain strong pass, otherwise its opening
    // star pairs with one of the strong closing stars.
    value = value.replace(/(^|[^*\w])\*(?!\*)([^*\n]*?)\s*\*\*([^*\n]+)\*\*([^*\n]*?)\*(?![*\w])/g,
      (m, lead, before, strong, after) => lead + '<em>' + (before ? before.replace(/\s*$/, '') + ' ' : '') + '<strong>' + strong + '</strong>' + (after ? ' ' + after.replace(/^\s*/, '') : '') + '</em>');
    value = value.replace(/(^|[^_\w])_(?!_)([^_\n]*?)\s*__([^_\n]+)__([^_\n]*?)_(?![\w_])/g,
      (m, lead, before, strong, after) => lead + '<em>' + (before ? before.replace(/\s*$/, '') + ' ' : '') + '<strong>' + strong + '</strong>' + (after ? ' ' + after.replace(/^\s*/, '') : '') + '</em>');
    value = value.replace(/\*\*(?!\s)([\s\S]*?)\*\*(?!\*)/g, '<strong>$1</strong>');
    value = value.replace(/__(?!\s)([\s\S]*?)__(?!_)/g, '<strong>$1</strong>');
    value = value.replace(/~~(?!\s)([\s\S]*?)~~(?!~)/g, '<del>$1</del>');
    value = value.replace(/(^|[^*\w])\*(?!\s)([^*\n]*?[^\s*])\*(?![\w*])/g, '$1<em>$2</em>');
    value = value.replace(/(^|[^\w])_(?!\s)([^_\n]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>');
    // 7) Restore protected HTML.
    return value.replace(/\u0000(\d+)\u0000/g, (match, index) => bag[Number(index)] == null ? '' : bag[Number(index)]);
  }

  const BLOCK_START = /^\s{0,3}(?:#{1,6}\s|>|`{3,}|~{3,}|(?:[-+*]|\d{1,9}[.)])\s+|(?:---+|\*\*\*+|___+)\s*$)/;
  function renderBlocks(blockLines) {
    const out = [];
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      const parts = [];
      for (let index = 0; index < paragraph.length; index += 1) {
        const line = paragraph[index];
        const hard = / {2,}$/.test(line) || /\\$/.test(line);
        parts.push(inline(hard ? line.replace(/ {2,}$/, '').replace(/\\$/, '') : line));
        if (index < paragraph.length - 1) parts.push(hard ? '<br>' : '\n');
      }
      out.push('<p>' + parts.join('') + '</p>');
      paragraph = [];
    };
    for (let i = 0; i < blockLines.length; i += 1) {
      const line = blockLines[i];
      if (!line.trim()) { flush(); continue; }

      const fence = line.match(/^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/);
      if (fence) {
        flush();
        const marker = fence[1];
        const lang = String(fence[2] || '').trim().split(/\s+/)[0].replace(/[^\w+-]/g, '');
        const body = [];
        i += 1;
        while (i < blockLines.length) {
          const closed = blockLines[i].match(/^ {0,3}(`{3,}|~{3,})\s*$/);
          if (closed && closed[1][0] === marker[0] && closed[1].length >= marker.length) break;
          body.push(blockLines[i]);
          i += 1;
        }
        out.push('<pre><code' + (lang ? ' class="language-' + esc(lang) + '"' : '') + '>'
          + esc(body.join('\n')) + '</code></pre>');
        continue;
      }

      if (/^ {4}/.test(line)) {
        flush();
        const body = [];
        while (i < blockLines.length && (/^ {4}/.test(blockLines[i]) || !blockLines[i].trim())) {
          body.push(blockLines[i].replace(/^ {4}/, ''));
          i += 1;
        }
        while (body.length && !body[body.length - 1].trim()) body.pop();
        out.push('<pre><code>' + esc(body.join('\n')) + '</code></pre>');
        i -= 1;
        continue;
      }

      const heading = line.match(/^ {0,3}(#{1,6})(?:\s+|$)(.*)$/);
      if (heading) {
        flush();
        const level = heading[1].length;
        const text = heading[2].replace(/\s+#+\s*$/, '').trim();
        out.push('<h' + level + '>' + inline(text) + '</h' + level + '>');
        continue;
      }

      if (i + 1 < blockLines.length && line.trim()
        && /^ {0,3}(=+|-+)\s*$/.test(blockLines[i + 1]) && !BLOCK_START.test(line)) {
        flush();
        const level = /=/.test(blockLines[i + 1].trim()) ? 1 : 2;
        out.push('<h' + level + '>' + inline(line.trim()) + '</h' + level + '>');
        i += 1;
        continue;
      }

      if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line.trim())) {
        flush();
        out.push('<hr>');
        continue;
      }

      if (/^ {0,3}>/.test(line)) {
        flush();
        const inner = [];
        while (i < blockLines.length && blockLines[i].trim()) {
          const quoted = blockLines[i].match(/^ {0,3}> ?(.*)$/);
          if (quoted) { inner.push(quoted[1]); i += 1; continue; }
          // CommonMark lazy continuation: a plain paragraph line directly
          // after "> ..." belongs to the quote until a blank line.
          if (BLOCK_START.test(blockLines[i]) || /^\s*\|/.test(blockLines[i])) break;
          inner.push(blockLines[i]);
          i += 1;
        }
        i -= 1;
        out.push('<blockquote>' + renderBlocks(inner) + '</blockquote>');
        continue;
      }

      const listMatch = line.match(/^([ ]{0,3})([-+*]|\d{1,9}[.)])([ ]+)(.*)$/);
      if (listMatch) {
        flush();
        const ordered = /\d/.test(listMatch[2]);
        const listIndent = listMatch[1].length;
        const startNumber = ordered ? Number(listMatch[2].replace(/[^\d]/g, '')) || 1 : 1;
        const items = [];
        let loose = false;
        while (i < blockLines.length) {
          const itemMatch = blockLines[i].match(/^([ ]{0,3})([-+*]|\d{1,9}[.)])([ ]+)(.*)$/);
          if (itemMatch && itemMatch[1].length === listIndent && (/\d/.test(itemMatch[2])) === ordered) {
            const contentIndent = itemMatch[1].length + itemMatch[2].length + itemMatch[3].length;
            const itemLines = [itemMatch[4]];
            i += 1;
            let sawBlank = false;
            while (i < blockLines.length) {
              const next = blockLines[i];
              const nextItem = next.match(/^([ ]{0,3})([-+*]|\d{1,9}[.)])([ ]+)(.*)$/);
              if (nextItem && nextItem[1].length === listIndent && (/\d/.test(nextItem[2])) === ordered) break;
              if (!next.trim()) { sawBlank = true; itemLines.push(''); i += 1; continue; }
              const indent = (next.match(/^ */) || [''])[0].length;
              if (indent >= Math.min(contentIndent, 2)) {
                if (sawBlank) loose = true;
                itemLines.push(next.slice(Math.min(contentIndent, indent)));
                i += 1;
                continue;
              }
              if (sawBlank) break;
              itemLines.push(next.trim());
              i += 1;
            }
            items.push({ lines: itemLines, contentIndent });
            continue;
          }
          break;
        }
        i -= 1;
        const orderedItems = [];
        for (const item of items) {
          const task = String(item.lines[0] || '').match(/^\[( |x|X)\]\s+(.*)$/);
          let inner;
          if (task) {
            const checked = task[1].toLowerCase() === 'x';
            const rest = item.lines.slice();
            rest[0] = task[2];
            inner = renderBlocks(rest);
            inner = '<input type="checkbox" disabled' + (checked ? ' checked' : '') + '> ' + inner;
          } else {
            inner = renderBlocks(item.lines);
          }
          if (!loose) {
            inner = inner.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
          }
          if (task) {
            // Task text is a single paragraph: keep the checkbox and text
            // inline instead of nesting a <p> inside the list item.
            inner = inner.replace(/^(<input[^>]*>\s*)<p>([\s\S]*?)<\/p>/, '$1$2');
          }
          orderedItems.push('<li' + (task ? ' class="md-task' + (task[1].toLowerCase() === 'x' ? ' md-task-done' : '') + '"' : '') + '>' + inner + '</li>');
        }
        const isTaskList = items.some(item => /^\[( |x|X)\]\s+/.test(String(item.lines[0] || '')));
        if (ordered) {
          out.push('<ol' + (startNumber > 1 ? ' start="' + startNumber + '"' : '') + '>' + orderedItems.join('') + '</ol>');
        } else {
          out.push('<ul' + (isTaskList ? ' class="md-tasks"' : '') + '>' + orderedItems.join('') + '</ul>');
        }
        continue;
      }

      if (/\|/.test(line) && i + 1 < blockLines.length && isDivider(blockLines[i + 1])) {
        flush();
        const aligns = alignsOf(blockLines[i + 1]);
        const head = splitRow(line);
        const body = [];
        i += 2;
        while (i < blockLines.length && blockLines[i].trim() && /\|/.test(blockLines[i])) {
          body.push(blockLines[i]);
          i += 1;
        }
        i -= 1;
        const alignAttr = index => aligns[index] ? ' style="text-align:' + aligns[index] + '"' : '';
        const parts = ['<div class="md-table-wrap"><table><thead><tr>'];
        head.forEach((cell, index) => parts.push('<th' + alignAttr(index) + '>' + inline(cell) + '</th>'));
        parts.push('</tr></thead><tbody>');
        for (const row of body) {
          const cells = splitRow(row);
          parts.push('<tr>');
          for (let index = 0; index < head.length; index += 1) {
            parts.push('<td' + alignAttr(index) + '>' + inline(cells[index] || '') + '</td>');
          }
          parts.push('</tr>');
        }
        parts.push('</tbody></table></div>');
        out.push(parts.join(''));
        continue;
      }

      // Lazy paragraph continuation, including setext underlines.
      paragraph.push(line);
    }
    flush();
    return out.join('');
  }

  let html = renderBlocks(lines);
  if (footnoteOrder.length) {
    html += '<section class="md-footnotes"><h4>脚注</h4><ol>'
      + footnoteOrder.map(id => {
        const slug = String(id).replace(/\s+/g, '-');
        return '<li id="fn-' + esc(slug) + '">' + inline(footnotes.get(id))
          + ' <a class="md-footnote-back" href="#fnref-' + esc(slug) + '" aria-label="返回">↩</a></li>';
      }).join('')
      + '</ol></section>';
  }
  return html;
}

  /* __LPS_MARKDOWN_END__ */
  try { window.__LPS_MARKDOWN__ = markdownToHtml; } catch (e) { /* ignore */ }
  if (typeof module !== 'undefined' && module.exports) module.exports = markdownToHtml;
})();
