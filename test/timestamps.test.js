'use strict';
/**
 * Video summaries annotate their sections with clickable timestamps.
 * Pure helpers are exercised in a VM; wiring is checked against the source.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'src', 'extension.content.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'extension', 'content.css'), 'utf8');
const formatSource = fs.readFileSync(path.join(ROOT, 'extension', 'ai-summary-format.js'), 'utf8');
const built = fs.readFileSync(path.join(ROOT, 'extension', 'content.js'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
const offscreen = fs.readFileSync(path.join(ROOT, 'extension', 'offscreen.js'), 'utf8');
const mediaHook = fs.readFileSync(path.join(ROOT, 'extension', 'media_hook.js'), 'utf8');

function extractFunction(name) {
  const start = formatSource.indexOf('  function ' + name + '(');
  assert.ok(start >= 0, name + ' must exist');
  const end = formatSource.indexOf('\n  function ', start + 12);
  assert.ok(end > start, name + ' must be followed by another function');
  return formatSource.slice(start, end);
}

function vmWith(...names) {
  const context = vm.createContext({});
  vm.runInContext(names.map(extractFunction).join('\n') + '\nthis.api = { ' + names.join(', ') + ' };', context);
  return context.api;
}

test('timestamps are formatted as mm:ss and h:mm:ss', () => {
  const { summaryTimeText } = vmWith('summaryTimeText');
  assert.equal(summaryTimeText(0), '00:00');
  assert.equal(summaryTimeText(65), '01:05');
  // Floor, not round: a cue starting at 59.6 s must still read 00:59 so the
  // click lands at the start of its sentence instead of skipping a syllable.
  assert.equal(summaryTimeText(59.6), '00:59');
  assert.equal(summaryTimeText(3725), '1:02:05');
  assert.equal(summaryTimeText(Infinity), '00:00');
  assert.equal(summaryTimeText(NaN), '00:00');
  assert.equal(summaryTimeText(-5), '00:00');
});

test('headings are matched to the transcript for fallback timestamps', () => {
  const { summaryCueStartForHeading } = vmWith('summaryCueStartForHeading');
  const cues = [
    { start: 42, text: '我们先聊人工智能的发展历史' },
    { start: 130, text: '接下来是模型的训练方法' },
    { start: 240, text: '最后做个总结' }
  ];
  assert.equal(summaryCueStartForHeading('人工智能的发展历史', cues), 42);
  assert.equal(summaryCueStartForHeading('模型的训练方法', cues), 130);
  assert.equal(summaryCueStartForHeading('完全无关的标题', cues), null);
  assert.equal(summaryCueStartForHeading('', cues), null);
  assert.equal(summaryCueStartForHeading('人工智能的发展历史', [{ start: Infinity, text: '人工智能的发展历史' }]), null);
});

test('summary requests carry timestamped subtitles and a timestamp instruction', () => {
  assert.match(formatSource, /function timestampedTranscript\(state, fallbackText\)/);
  assert.match(source, /const timedText = timestampedTranscript\(state, transcript\);/);
  assert.equal((source.match(/timestamps: summaryCuesOf\(item\)\.length > 0/g) || []).length, 2);
  assert.match(background, /【时间标注】/);
  assert.match(background, /request\.timestamps/);
  // The content script sends up to 26 000 characters of timed subtitles; the
  // background's 22 000-character clip used to discard the end of the video.
  // The non-streaming video fallback (action 'summary' + timestamps) carries
  // the same transcript and shares the larger budget.
  assert.match(background, /const videoTranscriptTask = action === 'video' \|\| \(action === 'summary' && request\.timestamps\);/);
  assert.match(background, /const textLimit = videoTranscriptTask \? 40000 : 22000;/);
  assert.match(background, /const text = String\(request\.text \|\| ''\)\.slice\(0, textLimit\);/);
  // ASR-only summaries now send the same timed transcript + instruction.
  assert.match(source, /const timedText = timestampedTranscript\(state, text\);/);
  assert.match(source, /timestamps: hasTimestamps,/);
  assert.equal((source.match(/timestamps: hasTimestamps,/g) || []).length, 2);
});

test('timed cues survive every subtitle and ASR source', () => {
  // The YouTube page hooks used to return text only, which dropped every cue.
  assert.match(mediaHook, /ytCues = nativeCues/);
  assert.match(mediaHook, /ytCues = ytEventCues/);
  assert.match(mediaHook, /cues: ytCues/);
  assert.match(mediaHook, /cues: ytTranscriptCues/);
  assert.match(source, /cues: Array\.isArray\(event\.data\.cues\) \? event\.data\.cues : \[\]/);
  // Remote ASR chunks become timed cues instead of vanishing.
  assert.match(offscreen, /parts: parts/);
  assert.match(background, /parts: transcriptParts,/);
  assert.match(source, /function remoteTranscriptCues\(remote\)/);
  assert.match(source, /cues: remoteTranscriptCues\(remote\)/);
  assert.match(source, /cues: audioTranscriptCues/);
  assert.match(source, /summaryCuesFromChunks\(result\.parts, result\.chunkSeconds, result\.duration\)/);
  // Background echoes the cues/duration the content script sent with a transcript.
  assert.match(background, /cues: Array\.isArray\(request\.cues\) \? request\.cues : \[\]/);
  assert.match(background, /duration: Number\(request\.duration\) \|\| 0/);
});

test('every summary section is decorated and clicking a time seeks the video', () => {
  assert.match(formatSource, /function decorateSummaryTimestamps\(item, out\)/);
  assert.match(formatSource, /summarySnapInlineTime\(entry\.seconds, cues\)/);
  assert.match(formatSource, /summaryCueStartForHeading\(contextText, cues\)/);
  assert.match(formatSource, /summaryCueStartForHeading\(text, cues\)/);
  assert.match(formatSource, /function seekSummaryVideo\(item, seconds, button\)/);
  assert.match(formatSource, /video\.currentTime = target;/);
  assert.match(formatSource, /video\.play\(\)/);
  assert.match(formatSource, /已跳转到/);
  assert.ok((source.match(/decorateSummaryTimestamps\(item, out\)/g) || []).length >= 6);
});

test('web page summaries share the same outline/TOC structure', () => {
  assert.match(source, /DEFAULT_SUMMARY_PROMPT = '[^']*## 二级标题/);
  assert.match(source, /请务必使用 Markdown 的 ## 二级标题/);
  assert.match(formatSource, /function ensureTextSummaryHeadings\(item, out\)/);
  assert.match(formatSource, /block\.replaceWith\(heading, body\)/);
  assert.match(source, /ensureTextSummaryHeadings\(item, out\);/);
  const deltaStart = source.indexOf("if (msg.type === 'delta') {");
  const deltaBlock = source.slice(deltaStart, deltaStart + 900);
  assert.doesNotMatch(deltaBlock, /refreshSummaryToc\(item\)/);
  assert.match(deltaBlock, /scrollSummaryPane\(item, scroller, stick \? scroller\.scrollHeight : prevTop\)/);
});

test('article TOC navigation also scrolls the page', () => {
  assert.match(source, /function jumpArticleToHeading\(summaryHeading\)/);
  assert.match(source, /function summaryIsCurrentPage\(item\)/);
  assert.match(source, /jumpArticleToHeading\(node\)/);
  assert.match(source, /scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/);
});

test('streaming preserves scroll and does not rebuild the TOC on every tick', () => {
  assert.match(source, /_lastSummaryScrollAt/);
  assert.match(source, /prevTop \+ scroller\.clientHeight >= scroller\.scrollHeight - 16/);
  assert.match(source, /item\._streamDeferred = setTimeout/);
  assert.doesNotMatch(source, /if \(out && typeof refreshSummaryToc === 'function' && collectSummaryHeadings\(out\)/);
});

test('every heading gets a timestamp, with an estimate when matching fails', () => {
  assert.match(formatSource, /const chipSeconds = node => \{/);
  assert.match(formatSource, /let estimate = null;/);
  assert.match(formatSource, /estimate = \(duration \* i\) \/ Math\.max\(1, total\);/);
  assert.match(formatSource, /summaryCueStartForHeading\(text, cues\)/);
  assert.match(formatSource, /const ordered = Array\.from\(out\.querySelectorAll\('h2,h3,h4,li'\)\)/);
  assert.match(formatSource, /按章节位置估算/);
});

test('icon and label share one centre line', () => {
  // v5.3.39: the label height follows the button scale variable.
  assert.match(source, /\.ldp-video-ai span\{display:inline-flex;align-items:center;height:calc\(14px \* var\(--ldp-btn-scale,1\)\);line-height:calc\(14px \* var\(--ldp-btn-scale,1\)\)/);
  // v5.3.39: gap / height follow the scale variable so the layout stays centred.
  assert.match(source, /justify-content:center;gap:calc\(6px \* var\(--ldp-btn-scale,1\)\);height:calc\(28px \* var\(--ldp-btn-scale,1\)\)/);
  assert.match(source, /\.ldp-download-pill-text\{[^}]*display:inline-flex;align-items:center;height:14px;line-height:14px/);
  assert.match(source, /min-height:30px;line-height:1\.2;font-size:15\.5px/);
});

test('time chips are pill-styled and excluded from TOC labels', () => {
  assert.match(source, /\.summary-window \.markdown \.md-time\{/);
  assert.match(source, /\.md-time::before/);
  assert.match(source, /labelNode\.querySelectorAll\('\.md-time,\.md-cite'\)/);
  assert.match(built, /md-time/);
  assert.match(formatSource, /已跳转到/);
});

test('a generic phrase repeated in the intro cannot drag a section backwards', () => {
  const { summaryCueStartForHeading } = vmWith('summaryCueStartForHeading');
  // "核心观点" appears in the intro AND in the real section: a tie used to be
  // won by the first cue, so the chip showed 03:xx and seeked to minute 3.
  const tied = [
    { start: 3, text: '开场先讲核心观点，然后进入正题' },
    { start: 1863, text: '核心观点是 AI 可以靠代码吞吃一切' }
  ];
  assert.equal(summaryCueStartForHeading('核心观点', tied), null);

  // A clear winner still resolves exactly.
  const unique = [
    { start: 3, text: '开场白和本期主题介绍' },
    { start: 1863, text: '核心观点是 AI 可以靠代码吞吃一切' }
  ];
  assert.equal(summaryCueStartForHeading('核心观点', unique), 1863);

  // Short titles with no distinctive phrase fall through to the estimate.
  assert.equal(summaryCueStartForHeading('总结', [{ start: 9, text: '随便一段内容' }]), null);
});

test('derived chips stay in reading order without being pushed into invented minutes', () => {
  assert.ok(formatSource.includes('let lastValue = -1;'));
  assert.ok(formatSource.includes('entry.value < lastValue - 20'));
  assert.ok(formatSource.includes('entry.value = lastValue;'));
  // The old +60 s cascade pushed every following chip forward.
  assert.ok(!formatSource.includes('lastDerived + 60'));
  assert.ok(formatSource.includes('value = Math.min(value, Math.max(0, Math.floor(duration) - 1));') === false);
  assert.ok(formatSource.includes('entry.value = Math.min(entry.value, Math.max(0, Math.floor(duration) - 1));'));
  // Headings and list items are resolved in one ordered pass, so an early
  // list is never forced behind the final heading.
  assert.equal((formatSource.match(/querySelectorAll\('h2,h3,h4,li'\)/g) || []).length, 1);
  assert.ok(formatSource.includes("entry.node.insertBefore(makeSummaryTimeButton(item, entry.value, entry.estimated), entry.node.firstChild);"));
});

test('chunked ASR text is placed on the video timeline', () => {
  const { summarySplitSentences, summaryCuesFromChunks } = vmWith('summarySplitSentences', 'summaryCuesFromChunks');
  const parts = ['第一句话。第二句话继续说下去。', '第三段的内容。'];
  const cues = summaryCuesFromChunks(parts, 300, 900);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].start, 0);
  assert.equal(cues[2].start, 300);
  assert.equal(cues[2].text, '第三段的内容。');
  assert.ok(cues[0].start < cues[1].start && cues[1].start < cues[2].start);
  assert.ok(cues[cues.length - 1].end <= 900);
  // A single un-timed chunk has no anchor: do not invent times past its end.
  assert.deepEqual(summaryCuesFromChunks(['只有一段。'], 300, 0), []);
  // The last chunk is clamped to the real duration.
  const short = summaryCuesFromChunks(['甲。乙。'], 300, 60);
  assert.ok(short.length === 2 && short.every(cue => cue.start < 60 && cue.end <= 60));
  // Unpunctuated ASR output is still split into several timed cues.
  const raw = '这是一段没有任何标点符号而且非常长的自动语音识别文本'.repeat(5);
  assert.ok(summarySplitSentences(raw).length >= 3);
  assert.ok(summaryCuesFromChunks([raw], 120, 120).length >= 3);
});

test('model-written timestamps are validated against the real cues', () => {
  const { summarySnapInlineTime } = vmWith('summarySnapInlineTime');
  const cues = [
    { start: 42, end: 45, text: '人工智能的发展历史' },
    { start: 130, end: 134, text: '模型的训练方法' },
    { start: 1863, end: 1868, text: '核心观点' }
  ];
  assert.equal(summarySnapInlineTime(42, cues), 42);
  // A time inside a cue snaps to the start of that line.
  assert.equal(summarySnapInlineTime(43.5, cues), 42);
  assert.equal(summarySnapInlineTime(130, cues), 130);
  // A hallucinated time (far from every cue) is rejected.
  assert.equal(summarySnapInlineTime(600, cues), null);
  // Without a timed transcript the model value is kept as-is.
  assert.equal(summarySnapInlineTime(130, []), 130);
  assert.equal(summarySnapInlineTime(NaN, cues), null);
  // All bracket styles the inline decorator accepts.
  assert.match(formatSource, /const inline = \/\[\\\[【\]\\s\*\(\\d\{1,3\}\)\[:：\]/);
  assert.equal((formatSource.match(/inline\.exec\(value\)/g) || []).length, 2);
  assert.ok(formatSource.includes('parentNode.removeChild(block);'));
  assert.ok(formatSource.includes('function summarySentenceSpans(text)'));
});

test('the timed transcript never cuts a subtitle line in half', () => {
  const { timestampedTranscript } = vmWith('summaryTimeText', 'timestampedTranscript');
  const cues = [];
  for (let i = 0; i < 400; i += 1) {
    cues.push({ start: i * 3.4, text: '句' + i + '：' + '这是一段刚好用来测试长度边界的字幕内容'.repeat(4) });
  }
  const text = timestampedTranscript({ transcriptCues: cues }, 'fallback');
  assert.ok(text.length <= 26000, 'timed transcript must respect the character cap');
  const lines = text.split('\n');
  assert.ok(lines.length > 50);
  assert.ok(lines.length < cues.length, 'long transcripts are truncated by whole lines');
  assert.ok(lines.every(line => /^\[\d{1,2}:\d{2}\] 句\d+：/.test(line)), 'no line is cut mid-way');
  assert.ok(lines.every(line => line.endsWith('字幕内容')), 'every line keeps its complete text');
});
