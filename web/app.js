import { h, render } from 'preact';
import { useState, useEffect, useRef, useLayoutEffect } from 'preact/hooks';
import htm from 'htm';
import { HostConn } from './conn.js';
import { md } from './md.js';

const html = htm.bind(h);

// ---------- store ----------
const listeners = new Set();
let version = 0;
const bump = () => {
  version++;
  listeners.forEach((f) => f());
};
function useStore() {
  const [, set] = useState(0);
  const seen = version;
  useEffect(() => {
    const f = () => set((v) => v + 1);
    listeners.add(f);
    // Catch any update that landed between this render and subscribing.
    if (version !== seen) f();
    return () => listeners.delete(f);
  }, []);
}

const hosts = [];
function addHost(url, name) {
  const clean = url.replace(/\/$/, '');
  if (hosts.some((c) => c.url === clean || c.info?.host?.url === clean)) return;
  const c = new HostConn(clean, bump, name);
  c.on('open', (info) => {
    for (const x of info.hosts || []) addHost(x.url, x.name);
  });
  hosts.push(c);
  bump();
}
addHost(location.origin);
const hostByName = (name) => hosts.find((c) => c.name === name);

// Keyboard handling on iPhone.
// iOS reports the keyboard's size late (near the end when it opens, only after
// it is gone when it closes), so waiting for that report makes the composer
// trail behind. Instead the app starts its own slide the instant the keyboard
// starts moving (when a field gains or loses focus), using the keyboard height
// remembered from earlier opens, then corrects to the real size when iOS
// reports it.
const vv = window.visualViewport;
const isIOS = /iPhone|iPad/.test(navigator.userAgent);
const rootEl = document.documentElement;
const typing = () => {
  const el = document.activeElement;
  return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'file'].includes(el.type)));
};
const orient = () => (innerWidth > innerHeight ? 'landscape' : 'portrait');
const kbKey = () => `openrc.kbH.${orient()}`;
let fullH = vv ? vv.height : innerHeight;
let kbH = 0;
try {
  kbH = Number(localStorage.getItem(kbKey())) || 0;
} catch {}
// First time ever: a reasonable guess for an iPhone keyboard plus its top bar.
if (!kbH && isIOS && orient() === 'portrait') kbH = Math.round(screen.height * 0.43);
const setH = (h) => rootEl.style.setProperty('--vv-h', `${Math.round(h)}px`);
const setTop = () => vv && rootEl.style.setProperty('--vv-top', `${vv.offsetTop}px`);
let closeTimer = 0;

function keyboardOpening() {
  if (!isIOS || !vv) return;
  clearTimeout(closeTimer);
  rootEl.classList.add('kb');
  if (rootEl.classList.contains('kbh')) {
    // Already in keyboard layout (focus hopping between fields, or reopening
    // mid-close): just head for the open position.
    if (kbH > 100) setH(fullH - kbH);
    return;
  }
  setH(fullH);
  rootEl.classList.add('kbh');
  requestAnimationFrame(() => kbH > 100 && setH(fullH - kbH)); // slide alongside the keyboard
}
function keyboardClosing() {
  if (!isIOS || !vv) return;
  // Slide down alongside the keyboard, and bring back the home-bar spacing
  // during the same slide so the composer lands in its resting spot directly.
  setH(fullH);
  rootEl.classList.remove('kb');
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => !typing() && rootEl.classList.remove('kbh'), 400);
}
if (vv) {
  setH(fullH);
  setTop();
  vv.addEventListener('resize', () => {
    setTop();
    if (typing()) {
      // The real keyboard size: remember it, and correct the slide if needed.
      if (fullH - vv.height > 100) {
        kbH = fullH - vv.height;
        try {
          localStorage.setItem(kbKey(), String(Math.round(kbH)));
        } catch {}
      }
      rootEl.classList.add('kb', 'kbh');
      setH(vv.height);
    } else if (vv.height > fullH - 2 || !rootEl.classList.contains('kbh')) {
      fullH = vv.height;
      setH(fullH);
    }
  });
  vv.addEventListener('scroll', setTop);
  addEventListener('orientationchange', () =>
    setTimeout(() => {
      if (typing()) return;
      fullH = vv.height;
      setH(fullH);
      try {
        kbH = Number(localStorage.getItem(kbKey())) || 0;
      } catch {}
    }, 400),
  );
  document.addEventListener('focusin', () => typing() && keyboardOpening());
  document.addEventListener('focusout', () => setTimeout(() => !typing() && keyboardClosing(), 0));
}

// iOS scrolls the whole page up when the field you tap would end up under the
// keyboard, and that drags the header along. To avoid it, the keyboard is first
// opened for a hidden field at the very top of the screen (never under the
// keyboard, so no scroll). Once the composer has slid up above the keyboard,
// focus hops to it, carrying over anything typed in between.
let proxyField = null;
function focusWithoutPan(target, carry) {
  if (!isIOS || !vv) return target.focus();
  if (!proxyField) {
    proxyField = document.createElement('input');
    proxyField.type = 'text';
    proxyField.tabIndex = -1;
    proxyField.setAttribute('aria-hidden', 'true');
    proxyField.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;border:0;padding:0;font-size:16px;pointer-events:none;';
    document.body.append(proxyField);
  }
  proxyField.value = '';
  proxyField.focus({ preventScroll: true }); // keyboard starts rising; focusin starts our slide
  const startH = vv.height;
  let done = false;
  const hop = () => {
    if (done) return;
    done = true;
    vv.removeEventListener('resize', onResize);
    const typed = proxyField.value;
    proxyField.value = '';
    target.focus({ preventScroll: true });
    if (typed) carry(typed);
    requestAnimationFrame(() => {
      const n = target.value.length;
      target.setSelectionRange?.(n, n);
    });
  };
  const onResize = () => vv.height < startH - 100 && hop();
  vv.addEventListener('resize', onResize);
  // With a remembered keyboard height the composer is already above the
  // keyboard once our slide ends, so hop then; otherwise wait for iOS.
  setTimeout(hop, kbH > 100 ? 330 : 700);
}

// Swipe down anywhere while typing to put the keyboard away (like Messages).
// Tapping the composer again brings it back.
let swipe = null;
document.addEventListener(
  'touchstart',
  (e) => {
    swipe = typing() && e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  },
  { passive: true },
);
document.addEventListener(
  'touchmove',
  (e) => {
    if (!swipe) return;
    const t = e.touches[0];
    const dy = t.clientY - swipe.y;
    const dx = Math.abs(t.clientX - swipe.x);
    if (dy > 30 && dy > dx * 1.5) {
      document.activeElement?.blur();
      swipe = null;
    }
  },
  { passive: true },
);

// Block pinch zoom too (iOS ignores user-scalable=no for pinches).
for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') hosts.forEach((c) => c.wake());
});
addEventListener('online', () => hosts.forEach((c) => c.wake()));

let toastTimer;
let toastMsg = null;
function toast(msg) {
  toastMsg = msg;
  bump();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg = null;
    bump();
  }, 4000);
}

const prefs = {
  get(k, d) {
    try {
      const v = localStorage.getItem('openrc.' + k);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('openrc.' + k, JSON.stringify(v));
    } catch {}
  },
};
const drafts = {};

// ---------- routing ----------
function parseRoute() {
  const p = location.hash.replace(/^#\/?/, '').split('/');
  if (p[0] === 't' && p[2]) return { view: 'thread', host: decodeURIComponent(p[1]), id: p[2] };
  if (p[0] === 'new') return { view: 'new', host: p[1] ? decodeURIComponent(p[1]) : null };
  return { view: 'list' };
}
function useRoute() {
  const [r, setR] = useState(parseRoute());
  useEffect(() => {
    const f = () => setR(parseRoute());
    addEventListener('hashchange', f);
    return () => removeEventListener('hashchange', f);
  }, []);
  return r;
}
let navDepth = 0;
const go = (hash, replace = false) => {
  if (replace) location.replace(hash);
  else {
    navDepth++;
    location.hash = hash;
  }
};
const back = () => {
  if (navDepth > 0) {
    navDepth--;
    history.back();
  } else location.replace('#/');
};
const threadHash = (hostName, id) => `#/t/${encodeURIComponent(hostName)}/${id}`;

// ---------- helpers ----------
const tilde = (p) => (p || '').replace(/^\/Users\/[^/]+/, '~');
const base = (p) => (p ? p.split('/').filter(Boolean).pop() || '/' : '');

function ago(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dayBucket(ms) {
  const d = new Date(ms);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = (today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000;
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'This week';
  if (diff < 31) return 'This month';
  return 'Older';
}

function toolLabel(name) {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  if (!m) return name;
  return `${m[1].replace(/^claude_ai_|^ccd_/, '').replace(/[_-]/g, ' ')}: ${m[2].replace(/_/g, ' ')}`;
}

function toolSummary(name, i = {}) {
  switch (name) {
    case 'Bash':
      return i.description || i.command;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return tilde(i.file_path || i.notebook_path);
    case 'Grep':
      return `${i.pattern}${i.path ? ' in ' + tilde(i.path) : ''}`;
    case 'Glob':
      return i.pattern;
    case 'WebSearch':
    case 'ToolSearch':
      return i.query;
    case 'WebFetch':
      return i.url;
    case 'Agent':
    case 'Task':
      return i.description || i.prompt;
    case 'TodoWrite':
      return `${(i.todos || []).length} items`;
    case 'Skill':
      return i.skill;
    default: {
      const v = Object.values(i).find((x) => typeof x === 'string');
      return v || '';
    }
  }
}

const MODES = [
  ['default', 'Ask first'],
  ['auto', 'Auto'],
  ['acceptEdits', 'Accept edits'],
  ['plan', 'Plan only'],
  ['bypassPermissions', 'Skip all checks'],
];
const modeLabel = (m) => (MODES.find((x) => x[0] === m) || [m, m || 'Ask first'])[1];
const MODELS = [
  ['', 'Default'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-fable-5-1', 'Fable 5.1'],
];
const EFFORTS = [
  ['', 'Default'],
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max'],
];
// claude-opus-5-5 -> "Claude Opus 5.5"; unknown ids pass through.
function modelName(id) {
  if (!id) return 'Default';
  const known = MODELS.find(([v]) => v === id);
  if (known) return known[1];
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] && m[3].length < 3 ? '.' + m[3] : ''}`;
}
const effortName = (e) => (EFFORTS.find(([v]) => v === e) || [e, e || 'Default'])[1];
const effortShort = (e) => (e === 'xhigh' ? 'X-High' : effortName(e));

// Slider stops, least to most capable.
const MODEL_STOPS = [
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-fable-5-1', 'Fable 5.1'],
];
const EFFORT_STOPS = [
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra high'],
  ['max', 'Max'],
];

// A track with a gold dot you drag (or tap) sideways; it snaps to the nearest
// stop when you let go. A value not on the track (e.g. "Default") shows a
// hollow dot at `fallback` until you pick something.
function StopSlider({ label, stops, value, fallback, onChange }) {
  const track = useRef();
  const [drag, setDrag] = useState(null);
  const n = stops.length;
  const idx = stops.findIndex(([v]) => v === value);
  const known = idx >= 0;
  const base = known ? idx : Math.max(0, stops.findIndex(([v]) => v === fallback));
  const frac = drag ?? base / (n - 1);
  const shown = drag != null ? stops[Math.round(drag * (n - 1))][1] : known ? stops[idx][1] : 'Default';
  const PAD = 14;
  const at = (e) => {
    const r = track.current.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left - PAD) / (r.width - PAD * 2)));
  };
  const pos = (f) => `calc(${PAD}px + ${f} * (100% - ${PAD * 2}px))`;
  return html`<div class="slider">
    <div class="slider-head"><span>${label}</span><span class="slider-val">${shown}</span></div>
    <div
      class="track"
      ref=${track}
      onPointerDown=${(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(at(e));
      }}
      onPointerMove=${(e) => drag != null && setDrag(at(e))}
      onPointerUp=${(e) => {
        const i = Math.round(at(e) * (n - 1));
        setDrag(null);
        if (stops[i][0] !== value) onChange(stops[i][0]);
      }}
      onPointerCancel=${() => setDrag(null)}
    >
      <span class="track-fill" style=${{ width: pos(frac) }}></span>
      ${stops.map((_, i) => html`<span class="tick" style=${{ left: pos(i / (n - 1)) }}></span>`)}
      <span class=${'blob' + (drag != null ? ' dragging' : '') + (!known && drag == null ? ' hollow' : '')} style=${{ left: pos(frac) }}></span>
    </div>
  </div>`;
}

// Permission mode as a glyph plus one short word, for the composer tile.
const MODE_GLYPH = {
  default: ['Ask', 'M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z'],
  auto: ['Auto', 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z'],
  acceptEdits: ['Edits', 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4'],
  plan: ['Plan', 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01'],
  bypassPermissions: ['Skip', 'M13 3L5 14h6l-1 7 8-11h-6z'],
};
function ModeBadge({ mode }) {
  const [word, d] = MODE_GLYPH[mode] || [modeLabel(mode), MODE_GLYPH.default[1]];
  return html`<span class="mode-badge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d=${d} /></svg>${word}</span>`;
}

async function readImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const dataUrl = c.toDataURL('image/jpeg', 0.85);
    return { mediaType: 'image/jpeg', data: dataUrl.split(',')[1], preview: dataUrl };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- icons ----------
const I = {
  back: html`<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg>`,
  plus: html`<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>`,
  send: html`<svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6" /></svg>`,
  stop: html`<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" class="fill" /></svg>`,
  clip: html`<svg viewBox="0 0 24 24"><path d="M20 11.5l-7.8 7.8a4.8 4.8 0 01-6.8-6.8l8-8a3.2 3.2 0 014.5 4.5l-8 8a1.6 1.6 0 01-2.3-2.3l7.3-7.3" /></svg>`,
  camera: html`<svg viewBox="0 0 24 24"><path d="M4 8.5A1.5 1.5 0 015.5 7h2l1.5-2h6L16.5 7h2A1.5 1.5 0 0120 8.5v9a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 014 17.5z" /><circle cx="12" cy="12.5" r="3.2" /></svg>`,
  photo: html`<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="M21 16l-5-5-8 8" /></svg>`,
  folder: html`<svg viewBox="0 0 24 24"><path d="M3 7.5A1.5 1.5 0 014.5 6H9l2 2h8.5A1.5 1.5 0 0121 9.5v8a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 17.5z" /></svg>`,
  desktop: html`<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>`,
  term: html`<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3M12 15h5" /></svg>`,
  phone: html`<svg viewBox="0 0 24 24"><rect x="7" y="3" width="10" height="18" rx="2.5" /><path d="M11 18h2" /></svg>`,
  chev: html`<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6" /></svg>`,
  up: html`<svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6" /></svg>`,
  search: html`<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></svg>`,
  x: html`<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>`,
};

// ---------- shared bits ----------
function Status({ t, compact }) {
  if (t.status === 'approval') return compact ? html`<span class="dot warn" title="Needs you"></span>` : html`<span class="badge warn">Needs you</span>`;
  if (t.status === 'running') return html`<span class="dot run" title="Working"></span>`;
  if (t.status === 'busy-elsewhere') return html`<span class="dot run" title="Working on this computer"></span>`;
  if (t.status === 'open-elsewhere') return html`<span class="ico dim" title="Open in the desktop app">${t.heldBy === 'cli' ? I.term : I.desktop}</span>`;
  return null;
}

function HostChips({ value, onChange, includeAll }) {
  return html`<div class="chips">
    ${includeAll && html`<button class=${'chip' + (value === 'all' ? ' on' : '')} onClick=${() => onChange('all')}>All</button>`}
    ${hosts.map(
      (c) => html`<button class=${'chip' + (value === c.name ? ' on' : '')} onClick=${() => onChange(c.name)}>
        <span class=${'conn ' + c.status}></span>${c.name}
      </button>`,
    )}
  </div>`;
}

// ---------- thread list ----------
// ---------- Mac volume ----------
// The selected Mac's own output volume (not the iPhone's). Drag or tap the
// line to set it; tap the speaker to mute. It re-reads the Mac every few
// seconds so changes made on the Mac itself show up here.
function VolumeControl({ host }) {
  const [vol, setVol] = useState(null);
  const [drag, setDrag] = useState(null);
  const track = useRef();
  const lastSent = useRef(0);
  const pending = useRef(null);
  const dragging = useRef(false);

  useEffect(() => {
    let alive = true;
    const load = () =>
      host.status === 'online' &&
      host
        .rpc('volume.get')
        .then((v) => alive && !dragging.current && setVol(v))
        .catch(() => {});
    load();
    const poll = setInterval(() => document.visibilityState === 'visible' && load(), 4000);
    const offs = [host.on('open', load), host.on('volume', (v) => !dragging.current && setVol(v))];
    return () => {
      alive = false;
      clearInterval(poll);
      offs.forEach((f) => f());
    };
  }, [host]);

  const send = (patch) => host.rpc('volume.set', patch).then((v) => !dragging.current && setVol(v)).catch((e) => toast(e.message));
  // While dragging, update the Mac about ten times a second.
  const sendThrottled = (level) => {
    pending.current = level;
    const now = Date.now();
    if (now - lastSent.current < 100) return;
    lastSent.current = now;
    send({ volume: level, muted: false });
  };
  const PAD = 10;
  const at = (e) => {
    const r = track.current.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, (e.clientX - r.left - PAD) / (r.width - PAD * 2))) * 100);
  };

  if (host.status !== 'online') return null;
  const unsupported = vol && vol.volume == null;
  const level = drag ?? vol?.volume ?? 0;
  const muted = drag == null && vol?.muted;
  const shown = muted ? 0 : level;
  const pos = `calc(${PAD}px + ${shown / 100} * (100% - ${PAD * 2}px))`;
  const icon =
    muted || shown === 0
      ? 'M4 9.5h3l4-3.5v12l-4-3.5H4zM16 9.5l5 5M21 9.5l-5 5'
      : shown < 50
        ? 'M4 9.5h3l4-3.5v12l-4-3.5H4zM15 9.5a3.5 3.5 0 010 5'
        : 'M4 9.5h3l4-3.5v12l-4-3.5H4zM15 9.5a3.5 3.5 0 010 5M17.5 7a7 7 0 010 10';

  return html`<div class="volume">
    <button class="vol-ico" aria-label=${muted ? `Unmute ${host.name}` : `Mute ${host.name}`} disabled=${!vol || unsupported} onClick=${() => send({ muted: !vol.muted })}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${icon} /></svg>
    </button>
    ${unsupported
      ? html`<span class="vol-note">${host.name}'s current speaker has no volume control</span>`
      : html`<div
          class=${'vol-track' + (!vol ? ' loading' : '')}
          ref=${track}
          onPointerDown=${(e) => {
            if (!vol) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragging.current = true;
            const v = at(e);
            setDrag(v);
            sendThrottled(v);
          }}
          onPointerMove=${(e) => {
            if (drag == null) return;
            const v = at(e);
            setDrag(v);
            sendThrottled(v);
          }}
          onPointerUp=${(e) => {
            if (drag == null) return;
            const v = at(e);
            dragging.current = false;
            setDrag(null);
            setVol((cur) => ({ ...(cur || {}), volume: v, muted: false }));
            send({ volume: v, muted: false });
          }}
          onPointerCancel=${() => {
            dragging.current = false;
            setDrag(null);
          }}
        >
          <span class="vol-fill" style=${{ width: `calc(${shown / 100} * (100% - ${PAD * 2}px))` }}></span>
          <span class=${'vol-knob' + (drag != null ? ' dragging' : '')} style=${{ left: pos }}></span>
        </div>`}
    <span class="vol-pct">${unsupported ? '' : vol ? (muted ? 'Muted' : `${shown}%`) : '…'}</span>
  </div>`;
}

function ListView() {
  useStore();
  const [filter, setFilter] = useState(prefs.get('host', 'all'));
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const [terminal, setTerminal] = useState(prefs.get('terminal', false));

  const all = hosts.flatMap((c) => c.threads.map((t) => ({ ...t, host: c.name, offline: c.status !== 'online' })));
  const needle = q.trim().toLowerCase();
  const shown = all
    .filter((t) => filter === 'all' || t.host === filter)
    .filter((t) => (archived ? t.archived : !t.archived))
    .filter((t) => terminal || t.source !== 'cli' || t.status === 'running')
    .filter((t) => !needle || (t.title || '').toLowerCase().includes(needle) || (t.cwd || '').toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const sections = [];
  for (const t of shown) {
    const b = dayBucket(t.updatedAt || t.createdAt);
    if (!sections.length || sections[sections.length - 1].name !== b) sections.push({ name: b, items: [] });
    sections[sections.length - 1].items.push(t);
  }

  const approvals = hosts.flatMap((c) => [...c.approvals.values()].map((a) => ({ ...a, host: c.name, thread: c.threads.find((t) => t.id === a.sessionId) })));
  const setF = (v) => {
    setFilter(v);
    prefs.set('host', v);
  };

  return html`<div class="screen">
    <header class="bar">
      <div class="bar-title big">Threads</div>
      <button class="icon-btn accent" aria-label="New thread" onClick=${() => go(filter !== 'all' ? `#/new/${encodeURIComponent(filter)}` : '#/new')}>${I.plus}</button>
    </header>
    <main class="scroll list">
      <${HostChips} value=${filter} onChange=${setF} includeAll=${true} />
      ${filter !== 'all' && hostByName(filter) && html`<${VolumeControl} key=${filter} host=${hostByName(filter)} />`}
      <label class="search">${I.search}<input type="search" placeholder="Search threads" value=${q} onInput=${(e) => setQ(e.target.value)} /></label>

      ${approvals.length > 0 &&
      html`<section class="group">
        <div class="group-name warn-text">Waiting for you</div>
        ${approvals.map(
          (a) => html`<button class="row" onClick=${() => go(threadHash(a.host, a.sessionId))}>
            <div class="row-main">
              <div class="row-title">${a.thread?.title || 'Thread'}</div>
              <div class="row-sub">${a.host} · ${a.title || toolLabel(a.toolName)}</div>
            </div>
            <span class="badge warn">Review</span>
          </button>`,
        )}
      </section>`}

      ${sections.map(
        (s) => html`<section class="group">
          <div class="group-name">${s.name}</div>
          ${s.items.map(
            (t) => html`<button class=${'row' + (t.offline ? ' stale' : '')} onClick=${() => go(threadHash(t.host, t.id))}>
              <div class="row-main">
                <div class="row-title">${t.title || 'Untitled'}</div>
                <div class="row-sub">
                  ${hosts.length > 1 && html`<span class="host-tag">${t.host}</span>`}
                  <span>${base(t.cwd)}</span>
                  ${t.source === 'openrc' && html`<span class="ico tiny dim">${I.phone}</span>`}
                  ${t.source === 'cli' && html`<span class="ico tiny dim">${I.term}</span>`}
                </div>
              </div>
              <div class="row-side">
                <span class="time">${ago(t.updatedAt)}</span>
                <${Status} t=${t} />
              </div>
            </button>`,
          )}
        </section>`,
      )}
      ${!shown.length &&
      html`<div class="empty">
        ${hosts.every((c) => c.status !== 'online') ? 'Connecting to your computers…' : needle ? 'No threads match.' : 'No threads here yet.'}
      </div>`}

      <div class="footer-toggles">
        <button class=${'chip small' + (archived ? ' on' : '')} onClick=${() => setArchived(!archived)}>Archived</button>
        <button
          class=${'chip small' + (terminal ? ' on' : '')}
          onClick=${() => {
            setTerminal(!terminal);
            prefs.set('terminal', !terminal);
          }}
        >
          Terminal sessions
        </button>
      </div>
    </main>
  </div>`;
}

// ---------- images ----------
let lightbox = null;
let viewCtx = {}; // host + sessionId of the open thread, for tool-result images
const imgUrl = (host, sessionId, r) =>
  `${host.url}/img?s=${sessionId}&u=${r.u}&i=${r.i}${r.j !== undefined ? `&j=${r.j}` : ''}`;

function Thumbs({ host, sessionId, refs, cls = '' }) {
  if (!refs?.length) return null;
  return html`<div class=${'imgs ' + cls}>
    ${refs.map((r) => {
      const src = imgUrl(host, sessionId, r);
      return html`<button class="img-btn" onClick=${() => ((lightbox = src), bump())}><img src=${src} alt="Attached image" onLoad=${() => viewCtx.onImgLoad?.()} /></button>`;
    })}
  </div>`;
}

// ---------- transcript ----------
function buildRows(items) {
  const results = new Map();
  for (const it of items) if (it.k === 'result') results.set(it.toolId, it);
  const rows = [];
  let group = null;
  for (const it of items) {
    if (it.k === 'result') continue;
    if (it.k === 'tool') {
      if (!group) {
        group = { k: 'group', id: 'g' + it.id, tools: [] };
        rows.push(group);
      }
      group.tools.push({ ...it, result: results.get(it.toolId) });
      continue;
    }
    group = null;
    rows.push(it);
  }
  return rows;
}

function Diff({ oldStr = '', newStr = '' }) {
  const lines = [];
  if (oldStr) for (const l of oldStr.split('\n')) lines.push(['del', l]);
  if (newStr) for (const l of newStr.split('\n')) lines.push(['add', l]);
  return html`<pre class="diff">${lines.slice(0, 400).map(([k, l]) => html`<div class=${k}>${k === 'add' ? '+ ' : '- '}${l}</div>`)}</pre>`;
}

function ToolInput({ name, input = {} }) {
  if (name === 'Bash') return html`<pre class="code">${input.command}</pre>`;
  if (name === 'Edit') return html`<${Diff} oldStr=${input.old_string} newStr=${input.new_string} />`;
  if (name === 'MultiEdit')
    return html`<div>${(input.edits || []).map((e) => html`<${Diff} oldStr=${e.old_string} newStr=${e.new_string} />`)}</div>`;
  if (name === 'Write') return html`<${Diff} newStr=${input.content} />`;
  if (name === 'ExitPlanMode') return html`<div class="md plan" dangerouslySetInnerHTML=${{ __html: md(input.plan || '') }}></div>`;
  return html`<pre class="code">${JSON.stringify(input, null, 2)}</pre>`;
}

function ToolRow({ t, running }) {
  const ctx = viewCtx;
  const [open, setOpen] = useState(false);
  const pending = !t.result;
  return html`<div class=${'tool' + (t.result?.isError ? ' err' : '') + (t.fresh ? ' fade-in' : '')}>
    <button class="tool-head" onClick=${() => setOpen(!open)}>
      <span class=${'tool-state' + (pending && running ? ' spin' : '')}></span>
      <span class="tool-name">${toolLabel(t.name)}</span>
      <span class="tool-sum">${toolSummary(t.name, t.input)}</span>
    </button>
    ${open &&
    html`<div class="tool-body">
      <${ToolInput} name=${t.name} input=${t.input} />
      ${t.result && html`<pre class=${'code result' + (t.result.isError ? ' err' : '')}>${t.result.text || '(no output)'}</pre>`}
      ${t.result?.imgs?.length > 0 && html`<${Thumbs} host=${ctx.host} sessionId=${ctx.sessionId} refs=${t.result.imgs} />`}
    </div>`}
  </div>`;
}

function ToolGroup({ g, last, running }) {
  const [open, setOpen] = useState(false);
  const live = last && running;
  const names = [...new Set(g.tools.map((t) => toolLabel(t.name)))];
  const errors = g.tools.filter((t) => t.result?.isError).length;
  if (g.tools.length === 1) return html`<${ToolRow} t=${g.tools[0]} running=${live} />`;
  return html`<div class="tool-group">
    <button class="group-head" onClick=${() => setOpen(!open)}>
      <span class=${'caret' + (open ? ' open' : '')}>${I.chev}</span>
      <span>${g.tools.length} steps</span>
      <span class="tool-sum">${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}</span>
      ${errors > 0 && html`<span class="badge err">${errors} failed</span>`}
    </button>
    ${open
      ? g.tools.map((t) => html`<${ToolRow} t=${t} running=${live} />`)
      : live && html`<${ToolRow} t=${g.tools[g.tools.length - 1]} running=${live} />`}
  </div>`;
}

function Note({ it }) {
  const [open, setOpen] = useState(false);
  return html`<div class="note">
    <button class="group-head" onClick=${() => setOpen(!open)}>
      <span class=${'caret' + (open ? ' open' : '')}>${I.chev}</span>
      <span>Message from ${it.from}</span>
    </button>
    ${open && html`<pre class="code">${it.text}</pre>`}
  </div>`;
}

// ---------- approvals ----------
function QuestionCard({ host, a }) {
  const qs = a.input?.questions || [];
  const [picked, setPicked] = useState({});
  const [other, setOther] = useState({});
  const [busy, setBusy] = useState(false);
  const toggle = (q, label) => {
    const cur = new Set(picked[q.question] || []);
    if (q.multiSelect) cur.has(label) ? cur.delete(label) : cur.add(label);
    else {
      cur.clear();
      cur.add(label);
    }
    setPicked({ ...picked, [q.question]: [...cur] });
  };
  const submit = async () => {
    const answers = {};
    for (const q of qs) {
      const o = (other[q.question] || '').trim();
      answers[q.question] = o || (picked[q.question] || []).join(', ');
    }
    setBusy(true);
    try {
      await host.rpc('approval.answer', { id: a.id, decision: 'allow', answers });
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };
  const ready = qs.every((q) => (picked[q.question] || []).length || (other[q.question] || '').trim());
  return html`<div class="card approval">
    ${qs.map(
      (q) => html`<div class="question">
        ${q.header && html`<div class="eyebrow">${q.header}</div>`}
        <div class="q-text">${q.question}</div>
        <div class="options">
          ${(q.options || []).map(
            (o) => html`<button class=${'option' + ((picked[q.question] || []).includes(o.label) ? ' on' : '')} onClick=${() => toggle(q, o.label)}>
              <div class="opt-label">${o.label}</div>
              ${o.description && html`<div class="opt-desc">${o.description}</div>`}
            </button>`,
          )}
          <input class="field" placeholder="Something else…" value=${other[q.question] || ''} onInput=${(e) => setOther({ ...other, [q.question]: e.target.value })} />
        </div>
      </div>`,
    )}
    <div class="actions">
      <button class="btn" disabled=${busy} onClick=${() => host.rpc('approval.answer', { id: a.id, decision: 'deny', message: 'The user skipped these questions.' })}>Skip</button>
      <button class="btn primary" disabled=${busy || !ready} onClick=${submit}>Send answers</button>
    </div>
  </div>`;
}

function ApprovalCard({ host, a }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [noting, setNoting] = useState(false);
  if (a.toolName === 'AskUserQuestion') return html`<${QuestionCard} host=${host} a=${a} />`;
  const plan = a.toolName === 'ExitPlanMode';
  const answer = async (decision) => {
    setBusy(true);
    try {
      await host.rpc('approval.answer', { id: a.id, decision, message: note.trim() || undefined });
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };
  return html`<div class="card approval">
    <div class="eyebrow warn-text">${plan ? 'Plan ready for review' : 'Permission needed'}</div>
    <div class="a-title">${plan ? 'Claude wants to start on this plan' : a.title || `Claude wants to use ${toolLabel(a.toolName)}`}</div>
    ${a.description && html`<div class="a-desc">${a.description}</div>`}
    <div class="a-detail"><${ToolInput} name=${a.toolName} input=${a.input} /></div>
    ${a.decisionReason && html`<div class="a-desc dim">${a.decisionReason}</div>`}
    ${noting && html`<textarea class="field" rows="2" placeholder=${plan ? 'What should change in the plan?' : 'Tell Claude what to do instead'} value=${note} onInput=${(e) => setNote(e.target.value)}></textarea>`}
    <div class="actions">
      ${noting
        ? html`<button class="btn" disabled=${busy} onClick=${() => answer('deny')}>Send note</button>`
        : html`<button class="btn" disabled=${busy} onClick=${() => setNoting(true)}>${plan ? 'Revise' : 'Deny…'}</button>`}
      ${!plan && a.canAlways && html`<button class="btn" disabled=${busy} onClick=${() => answer('always')}>Always</button>`}
      <button class="btn primary" disabled=${busy} onClick=${() => answer('allow')}>${plan ? 'Approve plan' : 'Allow'}</button>
    </div>
  </div>`;
}

// ---------- composer ----------
function Composer({ host, sessionId, thread, run, locked, onSent }) {
  const [text, setText] = useState(drafts[sessionId] || '');
  const [images, setImages] = useState([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState(null);
  const [model, setModel] = useState(null);
  const [effort, setEffort] = useState(null);
  // Menu state: false (closed), 'open', or 'closing' while it fades out.
  const [sheet, setSheetState] = useState(false);
  const sheetTimer = useRef(0);
  const setSheet = (open) => {
    clearTimeout(sheetTimer.current);
    if (open) return setSheetState('open');
    setSheetState((cur) => (cur ? 'closing' : false));
    sheetTimer.current = setTimeout(() => setSheetState(false), 200);
  };
  const ta = useRef();
  const fileRef = useRef();
  const running = run?.state === 'running';
  const saved = thread?.settings || {};
  const curMode = mode || saved.permissionMode || run?.permissionMode || thread?.permissionMode || host.info?.defaultPermissionMode || 'default';
  const curModel = model ?? saved.model ?? run?.model ?? thread?.model ?? '';
  const curEffort = effort ?? saved.effort ?? run?.effort ?? thread?.effort ?? '';
  const modelOptions = MODELS.some(([v]) => v === curModel) ? MODELS : [...MODELS, [curModel, modelName(curModel)]];

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  }, [text]);

  const send = async () => {
    if (busy || locked || (!text.trim() && !images.length)) return;
    setBusy(true);
    try {
      const r = await host.rpc('send', { sessionId, text, images: images.map(({ mediaType, data }) => ({ mediaType, data })), permissionMode: mode || undefined, model: model || undefined, effort: effort || undefined });
      setText('');
      setImages([]);
      delete drafts[sessionId];
      onSent?.(r);
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const stop = () => host.rpc('interrupt', { sessionId }).catch((e) => toast(e.message));
  // Every choice is saved on the Mac for this thread, so it sticks.
  const saveChoice = (patch) => host.rpc('settings.set', { sessionId, ...patch }).catch((e) => toast(e.message));
  const changeMode = (m) => {
    setMode(m);
    saveChoice({ permissionMode: m });
  };
  const changeModel = (m) => {
    setModel(m);
    saveChoice({ model: m });
  };
  // Reasoning effort is fixed per Claude process; it applies from your next message.
  const changeEffort = (e) => {
    setEffort(e);
    saveChoice({ effort: e });
  };
  const pick = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const next = [];
    for (const f of files.slice(0, 4)) {
      try {
        next.push(await readImage(f));
      } catch {
        toast(`Could not read ${f.name}`);
      }
    }
    setImages((cur) => [...cur, ...next].slice(0, 4));
  };

  return html`<div class="composer">
    ${sheet && html`<div class=${'menu-catch' + (sheet === 'closing' ? ' out' : '')} onClick=${() => setSheet(false)}></div>`}
    ${sheet &&
    html`<div class=${'menu' + (sheet === 'closing' ? ' out' : '')} role="dialog" aria-label="Options">
      <button
        class="menu-row"
        onClick=${() => {
          setSheet(false);
          fileRef.current.click();
        }}
      >
        <span class="menu-ico">${I.clip}</span>Add attachment
      </button>
      <label class="menu-row">
        <span class="menu-ico"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" /></svg></span>
        <span class="menu-label">Permissions</span>
        <span class="menu-val">${modeLabel(curMode)}</span>
        <select aria-label="Permissions" value=${curMode} onChange=${(e) => changeMode(e.target.value)}>
          ${MODES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}
        </select>
      </label>
      <div class="menu-sliders">
        <${StopSlider} label="Model" stops=${MODEL_STOPS} value=${curModel} fallback="claude-opus-5-5" onChange=${changeModel} />
        <${StopSlider} label="Reasoning" stops=${EFFORT_STOPS} value=${curEffort} fallback="high" onChange=${changeEffort} />
      </div>
    </div>`}
    ${images.length > 0 &&
    html`<div class="thumbs">
      ${images.map(
        (im, i) => html`<div class="thumb">
          <img src=${im.preview} alt="" />
          <button aria-label="Remove image" onClick=${() => setImages(images.filter((_, j) => j !== i))}>${I.x}</button>
        </div>`,
      )}
    </div>`}
    <div class="composer-row">
      <button class=${'icon-btn plus-btn' + (sheet === 'open' ? ' open' : '')} aria-label="More options" aria-expanded=${sheet === 'open'} onClick=${() => setSheet(sheet !== 'open')}>${I.plus}</button>
      <input ref=${fileRef} type="file" accept="image/*" multiple hidden onChange=${pick} />
      <textarea
        ref=${ta}
        rows="1"
        placeholder=${running ? 'Add to the conversation…' : 'Message Claude'}
        value=${text}
        onInput=${(e) => {
          setText(e.target.value);
          drafts[sessionId] = e.target.value;
        }}
        onTouchEnd=${(e) => {
          if (!isIOS || document.activeElement === e.currentTarget) return;
          e.preventDefault();
          focusWithoutPan(e.currentTarget, (typed) =>
            setText((cur) => {
              const next = cur + typed;
              drafts[sessionId] = next;
              return next;
            }),
          );
        }}
      ></textarea>
      ${running && !text.trim() && !images.length
        ? html`<button class="send stop" aria-label="Stop" onClick=${stop}>${I.stop}</button>`
        : html`<button class="send" aria-label="Send" disabled=${busy || locked || (!text.trim() && !images.length)} onClick=${send}>${I.send}</button>`}
    </div>
  </div>`;
}

function heldText(t, hostName) {
  if (t.heldBy === 'cli') return `Open in a terminal on ${hostName}. Exit claude there to continue from here.`;
  if (t.status === 'busy-elsewhere') return `Claude is working on this in the desktop app on ${hostName}. You can watch here and reply once it finishes.`;
  return `Open in the desktop app on ${hostName}. Sending here continues this same thread, and the desktop app shows your messages the next time you use it.`;
}

// ---------- streaming text ----------
// Renders Claude's in-progress reply as Markdown and fades in each new chunk
// of words as it arrives. Chunks still mid-fade are re-wrapped on every
// update with a negative animation-delay, so re-rendering never restarts or
// skips their fade.
const TOKEN_FADE_MS = 380;

function wrapRecent(root, chunks, total, now) {
  const live = chunks.filter((c) => now - c.t < TOKEN_FADE_MS);
  if (!live.length) return;
  const ranges = live.map((c) => {
    const next = chunks[chunks.indexOf(c) + 1];
    return { from: c.from, to: next ? next.from : total, delay: c.t - now };
  });
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  let offset = 0;
  for (const node of nodes) {
    const text = node.nodeValue;
    const start = offset;
    const end = offset + text.length;
    offset = end;
    const hits = ranges.filter((r) => r.to > start && r.from < end);
    if (!hits.length) continue;
    const frag = document.createDocumentFragment();
    let pos = start;
    for (const r of hits) {
      const a = Math.max(r.from, start);
      const b = Math.min(r.to, end);
      if (a > pos) frag.append(text.slice(pos - start, a - start));
      const span = document.createElement('span');
      span.className = 'tok';
      span.style.animationDelay = `${r.delay}ms`;
      span.textContent = text.slice(a - start, b - start);
      frag.append(span);
      pos = b;
    }
    if (pos < end) frag.append(text.slice(pos - start));
    node.replaceWith(frag);
  }
}

function StreamText({ text }) {
  const el = useRef();
  const st = useRef({ chunks: [], len: 0 });
  useLayoutEffect(() => {
    const root = el.current;
    if (!root) return;
    root.innerHTML = md(text);
    const total = root.textContent.length;
    const now = Date.now();
    const s = st.current;
    if (total < s.len) s.chunks = []; // text was replaced, start over
    if (total > s.len) s.chunks.push({ from: s.len, t: now });
    s.len = total;
    // Forget fully faded chunks, keeping the newest boundary for ranges.
    while (s.chunks.length > 1 && now - s.chunks[1].t >= TOKEN_FADE_MS) s.chunks.shift();
    wrapRecent(root, s.chunks, total, now);
  }, [text]);
  return html`<div class="msg assistant md" ref=${el}></div>`;
}

// ---------- thread view ----------
function ThreadView({ route }) {
  useStore();
  const host = hostByName(route.host);
  const [items, setItems] = useState(null);
  const [total, setTotal] = useState(0);
  const [run, setRun] = useState(null);
  const [partial, setPartial] = useState('');
  const [error, setError] = useState(null);
  const [showDown, setShowDown] = useState(false);
  const scroller = useRef();
  const stick = useRef(true);
  const partialRef = useRef('');
  const partialAt = useRef(0);
  const showPartial = (t) => {
    partialRef.current = t;
    if (t) partialAt.current = Date.now();
    setPartial(t);
  };
  const thread = host?.threads.find((t) => t.id === route.id);

  useEffect(() => {
    if (!host) return;
    let alive = true;
    setItems(null);
    setError(null);
    stick.current = true;
    const sub = async () => {
      try {
        const r = await host.rpc('thread.subscribe', { sessionId: route.id });
        if (!alive) return;
        setItems(r.items);
        setTotal(r.total);
        setRun(r.run);
        showPartial(r.run?.partial || '');
      } catch (e) {
        if (alive) setError(e.message);
      }
    };
    if (host.status === 'online') sub();
    // Batches go through one queue so a delayed swap never reorders them.
    let queue = Promise.resolve();
    const offs = [
      host.on('open', sub),
      host.on('items', (d) => {
        if (d.sessionId !== route.id) return;
        queue = queue.then(async () => {
          // The finished text replaces the streamed text in place. Let the
          // last streamed words finish fading first, then swap in one render
          // without fading it again, so nothing blinks.
          const replacing = !!partialRef.current && d.items.some((it) => it.k === 'text');
          if (replacing) {
            const left = TOKEN_FADE_MS - (Date.now() - partialAt.current);
            if (left > 0) await new Promise((r) => setTimeout(r, left));
          }
          if (!alive) return;
          let swapped = false;
          const incoming = d.items.map((it) => {
            if (replacing && !swapped && it.k === 'text') {
              swapped = true;
              return it;
            }
            return { ...it, fresh: true };
          });
          if (replacing) showPartial('');
          setItems((p) => [...(p || []), ...incoming]);
          setTotal((t) => t + d.items.length);
        });
      }),
      host.on('partial', (d) => {
        if (d.sessionId !== route.id) return;
        if (d.text) return showPartial(d.text);
        // A clear can arrive while the finished text is still waiting to swap
        // in; run it after that swap so the thread never collapses in between.
        const at = Date.now();
        queue = queue.then(() => {
          if (alive && partialAt.current <= at) showPartial('');
        });
      }),
      host.on('run', (d) => d.sessionId === route.id && setRun(d.state === 'closed' ? null : d)),
      host.on('turn-done', (d) => d.sessionId === route.id && d.isError && d.error && setError(d.error)),
    ];
    return () => {
      alive = false;
      offs.forEach((f) => f());
      host.rpc('thread.unsubscribe', { sessionId: route.id }).catch(() => {});
    };
  }, [host, route.id]);

  const approvals = host ? [...host.approvals.values()].filter((a) => a.sessionId === route.id) : [];
  const running = run?.state === 'running' || thread?.status === 'busy-elsewhere';

  // Follow new content by gliding toward the bottom instead of snapping a whole
  // line at a time. The loop reads the live bottom every frame, so text that
  // keeps growing is followed smoothly; touching the thread stops it at once.
  const glide = useRef({ raf: 0, active: false });
  const loaded = useRef(false);
  const stopGlide = () => {
    cancelAnimationFrame(glide.current.raf);
    glide.current.active = false;
  };
  const followBottom = (smooth = true) => {
    const el = scroller.current;
    if (!el || !stick.current) return;
    if (!smooth) {
      stopGlide();
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (glide.current.active) return;
    glide.current.active = true;
    const step = () => {
      const s = scroller.current;
      if (!s || !stick.current || !glide.current.active) return stopGlide();
      const target = s.scrollHeight - s.clientHeight;
      const d = target - s.scrollTop;
      if (d <= 0.5) {
        s.scrollTop = target;
        return stopGlide();
      }
      s.scrollTop += Math.max(1, d * 0.16);
      glide.current.raf = requestAnimationFrame(step);
    };
    glide.current.raf = requestAnimationFrame(step);
  };
  useEffect(() => stopGlide, []);

  useLayoutEffect(() => {
    if (!items) {
      loaded.current = false;
      return;
    }
    // First paint of a thread jumps straight to the end; later updates glide.
    followBottom(loaded.current);
    loaded.current = true;
  }, [items, partial, approvals.length, running]);

  // When the keyboard opens or closes the thread area changes height. Keep the
  // bottom edge fixed so whatever you were reading stays on screen.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let prevH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight;
      if (h !== prevH) {
        if (stick.current) el.scrollTop = el.scrollHeight;
        else el.scrollTop += prevH - h;
        prevH = h;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scroller.current]);

  const onScroll = (e) => {
    if (glide.current.active) return; // our own glide, not the user
    const el = e.currentTarget;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = fromBottom < 120;
    const far = fromBottom > 240;
    setShowDown((cur) => (cur === far ? cur : far));
  };
  const jumpToLatest = () => {
    setShowDown(false);
    stick.current = true;
    followBottom(true);
  };
  // Your finger or trackpad always wins over the glide.
  const onUserScroll = () => stopGlide();

  const loadOlder = async () => {
    const r = await host.rpc('thread.older', { sessionId: route.id, before: items.length });
    const el = scroller.current;
    const prevH = el.scrollHeight;
    setItems([...r.items, ...items]);
    requestAnimationFrame(() => (el.scrollTop += el.scrollHeight - prevH));
  };

  if (!host) {
    const waiting = hosts.some((c) => c.status === 'connecting');
    return html`<div class="screen"><header class="bar"><button class="icon-btn" onClick=${back}>${I.back}</button></header><div class="empty">${waiting ? 'Connecting…' : `Can't find the computer ${route.host}.`}</div></div>`;
  }

  const rows = items ? buildRows(items) : [];
  viewCtx = {
    host,
    sessionId: route.id,
    // Images load after we scroll to the bottom; keep the bottom in view.
    onImgLoad: () => followBottom(true),
  };
  const held = !run && thread?.heldBy;

  return html`<div class="screen">
    <header class="bar">
      <button class="icon-btn" aria-label="Back" onClick=${back}>${I.back}</button>
      <div class="bar-center">
        <div class="bar-title">${thread?.title || 'Thread'}</div>
        <div class="bar-sub"><span class=${'conn ' + host.status}></span>${host.name} · ${base(thread?.cwd)}</div>
      </div>
      <div class="bar-right">${thread && html`<${Status} t=${thread} compact=${true} />`}</div>
    </header>
    <main class="scroll transcript" ref=${scroller} onScroll=${onScroll} onTouchStart=${onUserScroll} onWheel=${onUserScroll}>
      ${items === null && !error && html`<div class="empty">Loading…</div>`}
      ${items && total > items.length && html`<button class="chip small center" onClick=${loadOlder}>Show earlier messages</button>`}
      ${rows.map((r, i) => {
        if (r.k === 'user')
          return html`<div class=${'msg user' + (r.fresh ? ' fade-in' : '')}>
            <${Thumbs} host=${host} sessionId=${route.id} refs=${r.imgs} cls="user-imgs" />
            ${r.text && html`<div class="bubble">${r.text}</div>`}
            ${!r.imgs?.length && r.images > 0 && html`<div class="bubble dim small">${r.images} image${r.images > 1 ? 's' : ''}</div>`}
          </div>`;
        if (r.k === 'text') return html`<div class=${'msg assistant md' + (r.fresh ? ' fade-in' : '')} dangerouslySetInnerHTML=${{ __html: md(r.text) }}></div>`;
        if (r.k === 'group') return html`<${ToolGroup} g=${r} last=${i === rows.length - 1} running=${running} />`;
        if (r.k === 'note') return html`<${Note} it=${r} />`;
        return null;
      })}
      ${partial && html`<${StreamText} text=${partial} />`}
      ${running && !partial && !approvals.length && html`<div class="working fade-in"><span></span><span></span><span></span></div>`}
      ${error && html`<div class="card error-card">${error}</div>`}
      ${approvals.map((a) => html`<${ApprovalCard} key=${a.id} host=${host} a=${a} />`)}
    </main>
    ${held &&
    html`<div class="held">
      ${thread.heldBy === 'desktop' ? I.desktop : I.term}
      <span>${heldText(thread, host.name)}</span>
    </div>`}
    <div class="down-anchor">
      <button class=${'down-btn' + (showDown ? ' show' : '')} aria-label="Scroll to latest" tabindex=${showDown ? 0 : -1} onClick=${jumpToLatest}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
      </button>
    </div>
    <${Composer}
      key=${route.id}
      host=${host}
      sessionId=${route.id}
      thread=${thread}
      run=${run}
      locked=${!run && (thread?.status === 'busy-elsewhere' || thread?.heldBy === 'cli')}
      onSent=${(r) => {
        stick.current = true;
        setError(null);
        if (r.sessionId !== route.id) go(threadHash(host.name, r.sessionId), true);
        else setRun((cur) => ({ ...(cur || {}), state: 'running' }));
      }}
    />
  </div>`;
}

// ---------- new thread ----------
function FolderPicker({ host, cwd, setCwd }) {
  const [tab, setTab] = useState('recent');
  const [recent, setRecent] = useState([]);
  const [dir, setDir] = useState(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');

  const open = async (p) => {
    try {
      setDir(await host.rpc('fs.list', { path: p }));
    } catch (e) {
      toast(e.message);
    }
  };
  useEffect(() => {
    if (host?.status !== 'online') return;
    host
      .rpc('fs.recent')
      .then((r) => {
        setRecent(r);
        if (!cwd && r[0]) setCwd(r[0].path);
      })
      .catch(() => {});
    open(undefined);
  }, [host, host?.status]);

  const mkdir = async () => {
    try {
      const r = await host.rpc('fs.mkdir', { parent: dir.path, name });
      setName('');
      setNaming(false);
      setCwd(r.path);
      await open(r.path);
    } catch (e) {
      toast(e.message);
    }
  };

  return html`<div class="card picker">
    <div class="picked">${I.folder}<span>${cwd ? tilde(cwd) : 'Choose a folder'}</span></div>
    <div class="seg">
      <button class=${tab === 'recent' ? 'on' : ''} onClick=${() => setTab('recent')}>Recent</button>
      <button class=${tab === 'browse' ? 'on' : ''} onClick=${() => setTab('browse')}>Browse</button>
    </div>
    ${tab === 'recent' &&
    html`<div class="dirs">
      ${recent.map(
        (r) => html`<button class=${'dir' + (r.path === cwd ? ' on' : '')} onClick=${() => setCwd(r.path)}>
          ${I.folder}<span class="dir-name">${r.name}</span><span class="dir-parent">${tilde(r.path).replace(/\/[^/]+$/, '')}</span>
        </button>`,
      )}
      ${!recent.length && html`<div class="empty small">No recent folders.</div>`}
    </div>`}
    ${tab === 'browse' &&
    dir &&
    html`<div class="dirs">
      <div class="crumbs">
        ${dir.parent && html`<button class="icon-btn small" aria-label="Up" onClick=${() => open(dir.parent)}>${I.up}</button>`}
        <span class="crumb-path">${tilde(dir.path)}</span>
        <button class=${'chip small' + (cwd === dir.path ? ' on' : '')} onClick=${() => setCwd(dir.path)}>Use this</button>
      </div>
      ${dir.dirs.map(
        (d) => html`<button
          class=${'dir' + (d.path === cwd ? ' on' : '')}
          onClick=${() => {
            setCwd(d.path);
            open(d.path);
          }}
        >
          ${I.folder}<span class="dir-name">${d.name}</span>${d.git && html`<span class="tag">git</span>`}<span class="ico tiny dim">${I.chev}</span>
        </button>`,
      )}
      ${naming
        ? html`<div class="mk">
            <input class="field" placeholder="New folder name" value=${name} onInput=${(e) => setName(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && mkdir()} autofocus />
            <button class="btn primary" disabled=${!name.trim()} onClick=${mkdir}>Create</button>
          </div>`
        : html`<button class="dir add" onClick=${() => setNaming(true)}>${I.plus}<span>New folder in ${base(dir.path)}</span></button>`}
    </div>`}
  </div>`;
}

function NewView({ route }) {
  useStore();
  const firstOnline = hosts.find((c) => c.status === 'online');
  const [hostName, setHostName] = useState(route.host || prefs.get('newHost', null) || firstOnline?.name);
  const host = hostByName(hostName) || firstOnline;
  const [cwd, setCwd] = useState(null);
  const [text, setText] = useState('');
  const [mode, setMode] = useState(prefs.get('newMode', null));
  const [model, setModel] = useState(prefs.get('newModel', ''));
  const [effort, setEffort] = useState(prefs.get('newEffort', ''));
  const [busy, setBusy] = useState(false);
  const curMode = mode || host?.info?.defaultPermissionMode || 'default';

  const pickHost = (n) => {
    setHostName(n);
    setCwd(null);
    prefs.set('newHost', n);
  };
  const start = async () => {
    setBusy(true);
    try {
      const r = await host.rpc('send', { cwd, text, permissionMode: curMode, model: model || undefined, effort: effort || undefined });
      prefs.set('newMode', curMode);
      prefs.set('newModel', model);
      prefs.set('newEffort', effort);
      go(threadHash(host.name, r.sessionId), true);
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };

  return html`<div class="screen">
    <header class="bar">
      <button class="icon-btn" aria-label="Back" onClick=${back}>${I.back}</button>
      <div class="bar-center"><div class="bar-title">New thread</div></div>
      <div class="bar-right"></div>
    </header>
    <main class="scroll form">
      <div class="label">Computer</div>
      <${HostChips} value=${host?.name} onChange=${pickHost} />
      ${host && host.status !== 'online' && html`<div class="dim small">${host.name} is offline.</div>`}
      <div class="label">Folder</div>
      ${host && html`<${FolderPicker} key=${host.name} host=${host} cwd=${cwd} setCwd=${setCwd} />`}
      <div class="label">Settings</div>
      <div class="selects">
        <label class="select"><span>Permissions</span><select value=${curMode} onChange=${(e) => setMode(e.target.value)}>${MODES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
        <label class="select"><span>Model</span><select value=${model} onChange=${(e) => setModel(e.target.value)}>${MODELS.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
        <label class="select"><span>Effort</span><select value=${effort} onChange=${(e) => setEffort(e.target.value)}>${EFFORTS.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></label>
      </div>
      <div class="label">First message</div>
      <textarea class="field prompt" rows="5" placeholder="What should Claude do?" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
      <button class="btn primary wide" disabled=${busy || !cwd || !text.trim() || host?.status !== 'online'} onClick=${start}>
        ${busy ? 'Starting…' : `Start on ${host?.name || '…'}`}
      </button>
    </main>
  </div>`;
}

// ---------- photo viewer ----------
// Page zoom is off (it made iOS jump around on form controls), so the viewer
// does its own: pinch around your fingers, drag when zoomed, double-tap to
// toggle, single tap to close.
function Lightbox({ src, onClose }) {
  const img = useRef();
  const st = useRef({ s: 1, x: 0, y: 0 });
  const g = useRef(null);
  const lastTap = useRef(0);
  const closeTimer = useRef(null);
  const touched = useRef(false);
  const apply = (animate = false) => {
    const { s, x, y } = st.current;
    img.current.style.transition = animate ? 'transform 0.2s ease' : 'none';
    img.current.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
  };
  const center = () => ({ x: innerWidth / 2, y: innerHeight / 2 });
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const mid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
  // Scale to s1 keeping the image point under `from` under `to`.
  const zoomAt = (s1, from, to, base) => {
    const c = center();
    const qx = (from.x - c.x - base.x) / base.s;
    const qy = (from.y - c.y - base.y) / base.s;
    st.current = { s: s1, x: to.x - c.x - qx * s1, y: to.y - c.y - qy * s1 };
  };
  const startPan = (t, moved) => (g.current = { mode: 'pan', sx: t.clientX, sy: t.clientY, x: st.current.x, y: st.current.y, moved });

  const onTouchStart = (e) => {
    touched.current = true;
    const t = e.touches;
    if (t.length === 2) g.current = { mode: 'pinch', d: dist(t), m: mid(t), base: { ...st.current } };
    else if (t.length === 1) startPan(t[0], false);
  };
  const onTouchMove = (e) => {
    e.preventDefault();
    const t = e.touches;
    const G = g.current;
    if (!G) return;
    if (G.mode === 'pinch' && t.length === 2) {
      const s1 = Math.min(6, Math.max(1, (G.base.s * dist(t)) / G.d));
      zoomAt(s1, G.m, mid(t), G.base);
      apply();
    } else if (G.mode === 'pan' && t.length === 1) {
      const dx = t[0].clientX - G.sx;
      const dy = t[0].clientY - G.sy;
      if (Math.abs(dx) + Math.abs(dy) > 8) G.moved = true;
      if (st.current.s > 1) {
        st.current = { ...st.current, x: G.x + dx, y: G.y + dy };
        apply();
      }
    }
  };
  const onTouchEnd = (e) => {
    const G = g.current;
    if (e.touches.length === 1) return startPan(e.touches[0], true); // pinch -> drag
    if (e.touches.length) return;
    g.current = null;
    if (st.current.s <= 1.02) {
      st.current = { s: 1, x: 0, y: 0 };
      apply(true);
    }
    if (G?.mode !== 'pan' || G.moved) return;
    const now = Date.now();
    const tap = e.changedTouches[0];
    if (now - lastTap.current < 300) {
      clearTimeout(closeTimer.current);
      lastTap.current = 0;
      if (st.current.s > 1) st.current = { s: 1, x: 0, y: 0 };
      else zoomAt(2.5, { x: tap.clientX, y: tap.clientY }, { x: tap.clientX, y: tap.clientY }, st.current);
      apply(true);
    } else {
      lastTap.current = now;
      closeTimer.current = setTimeout(() => st.current.s === 1 && onClose(), 300);
    }
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  return html`<div
    class="lightbox"
    role="dialog"
    aria-label="Photo"
    onTouchStart=${onTouchStart}
    onTouchMove=${onTouchMove}
    onTouchEnd=${onTouchEnd}
    onClick=${() => !touched.current && onClose()}
  >
    <img ref=${img} src=${src} alt="" draggable="false" />
  </div>`;
}

// ---------- app ----------
function App() {
  useStore();
  const route = useRoute();
  let view;
  if (route.view === 'thread') view = html`<${ThreadView} key=${route.host + route.id} route=${route} />`;
  else if (route.view === 'new') view = html`<${NewView} route=${route} />`;
  else view = html`<${ListView} />`;
  return html`${view}${lightbox && html`<${Lightbox} key=${lightbox} src=${lightbox} onClose=${() => ((lightbox = null), bump())} />`}${toastMsg && html`<div class="toast" onClick=${() => (toastMsg = null) || bump()}>${toastMsg}</div>`}`;
}

render(html`<${App} />`, document.getElementById('app'));
