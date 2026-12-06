const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Engine,JsonStore,InputQueue}=require('../engine.cjs');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const scratch=path.resolve(__dirname,'../../../work/unit-tests');fs.mkdirSync(scratch,{recursive:true});
function setup(query){const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-unit-'));const store=new JsonStore(path.join(dir,'state.json'));const engine=new Engine({query,store,cliPath:'fake-cli'});const p=engine.addProject(dir);return{engine,t:engine.create(p.id),dir,store};}
function fakeSdk(){let count=0;const messages=[];const outputs=new InputQueue();const contexts=[];
  const query=({prompt,options})=>{count++;contexts.push(options);(async()=>{for await(const input of prompt){messages.push(input);outputs.push({type:'system',subtype:'init',session_id:'cli-id'});}})();return{[Symbol.asyncIterator]:()=>outputs,close:()=>outputs.close()};};
  return{query,outputs,messages,contexts,get count(){return count;}};
}
async function complete(sdk,text='OK'){sdk.outputs.push({type:'assistant',uuid:String(Math.random()),message:{content:[{type:'text',text}]}});sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:text,usage:{output_tokens:2},total_cost_usd:0.001});await tick();}

test('CLI failures keep the error, sanitized stderr and the settings used for that turn',async()=>{
  const sdk=fakeSdk(), {engine,t,dir,store}=setup(sdk.query), traces=[];
  const secret='PRIVATE_ENGINE_SECRET';
  engine.providerOptions=()=>({env:{ANTHROPIC_AUTH_TOKEN:secret},diagnosticProvider:{name:'测试服务商',format:'openai'}});
  engine.on('trace',(event,data)=>traces.push({event,...data}));
  try{
    await engine.send(t.id,'私人正文',{model:'glm-test',effort:'max',mode:'plan'});
    await tick();
    sdk.outputs.push({type:'system',subtype:'init',permissionMode:'plan',claude_code_version:'2.1.312',skills:['example'],
      plugins:[{name:'example',path:'PRIVATE_PATH',version:'1.0'}],mcp_servers:[{name:'desk',status:'connected'}]});
    sdk.contexts[0].stderr(`SyntaxError: invalid response from ${secret}\n at decode (cli.js:10:2)`);
    sdk.outputs.push({type:'result',subtype:'error_during_execution',is_error:true,errors:[`Cannot decode model output API_KEY=${secret}`]});
    await tick();
    const turn=t.turns[0];
    assert.equal(turn.status,'error');
    assert.match(turn.error,/Cannot decode model output/);
    assert.match(traces.find(item=>item.event==='cli_failure').stderr,/at decode \(cli\.js:10:2\)/);
    assert.deepEqual(turn.reportSettings.provider,{name:'测试服务商',format:'openai'});
    assert.deepEqual(turn.reportSettings.loadedSkills,['example']);
    assert.deepEqual(turn.reportSettings.mcp,[{name:'desk',status:'connected'}]);
    assert.equal(turn.reportSettings.permissionMode,'plan');
    assert.equal(turn.reportSettings.effort,'max');
    assert.doesNotMatch(JSON.stringify({traces,error:turn.error,settings:turn.reportSettings}),/PRIVATE_/);
    assert.equal(new JsonStore(store.file).state.threads[0].turns[0].error,turn.error);
  }finally{await engine.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});

test('changing a model’s 1M preference applies on the next send without changing its saved ID',async()=>{
  const sessions=[];const {engine,t,dir}=setup(args=>{
    const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);
  });
  let longContext=false;
  engine.modelForRun=model=>longContext?model+'[1m]':model;
  try{
    const model='gateway/glm';
    await engine.send(t.id,'first',{model}); await complete(sessions[0]);
    longContext=true;
    await engine.send(t.id,'second',{model}); await tick();
    const sdk=sessions[1];
    assert.equal(sdk.contexts[0].model,model+'[1m]');
    assert.equal(t.model,model);
    sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{id:'response',model:'gateway/glm',usage:{input_tokens:510}}}});
    sdk.outputs.push({type:'result',subtype:'success',result:'Done',modelUsage:{'gateway/glm':{contextWindow:1000000}}});
    await tick();
    assert.equal(t.contextUsage.contextWindow,1000000);
    assert.equal(t.contextUsage.model,model+'[1m]');
    longContext=false;
    await engine.send(t.id,'third',{model}); await tick();
    assert.equal(sessions[2].contexts[0].model,model);
  }finally{await engine.shutdown();fs.rmSync(dir,{recursive:true,force:true});}
});

test('textual tool calls abort a split stream, preserve the queue and stay out of restored history',async()=>{
  const sessions=[];const {engine,t,store}=setup(args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);});
  try{
    await engine.send(t.id,'inspect the files');await tick();const run=engine.runs.get(t.id),sdk=sessions[0];
    engine.enqueue(t.id,'queued task');
    const delta=text=>sdk.outputs.push({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}});
    delta('<invoke name="Bash">\n<parameter name="command">git status</parameter>\n</invoke>\nFAKE_RESULT_SENTINEL\n<inv');await tick();
    assert.equal(t.status,'generating');assert.equal(run.abort.signal.aborted,false);
    delta('oke name="Re');await tick();assert.equal(run.abort.signal.aborted,false);
    delta('ad">\n');await tick();await run.task;
    const turn=t.turns[0],savedAnswer=turn.answer;
    assert.equal(run.abort.signal.aborted,true);assert.equal(engine.runs.has(t.id),false);
    assert.equal(t.status,'error');assert.equal(turn.status,'error');assert.equal(turn.toolProtocolAborted,true);
    assert.match(t.error,/工具调用异常，已中止/);assert.equal(t.queue.length,1);assert.equal(sessions.length,1);
    engine.process(t,run,{type:'assistant',message:{content:[{type:'tool_use',id:'late',name:'Bash',input:{command:'late'}}]}});
    engine.process(t,run,{type:'result',subtype:'success',result:'late success'});
    assert.equal(turn.answer,savedAnswer);assert.equal(turn.tools.length,0);assert.equal(t.status,'error');
    assert.equal(new JsonStore(store.file).state.threads[0].turns[0].toolProtocolAborted,true);
    await engine.send(t.id,'try again');await tick();
    assert.equal(sessions.length,2);assert.match(sessions[1].messages[0].message.content,/本轮因工具调用异常而中止/);
    assert.doesNotMatch(sessions[1].messages[0].message.content,/FAKE_RESULT_SENTINEL|<invoke/);
  }finally{await engine.shutdown();}
});

test('nonstreamed replies and result-only replies also stop on textual tool calls',async()=>{
  const text='<invoke name="Bash">\n</invoke>\n<invoke name="Read">\n</invoke>';
  for(const resultOnly of [false,true]){
    const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
    try{
      await engine.send(t.id,'inspect');await tick();const run=engine.runs.get(t.id);
      sdk.outputs.push(resultOnly?{type:'result',subtype:'success',result:text}:{type:'assistant',uuid:'bad',message:{content:[{type:'text',text}]}});
      await tick();await run.task;
      assert.equal(run.abort.signal.aborted,true);assert.equal(t.status,'error');assert.equal(t.turns[0].answer,text);
    }finally{await engine.shutdown();}
  }
});

test('fenced examples and responses with real tool records keep their CLI running',async()=>{
  const text='<invoke name="Bash">\n</invoke>\n<invoke name="Read">\n</invoke>';
  for(const realTool of [false,true]){
    const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
    try{
      await engine.send(t.id,'explain');await tick();const run=engine.runs.get(t.id);
      const blocks=[{type:'text',text:realTool?text:'```xml\n'+text+'\n```'}];
      if(realTool)blocks.push({type:'tool_use',id:'real',name:'Bash',input:{command:'echo real'}});
      sdk.outputs.push({type:'assistant',uuid:'valid',message:{content:blocks}});await tick();
      assert.equal(engine.runs.get(t.id),run);assert.equal(run.abort.signal.aborted,false);assert.equal(t.turns[0].toolProtocolAborted,undefined);
    }finally{await engine.shutdown();}
  }
});
test('two turns retain one live CLI and never depend on resume IDs',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'first');await tick();await complete(sdk,'remembered');await engine.send(t.id,'second');await tick();await complete(sdk,'still remembered');assert.equal(sdk.count,1);assert.equal(sdk.messages.length,2);assert.equal(engine.thread(t.id).turns[1].answer,'still remembered');assert.equal(sdk.contexts[0].persistSession,false);assert.equal(sdk.contexts[0].resume,undefined);await engine.shutdown();});
test('error result with success subtype reports errors instead of displaying Error: success',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'first');await tick();sdk.outputs.push({type:'result',subtype:'success',is_error:true,errors:['HTTP 400: adaptive thinking required']});await tick();assert.equal(t.status,'error');assert.match(t.error,/adaptive thinking/);assert.notEqual(t.error,'success');await engine.shutdown();});
test('stop rejects pending permissions and next send recreates process with saved context',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'first');await tick();const permission=sdk.contexts[0].canUseTool('Write',{file_path:'test.txt'},{toolUseID:'tool-1'});assert.equal(t.status,'approval');assert.equal(t.turns[0].approval.name,'Write');await engine.stop(t.id);assert.equal((await permission).behavior,'deny');assert.equal(t.status,'stopped');assert.equal(engine.pending.size,0);await engine.shutdown();});
test('permission cannot be answered by a different thread and approved input is unchanged',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'first');await tick();const input={command:'echo test'};const promise=sdk.contexts[0].canUseTool('Bash',input,{toolUseID:'permission-1'});assert.equal(engine.approve('other-thread','permission-1',true),false);assert.equal(engine.approve(t.id,'permission-1',true),true);assert.deepEqual(await promise,{behavior:'allow',updatedInput:input});await engine.shutdown();});
test('restart restores local history and labels context reconstruction',async()=>{const sdk=fakeSdk();const{engine,t,store}=setup(sdk.query);await engine.send(t.id,'my code is TEST-42');await tick();await complete(sdk,'remembered');await engine.shutdown();const next=fakeSdk();const restarted=new Engine({query:next.query,store:new JsonStore(store.file),cliPath:'fake'});await restarted.send(t.id,'what was my code?');await tick();assert.match(next.messages[0].message.content,/TEST-42/);assert.equal(restarted.thread(t.id).turns.at(-1).contextRestored,true);await restarted.shutdown();});
test('partial text does not duplicate when complete assistant message arrives',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'hello');await tick();sdk.outputs.push({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hello'}}});await complete(sdk,'Hello');assert.equal(t.turns[0].answer,'Hello');await engine.shutdown();});
test('a running turn rejects an accidental second send',async()=>{const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'first');await assert.rejects(()=>engine.send(t.id,'duplicate'),/正在运行/);await engine.shutdown();});
test('all six permission modes reach the CLI and bypass flag requires explicit full-access selection',async()=>{for(const mode of ['default','acceptEdits','plan','auto','dontAsk','bypassPermissions']){const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'configuration test',{mode});await tick();assert.equal(sdk.contexts[0].permissionMode,mode);assert.equal(sdk.contexts[0].allowDangerouslySkipPermissions,mode==='bypassPermissions');await engine.shutdown();}});
test('interrupted state is marked accurately after application restart',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'claude-desk-restart-'));const file=path.join(dir,'state.json');fs.writeFileSync(file,JSON.stringify({threads:[{status:'tool',turns:[{tools:[{status:'running'}]}]}],projects:[],settings:{}}));const store=new JsonStore(file);assert.equal(store.state.threads[0].status,'interrupted');assert.equal(store.state.threads[0].turns[0].tools[0].status,'interrupted');});
test('deleting one turn rebuilds CLI context without it and preserves later turns after restart',async()=>{
  const sessions=[];const query=args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);};
  const {engine,t,store}=setup(query);
  await engine.send(t.id,'REMOVE_SECRET_42');await tick();await complete(sessions[0],'remove answer');
  await engine.send(t.id,'KEEP_MESSAGE_17');await tick();await complete(sessions[0],'keep answer');
  const removed=t.turns[0].id;
  await engine.deleteTurn(t.id,removed);
  assert.equal(t.turns.length,1);assert.equal(engine.runs.size,0);
  assert.equal(new JsonStore(store.file).state.threads[0].turns.length,1);
  assert.doesNotMatch(fs.readFileSync(store.file+'.bak','utf8'),/REMOVE_SECRET_42/);
  await engine.send(t.id,'continue');await tick();
  assert.equal(sessions.length,2);assert.match(sessions[1].messages[0].message.content,/KEEP_MESSAGE_17/);
  assert.doesNotMatch(sessions[1].messages[0].message.content,/REMOVE_SECRET_42|remove answer/);
  await engine.shutdown();
});
test('deleting an active thread denies pending tools, clears draft and recovery backup, and keeps projects',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);
  const other=engine.create(t.projectId);store.state.ui.selectedThread=t.id;store.state.ui.drafts[t.id]={text:'draft'};
  await engine.send(t.id,'delete this active conversation');await tick();
  const approval=sdk.contexts[0].canUseTool('Write',{file_path:'test.txt'},{toolUseID:'delete-approval'});
  await engine.deleteThread(t.id);
  assert.equal((await approval).behavior,'deny');assert.equal(engine.pending.size,0);assert.equal(engine.runs.size,0);
  assert.equal(store.state.threads.length,1);assert.equal(store.state.threads[0].id,other.id);
  assert.equal(store.state.projects.length,1);assert.equal(store.state.ui.selectedThread,null);assert.equal(store.state.ui.drafts[t.id],undefined);
  assert.doesNotMatch(fs.readFileSync(store.file+'.bak','utf8'),/delete this active conversation/);
  const restarted=new JsonStore(store.file);assert.equal(restarted.state.threads.length,1);
  await engine.shutdown();
});
test('active turn deletion and unknown turn deletion leave history intact',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  await engine.send(t.id,'keep');await tick();
  await assert.rejects(()=>engine.deleteTurn(t.id,t.turns[0].id),/先停止/);
  await complete(sdk);await assert.rejects(()=>engine.deleteTurn(t.id,'missing'),/不存在/);
  assert.equal(t.turns.length,1);
  await engine.deleteTurn(t.id,t.turns[0].id);assert.equal(t.turns.length,0);assert.equal(t.status,'idle');
  await engine.shutdown();
});
test('context meter uses the latest main response with cache tokens, not cumulative result totals',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);
  await engine.send(t.id,'first');await tick();
  sdk.outputs.push({type:'assistant',uuid:'usage-1',message:{model:t.model,content:[{type:'text',text:'OK'}],usage:{input_tokens:100,cache_read_input_tokens:800,cache_creation_input_tokens:50,output_tokens:50}}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,usage:{input_tokens:99999,output_tokens:88888},total_cost_usd:0.2,modelUsage:{[t.model]:{contextWindow:200000,inputTokens:999999}}});await tick();
  assert.equal(t.contextUsage.usedTokens,1000);assert.equal(t.contextUsage.contextWindow,200000);
  await engine.send(t.id,'second');await tick();
  sdk.outputs.push({type:'assistant',uuid:'usage-2',message:{model:t.model,content:[{type:'text',text:'next'}],usage:{input_tokens:1500,output_tokens:100}}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'subagent',uuid:'usage-sub',message:{model:'other',content:[],usage:{input_tokens:50000,output_tokens:1}}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,usage:{input_tokens:999999,output_tokens:200},total_cost_usd:0.3,modelUsage:{[t.model]:{contextWindow:200000}}});await tick();
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'usage-agent',tool_use_id:'subagent',status:'completed',summary:'finished'});await tick();
  assert.equal(t.contextUsage.usedTokens,1600);assert.equal(t.contextUsage.model,t.model);
  assert.ok(Math.abs(t.turns[1].usage.cost-0.1)<0.00001);
  assert.equal(new JsonStore(store.file).state.threads[0].contextUsage.usedTokens,1600);
  await engine.deleteTurn(t.id,t.turns[0].id);assert.equal(t.contextUsage,null);
  await engine.shutdown();
});
test('streamed usage tracks the final response and a missing limit stays unknown',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'test');await tick();
  sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{model:t.model,usage:{input_tokens:100,cache_read_input_tokens:200,cache_creation_input_tokens:300,output_tokens:0}}}});
  sdk.outputs.push({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:40}}});
  await complete(sdk);assert.equal(t.contextUsage.usedTokens,640);assert.equal(t.contextUsage.contextWindow,null);
  await engine.shutdown();
});
test('a new CLI is asked for its window at the first response, so the meter shows before the turn ends',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'test');await tick();
  let asked=0;engine.runs.get(t.id).query.getContextUsage=async()=>{asked++;return{model:t.model,totalTokens:600,maxTokens:180000,rawMaxTokens:200000,categories:[]};};
  sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{model:t.model,usage:{input_tokens:100,cache_read_input_tokens:500,output_tokens:0}}}});await tick();
  assert.equal(t.status,'waiting');assert.equal(t.contextUsage.usedTokens,600);assert.equal(t.contextUsage.contextWindow,200000);
  sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{model:t.model,usage:{input_tokens:900,output_tokens:0}}}});await tick();
  assert.equal(t.contextUsage.usedTokens,900);assert.equal(t.contextUsage.contextWindow,200000);assert.equal(asked,1);
  await engine.shutdown();
});
test('aggregate result usage alone cannot fabricate context occupancy',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'test');await tick();
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,usage:{input_tokens:5000,output_tokens:200},modelUsage:{[t.model]:{contextWindow:200000,inputTokens:5000}}});await tick();
  assert.equal(t.contextUsage,null);await engine.shutdown();
});
test('parallel child streams and nested tools stay separate from the main answer',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'delegate');await tick();
  sdk.outputs.push({type:'assistant',message:{content:[{type:'tool_use',id:'spawn-1',name:'Agent',input:{description:'Review',subagent_type:'Explore'}}]}});
  sdk.outputs.push({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Main answer'}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn-1',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Child answer'}}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn-1',uuid:'child-final',message:{content:[{type:'text',text:'Child answer'},{type:'tool_use',id:'nested',name:'Agent',input:{description:'Nested review'}}]}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'nested',message:{content:[{type:'text',text:'Nested answer'}]}});
  await complete(sdk,'Main answer');
  assert.equal(t.turns[0].answer,'Main answer');
  const agents=t.turns[0].subagents;assert.equal(agents.length,2);
  assert.equal(agents[0].answer,'Child answer');assert.equal(agents[1].answer,'Nested answer');assert.equal(agents[1].parentId,'spawn-1');
  await engine.stop(t.id);assert.ok(agents.every(a=>a.status==='stopped'));assert.equal(t.turns[0].status,'done');await engine.shutdown();
});
test('main completion does not hide background agents, and late progress cannot resurrect completed runs',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'background');await tick();
  sdk.outputs.push({type:'system',subtype:'task_started',task_type:'local_agent',task_id:'agent-a',tool_use_id:'spawn-a',run_id:'002',description:'Investigate',is_backgrounded:true});
  await complete(sdk,'Main complete');assert.equal(t.status,'tool');assert.equal(t.turns[0].status,'done');
  sdk.outputs.push({type:'system',subtype:'task_progress',task_id:'agent-a',run_id:'002',description:'Investigate',usage:{total_tokens:123,tool_uses:2,duration_ms:1000},summary:'Inspecting files'});await tick();
  const agent=t.turns[0].subagents[0];assert.equal(agent.usage.totalTokens,123);assert.equal(agent.progress,'Inspecting files');
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'agent-a',run_id:'001',status:'failed',summary:'stale'});await tick();assert.equal(agent.status,'running');
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'agent-a',run_id:'002',status:'completed',summary:'Review complete'});await tick();assert.equal(t.status,'done');assert.equal(agent.status,'done');
  sdk.outputs.push({type:'system',subtype:'task_progress',task_id:'agent-a',run_id:'002',description:'Investigate',usage:{total_tokens:124,tool_uses:2,duration_ms:1001}});await tick();assert.equal(agent.status,'done');assert.equal(t.status,'done');
  await engine.shutdown();
});
test('parallel agent approval requests retain their own source and resolve independently',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'parallel');await tick();
  for(const id of ['a','b'])sdk.outputs.push({type:'system',subtype:'task_started',task_type:'local_agent',task_id:id,description:'Worker '+id});await tick();
  const first=sdk.contexts[0].canUseTool('Write',{file_path:'a.txt'},{toolUseID:'request-a',agentID:'a'});
  const second=sdk.contexts[0].canUseTool('Write',{file_path:'b.txt'},{toolUseID:'request-b',agentID:'b'});
  assert.equal(t.turns[0].approvals.length,2);assert.equal(t.turns[0].approval.agentName,'Worker a');
  engine.approve(t.id,'request-a',true);assert.equal((await first).behavior,'allow');assert.equal(t.status,'approval');
  assert.equal(t.turns[0].approval.agentName,'Worker b');
  await engine.stop(t.id);assert.equal((await second).behavior,'deny');assert.equal(engine.pending.size,0);assert.equal(t.turns[0].approval,undefined);
  await engine.shutdown();
});
test('background task snapshots replace membership and ignore shell and ambient activity',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'snapshot');await tick();
  sdk.outputs.push({type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'agent-1',task_type:'local_agent',description:'Work'},{task_id:'watcher',task_type:'local_agent',description:'Watch',ambient:true},{task_id:'shell',task_type:'local_bash',description:'Shell'}]});
  await complete(sdk);assert.equal(t.status,'tool');assert.equal(t.turns[0].subagents.length,2);
  sdk.outputs.push({type:'system',subtype:'background_tasks_changed',tasks:[]});await tick();assert.equal(t.status,'done');assert.equal(t.turns[0].subagents[0].status,'ended');
  await engine.shutdown();
});
test('restarting restores child history and marks live agents and their tools interrupted',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);await engine.send(t.id,'persist');await tick();
  sdk.outputs.push({type:'system',subtype:'task_started',task_type:'local_agent',task_id:'persist-agent',tool_use_id:'persist-tool',description:'Persisted worker'});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'persist-tool',message:{content:[{type:'text',text:'Saved child output'},{type:'tool_use',id:'read',name:'Read',input:{file_path:'demo'}}]}});await tick();store.save();
  const restored=new JsonStore(store.file).state.threads[0];assert.equal(restored.subagents,undefined);
  assert.equal(restored.turns[0].subagents[0].status,'interrupted');assert.equal(restored.turns[0].subagents[0].answer,'Saved child output');assert.equal(restored.turns[0].subagents[0].tools[0].status,'interrupted');
  await engine.shutdown();
});
test('permission-first task identities merge with streamed tool identities without duplicating output',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'identity');await tick();
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn-x',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Child text'}}});await tick();
  const pending=sdk.contexts[0].canUseTool('Write',{file_path:'test.txt'},{toolUseID:'permission-x',agentID:'task-x'});
  sdk.outputs.push({type:'system',subtype:'task_started',task_type:'local_agent',task_id:'task-x',tool_use_id:'spawn-x',description:'One worker'});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn-x',message:{content:[{type:'text',text:'Child text'}]}});await tick();
  assert.equal(t.turns[0].subagents.length,1);assert.equal(t.turns[0].subagents[0].answer,'Child text');
  engine.approve(t.id,'permission-x',false);assert.equal((await pending).behavior,'deny');
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'task-x',status:'completed',summary:'Finished'});await complete(sdk);
  assert.equal(t.status,'done');await engine.shutdown();
});
test('changed skill and plugin configuration recreates the next CLI and only passes SDK options',async()=>{
  const sessions=[];const {engine,t}=setup(args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);});
  let revision=1;engine.sessionOptions=()=>({revision,skills:['desk-user-skills:review'],plugins:[{type:'local',path:'C:/local-skill-library'}]});
  await engine.send(t.id,'first');await tick();await complete(sessions[0]);
  assert.deepEqual(sessions[0].contexts[0].skills,['desk-user-skills:review']);assert.equal(sessions[0].contexts[0].plugins[0].type,'local');assert.equal(sessions[0].contexts[0].revision,undefined);
  revision++;await engine.send(t.id,'second');await tick();assert.equal(sessions.length,2);assert.equal(t.turns[1].contextRestored,true);
  await engine.shutdown();
});
test('turn items keep commentary, tools and the final answer in the order they streamed',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'do it');await tick();
  const stream=event=>sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event});
  stream({type:'content_block_start',index:0,content_block:{type:'thinking'}});stream({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'plan'}});
  stream({type:'content_block_start',index:1,content_block:{type:'text'}});stream({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'Checking files.'}});
  sdk.outputs.push({type:'assistant',uuid:'a1',message:{content:[{type:'text',text:'Checking files.'},{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'ls'}}]}});
  sdk.outputs.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'a.txt'}]}});
  await complete(sdk,'Done.');
  assert.deepEqual(t.turns[0].items.map(i=>i.type==='tool'?'tool:'+i.id:i.type+':'+i.text),['thinking:plan','text:Checking files.','tool:tool-1','text:Done.']);
  assert.equal(t.turns[0].answer,'Checking files.\n\nDone.');
  await engine.shutdown();
});
test('thinking blocks the CLI marks as narration become notes between steps',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'fix it');await tick();
  const stream=event=>sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event});
  // As recorded from CLI 2.1.312 with Opus 5.5: the reasoning summary and the summary of what
  // Claude wrote to the user come as two thinking blocks; only the second is listed.
  stream({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'',signature:''}});stream({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'Found two bugs.\n\n'}});
  sdk.outputs.push({type:'assistant',uuid:'a1',message:{content:[{type:'thinking',thinking:'Found two bugs.\n\n',signature:'s1'}]}});
  stream({type:'content_block_start',index:1,content_block:{type:'thinking',thinking:'',signature:''}});stream({type:'content_block_delta',index:1,delta:{type:'thinking_delta',thinking:'两处 bug 已找到，'}});stream({type:'content_block_delta',index:1,delta:{type:'thinking_delta',thinking:'接下来修。\n\n'}});
  sdk.outputs.push({type:'assistant',uuid:'a2',narration_block_indexes:[0],message:{content:[{type:'thinking',thinking:'两处 bug 已找到，接下来修。\n\n',signature:'s2'}]}});
  sdk.outputs.push({type:'assistant',uuid:'a3',message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'ls'}}]}});
  sdk.outputs.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'ok'}]}});
  // A listed block with no text stays thinking.
  stream({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'',signature:''}});
  sdk.outputs.push({type:'assistant',uuid:'a4',narration_block_indexes:[0],message:{content:[{type:'thinking',thinking:'',signature:'s3'}]}});
  await complete(sdk,'Done.');
  assert.deepEqual(t.turns[0].items.map(i=>i.type==='tool'?'tool':i.type+':'+i.text),['thinking:Found two bugs.\n\n','narration:两处 bug 已找到，接下来修。\n\n','tool','thinking:','text:Done.']);
  await engine.shutdown();
});
test('messages queued during a turn are sent after it finishes and kept after an error',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'first');await tick();
  engine.enqueue(t.id,'second');engine.enqueue(t.id,'third');assert.equal(t.queue.length,2);
  assert.throws(()=>engine.enqueue(t.id,'  '),/请输入消息/);
  await complete(sdk,'one');await tick();await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].user,'second');assert.deepEqual(t.queue.map(q=>q.text),['third']);
  sdk.outputs.push({type:'result',subtype:'error_during_execution',is_error:true,errors:['boom']});await tick();await tick();
  assert.equal(t.status,'error');assert.equal(t.turns.length,2);assert.deepEqual(t.queue.map(q=>q.text),['third']);
  await engine.sendQueued(t.id,t.queue[0].id);await tick();
  assert.equal(t.turns.at(-1).user,'third');assert.equal(t.queue.length,0);
  await engine.shutdown();
});
test('send now on a queued message stops the running turn first',async()=>{
  const sessions=[];const {engine,t}=setup(args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);});await engine.send(t.id,'long task');await tick();
  const queued=engine.enqueue(t.id,'urgent').queue[0];
  await engine.sendQueued(t.id,queued.id);await tick();
  assert.equal(sessions.length,2);assert.match(sessions[1].messages[0].message.content,/urgent/);
  assert.equal(t.turns[0].status,'stopped');assert.equal(t.turns[1].user,'urgent');assert.equal(t.queue.length,0);
  await engine.shutdown();
});
test('images are sent as content blocks, must live in the attachment folder and are removed with the thread',async()=>{
  const sdk=fakeSdk();const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-images-'));const attachments=path.join(dir,'attachments');fs.mkdirSync(attachments);
  const engine=new Engine({query:sdk.query,store:new JsonStore(path.join(dir,'state.json')),cliPath:'fake',attachmentRoot:attachments});const t=engine.create(engine.addProject(dir).id);
  const image=path.join(attachments,'a.png');fs.writeFileSync(image,Buffer.from('89504e470d0a1a0a','hex'));
  await assert.rejects(()=>engine.send(t.id,'x',{images:[{path:path.join(dir,'state.json'),mediaType:'image/png'}]}),/图片附件无效/);
  await assert.rejects(()=>engine.send(t.id,'x',{images:[{path:image,mediaType:'image/svg+xml'}]}),/图片附件无效/);
  await engine.send(t.id,'',{images:[{id:'i1',name:'a.png',path:image,mediaType:'image/png',thumb:'data:image/jpeg;base64,AAAA'}]});await tick();
  const content=sdk.messages[0].message.content;
  assert.equal(content[0].type,'image');assert.equal(content[0].source.media_type,'image/png');assert.equal(content[0].source.data,fs.readFileSync(image).toString('base64'));
  assert.equal(content[1].text,'请查看我附带的图片。');assert.equal(t.turns[0].images[0].name,'a.png');assert.equal(t.title,'图片');
  await complete(sdk,'seen');await engine.deleteThread(t.id);assert.equal(fs.existsSync(image),false);
  await engine.shutdown();
});
test('pinning, archiving and renaming persist and archiving unpins',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);
  engine.setMeta(t.id,{pinned:true,title:'  New name  '});assert.equal(t.pinned,true);assert.equal(t.title,'New name');
  engine.setMeta(t.id,{archived:true});assert.equal(t.archived,true);assert.equal(t.pinned,false);
  const reloaded=new JsonStore(store.file).state.threads[0];assert.equal(reloaded.archived,true);assert.equal(reloaded.title,'New name');
  await engine.shutdown();
});
test('snapshots reuse settled turns and give live turns a new revision on every update',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);const seen=[];engine.on('thread',x=>seen.push(x));
  await engine.send(t.id,'first');await tick();await complete(sdk,'one');
  await engine.send(t.id,'second');await tick();
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'a'}}});await tick();
  const a=engine.threadSnapshot(t),b=engine.threadSnapshot(t);
  assert.equal(a.turns[0],b.turns[0]);assert.equal(a.turns[0].rev,b.turns[0].rev);
  assert.notEqual(a.turns[1].rev,b.turns[1].rev);
  const step={id:'live-step',status:'running',output:'before'};
  const stepA=engine.toolSnapshot(step);
  assert.equal(engine.toolSnapshot(step),stepA);
  step.output='after!';
  assert.notEqual(engine.toolSnapshot(step).rev,stepA.rev);
  a.turns[1].answer='mutated copy';assert.notEqual(t.turns[1].answer,'mutated copy');
  await engine.deleteTurn(t.id,t.turns[0].id).catch(()=>{});
  await complete(sdk,'two');const done=engine.threadSnapshot(t);assert.equal(done.turns.at(-1).status,'done');
  assert.equal(engine.threadSnapshot(t).turns.at(-1),done.turns.at(-1));
  assert.ok(seen.length>2&&seen.every(x=>x.turns.every(turn=>Number.isInteger(turn.rev))));
  await engine.shutdown();
});

test('rewind drops the turn and later ones, returns its prompt and rebuilds context without them',async()=>{
  const sessions=[];const query=args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);};
  const {engine,t}=setup(query);
  for(const [text,answer] of [['KEEP_ONE','a1'],['DROP_TWO','a2'],['DROP_THREE','a3']]){await engine.send(t.id,text);await tick();await complete(sessions[0],answer);}
  const {draft}=await engine.rewind(t.id,t.turns[1].id);
  assert.equal(draft.text,'DROP_TWO');
  assert.deepEqual(t.turns.map(x=>x.user),['KEEP_ONE']);
  assert.equal(engine.runs.size,0,'the live CLI that remembers dropped turns is closed');
  await engine.send(t.id,'next');await tick();
  const prompt=sessions[1].messages[0].message.content;
  assert.match(prompt,/KEEP_ONE/);assert.doesNotMatch(prompt,/DROP_TWO|DROP_THREE/);
  await assert.rejects(()=>engine.rewind(t.id,t.turns[0].id),/先停止/);
  await engine.shutdown();
});

test('each turn records a file checkpoint before the prompt goes out; failures do not block',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);const seen=[];
  engine.checkpoint=async thread=>{seen.push(sdk.messages.length);return 'tree-'+thread.turns.length;};
  await engine.send(t.id,'first');await tick();
  assert.deepEqual(seen,[0],'checkpoint taken before the message reached the CLI');
  assert.equal(t.turns[0].checkpoint,'tree-1');
  await complete(sdk);
  engine.checkpoint=async()=>{throw Error('disk busy');};
  await engine.send(t.id,'second');await tick();
  assert.equal(sdk.messages.length,2);assert.equal(t.turns[1].checkpoint,undefined);assert.equal(t.turns[1].checkpointError,'disk busy');
  await engine.shutdown();
});

test('approving a plan switches the permission mode; rejecting it passes feedback; skipped questions say so',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);await engine.send(t.id,'plan it',{mode:'plan'});await tick();
  const ok=sdk.contexts[0].canUseTool('ExitPlanMode',{plan:'1. x'},{toolUseID:'p1'});
  engine.approve(t.id,'p1',true,undefined,{mode:'acceptEdits'});
  assert.deepEqual((await ok).updatedPermissions,[{type:'setMode',mode:'acceptEdits',destination:'session'}]);
  assert.equal(t.mode,'acceptEdits');assert.equal(engine.runs.get(t.id).mode,'acceptEdits','next send keeps the live CLI');
  const no=sdk.contexts[0].canUseTool('ExitPlanMode',{plan:'2. y'},{toolUseID:'p2'});
  engine.approve(t.id,'p2',false,undefined,{feedback:'先写测试'});
  assert.match((await no).message,/先写测试/);
  const ask=sdk.contexts[0].canUseTool('AskUserQuestion',{questions:[{question:'Q?'}]},{toolUseID:'q1'});
  engine.approve(t.id,'q1',false);
  assert.match((await ask).message,/跳过/);
  await engine.shutdown();
});

test('chats without a project get their own folder and can move into a project and back',async()=>{
  const sdk=fakeSdk();const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-chat-'));const store=new JsonStore(path.join(dir,'state.json'));
  const engine=new Engine({query:sdk.query,store,cliPath:'fake',chatRoot:path.join(dir,'chats')});
  const project=engine.addProject(fs.mkdtempSync(path.join(scratch,'claude-desk-proj-')));
  const chat=engine.create(null);
  assert.equal(chat.projectId,null);assert.equal(chat.cwd,path.join(dir,'chats',chat.id));assert.ok(fs.statSync(chat.cwd).isDirectory());
  await engine.send(chat.id,'hello');await tick();assert.equal(sdk.contexts[0].cwd,chat.cwd);
  await assert.rejects(()=>engine.moveThread(chat.id,project.id),/先停止/);
  await complete(sdk);
  chat.turns[0].checkpoint='tree-old';
  await engine.moveThread(chat.id,project.id);
  assert.equal(chat.projectId,project.id);assert.equal(chat.cwd,project.path);
  assert.equal(engine.runs.size,0,'the CLI restarts in the new folder');
  assert.equal(chat.turns[0].checkpoint,undefined,'snapshots of the old folder no longer apply');
  assert.equal(fs.existsSync(path.join(dir,'chats',chat.id)),false,'the empty chat folder is removed');
  await engine.moveThread(chat.id,null);
  assert.equal(chat.projectId,null);assert.equal(chat.cwd,path.join(dir,'chats',chat.id));
  await assert.rejects(()=>engine.moveThread(chat.id,'missing'),/项目不存在/);
  assert.equal(engine.isChatFolder(chat.cwd),true);assert.equal(engine.isChatFolder(project.path),false);
  await engine.shutdown();
});

test('projects keep the order the user drags them into',async()=>{
  const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-order-'));const file=path.join(dir,'state.json');
  const folders=['a','b','c'].map(n=>{const f=path.join(dir,n);fs.mkdirSync(f);return f;});
  // Before this feature the list followed recent activity: the first launch keeps that order once.
  fs.writeFileSync(file,JSON.stringify({projects:folders.map((f,i)=>({id:'p'+i,name:path.basename(f),path:f})),threads:[{id:'t1',projectId:'p2',title:'x',turns:[],updatedAt:200},{id:'t2',projectId:'p1',title:'y',turns:[],updatedAt:100}],migrations:{unifiedDataV2:true}}));
  let engine=new Engine({query:()=>{throw Error('unused');},store:new JsonStore(file),cliPath:'fake'});
  assert.deepEqual(engine.store.state.projects.map(p=>p.id),['p2','p1','p0']);
  assert.deepEqual(engine.reorderProjects(['p0','p2','p1']),['p0','p2','p1']);
  assert.throws(()=>engine.reorderProjects(['p0','p2']),/项目列表已变化/);
  assert.throws(()=>engine.reorderProjects(['p0','p2','p2']),/项目列表已变化/);
  const added=engine.addProject(fs.mkdtempSync(path.join(scratch,'claude-desk-new-')));
  assert.equal(engine.store.state.projects[0].id,added.id,'a newly opened folder goes to the top');
  await engine.shutdown();
  engine=new Engine({query:()=>{throw Error('unused');},store:new JsonStore(file),cliPath:'fake'});
  assert.deepEqual(engine.store.state.projects.map(p=>p.id),[added.id,'p0','p2','p1'],'the dragged order survives a restart');
  await engine.shutdown();
});

test('pinned projects stay above the others',async()=>{
  const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-pin-'));const file=path.join(dir,'state.json');
  const engine=new Engine({query:()=>{throw Error('unused');},store:new JsonStore(file),cliPath:'fake'});
  const add=n=>{const f=path.join(dir,n);fs.mkdirSync(f);return engine.addProject(f).id;};
  const a=add('a'),b=add('b'),c=add('c');const order=()=>engine.store.state.projects.map(p=>p.id);
  assert.deepEqual(order(),[c,b,a]);
  engine.setProjectPinned(a,true);assert.deepEqual(order(),[a,c,b]);
  const listed=engine.setProjectPinned(b,true);assert.deepEqual(order(),[b,a,c],'the newest pin goes first');assert.equal(listed[0].pinned,true);
  const d=add('d');assert.deepEqual(order(),[b,a,d,c],'a new folder goes below the pinned projects');
  engine.setProjectPinned(b,false);assert.deepEqual(order(),[a,b,d,c],'unpinned goes to the top of the rest');assert.equal('pinned' in engine.store.state.projects[1],false);
  assert.throws(()=>engine.setProjectPinned('missing',true),/项目不存在/);
  await engine.shutdown();
});
test('插话 reaches the running CLI before its next step and joins the turn when a reply reads it',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  await engine.send(t.id,'build it');await tick();
  assert.equal(engine.canSteer(t.id),true);
  const main=sdk.messages.at(-1).uuid;assert.ok(main,'prompts carry a uuid');
  engine.steer(t.id,'use tabs, not spaces');await tick();
  const steer=sdk.messages.at(-1);assert.equal(steer.priority,'next');assert.equal(steer.message.content,'use tabs, not spaces');
  assert.equal(t.turns[0].steers[0].status,'pending');assert.equal(t.status!=='done',true);
  sdk.outputs.push({type:'assistant',uuid:'a1',parent_tool_use_id:null,user_message_uuids:[main,steer.uuid],message:{content:[{type:'text',text:'switching to tabs'}]}});await tick();
  assert.equal(t.turns[0].steers[0].status,'delivered');
  assert.deepEqual(t.turns[0].items.map(i=>i.type),['steer','text']);
  await complete(sdk,'done');assert.equal(t.turns.length,1);assert.equal(t.status,'done');
  assert.equal(engine.canSteer(t.id),false);assert.throws(()=>engine.steer(t.id,'late'),/没有可以插话/);
  await engine.shutdown();
});
test('unconfirmed 插话 counts as read at the end of the turn, unless the CLI goes on to answer it as a turn of its own',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  await engine.send(t.id,'first');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a0',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'ping'}}]}});await tick();
  engine.steer(t.id,'also update the README');await tick();
  await complete(sdk,'first done');
  assert.equal(t.turns.length,1);assert.equal(t.status,'done');assert.equal(t.turns[0].steers[0].status,'delivered');
  assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','steer','text'],'shown after the last step, before the answer');
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{usage:{input_tokens:1}}}});await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].user,'also update the README');assert.equal(t.turns[1].fromSteer,true);
  assert.equal(t.status,'waiting');assert.equal(t.turns[0].steers.length,0);assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','text']);
  await complete(sdk,'readme done');assert.equal(t.turns[1].answer.includes('readme done'),true);assert.equal(t.status,'done');
  await engine.send(t.id,'third');await tick();engine.steer(t.id,'never read');await tick();
  await engine.stop(t.id);
  assert.equal(t.queue.length,1);assert.equal(t.queue[0].text,'never read');assert.equal((t.turns.at(-1).steers||[]).length,0);
  await engine.shutdown();
});
test('插话 sent at once stops the running step and goes out as the next message',async()=>{
  const sessions=[];const{engine,t}=setup(args=>{const sdk=fakeSdk();sessions.push(sdk);return sdk.query(args);});
  await engine.send(t.id,'first');await tick();
  sessions[0].outputs.push({type:'assistant',uuid:'a0',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'npm test'}}]}});await tick();
  engine.steer(t.id,'stop testing, check the README');await tick();
  const id=t.turns[0].steers[0].id;
  await engine.steerNow(t.id,id);await tick();
  assert.equal(t.turns[0].status,'stopped');assert.equal(t.turns[0].steers.length,0);
  assert.equal(sessions.length,2);assert.match(sessions[1].messages[0].message.content,/check the README/);
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].user,'stop testing, check the README');assert.equal(t.queue.length,0);
  await assert.rejects(engine.steerNow(t.id,id),/已经读到/);
  await engine.shutdown();
});
test('插话 written before a tool result joins the turn with the first reply after it',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  await engine.send(t.id,'build it');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a0',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'sleep 6'}}]}});await tick();
  engine.steer(t.id,'use tabs');await tick();
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{usage:{input_tokens:1}}}});await tick();
  assert.equal(t.turns[0].steers[0].status,'pending','a reply that was already under way has not read it');
  sdk.outputs.push({type:'user',parent_tool_use_id:'task-1',message:{content:[{type:'tool_result',tool_use_id:'sub-1',content:'x'}]}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'task-1',event:{type:'message_start',message:{}}});await tick();
  assert.equal(t.turns[0].steers[0].status,'pending','subagent steps do not count');
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'done'}]}});await tick();
  assert.equal(t.turns[0].steers[0].status,'pending','the tool result alone does not deliver it');
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{usage:{input_tokens:1}}}});await tick();
  assert.equal(t.turns[0].steers[0].status,'delivered');assert.ok(t.turns[0].steers[0].deliveredAt);
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_start',index:0,content_block:{type:'text'}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'switching to tabs'}}});await tick();
  assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','steer','text'],'in the turn right before the step that read it');
  engine.steer(t.id,'and spaces after commas');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a1',parent_tool_use_id:null,message:{content:[{type:'text',text:'switching to tabs'},{type:'tool_use',id:'tool-2',name:'Bash',input:{command:'fmt'}}]}});await tick();
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'tool-2',content:'ok'}]}});await tick();
  sdk.outputs.push({type:'assistant',uuid:'a2',parent_tool_use_id:null,message:{content:[{type:'text',text:'formatted'}]}});await tick();
  assert.equal(t.turns[0].steers[1].status,'delivered','without stream events the full reply counts');
  assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','steer','text','tool','steer','text']);
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'formatted',usage:{output_tokens:2},total_cost_usd:0.001});await tick();
  assert.equal(t.turns[0].status,'done');assert.equal(t.turns[0].items.filter(i=>i.type==='steer').length,2,'not settled a second time');
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{}}});await tick();
  assert.equal(t.turns.length,1,'a delivered 插话 never opens a turn of its own');
  await engine.shutdown();
});
test('插话 the CLI reports as started is delivered at once',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  await engine.send(t.id,'build it');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a0',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'sleep 6'}}]}});await tick();
  engine.steer(t.id,'use tabs');await tick();const uuid=sdk.messages.at(-1).uuid;
  sdk.outputs.push({type:'command_lifecycle',command_uuid:uuid,state:'queued'});await tick();
  assert.equal(t.turns[0].steers[0].status,'pending');
  sdk.outputs.push({type:'command_lifecycle',command_uuid:uuid,state:'started'});await tick();
  assert.equal(t.turns[0].steers[0].status,'delivered');assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','steer']);
  await complete(sdk,'done');assert.equal(t.status,'done');assert.equal(t.turns[0].items.filter(i=>i.type==='steer').length,1);
  await engine.shutdown();
});
test('插话 with no tool result after it waits for the end of the turn, and a stop puts it back in the queue',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  await engine.send(t.id,'first');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a0',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-1',name:'Bash',input:{command:'ls'}}]}});
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'a.txt'}]}});await tick();
  engine.steer(t.id,'also the README');await tick();
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{usage:{input_tokens:1}}}});
  sdk.outputs.push({type:'assistant',uuid:'a1',parent_tool_use_id:null,message:{content:[{type:'text',text:'one file'}]}});await tick();
  assert.equal(t.turns[0].steers[0].status,'pending','a tool result from before it was written does not count');
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'one file',usage:{output_tokens:2},total_cost_usd:0.001});await tick();
  assert.equal(t.turns[0].steers[0].status,'delivered');assert.deepEqual(t.turns[0].items.map(i=>i.type),['tool','steer','text'],'settled at the end as before');
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{}}});await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].user,'also the README');assert.equal(t.turns[1].fromSteer,true);
  await complete(sdk,'readme done');assert.equal(t.status,'done');
  await engine.send(t.id,'third');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a3',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'tool-3',name:'Bash',input:{command:'sleep 9'}}]}});await tick();
  engine.steer(t.id,'never read');await tick();
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'tool-3',content:''}]}});await tick();
  await engine.stop(t.id);
  assert.equal(t.queue.length,1,'written and past a tool result but never answered: back in the queue');assert.equal(t.queue[0].text,'never read');assert.equal((t.turns.at(-1).steers||[]).length,0);
  await engine.shutdown();
});
test('a pre-started CLI takes the next message when its settings match and is closed otherwise',async()=>{
  const sdk=fakeSdk(),started=[],closed=[];
  const startup=async({options})=>{const spare={options,query:prompt=>sdk.query({prompt,options}),close:()=>closed.push(spare)};started.push(spare);return spare;};
  const dir=fs.mkdtempSync(path.join(scratch,'claude-desk-warm-'));const store=new JsonStore(path.join(dir,'state.json'));
  const engine=new Engine({query:sdk.query,startup,store,cliPath:'fake-cli'});const t=engine.create(engine.addProject(dir).id);
  assert.equal(engine.prewarm(t.id,{model:'claude-opus-5-5',mode:'default',effort:'high'}),true);await tick();
  assert.equal(started.length,1);assert.equal(started[0].options.model,'claude-opus-5-5');
  assert.equal(engine.prewarm(t.id,{model:'claude-opus-5-5',mode:'default',effort:'high'}),true);await tick();assert.equal(started.length,1,'same settings reuse the waiting CLI');
  await engine.send(t.id,'hello',{model:'claude-opus-5-5',mode:'default',effort:'high'});await tick();
  assert.equal(sdk.count,1);assert.equal(engine.runs.get(t.id).warm,true);assert.equal(closed.length,0);
  assert.equal(sdk.messages[0].message.content,'hello');
  await complete(sdk,'hi');assert.equal(t.status,'done');
  assert.equal(engine.prewarm(t.id),false,'a conversation with a live CLI needs no spare');
  const other=engine.create(t.projectId);engine.prewarm(other.id,{model:'claude-sonnet-5-5'});await tick();
  await engine.send(other.id,'x',{model:'claude-opus-5-5'});await tick();
  assert.equal(closed.length,1,'a spare started with another model is closed');assert.equal(engine.runs.get(other.id).warm,false);
  await engine.shutdown();
});
test('a changed system proxy discards a stale warm or idle CLI before sending', async () => {
  const sessions = [];
  const {engine,t} = setup(args => {
    const sdk = fakeSdk(); sessions.push(sdk);
    return sdk.query(args);
  });
  engine.env = {};
  let proxy = 'http://127.0.0.1:7890';
  engine.providerOptions = async () => proxy ? { key: proxy, env: { HTTPS_PROXY: proxy } } : null;
  const closed = [];
  engine.startup = async ({options}) => ({ query: () => assert.fail('stale warm CLI used'), close: () => closed.push(options.env.HTTPS_PROXY) });
  try {
    assert.equal(await engine.prewarm(t.id), true);
    proxy = 'http://127.0.0.1:7891';
    await engine.send(t.id, 'first'); await tick();
    assert.deepEqual(closed, ['http://127.0.0.1:7890']);
    assert.equal(sessions[0].contexts[0].env.HTTPS_PROXY, proxy);
    await complete(sessions[0]);
    proxy = '';
    await engine.send(t.id, 'second'); await tick();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].contexts[0].env.HTTPS_PROXY, undefined);
    assert.match(sessions[1].messages[0].message.content, /previous_conversation/);
  } finally { await engine.shutdown(); }
});
test('context details come from the live CLI and fill in the window; compaction is reported in the turn',async()=>{
  const sdk=fakeSdk();const{engine,t}=setup(sdk.query);
  assert.equal(await engine.contextDetails(t.id),null,'no CLI yet');
  await engine.send(t.id,'hello');await tick();
  engine.runs.get(t.id).query.getContextUsage=async({detail})=>({model:'m',totalTokens:5000,maxTokens:180000,rawMaxTokens:200000,percentage:3,categories:[{id:'messages',name:'Messages',tokens:3000,kind:'used'},{id:'mcp_tools_deferred',name:'x',tokens:9,kind:'deferred'},{id:'free_space',name:'Free',tokens:195000,kind:'free'}],memoryFiles:[{path:'C:/p/CLAUDE.md',type:'Project',tokens:200}],mcpTools:[{name:'a',serverName:'desk',tokens:50},{name:'b',serverName:'desk',tokens:25}],detail});
  const d=await engine.contextDetails(t.id,'full');
  assert.equal(d.maxTokens,200000);assert.deepEqual(d.categories.map(c=>c.id),['messages','free_space']);assert.deepEqual(d.mcpServers,[{name:'desk',tokens:75}]);
  assert.equal(t.contextUsage.contextWindow,200000);
  await complete(sdk,'hi');
  await engine.send(t.id,'/compact');await tick();
  sdk.outputs.push({type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'manual',pre_tokens:90000,post_tokens:12000}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'',usage:{output_tokens:0},total_cost_usd:0});await tick();await tick();
  assert.match(t.turns.at(-1).answer,/上下文已压缩：约 90,000 → 12,000 tokens/);assert.equal(t.contextUsage.usedTokens,12000);
  await engine.shutdown();
});
test('a sub-agent\'s narration blocks become notes too',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'work');await tick();
  sdk.outputs.push({type:'assistant',message:{content:[{type:'tool_use',id:'spawn',name:'Agent',input:{description:'Look',prompt:'look around'}}]}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn',event:{type:'content_block_start',index:0,content_block:{type:'thinking'}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn',event:{type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'Reading the README next.'}}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn',uuid:'c1',narration_block_indexes:[0],message:{content:[{type:'thinking',thinking:'Reading the README next.'}]}});
  // Without a stream the block still shows up as a note.
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn',uuid:'c2',narration_block_indexes:[1],message:{content:[{type:'text',text:'x'},{type:'thinking',thinking:'Done reading.'}]}});await tick();
  assert.deepEqual(t.turns[0].subagents[0].items.map(i=>i.type+':'+i.text),['narration:Reading the README next.','narration:Done reading.','text:x']);
  await complete(sdk);await engine.shutdown();
});
test('a long Bash call is not taken for a sub-agent, and a sub-agent keeps its steps in order',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);await engine.send(t.id,'work');await tick();
  assert.equal(sdk.contexts[0].forwardSubagentText,true);
  sdk.outputs.push({type:'assistant',message:{content:[{type:'tool_use',id:'sh',name:'Bash',input:{command:'npm test',description:'Run tests'}}]}});
  // bash_progress names the Bash call itself as its parent.
  sdk.outputs.push({type:'tool_progress',tool_use_id:'bash-progress-0',tool_name:'Bash',parent_tool_use_id:'sh',elapsed_time_seconds:4});await tick();
  assert.equal(t.turns[0].subagents,undefined);assert.match(t.detail,/Bash 执行中 · 4s/);
  sdk.outputs.push({type:'assistant',message:{content:[{type:'tool_use',id:'spawn',name:'Agent',input:{description:'Look',prompt:'look around'}}]}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn',event:{type:'content_block_start',index:0,content_block:{type:'thinking'}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:'spawn',event:{type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'plan'}}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn',uuid:'c1',message:{content:[{type:'thinking',thinking:'plan'}]}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn',uuid:'c2',message:{content:[{type:'tool_use',id:'inner',name:'Bash',input:{command:'ls'}}]}});
  sdk.outputs.push({type:'tool_progress',tool_use_id:'bash-progress-1',tool_name:'Bash',parent_tool_use_id:'inner',elapsed_time_seconds:2});
  sdk.outputs.push({type:'user',parent_tool_use_id:'spawn',message:{content:[{type:'tool_result',tool_use_id:'inner',content:'a.txt'}]}});
  sdk.outputs.push({type:'assistant',parent_tool_use_id:'spawn',uuid:'c3',message:{content:[{type:'text',text:'Found a.txt'}]}});await tick();
  const agents=t.turns[0].subagents;assert.equal(agents.length,1);
  const a=agents[0];assert.equal(a.thinking,'plan');assert.equal(a.tools[0].output,'a.txt');assert.equal(a.lastTool,'Bash');
  assert.deepEqual(a.items.map(i=>i.type+':'+(i.text||i.id)),['thinking:plan','tool:inner','text:Found a.txt']);
  await complete(sdk);await engine.shutdown();
});
test('empty sub-agents older versions made for Bash calls are dropped on load',async()=>{
  const sdk=fakeSdk();const {engine,t,store}=setup(sdk.query);await engine.send(t.id,'old');await tick();await complete(sdk);
  const turn=t.turns[0];turn.tools=[{id:'sh',name:'Bash',input:{command:'npm test'},status:'done'},{id:'sp',name:'Agent',input:{},status:'done'}];
  turn.subagents=[{id:'sh',toolUseId:'sh',name:'子智能体',status:'done',tools:[],answer:''},{id:'sp',toolUseId:'sp',name:'Real',status:'done',tools:[],answer:''}];
  store.save();await engine.shutdown();
  const restored=new JsonStore(store.file).state.threads[0].turns[0];
  assert.deepEqual(restored.subagents.map(a=>a.name),['Real']);
});
test('message_delta null/zero cache fields and placeholder zero usage never wipe long-session context',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);await engine.send(t.id,'long');await tick();
  // message_start reports real cached context; message_delta sends null/0 for cache fields (standard Anthropic & proxies).
  sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{id:'msg_1',model:t.model,usage:{input_tokens:15,cache_read_input_tokens:110000,cache_creation_input_tokens:4500,output_tokens:1}}}});
  sdk.outputs.push({type:'stream_event',event:{type:'message_delta',usage:{input_tokens:15,cache_read_input_tokens:null,cache_creation_input_tokens:0,output_tokens:800}}});
  // Assistant frame for the same message carrying partial usage cannot overwrite cached input tokens either.
  sdk.outputs.push({type:'assistant',uuid:'u-partial',message:{id:'msg_1',model:t.model,content:[{type:'text',text:'done'}],usage:{input_tokens:15,output_tokens:800}}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,usage:{input_tokens:15,cache_read_input_tokens:110000,cache_creation_input_tokens:4500,output_tokens:800},total_cost_usd:0.1,modelUsage:{[t.model]:{contextWindow:200000}}});await tick();
  assert.equal(t.contextUsage.usedTokens,115315);
  assert.equal(t.turns[0].usage.cache,110000);assert.equal(t.turns[0].usage.cacheWrite,4500);
  // Next turn with OpenAI-compatible placeholder {0,0} on message_start preserves prior context until real usage arrives.
  await engine.send(t.id,'next');await tick();
  sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{id:'msg_2',model:t.model,usage:{input_tokens:0,output_tokens:0}}}});await tick();
  assert.equal(t.contextUsage.usedTokens,115315);
  sdk.outputs.push({type:'stream_event',event:{type:'message_delta',usage:{input_tokens:120000,output_tokens:500}}});
  sdk.outputs.push({type:'assistant',uuid:'u-oa',message:{id:'msg_2',model:t.model,content:[{type:'text',text:'ok'}],usage:{input_tokens:0,output_tokens:500}}});
  await complete(sdk,'ok');
  assert.equal(t.contextUsage.usedTokens,120500);
  await engine.shutdown();
});
test('contextDetails syncs authoritative totalTokens, deduplicates concurrent calls, handles starting state and preserves CLI window',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  // While run exists without query attached yet, report starting rather than null.
  let releaseWarm;
  engine.startup=()=>new Promise(resolve=>{releaseWarm=resolve;});
  engine.prewarm(t.id);
  const sendP=engine.send(t.id,'warm');await tick();
  const starting=await engine.contextDetails(t.id,'summary');
  assert.deepEqual(starting,{status:'starting'});
  releaseWarm({query:input=>sdk.query({prompt:input,options:{}}),close(){}});
  await sendP;await tick();
  // Seed a stale small value, then let getContextUsage report the true totalTokens and CLI compaction window.
  t.contextUsage={usedTokens:500,contextWindow:null,model:t.model,updatedAt:Date.now()};
  let calls=0;
  engine.runs.get(t.id).query.getContextUsage=async({detail})=>{
    calls++;await new Promise(r=>setTimeout(r,30));
    return{model:t.model,totalTokens:68000,maxTokens:180000,rawMaxTokens:200000,percentage:34,categories:[{id:'messages',name:'Messages',tokens:68000,kind:'used'}],detail};
  };
  const [a,b]=await Promise.all([engine.contextDetails(t.id,'full'),engine.contextDetails(t.id,'full')]);
  assert.equal(calls,1,'concurrent identical detail requests reuse one CLI call');
  assert.equal(a.totalTokens,68000);assert.equal(b.totalTokens,68000);
  assert.equal(t.contextUsage.usedTokens,68000);assert.equal(t.contextUsage.contextWindow,200000);
  // Result carrying a larger 1M nominal window does not clobber the CLI compaction window.
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'ok',usage:{input_tokens:10,output_tokens:20},modelUsage:{[t.model]:{contextWindow:1000000}}});await tick();
  assert.equal(t.contextUsage.contextWindow,200000);
  // Compaction without post_tokens proactively refreshes via contextDetails.
  engine.runs.get(t.id).query.getContextUsage=async()=>({model:t.model,totalTokens:14000,maxTokens:180000,rawMaxTokens:200000,percentage:7,categories:[]});
  await engine.send(t.id,'/compact');await tick();
  sdk.outputs.push({type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'auto',pre_tokens:150000}});await tick();await tick();
  assert.equal(t.contextUsage.usedTokens,14000);
  await complete(sdk,'');await engine.shutdown();
});
test('background task wakeup after a finished turn opens an independent follow-up turn without swallowing the earlier conclusion',async()=>{
  const worklog=await import('../ui/src/lib/worklog.mjs');
  const {historyTail}=require('../json-stream.cjs');
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  await engine.send(t.id,'排查脚印问题');await tick();
  sdk.outputs.push({type:'assistant',uuid:'a1',parent_tool_use_id:null,message:{content:[
    {type:'tool_use',id:'t1',name:'Bash',input:{command:'check-logs'}},
    {type:'tool_use',id:'w1',name:'mcp__desk__wrap_up',input:{recap:'脚印问题已定位并修好',ask:'星陨装备要补属性还是先下架？',actions:['补上属性','先下架']}}
  ]}});
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[
    {type:'tool_result',tool_use_id:'t1',content:'ok'},
    {type:'tool_result',tool_use_id:'w1',content:'ok'}
  ]}});
  sdk.outputs.push({type:'assistant',uuid:'a2',parent_tool_use_id:null,message:{content:[{type:'text',text:'第一段结论：脚印已修好。'}]}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'第一段结论：脚印已修好。',usage:{input_tokens:100,output_tokens:3500},total_cost_usd:1.25});await tick();
  assert.equal(t.turns.length,1);assert.equal(t.status,'done');assert.equal(t.turns[0].status,'done');
  const firstFinishedAt=t.turns[0].finishedAt;
  // Duplicate assistant replay from the finished turn must not open a new turn.
  sdk.outputs.push({type:'assistant',uuid:'a2',parent_tool_use_id:null,message:{content:[{type:'text',text:'第一段结论：脚印已修好。'}]}});await tick();
  assert.equal(t.turns.length,1);
  // First background shell task finishes and wakes the CLI with new tool calls + a second conclusion.
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'bash-1',status:'failed',summary:'全量对比超时，已停止'});
  sdk.outputs.push({type:'user',parent_tool_use_id:null,origin:{kind:'task-notification'},message:{role:'user',content:'<task-notification>timeout</task-notification>'}});await tick();
  assert.equal(t.turns.length,1,'notification alone does not open a turn until the model replies');
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{id:'m2',model:t.model,usage:{input_tokens:200,output_tokens:0}}}});await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].fromBackground,true);assert.equal(t.turns[1].status,'running');assert.equal(t.turns[1].backgroundSummary,'全量对比超时，已停止');
  assert.equal(engine.canSteer(t.id),true);
  sdk.outputs.push({type:'assistant',uuid:'a3',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'t2',name:'Bash',input:{command:'rerun-fast'}}]}});
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'t2',content:'started'}]}});
  sdk.outputs.push({type:'assistant',uuid:'a4',parent_tool_use_id:null,message:{content:[{type:'text',text:'第二段结论：已换成快速比对重跑。'}]}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'第二段结论：已换成快速比对重跑。',usage:{input_tokens:50,output_tokens:400},total_cost_usd:1.45});await tick();
  // Second background task finishes without an explicit task_notification (tests content-block trigger too).
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{id:'m3',model:t.model,usage:{input_tokens:220,output_tokens:0}}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_start',index:0,content_block:{type:'text'}}});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'第三段结论：全量对比完成。'}}});
  sdk.outputs.push({type:'assistant',uuid:'a5',parent_tool_use_id:null,message:{content:[{type:'text',text:'第三段结论：全量对比完成。'}]}});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'第三段结论：全量对比完成。',usage:{input_tokens:40,output_tokens:772},total_cost_usd:1.7263});await tick();
  assert.equal(t.turns.length,3);assert.equal(t.status,'done');
  assert.equal(worklog.turnParts(t.turns[0]).final,'第一段结论：脚印已修好。');
  assert.equal(worklog.turnParts(t.turns[1]).final,'第二段结论：已换成快速比对重跑。');
  assert.equal(worklog.turnParts(t.turns[2]).final,'第三段结论：全量对比完成。');
  assert.equal(t.turns[0].finishedAt,firstFinishedAt,'earlier turn timing is preserved');
  assert.equal(t.turns[0].usage.output,3500,'earlier turn usage is not overwritten');
  assert.ok(Math.abs(t.turns[0].usage.cost-1.25)<0.0001);
  assert.equal(t.turns[0].wrapUp.recap,'脚印问题已定位并修好');
  assert.equal(t.turns[1].usage.output,400);assert.ok(Math.abs(t.turns[1].usage.cost-0.2)<0.0001);
  assert.equal(t.turns[2].usage.output,772);assert.ok(Math.abs(t.turns[2].usage.cost-0.2763)<0.0001);
  assert.equal(t.turns[2].fromBackground,true);
  assert.match(historyTail(t.turns),/后台任务完成后自动继续/);
  await engine.shutdown();
});
test('stopping a running background wakeup turn leaves the previous completed turn untouched',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  await engine.send(t.id,'start');await tick();await complete(sdk,'first answer');
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'bg-1',status:'completed',summary:'done'});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{id:'m2',model:t.model}}});await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].status,'running');
  await engine.stop(t.id);
  assert.equal(t.turns[0].status,'done');assert.equal(t.turns[0].answer,'first answer');
  assert.equal(t.turns[1].status,'stopped');assert.equal(t.status,'stopped');
  await engine.shutdown();
});
test('background wakeup during checkpoint snapshot stays ordered before the new user turn and never steals its reply',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  await engine.send(t.id,'first');await tick();await complete(sdk,'first done');
  let finishSnap;
  engine.checkpoint=()=>new Promise(resolve=>{finishSnap=resolve;});
  const sendPromise=engine.send(t.id,'second user prompt');await tick();
  // While checkpoint is still awaiting, a background task wakes the CLI.
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'bg-race',status:'completed',summary:'race done'});
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event:{type:'message_start',message:{id:'m-bg',model:t.model}}});
  sdk.outputs.push({type:'assistant',uuid:'bg-a1',parent_tool_use_id:null,message:{content:[{type:'text',text:'后台回报内容'}]}});await tick();
  // Checkpoint finishes while background turn is still running; user prompt is pushed to stdin.
  finishSnap('tree-user-2');await sendPromise;await tick();
  // Background turn finishes first; thread stays active waiting for the queued user prompt's reply.
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'后台回报内容',usage:{output_tokens:10},total_cost_usd:0.01});await tick();
  assert.equal(t.status,'waiting');
  // CLI now answers the user's second prompt.
  const userUuid=sdk.messages.at(-1).uuid;
  sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,user_message_uuids:[userUuid],event:{type:'message_start',message:{id:'m-u2',model:t.model}}});
  await complete(sdk,'用户新提问的回答');
  assert.equal(t.turns.length,3);
  assert.deepEqual(t.turns.map(x=>[Boolean(x.fromBackground),x.user,x.answer]),[
    [false,'first','first done'],
    [true,'','后台回报内容'],
    [false,'second user prompt','用户新提问的回答']
  ]);
  assert.equal(t.turns[2].checkpoint,'tree-user-2');
  assert.equal(t.status,'done');
  await engine.shutdown();
});
test('streamed multi-block text separates paragraphs, background turns record checkpoints, and snapshot fingerprints track late summaries',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  engine.checkpoint=async()=>'tree-bg-1';
  await engine.send(t.id,'go');await tick();
  // Stream two text blocks separated by a tool call: turn.answer must separate them with \n\n.
  const stream=event=>sdk.outputs.push({type:'stream_event',parent_tool_use_id:null,event});
  stream({type:'content_block_start',index:0,content_block:{type:'text'}});
  stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Part one.'}});
  sdk.outputs.push({type:'assistant',uuid:'s1',parent_tool_use_id:null,message:{content:[{type:'text',text:'Part one.'},{type:'tool_use',id:'t-mid',name:'Bash',input:{command:'ls'}}]}});
  sdk.outputs.push({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'t-mid',content:'ok'}]}});
  stream({type:'content_block_start',index:0,content_block:{type:'text'}});
  stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Part two.'}});
  sdk.outputs.push({type:'assistant',uuid:'s2',parent_tool_use_id:null,message:{content:[{type:'text',text:'Part two.'}]}});
  // Background subagent finishes via task_updated first (status settled), then task_notification brings summary.
  sdk.outputs.push({type:'system',subtype:'task_started',task_type:'local_agent',task_id:'ag-1',description:'Check',is_backgrounded:true});
  sdk.outputs.push({type:'result',subtype:'success',is_error:false,result:'Part two.',usage:{output_tokens:20},total_cost_usd:0.01});await tick();
  assert.equal(t.turns[0].answer,'Part one.\n\nPart two.');
  sdk.outputs.push({type:'system',subtype:'task_updated',task_id:'ag-1',patch:{status:'completed'}});await tick();
  const snapBeforeSummary=engine.threadSnapshot(t).turns[0];
  assert.equal(snapBeforeSummary.subagents[0].summary,undefined);
  sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'ag-1',status:'completed',summary:'子智能体最终摘要'});await tick();
  const snapAfterSummary=engine.threadSnapshot(t).turns[0];
  assert.equal(snapAfterSummary.subagents[0].summary,'子智能体最终摘要');
  assert.notEqual(snapAfterSummary.rev,snapBeforeSummary.rev);
  // Auto-compaction followed by reply after background task_notification attaches to the new background turn.
  sdk.outputs.push({type:'system',subtype:'status',status:'compacting'});
  sdk.outputs.push({type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'auto',pre_tokens:100000,post_tokens:12000}});await tick();
  assert.equal(t.turns.length,2);assert.equal(t.turns[1].fromBackground,true);assert.equal(t.turns[0].compacted,undefined);assert.equal(t.turns[1].compacted.postTokens,12000);
  await complete(sdk,'压缩后的后台回报');await tick();
  assert.equal(engine.threadSnapshot(t).turns[1].checkpoint,'tree-bg-1');
  await engine.shutdown();
});
test('API retries show their reason in the status until the model answers',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  try{
    await engine.send(t.id,'hi');await tick();
    const retry=fields=>sdk.outputs.push({type:'system',subtype:'api_retry',uuid:String(Math.random()),session_id:'cli-id',...fields});
    retry({attempt:2,max_retries:10,retry_delay_ms:4200,error_status:529,error:'overloaded'});await tick();
    assert.equal(t.status,'waiting');assert.equal(t.detail,'服务商过载（529），4s 后第 2/10 次重试');assert.deepEqual(t.retry,{attempt:2,max:10});
    retry({attempt:1,max_retries:1,retry_delay_ms:0,error_status:null,error:'unknown',no_response:{waited_ms:90000,retry_wait_ms:180000}});await tick();
    assert.equal(t.detail,'服务商 90s 没有响应，第 1/1 次重试（最多等 180s）');
    retry({attempt:3,max_retries:10,retry_delay_ms:1000,error_status:null,error:'unknown'});await tick();
    assert.equal(t.detail,'连接中断或超时，1s 后第 3/10 次重试');
    sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{id:'m1'}}});await tick();
    assert.equal(t.retry,null);
    sdk.outputs.push({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text'}}});await tick();
    assert.equal(t.status,'generating');
  }finally{await engine.shutdown();}
});
test('API retries replace incomplete output and preserve completed tool steps',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  const stream=event=>sdk.outputs.push({type:'stream_event',event});
  const start=id=>stream({type:'message_start',message:{id}});
  const text=value=>{
    stream({type:'content_block_start',index:0,content_block:{type:'text'}});
    stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:value}});
  };
  try{
    await engine.send(t.id,'go');await tick();
    start('m1');text('Before the tool.');
    stream({type:'message_delta',delta:{stop_reason:'tool_use'}});
    stream({type:'message_stop'});
    sdk.outputs.push({type:'assistant',uuid:'a1',message:{content:[{type:'text',text:'Before the tool.'},{type:'tool_use',id:'read',name:'Read',input:{file_path:'note.txt'}}]}});
    sdk.outputs.push({type:'user',message:{content:[{type:'tool_result',tool_use_id:'read',content:'ok'}]}});
    start('m2');text('ATTEMPT-ONE');
    stream({type:'content_block_start',index:1,content_block:{type:'thinking'}});
    stream({type:'content_block_delta',index:1,delta:{type:'thinking_delta',thinking:'stale thoughts'}});
    sdk.outputs.push({type:'system',subtype:'api_retry',attempt:1});
    await tick();
    assert.match(t.turns[0].answer,/ATTEMPT-ONE/);
    sdk.outputs.push({type:'system',subtype:'init',session_id:'cli-id'});
    start('m3');text('ALSO-INCOMPLETE');
    sdk.outputs.push({type:'system',subtype:'api_retry',attempt:2});
    start('m4');text('ATTEMPT-TWO');
    await complete(sdk,'ATTEMPT-TWO');
    const turn=t.turns[0];
    assert.equal(turn.answer,'Before the tool.\n\nATTEMPT-TWO');
    assert.equal(turn.thinking,'');
    assert.deepEqual(turn.items,[{type:'text',text:'Before the tool.'},{type:'tool',id:'read'},{type:'text',text:'ATTEMPT-TWO'}]);
    assert.equal(turn.tools[0].status,'done');
    assert.equal(turn.requests,4);
  }finally{await engine.shutdown();}
});
test('context meter: the compact reserve, requests per turn, and <synthetic> error messages',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  try{
    await engine.send(t.id,'test');await tick();
    engine.runs.get(t.id).query.getContextUsage=async()=>({model:t.model,totalTokens:600,maxTokens:967000,rawMaxTokens:1000000,categories:[{id:'messages',name:'Messages',tokens:600,kind:'used'},{id:'autocompact_buffer',name:'Autocompact buffer',tokens:33000,kind:'reserved'}]});
    const start=input=>sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{model:t.model,usage:{input_tokens:input,output_tokens:0}}}});
    start(600);await tick();await tick();
    assert.equal(t.contextUsage.contextWindow,1000000);assert.equal(t.contextUsage.reservedTokens,33000);
    start(900);await tick();
    assert.equal(t.contextUsage.usedTokens,900);assert.equal(t.contextUsage.reservedTokens,33000);assert.equal(t.turns[0].requests,2);
    sdk.outputs.push({type:'assistant',uuid:'synthetic',message:{model:'<synthetic>',content:[{type:'text',text:'API Error: 429'}],usage:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0}}});await tick();
    assert.equal(t.contextUsage.usedTokens,900);assert.equal(t.contextUsage.model,t.model);assert.notEqual(engine.runs.get(t.id).contextModel,'<synthetic>');
  }finally{await engine.shutdown();}
});
test('context meter matches 1M model IDs and ignores unrelated fallback windows',async()=>{
  const haiku={'claude-haiku-4-5':{contextWindow:200000}};
  const sonnet={'claude-sonnet-4-5':{contextWindow:1000000}};
  for(const [model,modelUsage,expected] of [
    ['claude-sonnet-4-5[1m]',{...haiku,...sonnet},1000000],
    ['gateway/claude-sonnet-4-5-20250929[1M]',{...haiku,...sonnet},1000000],
    ['claude-sonnet-4-5[1m]',haiku,null],
    ['claude-haiku-4-5[1m]',{...haiku,...sonnet},200000],
    ['claude-sonnet-4-5[1m]',{...haiku,'claude-sonnet-4-5-20250929':{contextWindow:200000},'claude-sonnet-4-5-20250929[1m]':{contextWindow:1000000}},1000000]
  ]){
    const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
    try{
      await engine.send(t.id,'hi',{model});
      sdk.outputs.push({type:'stream_event',event:{type:'message_start',message:{model,usage:{input_tokens:5000}}}});
      sdk.outputs.push({type:'result',subtype:'success',result:'OK',modelUsage});
      await tick();
      assert.equal(t.contextUsage.contextWindow,expected,model);
      assert.equal(t.contextUsage.model,model);
    }finally{await engine.shutdown();}
  }
});
test('a late CLI summary fills the window without replacing newer 1M stream usage',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  const model='claude-sonnet-4-5[1m]', canonical='claude-sonnet-4-5-20250929';
  const stream=event=>sdk.outputs.push({type:'stream_event',event});
  try{
    await engine.send(t.id,'hi',{model});await tick();
    let report;
    engine.runs.get(t.id).query.getContextUsage=()=>new Promise(resolve=>{report=resolve;});
    stream({type:'message_start',message:{id:'ctx',model,usage:{input_tokens:3100}}});
    await tick();
    stream({type:'message_delta',usage:{output_tokens:80}});
    sdk.outputs.push({type:'assistant',uuid:'ctx-text',message:{id:'ctx',model:canonical,usage:{input_tokens:3100,output_tokens:5},content:[{type:'text',text:'Hi'}]}});
    await tick();
    report({model,totalTokens:3100,rawMaxTokens:200000,maxTokens:167000,categories:[]});
    await tick();
    assert.equal(t.contextUsage.usedTokens,3180);
    assert.equal(t.contextUsage.model,model);
    assert.equal(t.contextUsage.contextWindow,200000);
    sdk.outputs.push({type:'result',subtype:'success',result:'Hi',modelUsage:{[model]:{contextWindow:1000000}}});
    await tick();
    assert.equal(t.contextUsage.contextWindow,200000);
    assert.equal(t.contextUsage.modelContextWindow,1000000);
  }finally{await engine.shutdown();}
});
test('background commands are listed while they run, after the turn ends, and cleared with the CLI',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  try{
    await engine.send(t.id,'test');await tick();const run=engine.runs.get(t.id);
    const changed=tasks=>sdk.outputs.push({type:'system',subtype:'background_tasks_changed',tasks});
    changed([{task_id:'b1',task_type:'local_bash',description:'npm run dev'},{task_id:'w1',task_type:'local_bash',description:'watcher',ambient:true},{task_id:'a1',task_type:'local_agent',description:'helper'}]);await tick();
    assert.deepEqual(t.backgroundTasks.map(x=>[x.id,x.type,x.description]),[['b1','local_bash','npm run dev']]);
    const started=t.backgroundTasks[0].startedAt;
    await complete(sdk);assert.equal(t.backgroundTasks.length,1);
    changed([{task_id:'b1',task_type:'local_bash',description:'npm run dev'},{task_id:'b2',task_type:'local_bash',description:'npm test'}]);await tick();
    assert.deepEqual(t.backgroundTasks.map(x=>x.id),['b1','b2']);assert.equal(t.backgroundTasks[0].startedAt,started);assert.equal(t.status,'done');
    changed([{task_id:'b2',task_type:'local_bash',description:'npm test'}]);await tick();
    assert.deepEqual(t.backgroundTasks.map(x=>x.id),['b2']);
    run.query.close();await run.task;
    assert.deepEqual(t.backgroundTasks,[]);
  }finally{await engine.shutdown();}
});
test('agent progress summaries are asked for only when turned on, and kept apart from the result',async()=>{
  const sdk=fakeSdk();const {engine,t}=setup(sdk.query);
  try{
    await engine.send(t.id,'test');await tick();
    assert.equal(sdk.contexts[0].agentProgressSummaries,undefined);
    sdk.outputs.push({type:'system',subtype:'task_started',task_id:'a1',tool_use_id:'tu1',task_type:'local_agent',subagent_type:'general-purpose',description:'look around',is_backgrounded:true});await tick();
    sdk.outputs.push({type:'system',subtype:'task_progress',task_id:'a1',tool_use_id:'tu1',description:'look around',usage:{total_tokens:10,tool_uses:1,duration_ms:5},summary:'Reading the config files'});await tick();
    const a=t.turns[0].subagents[0];assert.equal(a.progress,'Reading the config files');assert.equal(a.summary,undefined);
    sdk.outputs.push({type:'system',subtype:'task_notification',task_id:'a1',tool_use_id:'tu1',status:'completed',output_file:'',summary:'Found three files'});await tick();
    assert.equal(a.summary,'Found three files');assert.equal(a.status,'done');
  }finally{await engine.shutdown();}
  const on=fakeSdk();const second=setup(on.query);second.engine.store.state.settings.agentProgress=true;
  try{await second.engine.send(second.t.id,'test');await tick();assert.equal(on.contexts[0].agentProgressSummaries,true);}
  finally{await second.engine.shutdown();}
});
