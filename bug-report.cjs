const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const {crc32, deflateRawSync} = require('node:zlib');
const {createHash, createHmac, randomBytes} = require('node:crypto');
const {redactDiagnostic} = require('./diagnostic-redact.cjs');

const RETRY_CODES = new Set(['rate_limit', 'overloaded', 'server_error', 'authentication_failed', 'billing_error', 'model_not_found']);
const STATUSES = new Set(['idle', 'starting', 'waiting', 'thinking', 'generating', 'tool', 'approval', 'running', 'done', 'error', 'stopped', 'interrupted']);
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const failedTurn = turn => turn?.status === 'error' || turn?.status === 'interrupted';
const version = value => typeof value === 'string' && /^v?\d+\.\d+\.\d+(?:-[\w.]+)?(?:\s*\(Claude Code\))?$/i.test(value.trim())
  ? value.trim().replace(/\s*\(Claude Code\)$/i, '') : '未知';
const modelId = value => typeof value === 'string' && /^[\w.:/\-[\]]{1,150}$/.test(value) && !/(?:sk-|gh[pousr]_|github_pat_)/i.test(value)
  ? value : '未知';

function errorKind(message) {
  const text = String(message ?? '');
  const status = text.match(/\bHTTP\s+([45]\d{2})\b/i)?.[1];
  if (status) return `HTTP ${status}`;
  if (/完成前意外断开|connection reset|ECONNRESET|stream (?:disconnect|terminated)/i.test(text)) return '流中断';
  if (/timeout|timed out|ETIMEDOUT|超时/i.test(text)) return '超时';
  if (/工具调用异常/.test(text)) return '工具调用异常';
  if (/unrecognized_model/i.test(text)) return 'CLI 未识别模型';
  return '';
}

function createBugDiagnostics() {
  const recent = [];
  function record({threadId, source, code, status, attempt, message} = {}) {
    let label;
    if (source === 'api_retry') {
      label = `API 重试 · ${RETRY_CODES.has(code) ? code : '原因未知'}`;
      if (Number.isInteger(status) && status >= 400 && status < 600) label += ` · HTTP ${status}`;
      if (integer(attempt) !== null) label += ` · 第 ${attempt} 次`;
    } else if (source === 'renderer-exit') {
      label = '渲染进程退出';
    } else {
      const kind = errorKind(message);
      if (kind) label = `CLI · ${kind}`;
    }
    if (!label) return;
    recent.push({threadId, time: new Date().toISOString(), label});
    if (recent.length > 80) recent.shift();
  }
  function eventsFor(threadId) {
    return recent.filter(event => !event.threadId || (threadId && event.threadId === threadId))
      .slice(-12).map(({time, label}) => `${time} ${label}`);
  }
  return {record, eventsFor};
}

const TRACE_EVENTS = new Set([
  'upstream_http', 'upstream_stream_end', 'upstream_reply', 'upstream_transport_error',
  'cli_request', 'cli_retry', 'cli_response_end', 'cli_replaced_output', 'cli_result',
  'context_window', 'wheel_scroll', 'slow_turn_render'
]);
const EVIDENCE_EVENTS = new Set(['upstream_error_body','cli_failure','cli_stderr','renderer_exception','renderer_exit','main_exception']);
const threadTag = id => typeof id === 'string' && id ? createHash('sha256').update('claude-desk-report:'+id).digest('hex').slice(0,12) : '';
const TRACE_NUMBERS = ['status', 'bytes', 'requests', 'attempt', 'tools', 'usedTokens', 'window', 'modelWindow',
  'durationMs', 'delta', 'scrollBefore', 'scrollAfter', 'scrollMax'];
const TRACE_FLAGS = ['stream', 'done', 'lastUsage', 'hasFinishReason', 'hasTools', 'failed', 'aborted', 'discarded', 'nested'];
const TRACE_LABELS = {
  protocol: new Set(['chat', 'responses']),
  terminal: new Set(['done', 'eof', 'invalid_frame', 'upstream_error', 'response_completed', 'response_incomplete', 'response_failed']),
  reason: new Set([...RETRY_CODES, 'end_turn', 'tool_use', 'max_tokens', 'refusal', 'stop_sequence', 'pause_turn']),
  source: new Set(['model', 'cli']),
  direction: new Set(['up', 'down'])
};
const TRACE_LIMIT = 400;
const TRACE_BYTES = 256 * 1024;
const EVIDENCE_LIMIT = 48;
const TRACE_IDS = ['threadId', 'messageId'];
function traceFields(entry, data) {
  for (const key of TRACE_NUMBERS) if (integer(data[key]) !== null) entry[key] = data[key];
  for (const key of TRACE_FLAGS) if (typeof data[key] === 'boolean') entry[key] = data[key];
  for (const [key, values] of Object.entries(TRACE_LABELS)) if (values.has(data[key])) entry[key] = data[key];
  if (EVIDENCE_EVENTS.has(entry.event)) {
    if (typeof data.text === 'string' && data.text.trim()) {
      const stderr=entry.event==='cli_stderr';
      entry.text = redactDiagnostic(data.text,{limit:stderr?8000:1500,tail:stderr});
    }
    if (typeof data.stderr === 'string' && data.stderr.trim() && entry.event==='cli_failure') {
      entry.stderr = redactDiagnostic(data.stderr,{limit:8000,tail:true});
    }
  }
  return entry;
}
function readTrace(file) {
  if (!file) return [];
  let fd;
  try {
    fd = fsSync.openSync(file, 'r');
    const {size} = fsSync.fstatSync(fd), buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    const length = fsSync.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.subarray(0,length).toString('utf8').trim().split('\n').slice(-(TRACE_LIMIT + EVIDENCE_LIMIT)).flatMap(line => {
      try {
        const row = JSON.parse(line);
        if ((!TRACE_EVENTS.has(row.event) && !EVIDENCE_EVENTS.has(row.event)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.time)) return [];
        const entry = traceFields({time:row.time,event:row.event},row);
        for (const key of TRACE_IDS) if (typeof row[key] === 'string' && /^[a-f0-9]{12}$/.test(row[key])) entry[key] = row[key];
        return [entry];
      } catch { return []; }
    });
  } catch { return []; }
  finally { if (fd !== undefined) fsSync.closeSync(fd); }
}
function createDetailedDiagnostics({file, now = Date.now} = {}) {
  const salt = randomBytes(16), restored = readTrace(file);
  const entries = restored.filter(row=>TRACE_EVENTS.has(row.event)).slice(-TRACE_LIMIT);
  const crash = file && readTrace(file+'.crash').at(-1);
  const evidence = restored.filter(row=>EVIDENCE_EVENTS.has(row.event));
  if (crash && !evidence.some(row=>row.event===crash.event && row.time===crash.time)) evidence.push(crash);
  evidence.splice(0,Math.max(0,evidence.length-EVIDENCE_LIMIT));
  let timer, dirty = false, writing = Promise.resolve();
  const encode = rows => rows.map(entry=>JSON.stringify(entry)).join('\n');
  const scoped = (rows,id,incident) => {
    const tag=threadTag(id), start=incident?.startedAt, end=incident?.finishedAt;
    return rows.filter(row => {
      if(id!==undefined && row.threadId && row.threadId!==tag)return false;
      if(tag && !row.threadId && row.event.startsWith('upstream_'))return false;
      const time=Date.parse(row.time);
      return (!Number.isFinite(start)||time>=start-2000)&&(!Number.isFinite(end)||time<=end+5000);
    });
  };
  const snapshot = (id,incident) => encode(scoped(entries,id,incident));
  const evidenceFor = (id,incident) => {
    const lines=[];
    let remaining=TRACE_BYTES;
    for (const row of scoped(evidence,id,incident).reverse()) {
      const line=JSON.stringify(row);
      if(line.length+1>remaining)continue;
      lines.push(line);
      remaining-=line.length+1;
    }
    return lines.reverse().join('\n');
  };
  function flush() {
    clearTimeout(timer); timer = null;
    if (!file || !dirty) return writing;
    dirty = false;
    const data = encode([...entries,...evidence].sort((a,b)=>a.time.localeCompare(b.time))) + '\n';
    writing = writing.then(async () => {
      await fs.mkdir(path.dirname(file),{recursive:true});
      await fs.writeFile(file+'.tmp',data,'utf8');
      await fs.rename(file+'.tmp',file);
    }).catch(() => { dirty = true; });
    return writing;
  }
  function record(event, data = {}) {
    if ((!TRACE_EVENTS.has(event) && !EVIDENCE_EVENTS.has(event)) || !data || typeof data !== 'object') return;
    const entry = traceFields({time:new Date(now()).toISOString(),event},data);
    if (typeof data.threadId === 'string' && data.threadId.length <= 150 && data.threadId) entry.threadId = threadTag(data.threadId);
    if (typeof data.messageId === 'string' && data.messageId.length <= 150 && data.messageId) {
      entry.messageId = createHmac('sha256',salt).update(data.messageId).digest('hex').slice(0,12);
    }
    const important = EVIDENCE_EVENTS.has(event), rows = important ? evidence : entries;
    if (event==='cli_stderr') {
      const previous=rows.findIndex(row=>row.event===event && row.threadId===entry.threadId);
      if(previous>=0)rows.splice(previous,1);
    }
    rows.push(entry);
    if (rows.length > (important ? EVIDENCE_LIMIT : TRACE_LIMIT)) rows.shift();
    if (file) {
      dirty = true;
      if (!timer) { timer=setTimeout(flush,250); timer.unref?.(); }
    }
    if (file && event==='main_exception') try {fsSync.writeFileSync(file+'.crash',JSON.stringify(entry)+'\n','utf8');} catch {}
  }
  return {record,snapshot,evidenceFor,flush};
}
function reportSessions(threads, selected) {
  const time = turn => Number.isFinite(turn?.finishedAt) ? turn.finishedAt : turn?.startedAt || 0;
  const failures = threads.flatMap(thread => (thread.turns||[]).filter(failedTurn).slice(-5).map(turn=>({thread,turn})))
    .sort((a,b)=>time(b.turn)-time(a.turn));
  const current = threads.find(thread=>thread.id===selected);
  const fallback = failures[0];
  const currentTurn=current?.turns?.at(-1);
  const initial = failedTurn(currentTurn) ? {thread:current,turn:currentTurn}
    : fallback || (current ? {thread:current,turn:currentTurn} : null);
  const make = ({thread,turn}) => ({threadId:thread.id,turnId:turn?.id || '', title:thread.title || '未命名会话',
    status:turn?.status, failed:failedTurn(turn), time:time(turn)});
  const rows = [...(initial?[initial]:[]),...(current?[{thread:current,turn:currentTurn}]:[]),...failures.slice(0,20)].map(make);
  return [...new Map(rows.map(row=>[JSON.stringify([row.threadId,row.turnId]),row])).values()];
}

function sessionSnapshot(thread, selectedTurn) {
  if (!thread) return '';
  const count = status => (status || []).reduce((out,tool) => {
    const state = STATUSES.has(tool.status) ? tool.status : 'unknown';
    out[state] = (out[state] || 0) + 1;
    return out;
  },{});
  const turns = thread.turns ?? [], turn = selectedTurn || turns.at(-1);
  const usage = turn?.reportContext || ((!selectedTurn || selectedTurn===turns.at(-1)) ? thread.contextUsage : null);
  const date = value => integer(value) !== null && value <= 8640000000000000 ? new Date(value).toISOString() : null;
  const snapshot = {
    threadId:threadTag(thread.id),
    model:modelId(turn?.reportSettings?.model || thread.model),
    status:STATUSES.has(thread.status)?thread.status:'unknown',
    turnCount:turns.length,
    context:usage ? {model:modelId(usage.model), usedTokens:integer(usage.usedTokens), window:integer(usage.contextWindow),
      modelWindow:integer(usage.modelContextWindow), source:TRACE_LABELS.source.has(usage.windowSource)?usage.windowSource:null} : null,
    recentTurns:turns.slice(-30).map(turn=>({
      started:date(turn.startedAt), finished:date(turn.finishedAt), status:STATUSES.has(turn.status)?turn.status:'unknown',
      requests:integer(turn.requests), tools:count(turn.tools),
      error:errorKind(turn.error)||null
    }))
  };
  if (turn) {
    const tools=turn.tools||[], omittedToolSteps=Math.max(0,tools.length-500);
    const capturedAt=Date.now();
    snapshot.incident = {
      started:date(turn.startedAt), finished:date(turn.finishedAt), status:turn.status,
      error:turn.error ? redactDiagnostic(turn.error) : null, settings:turn.reportSettings || null,
      toolSteps:tools.length, omittedToolSteps,
      tools:tools.slice(omittedToolSteps).map((tool,index)=>{
        const end=tool.finishedAt ?? turn.finishedAt ?? (['running','approval'].includes(tool.status)?capturedAt:undefined);
        return {step:omittedToolSteps+index+1, name:redactDiagnostic(tool.name,{limit:100}),
          status:STATUSES.has(tool.status)?tool.status:'unknown', started:date(tool.startedAt), finished:date(tool.finishedAt),
          durationMs:integer(end-tool.startedAt)};
      })
    };
  }
  return JSON.stringify(snapshot,null,2);
}

function reportTranscript(thread, redact) {
  const sections = [];
  const limit = 2_000_000;
  let remaining = limit;
  for (const turn of [...(thread?.turns || [])].reverse()) {
    const text = [
      turn.user && '## 提问\n\n'+redact(turn.user),
      turn.answer && '## 回复\n\n'+redact(turn.answer)
    ].filter(Boolean).join('\n\n');
    if (!text) continue;
    if (text.length+2 > remaining) {
      sections.push('更早的正文受报告大小限制已省略。\n\n'+text.slice(-Math.max(1,remaining-60)));
      break;
    }
    sections.push(text);
    remaining -= text.length+2;
  }
  return sections.reverse().join('\n\n');
}

async function recentStalls(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const {size} = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, 8192));
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    // Keep headings and the logger's shortened stack frames.
    const pattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} (?:主进程卡住超过 \d+ 秒(?:，正在处理：[a-z0-9_-]+(?::[a-z0-9_-]+)+$|，不在处理界面请求)?|主进程恢复，共卡住 \d+(?:\.\d+)? 秒|窗口页面(?:无响应|恢复响应)|调用栈：)/i;
    const records=[];
    let stack=null;
    for (const line of buffer.subarray(0,bytesRead).toString('utf8').split(/\r?\n/)) {
      const heading = line.match(pattern)?.[0];
      if (heading) {
        records.push([heading]);
        stack=heading.endsWith('调用栈：')?records.at(-1):null;
      } else if (stack && /^ {2}[\p{L}\w.$<> ()?-]+ (?:node:[\w/.-]+|(?:[\w.-]+\/)?[\w.-]+|\?):\d+:\d+$/u.test(line)) {
        stack.push(line);
      } else stack=null;
    }
    return records.slice(-6).flat();
  } catch {
    return [];
  } finally { await handle?.close().catch(() => {}); }
}

function bugDiagnosticsText({appVersion, testBuild, electronVersion, sdkVersion, osVersion, arch, cliVersion,
  provider, systemProxy, thread, selectedTurn, events = [], stalls = []}) {
  const providerType = ['anthropic', 'openai', 'openai-responses', 'cursor'].includes(provider) ? provider : 'Claude Code 配置';
  const lines = [
    `Claude Desk ${version(appVersion)}${testBuild ? '（测试版）' : ''}`,
    `Windows ${version(osVersion)} · ${['x64', 'arm64', 'ia32'].includes(arch) ? arch : '未知架构'}`,
    `Electron ${version(electronVersion)} · Agent SDK ${version(sdkVersion)} · Claude Code ${version(cliVersion)}`,
    `当前服务商接口 ${providerType} · 系统代理 ${systemProxy ? '开启' : '关闭'}`
  ];
  if (thread) {
    const status = STATUSES.has(thread.status) ? thread.status : '未知';
    const turns = thread.turns ?? [], last = selectedTurn || turns.at(-1);
    const usage = last?.reportContext || ((!selectedTurn || selectedTurn===turns.at(-1)) ? thread.contextUsage : null);
    lines.push('', `模型 ${modelId(last?.reportSettings?.model || thread.model)} · 会话状态 ${status} · 共 ${turns.length} 轮`);
    if (last?.reportSettings?.provider) lines.push(`当时服务商 ${last.reportSettings.provider.name || 'Claude Code 配置'} · ${last.reportSettings.provider.format}`);
    if (last) lines.push(`报告轮次 · ${integer(last.requests) ?? '未知'} 次模型请求 · ${last.tools?.length ?? 0} 个工具步骤`);
    if (integer(usage?.usedTokens) !== null || integer(usage?.contextWindow) !== null) {
      lines.push(`上下文 · ${integer(usage?.usedTokens) ?? '未知'} / ${integer(usage?.contextWindow) ?? '未知'} tokens`);
    }
    const error = last?.error || (!selectedTurn && thread.error);
    if (error) lines.push(`错误原文 ${redactDiagnostic(error)}`);
  }
  if (events.length) lines.push('', '近期运行事件（UTC）', ...events);
  if (stalls.length) lines.push('', '近期窗口卡顿（本地时间）', ...stalls);
  return lines.join('\n');
}

function bugReportZip({description = '', diagnostics = '', timeline = '', session = '', transcript = '', evidence = ''} = {}) {
  if (typeof description !== 'string' || description.length > 4000 ||
      typeof diagnostics !== 'string' || diagnostics.length > 12000 ||
      typeof timeline !== 'string' || timeline.length > TRACE_BYTES ||
      typeof session !== 'string' || session.length > TRACE_BYTES ||
      typeof evidence !== 'string' || evidence.length > TRACE_BYTES ||
      typeof transcript !== 'string' || transcript.length > 2_010_000) throw Error('报告内容不合法或过长');
  const files = [];
  if (description.trim()) files.push(['问题说明.md', `## 问题和复现步骤\n\n${description.trim()}\n`]);
  if (diagnostics.trim()) files.push(['诊断信息.txt', diagnostics.trim() + '\n']);
  if (timeline.trim()) files.push(['详细诊断.jsonl', timeline.trim() + '\n']);
  if (evidence.trim()) files.push(['错误现场.jsonl', evidence.trim() + '\n']);
  if (session.trim()) files.push(['会话状态.json', session.trim() + '\n']);
  if (transcript.trim()) files.push(['会话正文.md', transcript.trim() + '\n']);
  if (!files.length) throw Error('报告为空');

  // The text entries fit in an ordinary ZIP without ZIP64 or data descriptors.
  const entries = [], directory = [];
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let offset = 0, directorySize = 0;
  for (const [filename, body] of files) {
    const name = Buffer.from(filename), raw = Buffer.from(body), compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames.
    local.writeUInt16LE(8, 8); // DEFLATE.
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
    directorySize += central.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

module.exports = {createBugDiagnostics, createDetailedDiagnostics, recentStalls, bugDiagnosticsText, sessionSnapshot, reportSessions, reportTranscript, bugReportZip};
