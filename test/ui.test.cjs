const {test}=require('node:test');const assert=require('node:assert/strict');
const modules=async()=>({...await import('../ui/src/core/store.mjs'),...await import('../ui/src/features/actions.mjs')});

function fakeComposer(){
  return{text:'',capture(){return{text:this.text,references:[],images:[],options:{model:'claude-opus-5-5',effort:'high',mode:'default'}};},
    options:()=>({model:'claude-opus-5-5',effort:'high',mode:'default'}),restore(draft){this.text=draft?.text||'';},clear(){this.text='';},save(){},focus(){},isEmpty(){return!this.text.trim();}};
}
async function setup({confirmAnswer=true}={}){
  const {createStore,createActions}=await modules();
  const store=createStore(),composer=fakeComposer(),calls=[],toasts=[];let hold=null,created=0;
  store.load({projects:[{id:'p1',name:'demo',path:'C:/demo'}],threads:[],settings:{model:'claude-opus-5-5',effort:'high',mode:'default'},ui:{}});
  const thread=(id,extra={})=>({id,projectId:'p1',cwd:'C:/demo',title:'新对话',status:'idle',turns:[],...extra});
  const api=async(name,...args)=>{
    calls.push({name,args});
    if(name==='thread:create'){if(hold)await hold;created++;return thread('t'+created);}
    if(name==='thread:send')return thread(args[0],{status:'starting',turns:[{id:'u1',rev:1,user:args[1],status:'running'}]});
    if(name==='thread:steer')return{steered:args[1]!=='cannot',thread:thread(args[0],{status:'tool',turns:store.thread(args[0]).turns.map(t=>({id:t.id,rev:t.rev,same:true}))})};
    if(name==='thread:queue')return thread(args[0],{status:'tool',queue:[{id:'q1',text:args[1]}],turns:store.thread(args[0]).turns.map(t=>({id:t.id,rev:t.rev,same:true}))});
    if(name==='thread:get')return thread(args[0],{turns:[{id:'x',rev:9,user:'full',status:'done'}]});
    return true;
  };
  const actions=createActions({store,api,composer,toast:t=>toasts.push(t),confirm:async()=>confirmAnswer});
  actions.selectThread(null);
  return{store,actions,composer,calls,toasts,hold:value=>{hold=value;}};
}

test('new chat, project selection, typing and empty submit never create a conversation',async()=>{
  const r=await setup();
  r.actions.showHome();r.actions.selectProject('p1');r.composer.text='draft only';
  assert.equal(r.calls.filter(c=>c.name==='thread:create').length,0);assert.equal(r.store.state.threads.length,0);
  r.composer.text='   ';await r.actions.sendMessage();
  assert.equal(r.calls.filter(c=>c.name==='thread:create').length,0);
});
test('the first send creates one conversation and rapid repeated sends cannot create duplicates',async()=>{
  const r=await setup();r.actions.selectProject('p1');r.composer.text='first message';
  let release;r.hold(new Promise(resolve=>{release=resolve;}));
  const sending=r.actions.sendMessage();await r.actions.sendMessage();
  release();await sending;
  assert.equal(r.calls.filter(c=>c.name==='thread:create').length,1);
  const sends=r.calls.filter(c=>c.name==='thread:send');
  assert.equal(sends.length,1);assert.equal(sends[0].args[1],'first message');
  assert.equal(r.store.state.threads.length,1);assert.equal(r.store.selected,'t1');assert.equal(r.composer.text,'');
});
test('a message sent while the conversation runs is 插话; Tab queues it instead',async()=>{
  const r=await setup();r.actions.selectProject('p1');r.composer.text='first';await r.actions.sendMessage();
  r.composer.text='steer this';await r.actions.sendMessage();
  assert.equal(r.calls.filter(c=>c.name==='thread:steer').length,1);assert.match(r.toasts.at(-1),/已插话/);
  r.composer.text='later';await r.actions.sendMessage(undefined,{queue:true});
  assert.equal(r.calls.filter(c=>c.name==='thread:queue').length,1);assert.equal(r.calls.filter(c=>c.name==='thread:send').length,1);
  assert.deepEqual(r.store.current().queue.map(q=>q.text),['later']);assert.equal(r.store.current().turns[0].user,'first');
  assert.match(r.toasts.at(-1),/队列/);
});
test('deleting a conversation waits for confirmation and returns home',async()=>{
  for(const answer of [false,true]){
    const r=await setup({confirmAnswer:answer});r.actions.selectProject('p1');r.composer.text='hello';await r.actions.sendMessage();
    const deleted=await r.actions.deleteThread('t1');
    assert.equal(deleted,answer);assert.equal(r.calls.filter(c=>c.name==='thread:delete').length,answer?1:0);
    assert.equal(r.store.state.threads.length,answer?0:1);assert.equal(r.store.selected,answer?null:'t1');
  }
});
test('thread updates reuse unchanged turns and fetch the full thread when a reused turn is unknown',async()=>{
  const r=await setup();
  r.store.mergeThread({id:'a',turns:[{id:'x',rev:1,user:'one'},{id:'y',rev:2,user:'two'}]});
  const first=r.store.thread('a').turns[0];
  assert.equal(r.store.mergeThread({id:'a',turns:[{id:'x',rev:1,same:true},{id:'y',rev:3,user:'two!'}]}),true);
  assert.equal(r.store.thread('a').turns[0],first);assert.equal(r.store.thread('a').turns[1].user,'two!');
  await r.actions.apply({id:'b',turns:[{id:'x',rev:5,same:true}]});
  assert.equal(r.calls.at(-1).name,'thread:get');assert.equal(r.store.thread('b').turns[0].user,'full');
});
test('streamed turns reuse unchanged tool rows while replacing updated output',async()=>{
  const {createStore}=await modules();
  const store=createStore();
  const first={id:'a',rev:1,output:'one'}, second={id:'b',rev:2,output:'two'};
  const message=(rev,last)=>({id:'thread',turns:[{id:'turn',rev,tools:[{...first},{...last}]}]});
  store.mergeThread(message(3,second));
  const original=store.thread('thread').turns[0].tools;
  store.mergeThread(message(5,{...second,rev:4,output:'new'}));
  const updated=store.thread('thread').turns[0].tools;
  assert.equal(updated[0],original[0]);
  assert.notEqual(updated[1],original[1]);
  assert.equal(updated[1].output,'new');
});
test('home shows active sub-agents across conversations with visible progress outside collapsed details',async()=>{
  const {createStore}=await modules();const {collectAgents,agentCardsHtml}=await import('../ui/src/views/inspector.mjs');
  const store=createStore();store.load({projects:[],threads:[{id:'owner',title:'Owner conversation',turns:[{subagents:[
    {id:'active',name:'Active worker',status:'tool',startedAt:Date.now()-2000,summary:'Inspecting the parser',tools:[{id:'read',name:'Read',status:'running',input:{file_path:'src/parser.js'}}]},
    {id:'done',name:'Completed worker',status:'done',startedAt:Date.now()-5000,finishedAt:Date.now(),tools:[]}]}]}]});
  const html=agentCardsHtml(collectAgents(store),{home:true});
  const summary=html.slice(html.indexOf('<summary'),html.indexOf('</summary>'));
  assert.match(summary,/Inspecting the parser/);assert.match(summary,/Read · src\/parser.js/);
  assert.match(html,/data-agent-owner="owner"/);assert.doesNotMatch(html,/Completed worker/);
});
test('finished sub-agents fold into one 已结束 row with a compact list',async()=>{
  const {agentCardsHtml}=await import('../ui/src/views/inspector.mjs');
  const now=Date.now(),agent=(id,status)=>({id,name:'Worker '+id,status,ownerId:'t',startedAt:now-3000,finishedAt:status==='tool'?null:now,tools:[]});
  const html=agentCardsHtml([agent('a','tool'),agent('b','done'),agent('c','error')],{home:false,now});
  assert.equal((html.match(/<details class="agent-card/g)||[]).length,1);
  assert.match(html,/<details class="agent-history" data-agent-detail="history"><summary><span>已结束 2 个<\/span>/);
  assert.equal((html.match(/class="agent-row"/g)||[]).length,2);
  assert.match(html,/data-agent-window="c" data-agent-thread="t"[^>]*><span class="dot error">/);
  assert.doesNotMatch(agentCardsHtml([agent('a','tool')],{home:false,now}),/agent-history/);
});
test('provider-specific model IDs come before the plain claude-… names',async()=>{
  const {orderModels}=await import('../ui/src/views/composer.mjs');
  assert.deepEqual(orderModels(['claude-opus-5-5','ocx-openai-gpt-5','ocx-claude-claude--claude-opus-5-5','claude-sonnet-5-5','ocx-claude-claude--claude-haiku-5-5']),
    {own:['ocx-claude-claude--claude-opus-5-5','ocx-claude-claude--claude-haiku-5-5','ocx-openai-gpt-5'],plain:['claude-opus-5-5','claude-sonnet-5-5']});
  assert.deepEqual(orderModels(['claude-opus-5-5']),{own:[],plain:['claude-opus-5-5']});
});
test('1M model names show their context variant beside the matching base model',async()=>{
  const {modelName,orderModels}=await import('../ui/src/views/composer.mjs');
  const model='claude-sonnet-4-5', variant='claude-sonnet-4-5-20250929[1m]';
  assert.equal(modelName(model),'Claude Sonnet 4.5');
  assert.equal(modelName(model+'[1M]'),'Claude Sonnet 4.5 · 1M 上下文');
  assert.equal(modelName(variant),'Claude Sonnet 4.5 · 1M 上下文');
  assert.deepEqual(orderModels([model,'glm-5.4','claude-opus-4-5',variant]),
    {own:['glm-5.4'],plain:[model,variant,'claude-opus-4-5']});
});
test('the context ring distinguishes small positive usage, zero and missing statistics',async()=>{
  const {contextMeter}=await import('../ui/src/lib/metrics.mjs');
  const small=contextMeter({usedTokens:3180,contextWindow:1000000});
  assert.equal(small.label,'<1%');
  assert.equal(small.detail,'0.32%');
  assert.ok(Math.abs(small.fill-0.318)<1e-8);
  assert.equal(contextMeter({usedTokens:0,contextWindow:1000000}).label,'0%');
  assert.equal(contextMeter({usedTokens:3180}).label,'—');
  assert.equal(contextMeter({usedTokens:1050000,contextWindow:1000000}).fill,100);
});
test('all six permission modes share their menu icon with the toolbar',async()=>{
  const {modes,modeListHtml}=await import('../ui/src/views/composer.mjs');
  assert.equal(new Set(modes.map(m=>m.icon)).size,6);
  for(const mode of modes){
    const row=modeListHtml(mode.id).split('<button ').find(r=>r.includes(`data-mode="${mode.id}"`));
    assert.ok(row.includes(`aria-hidden="true">${mode.icon}</svg>`));assert.ok(row.includes('aria-selected="true"'));
  }
});
test('dock tab keys survive HTML attributes and closing the last tab removes its view and panel',async()=>{
  const {createDock}=await import('../ui/src/views/dock.mjs');const {createStore}=await modules();
  const elements=new Map();const $=id=>{if(!elements.has(id))elements.set(id,{hidden:false,innerHTML:'',classList:{toggle(){},add(){},remove(){}},append(frame){this.frames||=[];this.frames.push(frame);},style:{},setPointerCapture(){},releasePointerCapture(){}});return elements.get(id);};
  const store=createStore();store.load({projects:[],threads:[{id:'thread',title:'Parent',turns:[{subagents:[{id:'agent',name:'Worker "quoted"'}]}]}]});
  const document={body:{classList:{toggle(){}}},createElement(){return{hidden:false,contentWindow:{postMessage(){}},remove(){this.removed=true;}};},querySelector(){},documentElement:{style:{setProperty(){}}}};
  const dock=createDock({$,store,api:async()=>true,toast(){},onSelectThread(){},document,window:{addEventListener(){}}});
  dock.open('thread','agent');const tabs=$('#agent-dock-tabs'),panel=$('#agent-dock'),frame=$('#agent-dock-views').frames[0];
  assert.equal(panel.hidden,false);assert.match(tabs.innerHTML,/Worker &quot;quoted&quot;/);
  const key=/data-dock-close="([^"]*)"/.exec(tabs.innerHTML)[1];tabs.onclick({target:{closest(selector){return selector==='[data-dock-close]'?{dataset:{dockClose:key}}:null;}}});
  assert.equal(frame.removed,true);assert.equal(panel.hidden,true);assert.equal(tabs.innerHTML,'');dock.refresh('thread');assert.equal(panel.hidden,true);
  dock.open('thread','agent');assert.equal(panel.hidden,false);assert.equal($('#agent-dock-views').frames.length,2);
});

test('dock file tabs and file views open the native file context menu unless text is selected',async()=>{
  const {createDock}=await import('../ui/src/views/dock.mjs');const {createStore}=await modules();
  const elements=new Map(),calls=[],toasts=[];
  const $=id=>{if(!elements.has(id))elements.set(id,{hidden:false,innerHTML:'',classList:{toggle(){},add(){},remove(){}},append(frame){this.frames||=[];this.frames.push(frame);},style:{},setPointerCapture(){},releasePointerCapture(){}});return elements.get(id);};
  const store=createStore();store.load({projects:[],threads:[{id:'t1',title:'T',cwd:'C:/demo',turns:[]}]});
  let selectedText='';
  const document={body:{classList:{toggle(){}}},createElement(){return{hidden:false,innerHTML:'',scrollTop:0,querySelector(){},remove(){}};},querySelector(){},documentElement:{style:{setProperty(){}}}};
  const dock=createDock({$,store,api:async(name,...args)=>{calls.push([name,...args]);return{copied:true};},toast:t=>toasts.push(t),onSelectThread(){},document,window:{addEventListener(){},getSelection:()=>({toString:()=>selectedText})}});
  await dock.openFile('t1','scripts/github-release.cjs',1,{path:'scripts/github-release.cjs',text:'line1\nline2'});
  const panel=$('#agent-dock'),tabKey='file:t1:scripts/github-release.cjs';
  let prevented=false;
  panel.oncontextmenu({preventDefault(){prevented=true;},target:{closest:sel=>sel==='[data-dock-select]'?{dataset:{dockSelect:tabKey}}:null}});
  assert.equal(prevented,true);assert.deepEqual(calls.at(-1),['file:menu','t1','scripts/github-release.cjs','',{hideView:true}]);
  prevented=false;
  panel.oncontextmenu({preventDefault(){prevented=true;},target:{closest:()=>null}});
  assert.equal(prevented,true);assert.deepEqual(calls.at(-1),['file:menu','t1','scripts/github-release.cjs','',{hideView:true}]);
  // Selected code keeps the standard copy/quote menu.
  selectedText='const x = 1;';prevented=false;
  panel.oncontextmenu({preventDefault(){prevented=true;},target:{closest:()=>null}});
  assert.equal(prevented,false);assert.equal(calls.length,2);
  // Middle-click closes the dock tab and prevents browser autoscroll on mousedown.
  const tabs=$('#agent-dock-tabs');
  let mdPrevented=false,auxPrevented=false;
  tabs.onmousedown({button:1,preventDefault(){mdPrevented=true;},target:{closest:sel=>sel==='[data-dock-tab]'?{dataset:{dockTab:tabKey}}:null}});
  assert.equal(mdPrevented,true);
  tabs.onauxclick({button:1,preventDefault(){auxPrevented=true;},target:{closest:sel=>sel==='[data-dock-tab]'?{dataset:{dockTab:tabKey}}:null}});
  assert.equal(auxPrevented,true);assert.equal(panel.hidden,true);assert.equal(tabs.innerHTML,'');
  // Dragging the dock resize handle stores a percentage ratio so resizing the window scales the dock.
  const props={};
  const doc2={body:{classList:{toggle(){}}},createElement(){return{hidden:false,innerHTML:'',scrollTop:0,querySelector(){},remove(){}};},querySelector:sel=>sel==='.main-area'?{getBoundingClientRect:()=>({width:1000,right:1200})}:null,documentElement:{style:{setProperty(k,v){props[k]=v;}}}};
  const els2=new Map(),$2=id=>{if(!els2.has(id))els2.set(id,{hidden:false,innerHTML:'',classList:{toggle(){},add(){},remove(){}},append(){},style:{},setPointerCapture(){this._cap=true;},hasPointerCapture(){return Boolean(this._cap);},releasePointerCapture(){this._cap=false;}});return els2.get(id);};
  createDock({$:$2,store,api:async()=>true,toast(){},onSelectThread(){},document:doc2,window:{addEventListener(){}}});
  const handle=$2('#agent-dock-resize');
  handle.onpointerdown({pointerId:1});handle.onpointermove({pointerId:1,clientX:650});handle.onpointerup({pointerId:1});
  assert.equal(props['--agent-dock-ratio'],'55.00%');assert.equal($2('#agent-dock').style.width,'');
});

test('sidebar dots: only running, waiting, or something new to read', async()=>{
  const {threadDot,isUnread}=await import('../ui/src/core/format.mjs');
  const t=(status,extra={})=>({status,turns:[],...extra});
  assert.equal(threadDot(t('done',{seenAt:200,finishedAt:100})),'','read conversations have no dot');
  assert.equal(threadDot(t('done',{seenAt:100,finishedAt:200})),'unread');
  assert.equal(threadDot(t('error',{seenAt:100,finishedAt:200})),'error');
  assert.equal(threadDot(t('error',{seenAt:300,finishedAt:200})),'','a failure you have seen is not flagged again');
  assert.equal(threadDot(t('idle',{seenAt:100})),'');
  assert.equal(threadDot(t('done',{finishedAt:200})),'','conversations from before tracking count as read');
  assert.equal(threadDot(t('thinking',{seenAt:100,finishedAt:200})),'active');
  assert.equal(threadDot(t('approval')),'approval');
  assert.equal(isUnread(t('stopped',{seenAt:1,finishedAt:2})),false,'stopping it yourself is not news');
  assert.equal(isUnread(null),false);
});

test('sending from home without a project starts a chat; worktree only applies to projects',async()=>{
  const r=await setup();r.store.state.settings.location='worktree';
  r.actions.showHome();r.composer.text='just a question';await r.actions.sendMessage();
  const create=r.calls.find(c=>c.name==='thread:create');
  assert.deepEqual(create.args,[null,{worktree:false}]);
  assert.equal(r.toasts.some(t=>/选择一个工作项目/.test(t)),false);
  r.actions.selectProject('p1');r.composer.text='in the project';await r.actions.sendMessage();
  assert.deepEqual(r.calls.filter(c=>c.name==='thread:create')[1].args,['p1',{worktree:true}]);
});
test('the running turn reads like the status, and says when events stop coming',async()=>{
  const {liveLabel}=await import('../ui/src/views/turn.mjs');
  const now=1_000_000;
  assert.deepEqual(liveLabel('waiting',now-41000,now-4000,'工具已返回，等待模型继续',now),{label:'等待模型响应 · 41s',detail:'工具已返回，等待模型继续'});
  assert.match(liveLabel('tool',now-90000,now-30000,'执行 Bash',now).detail,/30s 未收到新事件/);
  assert.equal(liveLabel('approval',now-90000,now-30000,'等待你批准 Bash',now).detail,'等待你批准 Bash');
  assert.match(liveLabel(undefined,now-5000,0,'',now).label,/^正在处理 · /);
  assert.equal(liveLabel('waiting',now-90000,now-3000,'服务商过载（529），4s 后第 2/10 次重试',now,true).detail,'服务商过载（529），4s 后第 2/10 次重试');
  assert.equal(liveLabel('waiting',now-90000,now-40000,'服务商过载（529），4s 后第 2/10 次重试',now,true).detail,'服务商过载（529），4s 后第 2/10 次重试 · 已过 40s');
});
test('background wakeup turns render a compact label without user bubble or edit/rewind controls',async()=>{
  const {userHtml}=await import('../ui/src/views/turn.mjs');
  const html=userHtml({id:'bg-1',user:'',fromBackground:true,backgroundSummary:'资源包对比完成'});
  assert.match(html,/background-tag/);assert.match(html,/后台任务回报/);assert.match(html,/资源包对比完成/);
  assert.doesNotMatch(html,/user-line|data-edit-turn|data-rewind/);
});
