/* LinkDrag summary formatting — timestamps, TOC headings and seek chips.
 * Loaded with the content runtime; kept separate from the main bundle so the
 * transcript/time formatting can be tested and changed independently. */
(() => {
  'use strict';
  const deps = window.__LPS_SF_DEPS__;
  if (!deps) return;
  const { toast, findActiveVideoElement, collectSummaryHeadings } = deps;
  // Upper bound on chapter cards in a video/audio summary.  Beyond this the
  // smallest adjacent chapters are merged so a fine-grained model output never
  // turns the summary into a long stack of one-line cards.
  const MAX_SUMMARY_CHAPTERS = 5;

  function summaryTimeText(seconds) {
    const raw = Number(seconds);
    // Floor, never round up.  [00:59] must point at the beginning of that
    // subtitle line; rounding 59.6 to 01:00 used to skip its first syllable.
    const total = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return (h ? String(h) + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function summaryCuesOf(item) {
    const videoCues = item && item.videoState && item.videoState.transcriptCues;
    const mediaCues = item && item.mediaState && item.mediaState.transcriptCues;
    const list = Array.isArray(videoCues) && videoCues.length ? videoCues : (Array.isArray(mediaCues) ? mediaCues : []);
    return list.filter(cue => cue && cue.text);
  }

  function timestampedTranscript(state, fallbackText) {
    const cues = (state && Array.isArray(state.transcriptCues) ? state.transcriptCues : []).filter(cue => cue && cue.text);
    if (!cues.length) return String(fallbackText || '');
    const limit = 26000;
    const lines = [];
    let length = 0;
    for (const cue of cues.slice(0, 1200)) {
      const line = '[' + summaryTimeText(cue.start) + '] ' + String(cue.text).replace(/\s+/g, ' ').trim();
      if (!line) continue;
      // Never cut a line in half: a dangling "[12:" leaves the model to guess
      // the missing digits, which is then repeated in its own annotations.
      if (lines.length && length + line.length + 1 > limit) break;
      if (!lines.length && line.length > limit) {
        lines.push(line.slice(0, limit));
        break;
      }
      lines.push(line);
      length += line.length + 1;
    }
    const text = lines.join('\n');
    return text.length >= 20 ? text : String(fallbackText || '');
  }

  function summarySplitSentences(text) {
    const source = String(text || '').replace(/\s+/g, ' ').trim();
    if (!source) return [];
    const rough = source.split(/(?<=[。！？!?；;…])/).map(part => part.trim()).filter(Boolean);
    const pieces = [];
    for (const part of rough) {
      if (part.length <= 48) {
        if (part.length >= 2) pieces.push(part);
        continue;
      }
      const clauses = part.split(/(?<=[，,、：:])/).map(clause => clause.trim()).filter(Boolean);
      let buffer = '';
      for (const clause of clauses) {
        if (buffer && buffer.length + clause.length > 48) {
          pieces.push(buffer);
          buffer = '';
        }
        if (clause.length > 48) {
          for (let i = 0; i < clause.length; i += 40) {
            const slice = clause.slice(i, i + 40).trim();
            if (slice.length >= 2) pieces.push(slice);
          }
        } else {
          buffer += clause;
        }
      }
      if (buffer) pieces.push(buffer);
    }
    return pieces.filter(piece => piece.length >= 2);
  }

  /**
   * Build timed cues for audio that was transcribed in fixed-length chunks
   * (ASR returns plain text with no per-sentence timing).  Chunk boundaries are
   * real wall-clock positions, so each chunk's sentences are placed inside that
   * window in proportion to their character count.  Without this an ASR
   * summary had no timed transcript at all and every chip was a pure guess.
   */
  function summaryCuesFromChunks(parts, chunkSeconds, duration) {
    const texts = Array.isArray(parts) ? parts.map(part => String(part || '').replace(/\s+/g, ' ').trim()) : [];
    if (!texts.length) return [];
    const span = Math.max(10, Number(chunkSeconds) || 300);
    const totalRaw = Number(duration);
    const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : 0;
    const nonEmpty = texts.filter(Boolean).length;
    // A single un-timed chunk has no anchor at all: never squeeze it into an
    // arbitrary 300 s slot, or a 40 s clip would get chips past its own end.
    if (total <= 0 && nonEmpty <= 1) return [];
    // Fixed-length chunking yields ceil(total / span) parts.  When the ASR
    // result has fewer parts than that (e.g. one request transcribed a whole
    // 12-minute audio), those parts cover more than `span` seconds each:
    // without this the entire transcript was squeezed into [0, 300] and no
    // timestamp past ~04:5x could exist.  The last present part therefore
    // absorbs the rest of the real duration.
    let lastFilled = -1;
    texts.forEach((text, index) => { if (text) lastFilled = index; });
    const cues = [];
    texts.forEach((text, index) => {
      if (!text) return;
      const chunkStart = index * span;
      if (total > 0 && chunkStart >= total) return;
      const nominalEnd = chunkStart + span;
      const chunkEnd = total > 0
        ? (index === lastFilled && nominalEnd < total ? total : Math.min(total, nominalEnd))
        : nominalEnd;
      const pieces = summarySplitSentences(text);
      if (!pieces.length) return;
      const chars = pieces.reduce((sum, piece) => sum + piece.length, 0) || 1;
      let cursor = 0;
      for (const piece of pieces) {
        const start = chunkStart + (chunkEnd - chunkStart) * (cursor / chars);
        cursor += piece.length;
        const end = chunkStart + (chunkEnd - chunkStart) * (cursor / chars);
        cues.push({
          start: Math.round(start * 10) / 10,
          end: Math.max(start + 0.2, Math.round(end * 10) / 10),
          text: piece
        });
      }
    });
    return cues;
  }

  function summaryCueStartForHeading(text, cues) {
    const clean = String(text || '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
    if (!clean || !cues.length) return null;
    // Trigrams weigh more than bigrams: a section title rarely shares a full
    // three-character phrase with a passage it does not belong to.
    const grams = new Map();
    for (const token of clean.split(/\s+/)) {
      for (let i = 0; i < token.length - 1; i += 1) {
        const bigram = token.slice(i, i + 2);
        grams.set(bigram, Math.max(grams.get(bigram) || 0, 1));
        const trigram = token.slice(i, i + 3);
        if (trigram.length === 3) grams.set(trigram, Math.max(grams.get(trigram) || 0, 2));
      }
    }
    if (!grams.size) return null;
    const scored = [];
    for (const cue of cues) {
      const cueText = String(cue.text || '').toLowerCase();
      let score = 0;
      for (const [gram, weight] of grams) if (cueText.includes(gram)) score += weight;
      const start = Number(cue.start);
      if (score > 0 && Number.isFinite(start) && start >= 0) scored.push({ score, start });
    }
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const needed = Math.max(2, Math.min(6, grams.size));
    if (best.score < needed) return null;
    // A tie used to be won by whichever cue came first in the transcript, so a
    // generic phrase repeated in the intro dragged sections back to minute 3.
    // Ambiguous matches now fall through to the positional estimate instead.
    if (scored[1] && scored[1].score === best.score) return null;
    return best.start;
  }

  /**
   * Models are asked to copy [mm:ss] verbatim from the timed transcript, but
   * they still occasionally do mental arithmetic or copy the wrong line.  A
   * model timestamp is only trusted when it lands on (or inside) a real cue;
   * it is then snapped to that cue's exact start so clicking lands on the
   * beginning of the sentence.  Returns null for fabricated times.
   */
  function summarySnapInlineTime(seconds, cues) {
    const raw = Number(seconds);
    if (!Number.isFinite(raw) || raw < 0) return null;
    const list = Array.isArray(cues)
      ? cues.filter(cue => cue && cue.text && Number.isFinite(Number(cue.start)) && Number(cue.start) >= 0)
      : [];
    if (!list.length) return raw;
    let best = null;
    let bestDistance = Infinity;
    for (const cue of list) {
      const start = Number(cue.start);
      const endRaw = Number(cue.end);
      const end = Number.isFinite(endRaw) && endRaw > start ? endRaw : start + 2;
      const distance = raw >= start - 0.25 && raw <= end + 0.25
        ? 0
        : Math.min(Math.abs(raw - start), Math.abs(raw - end));
      if (distance < bestDistance) { bestDistance = distance; best = start; }
    }
    const span = list.length > 1 ? Number(list[list.length - 1].start) - Number(list[0].start) : 0;
    const averageGap = span > 0 ? span / (list.length - 1) : 3;
    const tolerance = Math.max(3, Math.min(6, averageGap * 2));
    return best != null && bestDistance <= tolerance ? best : null;
  }

  function makeSummaryTimeButton(item, seconds, estimated) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'md-time';
    button.dataset.seconds = String(Math.max(0, Number(seconds) || 0));
    button.textContent = summaryTimeText(seconds);
    button.title = '跳转到视频 ' + summaryTimeText(seconds) + (estimated ? '（按章节位置估算）' : '');
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      seekSummaryVideo(item, seconds, button);
    });
    return button;
  }

  function seekSummaryVideo(item, seconds, button) {
    try {
      const candidates = [
        item && item.anchorVideo,
        item && item.videoState && item.videoState.anchorVideo,
        item && item.mediaState && item.mediaState.anchorVideo
      ];
      let video = candidates.find(candidate => candidate && candidate.isConnected) || null;
      if (!video && typeof findActiveVideoElement === 'function') video = findActiveVideoElement();
      if (!video) {
        video = Array.from(document.querySelectorAll('video')).find(candidate => candidate && candidate.isConnected && (candidate.currentSrc || candidate.src)) || null;
      }
      if (!video) { toast(item, '当前页面没有可跳转的视频'); return; }
      const rawDuration = Number(video.duration);
      const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : Number.MAX_SAFE_INTEGER;
      const target = Math.max(0, Math.min(Number(seconds) || 0, duration - 0.2));
      video.currentTime = target;
      const played = video.play();
      if (played && typeof played.catch === 'function') played.catch(() => {});
      if (button) {
        button.classList.add('active');
        setTimeout(() => { try { button.classList.remove('active'); } catch (e) { /* ignore */ } }, 1200);
      }
      toast(item, '已跳转到 ' + summaryTimeText(target));
    } catch (e) {
      toast(item, '跳转失败：' + String((e && e.message) || e));
    }
  }

  /**
   * Text summaries sometimes come back as bold labels ("**核心观点**：…")
   * instead of Markdown headings.  Turn those labels into real h2 sections so
   * the same outline/TOC used by audio/video summaries works here too.
   */
  function ensureTextSummaryHeadings(item, out) {
    if (!out || !out.querySelectorAll) return 0;
    if (collectSummaryHeadings(out).length >= 2) return 0;
    let converted = 0;
    const blocks = Array.from(out.children || []);
    for (const block of blocks) {
      if (converted >= 8) break;
      if (!/^P$/i.test(String(block.tagName || ''))) continue;
      const strong = block.querySelector(':scope > strong');
      if (!strong) continue;
      const label = String(strong.textContent || '').replace(/[：:]\s*$/, '').trim();
      if (!label || label.length < 2 || label.length > 36) continue;
      const rest = String(block.textContent || '')
        .replace(String(strong.textContent || ''), '')
        .replace(/^[：:\s]+/, '')
        .trim();
      const heading = document.createElement('h2');
      heading.textContent = label;
      if (rest) {
        const body = document.createElement('p');
        body.textContent = rest;
        block.replaceWith(heading, body);
      } else {
        block.replaceWith(heading);
      }
      converted += 1;
    }
    return converted;
  }

  /**
   * Split summary prose into sentence ranges.  Timestamps are meant to lead
   * the sentence describing "what happened in those seconds", so every
   * sentence needs its own span before inline times can be relocated.
   */
  function summarySentenceSpans(text) {
    const source = String(text || '');
    const spans = [];
    const enders = '。！？!?；;…';
    const closers = '”’"\'」』）)】]';
    let start = 0;
    let i = 0;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\n') {
        spans.push({ start: start, end: i + 1 });
        start = i + 1;
        i += 1;
        continue;
      }
      if (enders.indexOf(ch) < 0) { i += 1; continue; }
      let end = i + 1;
      while (end < source.length && enders.indexOf(source[end]) >= 0) end += 1;
      while (end < source.length && closers.indexOf(source[end]) >= 0) end += 1;
      spans.push({ start: start, end: end });
      start = end;
      i = end;
    }
    if (start < source.length) {
      const rest = source.slice(start);
      if (spans.length && !rest.trim()) spans[spans.length - 1].end = source.length;
      else spans.push({ start: start, end: source.length });
    }
    return spans;
  }

  /**
   * Douyin-style summary layout: the prose before the first heading becomes an
   * "overview" card (the <=200-character "what is this video about" paragraph)
   * and every heading plus the blocks below it until the next heading becomes
   * a chapter card whose header carries the clickable timestamp chip.
   *
   * Only video/audio summary answer nodes are restructured; article summaries
   * and plain markdown renders keep their flat DOM.  While a stream is still
   * running the panel stays flat too: the incremental streaming renderer owns
   * the direct children of the answer node, and the final render calls this
   * once when the answer is complete.
   */
  function structureSummaryCards(out) {
    if (!out || !out.childNodes || typeof document === 'undefined') return 0;
    const hostClass = String(out.className || '');
    if (!/(^|\s)(video-summary-answer|media-summary-answer)(\s|$)/.test(hostClass)) return 0;
    try {
      if (out.classList && typeof out.classList.contains === 'function' && out.classList.contains('streaming')) return 0;
    } catch (e) { /* ignore */ }
    const hasClass = (node, name) => new RegExp('(^|\\s)' + name + '(\\s|$)').test(String((node && node.className) || ''));
    const tagOf = node => String((node && node.tagName) || '').toUpperCase();
    const isHeading = node => /^H[1-6]$/.test(tagOf(node));
    const isDots = node => hasClass(node, 'ldp-stream-dots');
    const isCard = node => hasClass(node, 'summary-overview') || hasClass(node, 'summary-segment');
    // Flatten a previous pass so calling this twice is idempotent and any
    // block appended after a card still lands in reading order.
    for (const card of Array.from(out.childNodes)) {
      if (card.nodeType !== 1 || !isCard(card) || !card.parentNode) continue;
      const parent = card.parentNode;
      for (const child of Array.from(card.childNodes)) {
        if (child.nodeType !== 1) continue;
        if (hasClass(child, 'summary-overview-head')) continue;
        parent.insertBefore(child, card);
      }
      parent.removeChild(card);
    }
    const blocks = Array.from(out.childNodes).filter(node => node.nodeType === 1 && !isDots(node));
    // H1/H2 are chapter boundaries; H3–H6 stay inside the chapter they belong
    // to as sub-headings (only when no H1/H2 exists do they start chapters).
    const hasChapterHeading = blocks.some(node => /^H[12]$/.test(tagOf(node)));
    const startsChapter = node => hasChapterHeading ? /^H[12]$/.test(tagOf(node)) : isHeading(node);
    const headings = blocks.filter(startsChapter);
    // Flat prose (no chapters) or headings-only skeletons stay untouched.
    if (!headings.length || headings.length === blocks.length) return 0;
    const makeCard = (className, label, hint) => {
      const card = document.createElement('section');
      card.className = className;
      if (label) {
        const head = document.createElement('div');
        head.className = 'summary-overview-head';
        const badge = document.createElement('span');
        badge.className = 'summary-overview-tag';
        badge.textContent = label;
        head.appendChild(badge);
        if (hint) {
          const tip = document.createElement('span');
          tip.className = 'summary-overview-hint';
          tip.textContent = hint;
          head.appendChild(tip);
        }
        card.appendChild(head);
      }
      return card;
    };
    let made = 0;
    let overview = null;
    let chapter = null;
    const chapters = [];
    for (const node of blocks) {
      if (startsChapter(node)) {
        chapter = makeCard('summary-segment');
        out.insertBefore(chapter, node);
        chapter.appendChild(node);
        chapters.push(chapter);
        made += 1;
        continue;
      }
      if (!chapter) {
        if (!overview) {
          overview = makeCard('summary-overview', 'AI 总结', '全片概览');
          out.insertBefore(overview, node);
          made += 1;
        }
        overview.appendChild(node);
      } else {
        chapter.appendChild(node);
      }
    }
    // Models still tend to emit one ## chapter per bullet even when asked for
    // a few coarse chapters, which made the summary look fragmented.  Merge
    // the smallest adjacent chapter cards until at most MAX_SUMMARY_CHAPTERS
    // remain (their headings stay inside the merged card in reading order, so
    // TOC and timeline chips keep working).  Re-running this pass is stable
    // because the cards are flattened and rebuilt identically above.
    if (chapters.length > MAX_SUMMARY_CHAPTERS) {
      const weightOf = card => String((card && card.textContent) || '').trim().length;
      while (chapters.length > MAX_SUMMARY_CHAPTERS) {
        let bestIndex = 0;
        let bestWeight = Infinity;
        for (let i = 0; i < chapters.length - 1; i += 1) {
          const total = weightOf(chapters[i]) + weightOf(chapters[i + 1]);
          if (total < bestWeight) { bestWeight = total; bestIndex = i; }
        }
        const keep = chapters[bestIndex];
        const drop = chapters[bestIndex + 1];
        for (const child of Array.from(drop.childNodes)) {
          if (child.nodeType !== 1) continue;
          if (hasClass(child, 'summary-overview-head')) continue;
          keep.appendChild(child);
        }
        if (drop.parentNode) drop.parentNode.removeChild(drop);
        chapters.splice(bestIndex + 1, 1);
        made -= 1;
      }
    }
    return made;
  }

  function decorateSummaryTimestamps(item, out) {
    if (!out || !out.querySelectorAll) return;
    const cues = summaryCuesOf(item);
    const durationRaw = Number((item && item.videoState && (item.videoState.transcriptDuration
      || (item.videoState.info && item.videoState.info.video && item.videoState.info.video.duration)))
      || (item && item.mediaState && item.mediaState.transcriptDuration) || 0);
    let duration = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
    // When the player/ASR never reported a duration, use the end of the last
    // cue so unmarked sections can still be placed across the whole timeline
    // instead of losing every derived timestamp.
    if (!duration && cues.length) {
      const lastEnd = cues.reduce((max, cue) => {
        const end = Number(cue && cue.end);
        const start = Number(cue && cue.start);
        const value = Number.isFinite(end) && end > 0 ? end : (Number.isFinite(start) ? start : 0);
        return Math.max(max, value);
      }, 0);
      if (Number.isFinite(lastEnd) && lastEnd > 0) duration = lastEnd;
    }
    // [mm:ss] / 【mm:ss】 / [h:mm:ss] / [mm:ss-mm:ss]; full-width colons and
    // range dashes are accepted because models emit all of those variants.
    const inline = /[\[【]\s*(\d{1,3})[:：](\d{2})(?:[:：](\d{2}))?(?:\s*[-–—~至到]\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)?\s*[\]】]/g;
    const secondsOf = match => {
      const hasHours = !!match[3];
      return (hasHours ? Number(match[1]) || 0 : 0) * 3600
        + (hasHours ? Number(match[2]) || 0 : Number(match[1]) || 0) * 60
        + (hasHours ? Number(match[3]) || 0 : Number(match[2]) || 0);
    };
    // 1) Every inline timestamp in the model output becomes a chip and is
    //    validated against the real cue starts.  A fabricated time is
    //    replaced by matching the surrounding wording to the transcript; if
    //    that also fails the bracket is dropped so the section falls back to
    //    the derived chip below instead of showing a wrong clickable time.
    //    A time belongs to the sentence it cites: move it in front of that
    //    sentence (never leave it inside the sentence) and, when one paragraph
    //    carries several timestamps, split the paragraph so each 10-second
    //    segment starts with its own timestamp.
    const blocks = Array.from(out.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li'));
    const blockSelector = 'h1,h2,h3,h4,h5,h6,p,li';
    const cloneShell = node => {
      if (node && typeof node.cloneNode === 'function') return node.cloneNode(false);
      const shell = document.createElement(String((node && node.tagName) || 'div').toLowerCase());
      if (node && node.className) shell.className = node.className;
      return shell;
    };
    for (const block of blocks) {
      if (!block.parentNode || block.closest('a,code,pre,button')) continue;
      // Already decorated (repeated call): leave existing chips untouched.
      if (block.querySelector('.md-time')) continue;
      // A nested block (p inside li, sub-list) owns its own text and is
      // processed on its own turn; rebuilding here would drop it.
      if (block.querySelector(blockSelector)) continue;
      const atoms = [];
      const collectAtoms = (parent, ancestors, noMatch) => {
        for (const child of parent.childNodes) {
          if (child.nodeType === 3) {
            atoms.push({ value: String(child.nodeValue || ''), ancestors: ancestors, noMatch: noMatch });
            continue;
          }
          if (child.nodeType !== 1) continue;
          const tag = String(child.tagName || '').toUpperCase();
          if (tag === 'BR') {
            atoms.push({ value: '\n', br: child, ancestors: ancestors, noMatch: noMatch });
          } else if (/^(SCRIPT|STYLE|BUTTON|SVG|IMG|VIDEO|AUDIO)$/.test(tag)) {
            continue;
          } else if (/(^|\s)md-time(\s|$)/.test(String(child.className || ''))) {
            continue;
          } else {
            collectAtoms(child, ancestors.concat([child]), noMatch || /^(A|CODE|PRE)$/.test(tag));
          }
        }
      };
      collectAtoms(block, [], false);
      const pieces = [];
      let cleanText = '';
      let hadMatch = false;
      const chips = [];
      const contextText = String(block.textContent || '').replace(inline, ' ');
      const pushText = (text, ancestors) => {
        if (!text) return;
        pieces.push({ kind: 'text', text: text, ancestors: ancestors, start: cleanText.length, end: cleanText.length + text.length });
        cleanText += text;
      };
      for (const atom of atoms) {
        const value = atom.value;
        if (atom.br) {
          pieces.push({ kind: 'break', node: atom.br, ancestors: atom.ancestors, start: cleanText.length, end: cleanText.length + 1 });
          cleanText += '\n';
          continue;
        }
        if (atom.noMatch) { pushText(value, atom.ancestors); continue; }
        const matches = [];
        inline.lastIndex = 0;
        let found = inline.exec(value);
        while (found) {
          matches.push({ index: found.index, raw: found[0], seconds: secondsOf(found) });
          found = inline.exec(value);
        }
        if (!matches.length) { pushText(value, atom.ancestors); continue; }
        hadMatch = true;
        inline.lastIndex = 0;
        let cursor = 0;
        for (const entry of matches) {
          if (entry.index > cursor) pushText(value.slice(cursor, entry.index), atom.ancestors);
          let seconds = summarySnapInlineTime(entry.seconds, cues);
          // A time that matches no cue is a hallucination: recover it from
          // the transcript wording instead, or drop it and let the derived
          // pass below decide for headings/list items.
          if (seconds == null) seconds = summaryCueStartForHeading(contextText, cues);
          if (seconds != null) chips.push({ pos: cleanText.length, seconds: seconds });
          cursor = entry.index + entry.raw.length;
        }
        if (cursor < value.length) pushText(value.slice(cursor), atom.ancestors);
      }
      if (!hadMatch) continue;
      const isHeading = /^H[1-6]$/i.test(String(block.tagName || ''));
      let segments = [];
      if (isHeading) {
        // A heading is a single label: any time inside it leads the heading.
        const headChips = [];
        for (const chip of chips) if (headChips.indexOf(chip.seconds) < 0) headChips.push(chip.seconds);
        segments = [{ chips: headChips, start: 0, end: cleanText.length }];
      } else {
        const spans = summarySentenceSpans(cleanText);
        if (!spans.length) {
          // The block contained nothing but the timestamp itself.
          const only = [];
          for (const chip of chips) if (only.indexOf(chip.seconds) < 0) only.push(chip.seconds);
          segments = [{ chips: only, start: 0, end: 0 }];
        } else {
          const spanOf = pos => {
            for (let i = 0; i < spans.length; i += 1) {
              if (spans[i].start <= pos && pos < spans[i].end) return i;
            }
            return spans.length - 1;
          };
          const perSpan = spans.map(() => []);
          for (const chip of chips) {
            const list = perSpan[spanOf(chip.pos)];
            if (list.indexOf(chip.seconds) < 0) list.push(chip.seconds);
          }
          let current = null;
          spans.forEach((span, index) => {
            const list = perSpan[index];
            if (!current || list.length) {
              current = { chips: list, start: span.start, end: span.end };
              segments.push(current);
            } else {
              current.end = span.end;
            }
          });
        }
      }
      const buildShell = segment => {
        const shell = cloneShell(block);
        for (const seconds of segment.chips) shell.appendChild(makeSummaryTimeButton(item, seconds, false));
        const stack = [];
        for (const piece of pieces) {
          if (piece.end <= segment.start || piece.start >= segment.end) continue;
          let depth = 0;
          while (depth < stack.length && depth < piece.ancestors.length && stack[depth].src === piece.ancestors[depth]) depth += 1;
          while (stack.length > depth) stack.pop();
          for (let k = depth; k < piece.ancestors.length; k += 1) {
            const wrapper = cloneShell(piece.ancestors[k]);
            (stack.length ? stack[stack.length - 1].el : shell).appendChild(wrapper);
            stack.push({ src: piece.ancestors[k], el: wrapper });
          }
          const parent = stack.length ? stack[stack.length - 1].el : shell;
          if (piece.kind === 'break') {
            parent.appendChild(cloneShell(piece.node));
            continue;
          }
          const from = Math.max(piece.start, segment.start) - piece.start;
          const to = Math.min(piece.end, segment.end) - piece.start;
          if (to <= from) continue;
          parent.appendChild(document.createTextNode(piece.text.slice(from, to)));
        }
        return shell;
      };
      const parentNode = block.parentNode;
      for (const segment of segments) parentNode.insertBefore(buildShell(segment), block);
      parentNode.removeChild(block);
    }
    // 2) Fill unmarked headings and top-level list items in reading order.
    //    Headings and lists are resolved together: the previous code painted
    //    all headings first, so `lastDerived` already sat at the final heading
    //    when the first list at the top of the summary was processed and every
    //    earlier item was pushed to the end of the video.
    const chipSeconds = node => {
      const chip = node.querySelector('.md-time');
      if (!chip) return null;
      const value = Number(chip.dataset && chip.dataset.seconds);
      return Number.isFinite(value) && value >= 0 ? value : null;
    };
    const ordered = Array.from(out.querySelectorAll('h2,h3,h4,li')).filter(node => {
      if (/^LI$/i.test(String(node.tagName || ''))) {
        if (node.parentElement && node.parentElement.closest('li')) return false;
        if (String(node.textContent || '').trim().length < 8) return false;
      }
      return true;
    });
    const entries = ordered.map(node => {
      const inlineSeconds = chipSeconds(node);
      const text = String(node.textContent || '').replace(/\d{1,3}:\d{2}(?::\d{2})?/g, ' ').replace(/\s+/g, ' ').trim();
      return {
        node,
        inlineSeconds,
        value: inlineSeconds,
        matched: inlineSeconds == null ? summaryCueStartForHeading(text, cues) : null,
        estimated: false
      };
    });
    for (const entry of entries) {
      if (entry.value == null && entry.matched != null) entry.value = entry.matched;
    }
    // Interpolate every gap between known neighbours; only fall back to a
    // uniform document-position estimate when nothing anchors the section.
    const total = entries.length;
    for (let i = 0; i < total; i += 1) {
      const entry = entries[i];
      if (entry.value != null) continue;
      let prev = i - 1;
      while (prev >= 0 && entries[prev].value == null) prev -= 1;
      let next = i + 1;
      while (next < total && entries[next].value == null) next += 1;
      const prevValue = prev >= 0 ? entries[prev].value : null;
      const nextValue = next < total ? entries[next].value : null;
      let estimate = null;
      if (prevValue != null && nextValue != null) {
        estimate = prevValue + (nextValue - prevValue) * ((i - prev) / Math.max(1, next - prev));
      } else if (prevValue != null && duration > 0) {
        estimate = prevValue + Math.max(0, duration - prevValue) * ((i - prev) / Math.max(1, total - 1 - prev));
      } else if (nextValue != null) {
        estimate = nextValue * (i / Math.max(1, next));
      } else if (duration > 0) {
        estimate = (duration * i) / Math.max(1, total);
      }
      if (estimate == null) continue;
      entry.value = Math.max(0, Math.round(estimate));
      entry.estimated = true;
    }
    // Keep chips monotonic without inventing minutes: a transcript match far
    // behind the previous section is a false positive and is clamped to the
    // previous chip instead of being pushed 60 s forward (which cascaded).
    let lastValue = -1;
    for (const entry of entries) {
      if (entry.value == null) continue;
      if (entry.inlineSeconds == null && lastValue >= 0 && entry.value < lastValue) {
        if (entry.estimated || entry.value < lastValue - 20) {
          entry.value = lastValue;
          entry.estimated = true;
        }
      }
      if (duration > 0) entry.value = Math.min(entry.value, Math.max(0, Math.floor(duration) - 1));
      lastValue = Math.max(lastValue, entry.value);
    }
    for (const entry of entries) {
      if (entry.inlineSeconds != null || entry.value == null) continue;
      if (entry.node.querySelector('.md-time')) continue;
      entry.node.insertBefore(makeSummaryTimeButton(item, entry.value, entry.estimated), entry.node.firstChild);
    }
    // 3) Group the timestamped answer into the overview + chapter cards.
    structureSummaryCards(out);
  }



  window.__LPS_SF__ = {
    summaryTimeText, summaryCuesOf, timestampedTranscript, summaryCuesFromChunks,
    summaryCueStartForHeading, summarySnapInlineTime, makeSummaryTimeButton,
    seekSummaryVideo, ensureTextSummaryHeadings, decorateSummaryTimestamps, structureSummaryCards
  };
})();
