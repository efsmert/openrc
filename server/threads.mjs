// Thread index: the Claude desktop app's own thread records, plus terminal
// Claude Code sessions and threads started from openRC.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { HOME, DATA_DIR } from './config.mjs';

export const DESKTOP_DIR = path.join(HOME, 'Library/Application Support/Claude/claude-code-sessions');
export const PROJECTS_DIR = path.join(HOME, '.claude/projects');
export const REGISTRY_DIR = path.join(HOME, '.claude/sessions');
const OWN_INDEX = path.join(DATA_DIR, 'threads.json');
const SETTINGS = path.join(DATA_DIR, 'settings.json');

// Per-thread choices made from the phone (permission mode, model, reasoning).
// They outlive any one Claude process, so a thread keeps what you set.
export function readSettings() {
  return readJson(SETTINGS) || {};
}
export function getSettings(id) {
  return readSettings()[id] || {};
}
export function saveSettings(id, patch) {
  const all = readSettings();
  const next = { ...(all[id] || {}) };
  for (const k of ['permissionMode', 'model', 'effort']) {
    if (patch[k] === undefined) continue;
    if (patch[k] === null || patch[k] === '') delete next[k];
    else next[k] = String(patch[k]);
  }
  all[id] = next;
  fs.writeFileSync(SETTINGS, JSON.stringify(all, null, 2));
  return next;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// Desktop records live at claude-code-sessions/<account>/<org>/local_<id>.json.
export function readDesktopThreads() {
  const out = [];
  for (const a of safeReaddir(DESKTOP_DIR)) {
    for (const o of safeReaddir(path.join(DESKTOP_DIR, a))) {
      const dir = path.join(DESKTOP_DIR, a, o);
      for (const f of safeReaddir(dir)) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        const d = readJson(path.join(dir, f));
        if (!d?.cliSessionId) continue;
        out.push({
          id: d.cliSessionId,
          desktopId: d.sessionId,
          title: d.title || null,
          cwd: d.cwd || d.originCwd || null,
          archived: !!d.isArchived,
          createdAt: d.createdAt || 0,
          updatedAt: d.lastActivityAt || d.createdAt || 0,
          model: d.model || null,
          effort: d.effort || null,
          permissionMode: d.permissionMode || null,
          source: 'desktop',
        });
      }
    }
  }
  return out;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// pid -> { ppid, command } for the given pids, from one `ps` call.
export function processInfo(pids) {
  const out = new Map();
  if (!pids.length) return out;
  try {
    const txt = execFileSync('ps', ['-o', 'pid=,ppid=,command=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 3000 });
    for (const line of txt.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (m) out.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] });
    }
  } catch {}
  return out;
}

// ~/.claude/sessions/<pid>.json lists every live Claude Code process. Returns
// sessionId -> holders, leaving out the Claude processes openRC itself runs.
export function readRegistry() {
  const entries = [];
  for (const f of safeReaddir(REGISTRY_DIR)) {
    if (!f.endsWith('.json')) continue;
    const d = readJson(path.join(REGISTRY_DIR, f));
    if (!d?.sessionId || !d.pid || d.pid === process.pid || !pidAlive(d.pid)) continue;
    entries.push(d);
  }
  const info = processInfo(entries.map((d) => d.pid));
  const map = new Map();
  for (const d of entries) {
    const pi = info.get(d.pid);
    if (pi?.ppid === process.pid) continue; // our own child
    const holder = {
      pid: d.pid,
      status: d.status || null,
      entrypoint: d.entrypoint || null,
      kind: d.kind || null,
      command: pi?.command || '',
    };
    if (!map.has(d.sessionId)) map.set(d.sessionId, []);
    map.get(d.sessionId).push(holder);
  }
  return map;
}

export function readOwnIndex() {
  return readJson(OWN_INDEX) || {};
}

export function recordOwnThread(id, data) {
  const idx = readOwnIndex();
  idx[id] = { ...(idx[id] || {}), ...data };
  fs.writeFileSync(OWN_INDEX, JSON.stringify(idx, null, 2));
}

// sessionId -> last-modified time of its transcript, across all projects.
function transcriptTimes() {
  const out = new Map();
  for (const dir of safeReaddir(PROJECTS_DIR)) {
    const full = path.join(PROJECTS_DIR, dir);
    for (const f of safeReaddir(full)) {
      if (!f.endsWith('.jsonl')) continue;
      try {
        out.set(f.slice(0, -6), fs.statSync(path.join(full, f)).mtimeMs);
      } catch {}
    }
  }
  return out;
}

export class ThreadIndex extends EventEmitter {
  constructor(runner) {
    super();
    this.runner = runner;
    this.threads = [];
    this.registry = new Map();
    this.sig = '';
    this.timer = null;
    this.watchers = [];
  }

  async start() {
    await this.refresh();
    for (const dir of [DESKTOP_DIR, REGISTRY_DIR, PROJECTS_DIR]) {
      try {
        const w = fs.watch(dir, { recursive: dir !== REGISTRY_DIR }, () => this.schedule());
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {}
    }
    this.runner.on('run-state', () => this.schedule(50));
    this.runner.on('approval', () => this.schedule(50));
    this.runner.on('approval-resolved', () => this.schedule(50));
    setInterval(() => this.schedule(), 10_000).unref();
  }

  schedule(ms = 600) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh().catch((e) => console.error('[threads]', e)), ms);
  }

  async refresh() {
    const byId = new Map();
    let cli = [];
    try {
      cli = await listSessions({ includeProgrammatic: false });
    } catch (e) {
      console.error('[threads] listSessions', e.message);
    }
    for (const s of cli) {
      byId.set(s.sessionId, {
        id: s.sessionId,
        title: s.customTitle || s.summary || s.firstPrompt || 'Untitled',
        cwd: s.cwd || null,
        archived: false,
        createdAt: s.createdAt || s.lastModified,
        updatedAt: s.lastModified,
        source: 'cli',
      });
    }
    for (const [id, own] of Object.entries(readOwnIndex())) {
      const prev = byId.get(id) || {};
      byId.set(id, {
        ...prev,
        id,
        title: prev.title && prev.title !== 'Untitled' ? prev.title : own.title || 'New thread',
        cwd: own.cwd || prev.cwd,
        archived: !!own.archived,
        createdAt: own.createdAt || prev.createdAt,
        updatedAt: Math.max(own.updatedAt || 0, prev.updatedAt || 0),
        model: own.model || null,
        permissionMode: own.permissionMode || null,
        forkedFrom: own.forkedFrom || null,
        source: 'openrc',
      });
    }
    for (const d of readDesktopThreads()) {
      const prev = byId.get(d.id) || {};
      byId.set(d.id, {
        ...prev,
        ...d,
        title: d.title || prev.title || 'Untitled',
        updatedAt: Math.max(d.updatedAt || 0, prev.updatedAt || 0),
      });
    }

    // Sort by when a thread's transcript was last written, so using a thread
    // from anywhere (phone, desktop app, terminal) brings it back to the top.
    // The desktop app's own activity time misses phone use, and threads started
    // from openRC never refresh theirs once they are resumed.
    const written = transcriptTimes();
    for (const t of byId.values()) {
      const w = written.get(t.id);
      if (w && w > (t.updatedAt || 0)) t.updatedAt = w;
    }

    this.registry = readRegistry();
    const settings = readSettings();
    const threads = [];
    for (const t of byId.values()) {
      const run = this.runner.runs.get(t.id);
      const holders = this.registry.get(t.id) || [];
      let status = 'idle';
      let heldBy = null;
      if (run && run.state !== 'closed') {
        status = this.runner.pendingFor(t.id).length ? 'approval' : run.state === 'running' ? 'running' : 'ready';
      } else if (holders.length) {
        heldBy = holders.some((h) => h.entrypoint !== 'claude-desktop') ? 'cli' : 'desktop';
        status = holders.some((h) => h.status === 'busy') ? 'busy-elsewhere' : 'open-elsewhere';
      }
      threads.push({ ...t, status, heldBy, settings: settings[t.id] || null });
    }
    threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const sig = JSON.stringify(threads);
    if (sig !== this.sig) {
      this.sig = sig;
      this.threads = threads;
      this.emit('changed', threads);
    }
  }

  get(id) {
    return this.threads.find((t) => t.id === id) || null;
  }

  holders(id) {
    return readRegistry().get(id) || [];
  }
}
