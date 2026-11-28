// Runs Claude Code sessions through the Agent SDK, using the claude binary
// already installed and signed in on this Mac. Permission prompts become
// approval cards on the phone.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { recordOwnThread } from './threads.mjs';
import { newestClaude } from './config.mjs';

const REMOTE_APPEND = `
The user is driving this session from their iPhone through openRC, a self-hosted remote control for Claude Code. They cannot see this computer's screen, terminal, or any windows you open, so report what you did and what you found in the reply itself. Keep replies tight and readable on a phone screen.`;

class InputQueue {
  constructor() {
    this.buf = [];
    this.waiters = [];
    this.done = false;
  }
  push(v) {
    if (this.waiters.length) this.waiters.shift()({ value: v, done: false });
    else this.buf.push(v);
  }
  end() {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.buf.length) return Promise.resolve({ value: this.buf.shift(), done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

function userMessage(text, images = []) {
  const content = [];
  for (const img of images) {
    content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
  }
  if (text) content.push({ type: 'text', text });
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
}

export class Runner extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.runs = new Map();
    this.approvals = new Map();
  }

  pendingFor(sessionId) {
    return [...this.approvals.values()].filter((x) => x.a.sessionId === sessionId).map((x) => x.a);
  }

  allPending() {
    return [...this.approvals.values()].map((x) => x.a);
  }

  runInfo(sessionId) {
    const r = this.runs.get(sessionId);
    if (!r) return null;
    return { state: r.state, permissionMode: r.permissionMode, model: r.model, effort: r.effort || null, partial: r.partial || '' };
  }

  // mode: 'new' | 'resume' | 'fork'
  send({ sessionId, mode, cwd, text, images, permissionMode, model, effort, title, forkFrom }) {
    const existing = this.runs.get(sessionId);
    if (existing && existing.state !== 'closed') {
      existing.input.push(userMessage(text, images));
      existing.touch();
      this.setState(existing, 'running');
      return sessionId;
    }
    const run = this.start({ sessionId, mode, cwd, permissionMode, model, effort, title, forkFrom });
    run.input.push(userMessage(text, images));
    return run.sessionId;
  }

  start({ sessionId, mode, cwd, permissionMode, model, effort, title, forkFrom }) {
    const id = mode === 'resume' ? sessionId : sessionId || randomUUID();
    const input = new InputQueue();
    const run = {
      sessionId: id,
      cwd,
      input,
      state: 'running',
      permissionMode: permissionMode || this.cfg.defaultPermissionMode,
      model: model || null,
      effort: effort || null,
      partial: '',
      own: mode !== 'resume',
      q: null,
      idleTimer: null,
      touch: () => {
        clearTimeout(run.idleTimer);
        if (run.state === 'ready' && this.cfg.releaseAfterSeconds > 0) {
          run.idleTimer = setTimeout(() => input.end(), this.cfg.releaseAfterSeconds * 1000);
        }
      },
    };
    const options = {
      cwd,
      pathToClaudeCodeExecutable: newestClaude(this.cfg.claudePath),
      permissionMode: run.permissionMode,
      includePartialMessages: true,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: REMOTE_APPEND },
      canUseTool: (tool, inp, o) => this.ask(id, tool, inp, o),
      stderr: (d) => process.stderr.write(`[claude ${id.slice(0, 8)}] ${d}`),
    };
    // Allow switching to "Skip all checks" later from the phone. This only
    // permits the mode; the thread still starts in run.permissionMode.
    options.allowDangerouslySkipPermissions = true;
    if (model) options.model = model;
    if (effort) options.effort = effort;
    if (mode === 'resume') options.resume = id;
    else if (mode === 'fork') Object.assign(options, { resume: forkFrom, forkSession: true, sessionId: id });
    else options.sessionId = id;
    if (mode !== 'resume' && title) options.title = title;

    if (mode !== 'resume') {
      recordOwnThread(id, {
        cwd,
        title: title || null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: model || null,
        permissionMode: run.permissionMode,
        forkedFrom: forkFrom || null,
      });
    }

    run.q = query({ prompt: input, options });
    this.runs.set(id, run);
    this.emit('run-state', { sessionId: id, state: 'running' });
    this.consume(run);
    return run;
  }

  setState(run, state) {
    if (run.state === state) return;
    run.state = state;
    run.touch();
    this.emit('run-state', { sessionId: run.sessionId, state, permissionMode: run.permissionMode });
  }

  async consume(run) {
    try {
      for await (const m of run.q) {
        if (m.type === 'system' && m.subtype === 'init') {
          run.model = m.model;
          run.permissionMode = m.permissionMode || run.permissionMode;
          this.emit('run-state', { sessionId: run.sessionId, state: run.state, model: run.model, permissionMode: run.permissionMode });
        } else if (m.type === 'system' && m.subtype === 'session_state_changed') {
          this.setState(run, m.state === 'idle' ? 'ready' : 'running');
        } else if (m.type === 'stream_event') {
          const ev = m.event;
          if (m.parent_tool_use_id) continue;
          if (ev?.type === 'message_start') run.partial = '';
          else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            run.partial += ev.delta.text;
            this.emit('partial', { sessionId: run.sessionId, text: run.partial });
          }
        } else if ((m.type === 'assistant' || m.type === 'user') && !m.parent_tool_use_id && m.uuid && !m.isReplay) {
          // Claude Code writes the transcript file late, sometimes not until the
          // next message, so pass each finished message straight to viewers.
          this.emit('message', { sessionId: run.sessionId, m });
        }
        if (m.type === 'assistant') {
          if (!m.parent_tool_use_id && run.partial) {
            run.partial = '';
            this.emit('partial', { sessionId: run.sessionId, text: '' });
          }
        } else if (m.type === 'result') {
          run.partial = '';
          this.setState(run, 'ready');
          if (run.own) recordOwnThreadSafe(run.sessionId, { updatedAt: Date.now() });
          this.emit('turn-done', {
            sessionId: run.sessionId,
            isError: !!m.is_error,
            subtype: m.subtype,
            error: m.is_error ? m.result || (m.errors || []).join('\n') : null,
            costUsd: m.total_cost_usd ?? null,
          });
        }
      }
    } catch (e) {
      console.error(`[run ${run.sessionId.slice(0, 8)}]`, e.message);
      this.emit('turn-done', { sessionId: run.sessionId, isError: true, error: e.message });
    } finally {
      run.state = 'closed';
      clearTimeout(run.idleTimer);
      this.runs.delete(run.sessionId);
      for (const [aid, x] of this.approvals) {
        if (x.a.sessionId === run.sessionId) {
          this.approvals.delete(aid);
          this.emit('approval-resolved', { id: aid, sessionId: run.sessionId });
        }
      }
      this.emit('run-state', { sessionId: run.sessionId, state: 'closed' });
    }
  }

  ask(sessionId, toolName, input, o) {
    return new Promise((resolve) => {
      const id = randomUUID();
      const a = {
        id,
        sessionId,
        toolName,
        input,
        title: o.title || null,
        displayName: o.displayName || null,
        description: o.description || null,
        decisionReason: o.decisionReason || null,
        blockedPath: o.blockedPath || null,
        canAlways: !!o.suggestions?.length && !o.suppressAlwaysAllowRule,
        defaultToNo: !!o.defaultToNo,
        createdAt: Date.now(),
      };
      this.approvals.set(id, { a, resolve, suggestions: o.suggestions, input });
      o.signal?.addEventListener('abort', () => {
        if (this.approvals.delete(id)) {
          this.emit('approval-resolved', { id, sessionId });
          resolve({ behavior: 'deny', message: 'Request was cancelled.' });
        }
      });
      this.emit('approval', a);
    });
  }

  answer(id, { decision, message, answers }) {
    const x = this.approvals.get(id);
    if (!x) throw new Error('That approval is no longer pending.');
    this.approvals.delete(id);
    let res;
    if (decision === 'deny') {
      res = { behavior: 'deny', message: message || 'The user declined this from their phone.' };
    } else {
      res = { behavior: 'allow', updatedInput: answers ? { ...x.input, answers } : x.input };
      if (decision === 'always' && x.suggestions?.length) res.updatedPermissions = x.suggestions;
    }
    x.resolve(res);
    this.emit('approval-resolved', { id, sessionId: x.a.sessionId });
  }

  // End our Claude process for a thread and wait for it to exit.
  async close(sessionId) {
    const r = this.runs.get(sessionId);
    if (!r) return;
    const done = new Promise((res) => {
      const f = (x) => {
        if (x.sessionId === sessionId && x.state === 'closed') {
          this.off('run-state', f);
          res();
        }
      };
      this.on('run-state', f);
    });
    r.input.end();
    try {
      r.q.close?.();
    } catch {}
    await Promise.race([done, new Promise((res) => setTimeout(res, 5000))]);
  }

  async setModel(sessionId, model) {
    const r = this.runs.get(sessionId);
    if (!r) return false;
    try {
      await r.q.setModel(model);
    } catch {
      r.pendingModel = model; // applied by restarting on the next message
    }
    r.model = model;
    this.emit('run-state', { sessionId, state: r.state, permissionMode: r.permissionMode, model });
    return true;
  }

  async interrupt(sessionId) {
    const r = this.runs.get(sessionId);
    if (!r) return false;
    await r.q.interrupt();
    return true;
  }

  async setPermissionMode(sessionId, mode) {
    const r = this.runs.get(sessionId);
    if (!r) return false;
    try {
      await r.q.setPermissionMode(mode);
      r.pendingMode = null;
    } catch {
      // Older processes can't switch to some modes live; restart with it on
      // the next message instead (see send() in index.mjs).
      r.pendingMode = mode;
    }
    r.permissionMode = mode;
    this.emit('run-state', { sessionId, state: r.state, permissionMode: mode });
    return true;
  }
}

function recordOwnThreadSafe(id, data) {
  try {
    recordOwnThread(id, data);
  } catch {}
}
