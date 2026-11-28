// One WebSocket connection per host, with RPC, events and auto-reconnect.
export class HostConn {
  constructor(url, onChange, name) {
    this.label = name || null;
    this.url = url.replace(/\/$/, '');
    this.wsUrl = this.url.replace(/^http/, 'ws') + '/ws';
    this.onChange = onChange;
    this.status = 'connecting';
    this.info = null;
    this.threads = [];
    this.approvals = new Map();
    this.n = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.backoff = 1000;
    this.ws = null;
    this.retryTimer = null;
    this.connect();
  }

  get name() {
    return this.info?.host?.name || this.label || new URL(this.url).hostname.split('.')[0];
  }

  connect() {
    clearTimeout(this.retryTimer);
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch {
      return this.retry();
    }
    this.ws = ws;
    ws.onopen = async () => {
      this.backoff = 1000;
      try {
        const h = await this.rpc('hello');
        this.info = h;
        this.threads = h.threads;
        this.approvals = new Map(h.approvals.map((a) => [a.id, a]));
        this.status = 'online';
        this.onChange();
        this.fire('open', h);
      } catch {}
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.status = 'offline';
      for (const p of this.pending.values()) p.reject(new Error(`${this.name} disconnected`));
      this.pending.clear();
      this.onChange();
      this.retry();
    };
    ws.onerror = () => {};
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
        return;
      }
      if (m.ev === 'threads') {
        this.threads = m.data;
        this.onChange();
      } else if (m.ev === 'approval') {
        this.approvals.set(m.data.id, m.data);
        this.onChange();
      } else if (m.ev === 'approval-resolved') {
        this.approvals.delete(m.data.id);
        this.onChange();
      }
      this.fire(m.ev, m.data);
    };
  }

  retry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 15000);
  }

  // iOS freezes sockets in the background; reconnect as soon as we're visible.
  wake() {
    if (!this.ws || this.ws.readyState > 1) {
      this.backoff = 1000;
      this.connect();
    }
  }

  rpc(op, args = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error(`${this.name} is offline`));
      const id = ++this.n;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} did not answer`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, op, args }));
    });
  }

  on(ev, fn) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, new Set());
    this.handlers.get(ev).add(fn);
    return () => this.handlers.get(ev).delete(fn);
  }

  fire(ev, data) {
    for (const fn of this.handlers.get(ev) || []) fn(data);
  }
}
