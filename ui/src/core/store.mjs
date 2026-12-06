// Application state shared by views. Views subscribe to events instead of
// reaching into each other; actions are the only code that changes selection.
import { isActive } from './format.mjs';

function reuseTools(current, previous) {
  if (!current?.length || !previous?.length) return current;
  const known = new Map(previous.map(tool => [tool.id, tool]));
  return current.map(tool => {
    const match = known.get(tool.id);
    return tool.rev != null && match?.rev === tool.rev ? match : tool;
  });
}

export function createStore() {
  const listeners = new Map();
  const store = {
    state: { projects: [], threads: [], settings: {}, ui: {}, provider: {} },
    selected: null,
    // Set once the first selection happened; until then there is no draft to save.
    ready: false,
    projectId: null,
    panelTab: 'changes',
    showArchived: false,
    drafts: new Map(),

    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(callback);
      return () => listeners.get(event).delete(callback);
    },
    emit(event, ...args) { for (const callback of [...(listeners.get(event) || [])]) callback(...args); },

    thread(id) { return id ? this.state.threads.find(t => t.id === id) : undefined; },
    current() { return this.thread(this.selected); },
    currentProject() { const id = this.current()?.projectId || this.projectId; return this.state.projects.find(p => p.id === id); },
    // The folder the panels work on: a conversation's own worktree, else its project.
    workspace() {
      const thread = this.current(), project = this.currentProject();
      if (thread && !thread.projectId) return { id: thread.id, name: '对话', path: thread.cwd, chat: true };
      if (!project) return null;
      return thread?.worktree && !thread.worktree.removed ? { ...project, id: thread.id, path: thread.cwd, worktree: thread.worktree } : project;
    },
    running() { return isActive(this.current()); },

    load(state) {
      this.state = { ...state, threads: state.threads || [], projects: state.projects || [] };
      for (const [id, draft] of Object.entries(state.ui?.drafts || {})) this.drafts.set(id, draft);
      this.emit('load'); this.emit('threads');
    },
    // Threads from the main process list unchanged turns as {id, rev, same:true}.
    // Returns false when such a turn is unknown here and the full thread must be fetched.
    mergeThread(incoming) {
      const previous = new Map((this.thread(incoming.id)?.turns || []).map(t => [t.id, t]));
      let complete = true;
      const turns = (incoming.turns || []).map(turn => {
        const known = previous.get(turn.id);
        if (!turn.same) {
          if (!known) return turn;
          if (turn.tools) turn.tools = reuseTools(turn.tools, known.tools);
          if (turn.subagents?.length && known.subagents?.length) {
            const agents = new Map(known.subagents.map(agent => [agent.id, agent]));
            for (const agent of turn.subagents) if (agent.tools) agent.tools = reuseTools(agent.tools, agents.get(agent.id)?.tools);
          }
          return turn;
        }
        if (known && known.rev === turn.rev) return known;
        complete = false; return known || { id: turn.id, rev: -1, user: '', answer: '', tools: [], status: 'done' };
      });
      const thread = { ...incoming, turns };
      const index = this.state.threads.findIndex(t => t.id === thread.id);
      if (index >= 0) this.state.threads[index] = thread; else this.state.threads.unshift(thread);
      this.emit('thread', thread);
      return complete;
    },
    removeThread(id) {
      this.state.threads = this.state.threads.filter(t => t.id !== id);
      this.drafts.delete(id);
      this.emit('removed', id);
      this.emit('threads');
    },
    addProject(project) {
      if (!this.state.projects.some(p => p.id === project.id)) this.state.projects.push(project);
      this.emit('threads');
    }
  };
  return store;
}
