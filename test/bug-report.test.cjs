const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createBugDiagnostics, createDetailedDiagnostics, recentStalls, bugDiagnosticsText, sessionSnapshot, reportSessions, reportTranscript, bugReportZip} = require('../bug-report.cjs');
const {readZipEntry, extract} = require('../updates.cjs');
const {OpenAICompatProxy} = require('../openai-compat.cjs');

test('bug report includes useful metadata and leaves private input, raw errors and other threads out', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-bug-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'stalls.log');
  await fs.writeFile(file, '2026-12-06 09:00:00.010 主进程卡住超过 1 秒，正在处理：PRIVATE_PATH\n  C:\\Users\\PRIVATE_PATH\n');
  const recorder = createBugDiagnostics();
  recorder.record({threadId: 'live', source: 'api_retry', code: 'rate_limit', status: 429, attempt: 2});
  recorder.record({threadId: 'other', source: 'api_retry', code: 'overloaded', status: 529});
  recorder.record({threadId: 'live', message: 'ECONNRESET Bearer PRIVATE_KEY'});
  const diagnostics = bugDiagnosticsText({
    appVersion: '0.29.15', testBuild: true, electronVersion: '45.1.0', sdkVersion: '0.3.312',
    osVersion: '10.0.26200', cliVersion: '2.1.312 (Claude Code)', arch: 'x64', provider: 'openai',
    thread: {model: 'claude-sonnet-4-5[1m]', status: 'error', title: 'PRIVATE_TITLE', cwd: 'PRIVATE_PATH',
      contextUsage: {usedTokens: 3180, contextWindow: 1000000},
      turns: [{user: 'PRIVATE_MESSAGE', requests: 2, tools: [{output: 'PRIVATE_OUTPUT'}]}]},
    events: recorder.eventsFor('live'), stalls: await recentStalls(file)
  });
  assert.match(diagnostics, /Claude Code 2\.1\.312/);
  assert.match(diagnostics, /模型 claude-sonnet-4-5\[1m\]/);
  assert.match(diagnostics, /3180 \/ 1000000/);
  assert.match(diagnostics, /rate_limit · HTTP 429 · 第 2 次/);
  assert.match(diagnostics, /流中断/);
  assert.match(diagnostics, /主进程卡住超过 1 秒/);
  assert.doesNotMatch(diagnostics, /PRIVATE_|HTTP 529/);
});

test('Bug report ZIP contains the selected UTF-8 text files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desk-bug-zip-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const zip = path.join(dir,'report.zip');
  await fs.writeFile(zip,bugReportZip({
    description:'运行时滚动卡住', diagnostics:'API 重试 · HTTP 429',
    session:'{"requests":2}',timeline:'{"event":"cli_retry"}'
  }));
  assert.equal(readZipEntry(zip,'问题说明.md').toString('utf8'),'## 问题和复现步骤\n\n运行时滚动卡住\n');
  assert.equal(readZipEntry(zip,'诊断信息.txt').toString('utf8'),'API 重试 · HTTP 429\n');
  assert.equal(readZipEntry(zip,'会话状态.json').toString('utf8'),'{"requests":2}\n');
  assert.equal(readZipEntry(zip,'详细诊断.jsonl').toString('utf8'),'{"event":"cli_retry"}\n');
  assert.equal(readZipEntry(zip,'会话正文.md'),null);
  if (process.platform === 'win32') {
    const unpacked = path.join(dir,'unpacked');
    await fs.mkdir(unpacked);
    await extract(zip,unpacked);
    assert.deepEqual((await fs.readdir(unpacked)).sort(),['会话状态.json','详细诊断.jsonl','诊断信息.txt','问题说明.md'].sort());
  }
  await fs.writeFile(zip,bugReportZip({description:'只导出问题说明'}));
  assert.equal(readZipEntry(zip,'诊断信息.txt'),null);
  assert.match(readZipEntry(zip,'问题说明.md').toString('utf8'),/只导出问题说明/);
  await fs.writeFile(zip,bugReportZip({diagnostics:'只导出诊断信息'}));
  assert.equal(readZipEntry(zip,'问题说明.md'),null);
  assert.equal(readZipEntry(zip,'详细诊断.jsonl'),null);
  assert.throws(()=>bugReportZip({description:'   '}),/报告为空/);
  assert.throws(()=>bugReportZip({diagnostics:'x'.repeat(12001)}),/过长/);
});

test('detailed events are recorded automatically, correlated and available after restarting',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'desk-diagnostic-trace-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'trace.jsonl'), trace=createDetailedDiagnostics({file});
  trace.record('upstream_stream_end',{messageId:'PRIVATE_BACKEND_ID',terminal:'eof',done:false,hasFinishReason:false,
    lastUsage:true,failed:true,bytes:4210,authorization:'PRIVATE_TOKEN',response:'PRIVATE_REPLY'});
  trace.record('cli_retry',{messageId:'PRIVATE_BACKEND_ID',threadId:'PRIVATE_THREAD',attempt:2,status:429,reason:'rate_limit'});
  trace.record('ignored',{message:'PRIVATE_LINE'});
  await trace.flush();
  const restarted=createDetailedDiagnostics({file});
  const snapshot=restarted.snapshot(), records=snapshot.split('\n').map(line=>JSON.parse(line));
  assert.equal(records.length,2);
  assert.equal(records[0].terminal,'eof');
  assert.equal(records[0].hasFinishReason,false);
  assert.equal(records[0].lastUsage,true);
  assert.equal(records[1].status,429);
  assert.equal(records[0].messageId,records[1].messageId);
  assert.doesNotMatch(snapshot,/PRIVATE_/);
  for(let i=0;i<420;i++)restarted.record('cli_request',{requests:i});
  await restarted.flush();
  assert.equal(createDetailedDiagnostics({file}).snapshot().split('\n').length,400);
});

test('selected conversation snapshot has only metadata and a separate optional transcript',()=>{
  const thread={model:'claude-sonnet-4-5[1m]',status:'done', turns:[{
    user:'private question',answer:'private answer',requests:2,tools:[{status:'done',input:{file_path:'private file'}}]
  }]};
  const snapshot=sessionSnapshot(thread);
  assert.deepEqual(JSON.parse(snapshot).recentTurns[0].tools,{done:1});
  assert.doesNotMatch(snapshot,/private/);
  assert.match(reportTranscript(thread,text=>text.replaceAll('private','redacted')),/redacted answer/);
});

test('a report exports the selected failure, correlated upstream errors, stderr and stall frames',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'desk-diagnostic-incident-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'diagnostics.jsonl'), stallsFile=path.join(dir,'stalls.log');
  const now=Date.now(), recorder=createDetailedDiagnostics({file,now:()=>now});
  const secret='PRIVATE_PROVIDER_SECRET', failure={id:'failure',status:'error',startedAt:now-1000,finishedAt:now,
    error:'Unexpected token while parsing provider response',reportSettings:{model:'glm-test',effort:'max',mode:'plan',
      provider:{name:'故障服务商',format:'openai'},customPrompt:{global:true},mcp:[{name:'desk',status:'connected'}]},
    tools:[{name:'Read',status:'done',startedAt:now-950,finishedAt:now-120,input:'PRIVATE_TOOL_INPUT'}]};
  const healthy={id:'other-thread',title:'另一会话',status:'done',turns:[{id:'healthy',status:'done',finishedAt:now}]};
  const failed={id:'failed-thread',title:'故障会话',model:'current-model',status:'done',turns:[failure,
    {id:'later',status:'done',startedAt:now+10000,finishedAt:now+11000}]};
  const choices=reportSessions([healthy,failed],healthy.id);
  assert.deepEqual(choices.map(({threadId,turnId})=>[threadId,turnId]),[[failed.id,failure.id],[healthy.id,'healthy']]);

  const proxy=new OpenAICompatProxy({trace:recorder.record,fetch:async (_url,{body})=>{
    const model=JSON.parse(body).model;
    return new Response(JSON.stringify({error:{message:model==='glm-test' ? `tool_choice unsupported for ${secret}` : 'OTHER_THREAD_ERROR',
      code:'unsupported_parameter',param:'tool_choice'}}),{status:400});
  }});
  await proxy.start();
  t.after(()=>proxy.close());
  const routes=[proxy.urlFor('https://upstream.invalid','same-provider','openai',failed.id),
    proxy.urlFor('https://upstream.invalid','same-provider','openai',healthy.id)];
  const responses=await Promise.all(routes.map((base,index)=>fetch(base+'/v1/messages',{
    method:'POST',headers:{'content-type':'application/json','x-api-key':secret},
    body:JSON.stringify({model:index?'other-model':'glm-test',messages:[{role:'user',content:'PRIVATE_PROMPT'}],max_tokens:5})
  })));
  assert.deepEqual(await Promise.all(responses.map(async response=>{await response.text();return response.status;})),[400,400]);
  recorder.record('cli_failure',{threadId:failed.id,text:'SyntaxError: Unexpected token',stderr:
    'Error: SDK rejected response\n at parseStream (cli.js:124:6)\nCookie: a=PRIVATE_COOKIE; b=PRIVATE_COOKIE_TWO\nAuthorization: Bearer PRIVATE_AUTH'});
  recorder.record('renderer_exception',{threadId:healthy.id,text:'TypeError: unrelated renderer exception'});
  recorder.record('renderer_exit',{text:'crashed · exitCode 112'});
  await recorder.flush();
  await fs.writeFile(stallsFile,'2026-12-06 09:00:00.010 主进程卡住超过 1 秒，正在处理：thread:send\n'+
    '2026-12-06 09:00:00.011 调用栈：\n  (匿名) app.asar/engine.cjs:42:8\n  check C:\\Users\\PRIVATE_PATH\\main.cjs:10:2\n');
  const restarted=createDetailedDiagnostics({file});
  const evidence=restarted.evidenceFor(failed.id,failure), timeline=restarted.snapshot(failed.id,failure);
  assert.match(restarted.evidenceFor(healthy.id),/OTHER_THREAD_ERROR/);
  assert.doesNotMatch(restarted.evidenceFor(null),/unsupported_parameter|OTHER_THREAD_ERROR/);
  assert.equal(timeline.split('\n').filter(line=>line.includes('upstream_http')).length,1);
  const session=sessionSnapshot(failed,failure), diagnostics=bugDiagnosticsText({thread:failed,selectedTurn:failure,
    provider:'anthropic',stalls:await recentStalls(stallsFile)});
  const zip=path.join(dir,'report.zip');
  await fs.writeFile(zip,bugReportZip({description:'故障回报',diagnostics,session,timeline,evidence}));
  const read=name=>readZipEntry(zip,name).toString('utf8');
  assert.match(read('诊断信息.txt'),/Unexpected token while parsing provider response/);
  assert.match(read('诊断信息.txt'),/当时服务商 故障服务商 · openai/);
  assert.match(read('诊断信息.txt'),/\(匿名\) app\.asar\/engine\.cjs:42:8/);
  assert.match(read('错误现场.jsonl'),/tool_choice unsupported/);
  assert.match(read('错误现场.jsonl'),/code=unsupported_parameter/);
  assert.match(read('错误现场.jsonl'),/parseStream \(cli\.js:124:6\)/);
  assert.match(read('错误现场.jsonl'),/crashed · exitCode 112/);
  assert.equal(JSON.parse(read('会话状态.json')).incident.tools[0].durationMs,830);
  assert.doesNotMatch([diagnostics,session,timeline,evidence].join('\n'),/PRIVATE_|OTHER_THREAD_ERROR|unrelated renderer/);
  assert.equal(readZipEntry(zip,'会话正文.md'),null);
});
