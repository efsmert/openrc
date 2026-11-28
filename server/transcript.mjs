// Reads a session transcript, normalizes it for the phone, and tails the JSONL
// file so threads running anywhere (desktop, terminal, openRC) update live.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { PROJECTS_DIR } from './threads.mjs';

const STR_LIMIT = 2000;
const BIG_STR_LIMIT = 6000; // Edit/Write bodies, so diffs stay reviewable
const RESULT_LIMIT = 3000;

function clipStr(s, n) {
  return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s;
}

function clipDeep(v, n, depth = 0) {
  if (typeof v === 'string') return clipStr(v, n);
  if (depth > 4) return '…';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clipDeep(x, n, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = clipDeep(x, n, depth + 1);
    return o;
  }
  return v;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : `[${b.type}]`))
    .join('\n');
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// One SessionMessage or raw JSONL entry -> zero or more display items.
export function normalize(m) {
  const items = [];
  const uuid = m.uuid;
  const ts = m.timestamp || null;
  const content = m.message?.content;
  if (m.type === 'assistant' && Array.isArray(content)) {
    content.forEach((b, i) => {
      const id = `${uuid}:${i}`;
      if (b.type === 'text' && b.text?.trim()) items.push({ id, k: 'text', text: b.text, ts });
      else if (b.type === 'tool_use') {
        const lim = EDIT_TOOLS.has(b.name) ? BIG_STR_LIMIT : STR_LIMIT;
        items.push({ id, k: 'tool', toolId: b.id, name: b.name, input: clipDeep(b.input || {}, lim), ts });
      }
    });
  } else if (m.type === 'user') {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const texts = [];
    const imgs = [];
    let images = 0;
    blocks.forEach((b, i) => {
      if (b.type === 'tool_result') {
        const imgs = Array.isArray(b.content)
          ? b.content.flatMap((c, j) => (c.type === 'image' && c.source?.type === 'base64' ? [{ u: uuid, i, j }] : []))
          : [];
        items.push({
          id: `${uuid}:${i}`,
          k: 'result',
          toolId: b.tool_use_id,
          text: clipStr(resultText(b.content), RESULT_LIMIT),
          isError: !!b.is_error,
          imgs,
        });
      } else if (b.type === 'text' && b.text) texts.push(b.text);
      else if (b.type === 'image') {
        images++;
        if (b.source?.type === 'base64') imgs.push({ u: uuid, i });
      }
    });
    if (texts.length || images) {
      const text = texts.join('\n');
      const kind = m.origin?.kind;
      if (kind === 'human' || (!kind && !text.trimStart().startsWith('<'))) {
        items.push({ id: `${uuid}:u`, k: 'user', text, images, imgs, ts });
      } else if (kind) {
        items.push({ id: `${uuid}:n`, k: 'note', from: m.origin?.name || kind, text: clipStr(text, RESULT_LIMIT), ts });
      }
    }
  }
  return items;
}

export function findTranscript(sessionId) {
  for (const d of fs.readdirSync(PROJECTS_DIR)) {
    const f = path.join(PROJECTS_DIR, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// One tail per open session, shared by every phone viewing it.
export class TranscriptTail extends EventEmitter {
  constructor(sessionId) {
    super();
    this.sessionId = sessionId;
    this.items = [];
    this.seen = new Set();
    this.file = null;
    this.offset = 0;
    this.rest = '';
    this.watcher = null;
    this.poll = null;
    this.reading = false;
    this.loaded = false;
    this.early = [];
    this.ready = this.load().then(() => {
      this.loaded = true;
      for (const m of this.early.splice(0)) this.inject(m);
    });
  }

  // A message straight from a running Claude process, ahead of the file.
  inject(m) {
    if (!this.loaded) return void this.early.push(m);
    if (!m.uuid || this.seen.has(m.uuid)) return;
    this.seen.add(m.uuid);
    const items = normalize({ ...m, timestamp: m.timestamp || new Date().toISOString() });
    if (items.length) {
      this.items.push(...items);
      this.emit('items', items);
    }
  }

  async load() {
    this.file = findTranscript(this.sessionId);
    if (this.file) {
      this.offset = fs.statSync(this.file).size;
      const msgs = await getSessionMessages(this.sessionId).catch(() => []);
      for (const m of msgs) {
        if (m.parent_tool_use_id) continue; // subagent internals
        this.seen.add(m.uuid);
        this.items.push(...normalize(m));
      }
      this.watch();
    }
    // New threads have no file yet; the poll picks it up once it appears.
    this.poll = setInterval(() => this.check(), 1500);
  }

  watch() {
    try {
      this.watcher = fs.watch(this.file, () => this.check());
      this.watcher.on('error', () => {});
    } catch {}
  }

  check() {
    if (!this.file) {
      this.file = findTranscript(this.sessionId);
      if (!this.file) return;
      this.offset = 0;
      this.watch();
    }
    if (this.reading) return;
    let size;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size <= this.offset) return;
    this.reading = true;
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const text = this.rest + buf.toString('utf8');
      const lines = text.split('\n');
      this.rest = lines.pop();
      const fresh = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if ((e.type !== 'user' && e.type !== 'assistant') || !e.uuid) continue;
        if (e.isSidechain || e.isMeta || e.isCompactSummary || this.seen.has(e.uuid)) continue;
        this.seen.add(e.uuid);
        fresh.push(...normalize(e));
      }
      if (fresh.length) {
        this.items.push(...fresh);
        this.emit('items', fresh);
      }
    } finally {
      fs.closeSync(fd);
      this.reading = false;
    }
  }

  close() {
    this.watcher?.close();
    clearInterval(this.poll);
  }
}

// Pull one image out of a transcript: block `i` of message `uuid`, or the
// `j`th image inside that block when it is a tool result.
export function readImage(sessionId, uuid, i, j) {
  if (!/^[0-9a-f-]{36}$/.test(sessionId) || !/^[0-9a-f-]{36}$/.test(uuid)) return null;
  const file = findTranscript(sessionId);
  if (!file) return null;
  const needle = `"uuid":"${uuid}"`;
  const data = fs.readFileSync(file, 'utf8');
  let at = data.indexOf(needle);
  while (at !== -1) {
    const start = data.lastIndexOf('\n', at) + 1;
    const end = data.indexOf('\n', at);
    let e;
    try {
      e = JSON.parse(data.slice(start, end === -1 ? undefined : end));
    } catch {}
    if (e?.uuid === uuid) {
      let b = e.message?.content?.[i];
      if (b && j !== undefined && b.type === 'tool_result') b = b.content?.[j];
      if (b?.type !== 'image' || b.source?.type !== 'base64') return null;
      return { type: b.source.media_type, buf: Buffer.from(b.source.data, 'base64') };
    }
    at = data.indexOf(needle, at + 1);
  }
  return null;
}
