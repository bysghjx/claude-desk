const {contextBridge,ipcRenderer,webUtils}=require('electron');
const allowed=new Set(['codex:list','codex:preview','codex:import','claude:list','claude:preview','claude:import','agent:open','storage:info','update:pick','update:apply','update:scan','update:stage','update:reveal','env:check','cli:extract','cli:install','cli:open','instructions:set','preview:attach','pr:status','pr:open','proposal:start','proposal:dismiss','storage:usage','storage:clean','storage:export','mcp:list','mcp:check','mcp:action','extensions:list','extensions:plugin','extensions:marketplace','skills:selection','skills:read','skills:open','skills:save','skills:remove','skills:import','usage:summary','usage:export','state','ui:save','project:add','project:reorder','project:pin','thread:create','thread:send','thread:stop','thread:rename','thread:delete','thread:get','thread:move','thread:queue','thread:steer','thread:prewarm','context:details','providers:save','providers:remove','providers:activate','providers:test','queue:steer','thread:steer-now','turn:undo','queue:send','queue:take','queue:remove','thread:meta','attachment:read','file:read','file:open','file:menu','link:open','files:pick','project:stage','project:revert','project:commit','project:review-diff','turn:delete','thread:rewind-preview','thread:rewind','worktree:status','worktree:merge','worktree:remove','terminal:open','terminal:write','terminal:resize','terminal:close','clipboard:read','approval','settings','notify:test','models','project:changes','project:diff','project:files','project:open','config:open','data:open','copy','export','window']);
allowed.add('update:releases');
allowed.add('update:settings');
allowed.add('cli:version');
allowed.add('models:visibility');
allowed.add('models:long-context');
for (const action of ['collect', 'save', 'github', 'sessions', 'transcript', 'trace:renderer','renderer-error']) allowed.add('bug-report:'+action);
contextBridge.exposeInMainWorld('desk',{
  invoke:(name,...args)=>{if(!allowed.has(name))throw Error('Unsupported action');return ipcRenderer.invoke(name,...args);},
  onUpdateProgress:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('update:progress',listener);return()=>ipcRenderer.removeListener('update:progress',listener);},
  // Where a dropped or pasted file is on disk (File.path is gone in current Electron).
  pathForFile:file=>{try{return webUtils.getPathForFile(file)||'';}catch{return'';}},
  persistUi:value=>ipcRenderer.sendSync('ui:sync',value),
  onThread:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('thread:update',listener);return()=>ipcRenderer.removeListener('thread:update',listener);},
  onCommand:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('app:command',listener);return()=>ipcRenderer.removeListener('app:command',listener);},
  onNavigateThread:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('thread:navigate',listener);return()=>ipcRenderer.removeListener('thread:navigate',listener);},
  onTerminal:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('terminal:event',listener);return()=>ipcRenderer.removeListener('terminal:event',listener);},
  onMaximized:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('window:maximized',listener);return()=>ipcRenderer.removeListener('window:maximized',listener);},
  onPreview:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('preview:event',listener);return()=>ipcRenderer.removeListener('preview:event',listener);},
  onStorageError:callback=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('storage:error',listener);return()=>ipcRenderer.removeListener('storage:error',listener);}
});
