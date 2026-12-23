/* LinkDrag AI summary prompts — kept separate from the UI bundle so prompt
 * templates can evolve without touching the page runtime. */
(() => {
  'use strict';
  const SUMMARY_TEMPLATE_PROMPTS = {
    general: '',
    meeting: '请按会议纪要组织：会议主题、关键结论、待办事项（含负责人/时间，若原文未说明则标注）、风险与分歧。',
    study: '请按学习笔记组织：核心概念、要点解释、例子、易错点，并在最后给出 3 道复习题。',
    timeline: '请按时间线组织：按时间顺序列出事件或论述；原文没有明确时间时按叙述顺序排列。',
    qa: '请按问答卡片组织：用 5–8 组「问题 / 答案」覆盖全文重点。'
  };
  function summaryStylePrompt(settings) {
    const template = SUMMARY_TEMPLATE_PROMPTS[settings.summaryTemplate] || '';
    const language = settings.summaryLanguage === 'zh' ? '请用简体中文输出。'
      : settings.summaryLanguage === 'en' ? 'Write the summary in English.'
        : settings.summaryLanguage === 'ja' ? '日本語で要約してください。'
          : '输出语言与原文一致；原文以中文为主时使用简体中文。';
    return '\n\n【输出要求】' + (template ? template + ' ' : '') + language;
  }


  window.__LPS_PROMPTS__ = {
    templates: SUMMARY_TEMPLATE_PROMPTS,
    style: settings => summaryStylePrompt(settings)
  };
})();
