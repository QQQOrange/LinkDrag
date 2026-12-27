'use strict';
/**
 * v5.3.58 regressions:
 * 1) A 12-minute video whose ASR transcript arrives as a single part used to
 *    have every cue squeezed into the first 5 minutes, so the summary could
 *    never show a timestamp past ~04:5x.  Cues must cover the full duration.
 * 2) Video/audio summaries output a ~200-character overview paragraph first,
 *    then the existing timestamped sections.
 * 3) Summaries prefer direct audio extraction and stop waiting forever on a
 *    stalled background capture.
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

const SPOKEN = '这一句讲的是一个完整的意思，用来模拟自动语音识别出来的口语句子。';

test('a 12-minute single-part transcript is spread across the whole duration', () => {
  const { summaryCuesFromChunks, timestampedTranscript, summaryTimeText } = vmWith(
    'summaryTimeText', 'summarySplitSentences', 'summaryCuesFromChunks', 'timestampedTranscript'
  );
  const whole = SPOKEN.repeat(40); // one ASR part for a 12-minute (720 s) audio
  const cues = summaryCuesFromChunks([whole], 300, 720);
  assert.ok(cues.length > 20);
  const last = cues[cues.length - 1];
  assert.ok(last.start > 690, 'last cue must sit near the end of the 12-minute video, got ' + last.start);
  assert.ok(last.end <= 720);
  assert.ok(cues.every((cue, index) => index === 0 || cue.start >= cues[index - 1].start));
  // The timed transcript handed to the model must contain late [mm:ss] lines.
  const timed = timestampedTranscript({ transcriptCues: cues }, whole);
  const lines = timed.split('\n');
  const lastStamp = lines[lines.length - 1].match(/^\[(\d{1,2}):(\d{2})\]/);
  assert.ok(lastStamp, 'last line must start with a timestamp');
  assert.ok(Number(lastStamp[1]) * 60 + Number(lastStamp[2]) >= 660, 'timed transcript must reach the last minutes');
  assert.ok(summaryTimeText(last.start) !== '00:00');
});

test('fixed-length chunking keeps its original windows and covers the tail', () => {
  const { summaryCuesFromChunks } = vmWith('summarySplitSentences', 'summaryCuesFromChunks');
  const part = (label) => (label + '。').repeat(1) + SPOKEN;
  // Normal 300 s chunking for 720 s: three parts, each inside its own slot.
  const normal = summaryCuesFromChunks([part('第一段'), part('第二段'), part('第三段')], 300, 720);
  const starts = normal.map(cue => cue.start);
  assert.ok(starts.some(value => value >= 300 && value < 600), 'second chunk sits after 05:00');
  assert.ok(starts.some(value => value >= 600), 'third chunk sits after 10:00');
  assert.ok(normal[normal.length - 1].end <= 720);
  // Fewer parts than nominal chunks: the last present part absorbs the rest.
  const two = summaryCuesFromChunks(['甲。乙。', '丙。丁。'], 300, 900);
  assert.equal(two[2].start, 300);
  assert.ok(Math.abs(two[two.length - 1].end - 900) < 0.11);
  // A short single part still stays inside its own clip.
  const short = summaryCuesFromChunks(['甲。乙。'], 300, 60);
  assert.ok(short.every(cue => cue.start < 60 && cue.end <= 60));
  assert.deepEqual(summaryCuesFromChunks(['只有一段。'], 300, 0), []);
});

test('single-part ASR results carry their real span back from the background', () => {
  assert.match(background, /chunkSeconds: transcriptParts\.length === 1 && Number\(request\.duration\) > 0/);
  assert.match(background, /\? Number\(request\.duration\)/);
  assert.match(CONTENT, /const cueEnd = resultCues\.reduce\(/);
  assert.match(CONTENT, /Math\.round\(cueEnd\) \|\| 0/);
  // Decorator falls back to the last cue end when no duration was reported.
  assert.match(formatSource, /if \(!duration && cues\.length\) \{/);
});

test('video and audio summaries output the overview paragraph before the auto chapters', () => {
  assert.match(CONTENT, /const SUMMARY_OVERVIEW_PROMPT = `/);
  const start = CONTENT.indexOf('const SUMMARY_OVERVIEW_PROMPT =');
  const block = CONTENT.slice(start, CONTENT.indexOf('`;', start));
  const overviewPos = block.indexOf('总体概括（放在最前面）');
  const detailPos = block.indexOf('自动分段概括（紧接在总体概括之后）');
  assert.ok(overviewPos > 0 && detailPos > overviewPos, 'overview must come before the auto chapters');
  assert.match(block, /约 200 字/);
  assert.match(block, /不超过 200 字/);
  assert.match(block, /不要加标题、不要用列表、不要写时间戳/);
  assert.match(block, /根据视频内容自动划分成若干段落/);
  assert.match(block, /1–3 句简短的话概括这一段大概讲了什么/);
  assert.match(block, /不要逐句复述原文/);
  assert.match(block, /覆盖视频从开头到结尾的完整时长/);
  // Chapters must stay coarse: no per-bullet chapters and no 3–8 segment quota.
  assert.match(block, /章节要少而粗/);
  assert.match(block, /不要把每个要点、列表项或每一两句单独设成一个 ## 标题/);
  assert.match(block, /不要输出 ### 及更深层级的子标题/);
  assert.doesNotMatch(block, /3–8 段/);
  // ASR summary, subtitle summary and the non-streaming fallback all append it.
  assert.equal((CONTENT.match(/\+ SUMMARY_OVERVIEW_PROMPT/g) || []).length, 4);
  assert.match(CONTENT, /summaryPrompt: '以下文本是完整视频的 ASR 转写，不是空内容。请直接总结，不要要求用户补充文本。' \+ SUMMARY_OVERVIEW_PROMPT/);
  assert.match(CONTENT, /summaryPrompt: '以下文本是完整的视频字幕\/语音转写，不是空内容。请直接依据它总结视频主题、要点和结论，不要回答“没有内容”或要求用户补充字幕。' \+ SUMMARY_OVERVIEW_PROMPT/);
  assert.match(CONTENT, /summaryPrompt: '以下正文实际上是一段完整视频的字幕\/语音转写，不是空内容。请直接依据它总结视频主题、要点和结论，不要回答“没有内容”或要求用户补充字幕。' \+ SUMMARY_OVERVIEW_PROMPT/);
  // The default media prompts follow the same order.
  assert.match(CONTENT, /const MEDIA_VIDEO_PROMPT = `[^`]*\$\{SUMMARY_OVERVIEW_PROMPT\}/);
  // Background default template + time rule match.
  assert.match(background, /1\. 总体概括（放在最前面）/);
  assert.match(background, /2\. 自动分段概括（紧接在总体概括之后）/);
  assert.match(background, /覆盖视频从开头到结尾的完整时长/);
  assert.match(background, /每个要点（列表项）的开头用 \[mm:ss\] 标注对应时间/);
  assert.match(background, /不要写进开头的总体概括段/);
  assert.match(background, /每个段落标题下用 1–3 句概括这一段大概讲了什么/);
  assert.match(background, /章节要少而粗/);
  assert.match(background, /不要逐条分段，也不要使用 ### 子标题/);
  assert.doesNotMatch(background, /一般 3–8 段/);
});

test('summaries prefer direct audio extraction before recording the player', () => {
  const directPos = CONTENT.indexOf("if (status) status.textContent = '正在直接提取视频音轨…';");
  const localPos = CONTENT.indexOf('extractAudioFromVideo(candidate),', directPos);
  const capturePos = CONTENT.indexOf('let backgroundVideo = null;', directPos);
  assert.ok(directPos > 0, 'direct video audio extraction block must exist');
  assert.ok(capturePos > directPos, 'direct extraction must run before background capture');
  assert.ok(localPos > directPos, 'direct extraction must run before local capture helpers');
  const blockStart = CONTENT.lastIndexOf('if (!audio && !audioTranscript && !isDouyinPage', directPos);
  const block = CONTENT.slice(blockStart, CONTENT.indexOf('if (!audio && !audioTranscript && !isDouyinPage && expectedDuration > 1200)', blockStart));
  assert.match(block, /const directVideo = await requestRemoteTranscript\(\{/);
  assert.match(block, /maxBytes: 110 \* 1024 \* 1024/);
  assert.match(block, /audioTranscriptCues = remoteTranscriptCues\(directVideo\)/);
  assert.match(block, /270000\)/);
  assert.match(background, /离线音频转写超过 300 秒没有返回/);
  assert.match(background, /300000\)/);
});

test('a stalled background capture gives up quickly instead of capturing forever', () => {
  const captures = CONTENT.match(/Date\.now\(\) - lastWall > 6000/g) || [];
  assert.ok(captures.length >= 2, 'both MediaRecorder and Web Audio element captures need a stall guard');
  assert.match(CONTENT, /if \(now > lastTime \+ 0\.05\) \{ lastTime = now; lastWall = Date\.now\(\); \}\s*\n\s*else if \(Date\.now\(\) - lastWall > 6000\) finish\(\);/);
  assert.match(CONTENT, /clearInterval\(watch\);/);
});
