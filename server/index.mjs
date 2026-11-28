// openRC host agent: serves the phone web app and a WebSocket API for this Mac.
// Bound to 127.0.0.1 and reached only through `tailscale serve`, which adds the
// caller's Tailscale identity headers that we check on every request.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { loadConfig, ROOT, HOME, newestClaude, claudeInfo } from './config.mjs';
import { Runner } from './runner.mjs';
import { ThreadIndex, pidAlive, getSettings, saveSettings } from './threads.mjs';
import { TranscriptTail, readImage } from './transcript.mjs';

const cfg = loadConfig();
const runner = new Runner(cfg);
const index = new ThreadIndex(runner);
await index.start();

const WEB = path.join(ROOT, 'web');
const STATIC = {
  '/vendor/preact.mjs': path.join(ROOT, 'node_modules/preact/dist/preact.mjs'),
  '/vendor/hooks.mjs': path.join(ROOT, 'node_modules/preact/hooks/dist/hooks.mjs'),
  '/vendor/htm.mjs': path.join(ROOT, 'node_modules/htm/dist/htm.mjs'),
};
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function authorize(req) {
  if (cfg.devNoAuth) return { login: 'dev' };
  if (!LOCAL.has(req.socket.remoteAddress)) return null;
  const login = req.headers['tailscale-user-login'];
  if (!login || !cfg.allowedLogins.includes(login)) return null;
  return { login, name: req.headers['tailscale-user-name'] || login };
}

function originAllowed(origin) {
  if (!origin) return true;
  if (cfg.devNoAuth && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return cfg.hosts.some((h) => new URL(h.url).origin === origin) || origin === cfg.selfUrl;
}

const server = http.createServer((req, res) => {
  const who = authorize(req);
  if (!who) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    return res.end('openRC: this host only answers your own Tailscale devices.');
  }
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/img') {
    const q = url.searchParams;
    const j = q.get('j');
    const img = readImage(q.get('s') || '', q.get('u') || '', Number(q.get('i')), j === null ? undefined : Number(j));
    if (!img || !/^image\/(png|jpeg|gif|webp)$/.test(img.type)) {
      res.writeHead(404);
      return res.end('no image');
    }
    res.writeHead(200, { 'content-type': img.type, 'cache-control': 'private, max-age=31536000, immutable' });
    return res.end(img.buf);
  }
  let file = STATIC[url.pathname];
  if (!file) {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    file = path.join(WEB, path.normalize(rel));
    if (!file.startsWith(WEB)) file = null;
  }
  if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    return res.end('not found');
  }
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
});

// ---------- transcript subscriptions ----------
const tails = new Map(); // sessionId -> { tail, clients:Set }

async function subscribe(ws, sessionId) {
  let entry = tails.get(sessionId);
  if (!entry) {
    const tail = new TranscriptTail(sessionId);
    entry = { tail, clients: new Set() };
    tails.set(sessionId, entry);
    tail.on('items', (items) => {
      for (const c of entry.clients) emit(c, 'items', { sessionId, items });
    });
  }
  entry.clients.add(ws);
  ws.subs.add(sessionId);
  await entry.tail.ready;
  return entry.tail.items;
}

function unsubscribe(ws, sessionId) {
  ws.subs.delete(sessionId);
  const entry = tails.get(sessionId);
  if (!entry) return;
  entry.clients.delete(ws);
  if (!entry.clients.size) {
    entry.tail.close();
    tails.delete(sessionId);
  }
}

// ---------- folders ----------
function inHome(p) {
  const r = path.resolve(p);
  return r === HOME || r.startsWith(HOME + path.sep);
}

function listDir(p) {
  const dir = path.resolve(p || HOME);
  if (!inHome(dir)) throw new Error('Folders outside your home folder are not available.');
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => {
      const full = path.join(dir, e.name);
      return { name: e.name, path: full, git: fs.existsSync(path.join(full, '.git')) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: dir, parent: dir === HOME ? null : path.dirname(dir), home: HOME, dirs };
}

function makeDir(parent, name) {
  const clean = String(name || '').trim();
  if (!clean || clean.includes('/') || clean === '.' || clean === '..') throw new Error('Pick a folder name without slashes.');
  const full = path.join(path.resolve(parent), clean);
  if (!inHome(full)) throw new Error('New folders must be inside your home folder.');
  if (fs.existsSync(full)) throw new Error('A folder with that name already exists.');
  fs.mkdirSync(full);
  return { path: full };
}

function recentFolders() {
  const seen = new Map();
  for (const t of index.threads) {
    if (!t.cwd || seen.has(t.cwd) || !inHome(t.cwd) || !fs.existsSync(t.cwd)) continue;
    if (t.cwd.includes('/Library/Application Support/Claude/')) continue;
    seen.set(t.cwd, { path: t.cwd, name: path.basename(t.cwd) || t.cwd, updatedAt: t.updatedAt });
  }
  return [...seen.values()].slice(0, 12);
}

// ---------- system volume ----------
// This Mac's own output volume, through AppleScript (no extra permissions).
function osa(script) {
  return new Promise((resolve, reject) =>
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 5000 }, (e, out) => (e ? reject(e) : resolve(String(out).trim()))),
  );
}
async function readVolume() {
  const out = await osa('get volume settings');
  const vol = /output volume:(\d+|missing value)/.exec(out)?.[1];
  const muted = /output muted:(true|false|missing value)/.exec(out)?.[1];
  // "missing value" means the current output (e.g. some HDMI displays) has no volume control.
  return { volume: vol && vol !== 'missing value' ? Number(vol) : null, muted: muted === 'true' };
}

// ---------- sending ----------
async function send(args) {
  const { text, images = [] } = args;
  // Saved per-thread choices win over whatever the desktop app recorded, and
  // an explicit choice sent with this message wins over both (and is saved).
  const saved = args.sessionId ? getSettings(args.sessionId) : {};
  const permissionMode = args.permissionMode || saved.permissionMode;
  const model = args.model || saved.model;
  const effort = args.effort || saved.effort;
  if (args.sessionId && (args.permissionMode || args.model || args.effort)) {
    saveSettings(args.sessionId, { permissionMode: args.permissionMode, model: args.model, effort: args.effort });
  }
  if (!text?.trim() && !images.length) throw new Error('Write a message first.');

  if (!args.sessionId) {
    const cwd = path.resolve(args.cwd || '');
    if (!args.cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Pick a folder for the new thread.');
    const title = text.trim().split('\n')[0].slice(0, 60);
    const id = runner.send({ mode: 'new', cwd, text, images, permissionMode, model, effort, title });
    saveSettings(id, { permissionMode, model, effort });
    index.schedule(50);
    return { sessionId: id, created: true };
  }

  const sessionId = args.sessionId;
  const t = index.get(sessionId);
  const holders = index.holders(sessionId);
  let run = runner.runs.get(sessionId);
  const wantMode = run?.pendingMode || (permissionMode && run && permissionMode !== run.permissionMode ? permissionMode : null);
  const wantModel = run?.pendingModel || null;
  const wantEffort = effort && run && effort !== run.effort ? effort : null;
  if (run && (wantMode || wantModel || wantEffort) && run.state === 'ready') {
    // Restart the idle process so it picks up the new mode, model or reasoning.
    await runner.close(sessionId);
    run = null;
  }
  if (run && !holders.length) {
    runner.send({ sessionId, text, images });
    return { sessionId };
  }
  if (!t) throw new Error('That thread was not found on this computer.');
  if (!t.cwd || !fs.existsSync(t.cwd)) throw new Error(`This thread's folder no longer exists: ${t.cwd}`);
  // Someone else picked the thread up (usually the desktop app) since our last
  // turn, so our process has a stale copy of the conversation: drop it.
  if (run) await runner.close(sessionId);
  await takeOver(sessionId, holders);
  runner.send({
    sessionId,
    mode: 'resume',
    cwd: t.cwd,
    text,
    images,
    permissionMode: wantMode || permissionMode || t.permissionMode || cfg.defaultPermissionMode,
    model: wantModel || model || t.model || undefined,
    effort: effort || t.effort || undefined,
  });
  index.schedule(50);
  return { sessionId };
}

// The desktop app keeps an idle Claude process for threads you've had open.
// Two processes writing one conversation would split it, so end the idle one
// first; the desktop app starts a fresh one, with the phone's turns, the next
// time you use the thread there.
async function takeOver(sessionId, holders) {
  if (!holders.length) return;
  if (holders.some((h) => h.status === 'busy')) {
    throw new Error(`Claude is working on this thread on ${cfg.hostName} right now. Watch it here and send once it finishes.`);
  }
  const terminal = holders.find((h) => h.entrypoint !== 'claude-desktop');
  if (terminal) {
    throw new Error(`This thread is open in a terminal on ${cfg.hostName}. Exit claude there first, then send from here.`);
  }
  for (const h of holders) {
    if (!/claude/i.test(h.command)) throw new Error(`Process ${h.pid} does not look like Claude; not touching it.`);
    console.log(`[takeover] ending idle desktop process ${h.pid} for ${sessionId.slice(0, 8)}`);
    try {
      process.kill(h.pid, 'SIGTERM');
    } catch {}
  }
  const deadline = Date.now() + 6000;
  while (holders.some((h) => pidAlive(h.pid))) {
    if (Date.now() > deadline) throw new Error('The desktop app did not let go of this thread. Try again in a moment.');
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ---------- WebSocket API ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 25 * 1024 * 1024 });
const clients = new Set();

function emit(ws, ev, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify({ ev, data }));
}
function broadcast(ev, data) {
  for (const c of clients) emit(c, ev, data);
}
function toSubscribers(sessionId, ev, data) {
  const entry = tails.get(sessionId);
  if (entry) for (const c of entry.clients) emit(c, ev, data);
}

index.on('changed', (threads) => broadcast('threads', threads));
runner.on('approval', (a) => broadcast('approval', a));
runner.on('approval-resolved', (x) => broadcast('approval-resolved', x));
runner.on('run-state', (x) => toSubscribers(x.sessionId, 'run', { sessionId: x.sessionId, ...runner.runInfo(x.sessionId), state: x.state }));
runner.on('partial', (x) => toSubscribers(x.sessionId, 'partial', x));
runner.on('message', ({ sessionId, m }) => tails.get(sessionId)?.tail.inject(m));
runner.on('turn-done', (x) => broadcast('turn-done', x));

const ops = {
  hello: (ws) => ({
    host: { name: cfg.hostName, url: cfg.selfUrl },
    hosts: cfg.hosts,
    user: ws.who,
    threads: index.threads,
    approvals: runner.allPending(),
    defaultPermissionMode: cfg.defaultPermissionMode,
  }),
  'threads.list': () => index.threads,
  'thread.subscribe': async (ws, { sessionId, limit = 300 }) => {
    const items = await subscribe(ws, sessionId);
    return {
      thread: index.get(sessionId),
      items: items.slice(-limit),
      total: items.length,
      run: runner.runInfo(sessionId),
      approvals: runner.pendingFor(sessionId),
    };
  },
  'thread.unsubscribe': (ws, { sessionId }) => unsubscribe(ws, sessionId),
  'thread.older': (ws, { sessionId, before, limit = 300 }) => {
    const items = tails.get(sessionId)?.tail.items || [];
    const end = Math.max(0, items.length - before);
    return { items: items.slice(Math.max(0, end - limit), end), total: items.length };
  },
  send: (ws, args) => send(args),
  interrupt: (ws, { sessionId }) => runner.interrupt(sessionId),
  'mode.set': (ws, { sessionId, mode }) => runner.setPermissionMode(sessionId, mode),
  'model.set': (ws, { sessionId, model }) => runner.setModel(sessionId, model),
  // Save a thread's choices for good, and apply them now if Claude is running.
  'settings.set': async (ws, { sessionId, permissionMode, model, effort }) => {
    const next = saveSettings(sessionId, { permissionMode, model, effort });
    if (permissionMode) await runner.setPermissionMode(sessionId, permissionMode);
    if (model) await runner.setModel(sessionId, model);
    index.schedule(50);
    return next;
  },
  'approval.answer': (ws, args) => runner.answer(args.id, args),
  'fs.list': (ws, { path: p }) => listDir(p),
  'fs.mkdir': (ws, { parent, name }) => makeDir(parent, name),
  'fs.recent': () => recentFolders(),
  'volume.get': () => readVolume(),
  'volume.set': async (ws, { volume, muted }) => {
    if (volume != null) await osa(`set volume output volume ${Math.max(0, Math.min(100, Math.round(Number(volume))))}`);
    if (muted != null) await osa(`set volume output muted ${muted ? 'true' : 'false'}`);
    const v = await readVolume();
    broadcast('volume', v);
    return v;
  },
};

server.on('upgrade', (req, socket, head) => {
  const who = authorize(req);
  const url = new URL(req.url, 'http://x');
  if (!who || url.pathname !== '/ws' || !originAllowed(req.headers.origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.who = who;
    ws.subs = new Set();
    ws.isAlive = true;
    clients.add(ws);
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      const fn = ops[msg.op];
      try {
        if (!fn) throw new Error(`Unknown op ${msg.op}`);
        const result = await fn(ws, msg.args || {});
        ws.send(JSON.stringify({ id: msg.id, ok: true, result: result ?? null }));
      } catch (e) {
        ws.send(JSON.stringify({ id: msg.id, ok: false, error: e.message }));
      }
    });
    ws.on('close', () => {
      clients.delete(ws);
      for (const s of [...ws.subs]) unsubscribe(ws, s);
    });
  });
});

setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25_000).unref();

server.listen(cfg.port, '127.0.0.1', () => {
  console.log(`openRC ${cfg.hostName} on http://127.0.0.1:${cfg.port}`);
  console.log(`  public: ${cfg.selfUrl || '(no tailscale name)'}  logins: ${cfg.allowedLogins.join(', ') || '(none)'}`);
  const cp = newestClaude(cfg.claudePath);
  console.log(`  claude: ${cp} (${claudeInfo().version || 'pinned'})`);
});

process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
