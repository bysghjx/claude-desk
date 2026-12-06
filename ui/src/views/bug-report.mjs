import { $, setText } from '../core/dom.mjs';
import { guarded } from '../core/ui.mjs';

export function createBugReport({store, api, toast}) {
  const dialog = $('#bug-report'), description = $('#bug-report-description'), include = $('#bug-report-include');
  const preview = $('#bug-report-preview'), status = $('#bug-report-status');
  const traceBox = $('#bug-report-trace'), tracePreview = $('#bug-report-trace-preview');
  const sessionPreview = $('#bug-report-session-preview');
  const evidencePreview = $('#bug-report-evidence-preview'), sessionSelect = $('#bug-report-session');
  const transcriptToggle = $('#bug-report-include-transcript'), transcriptBox = $('#bug-report-transcript');
  const transcriptPreview = $('#bug-report-transcript-preview');
  const buttons = ['#bug-report-save', '#bug-report-copy', '#bug-report-github'].map(id => $(id));
  let capture = {}, transcript = '', threadId, choices = [], collecting = false, loadingTranscript = false, writing = false, generation = 0;

  const reportParts = () => ({
    description:description.value.trim(),
    diagnostics:include.checked ? capture.diagnostics || '' : '',
    timeline:include.checked ? capture.timeline || '' : '',
    session:include.checked ? capture.session || '' : '',
    evidence:include.checked ? capture.evidence || '' : '',
    transcript:transcriptToggle.checked ? transcript : ''
  });
  function reportText(parts) {
    return [
      parts.description && `## 问题和复现步骤\n\n${parts.description}`,
      parts.diagnostics && `## 诊断信息\n\n\`\`\`text\n${parts.diagnostics}\n\`\`\``
    ].filter(Boolean).join('\n\n');
  }
  function render() {
    preview.hidden = !include.checked;
    traceBox.hidden = !include.checked || collecting || !(capture.timeline || capture.session || capture.evidence);
    setText(preview, collecting ? '正在收集诊断信息…' : capture.diagnostics || '暂无诊断信息');
    setText(tracePreview, capture.timeline || '暂无近期事件');
    sessionPreview.hidden = !capture.session;
    setText(sessionPreview, capture.session || '');
    evidencePreview.hidden = !capture.evidence;
    setText(evidencePreview,capture.evidence || '');
    sessionSelect.disabled = writing;
    transcriptToggle.disabled = !threadId;
    transcriptBox.hidden = !transcriptToggle.checked;
    setText(transcriptPreview,loadingTranscript ? '正在读取会话正文…' : transcript || '当前会话暂无正文');
    const parts = reportParts();
    const busy = writing || (include.checked && collecting) || (transcriptToggle.checked && loadingTranscript);
    buttons[0].disabled = busy || !Object.values(parts).some(Boolean);
    for (const button of buttons.slice(1)) button.disabled = busy || !reportText(parts);
  }
  async function open() {
    if (dialog.open) return;
    const token = ++generation;
    collecting = true;
    loadingTranscript = false;
    capture = {};
    transcript = '';
    threadId = null;
    choices = [];
    sessionSelect.replaceChildren(new Option('仅报告应用环境',''));
    transcriptToggle.checked = false;
    setText(status, '');
    dialog.showModal();
    render();
    try {
      const options=await api('bug-report:sessions',store.selected);
      if(token!==generation)return;
      choices=options||[];
      const rows=choices.map((item,index)=>new Option(
        `${item.status==='interrupted'?'中断 · ':item.failed?'失败 · ':''}${item.title}${item.time?' · '+new Date(item.time).toLocaleString():''}`,String(index)
      ));
      sessionSelect.prepend(...rows);
      if(rows.length)sessionSelect.value='0';
    } catch { if(token!==generation)return; }
    await collectSelection();
  }
  async function collectSelection() {
    const token=++generation, choice=sessionSelect.value===''?null:choices[Number(sessionSelect.value)];
    threadId=choice?.threadId??null;
    capture={};transcript='';loadingTranscript=false;collecting=true;
    transcriptToggle.checked=false;
    setText(status,'');
    render();
    try {
      const info=await api('bug-report:collect',threadId,choice?.turnId);
      if(token===generation)capture=info||{};
    } catch {
      if(token===generation)setText(status,'无法收集诊断信息，可以继续填写并导出报告。');
    } finally {
      if(token===generation){collecting=false;render();}
    }
  }
  async function loadTranscript() {
    if (!transcriptToggle.checked || loadingTranscript || transcript || !threadId) { render(); return; }
    const token = generation;
    loadingTranscript = true;
    render();
    try {
      const text = await api('bug-report:transcript',threadId);
      if (token === generation) transcript = text;
    } catch {
      if (token === generation) setText(status,'无法读取当前会话正文，可以继续导出其他信息。');
    } finally {
      if (token === generation) { loadingTranscript=false; render(); }
    }
  }
  async function write(action) {
    const parts = reportParts();
    const text=reportText(parts);
    if (writing || (include.checked && collecting) || (transcriptToggle.checked && loadingTranscript) ||
        !(action==='save' ? Object.values(parts).some(Boolean) : text)) return;
    writing = true;
    render();
    try {
      if (action === 'save') {
        if (await api('bug-report:save', parts)) setText(status, 'ZIP 已保存，可作为附件发送。');
      } else {
        await api('copy', text);
        setText(status, action === 'github' ? '已复制报告，可在 GitHub 页面粘贴并提交。' : '报告已复制。');
        if (action === 'github') await api('bug-report:github');
      }
    } finally { writing = false; render(); }
  }

  $('#open-bug-report').addEventListener('click', open);
  $('#close-bug-report').addEventListener('click', () => dialog.close());
  description.addEventListener('input', render);
  include.addEventListener('change', render);
  transcriptToggle.addEventListener('change', loadTranscript);
  sessionSelect.addEventListener('change',collectSelection);
  buttons[0].addEventListener('click', guarded(toast, () => write('save')));
  buttons[1].addEventListener('click', guarded(toast, () => write('copy')));
  buttons[2].addEventListener('click', guarded(toast, () => write('github')));
}
