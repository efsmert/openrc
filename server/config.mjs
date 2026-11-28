// Host configuration: config.json overrides, with Tailscale-derived defaults.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const HOME = os.homedir();
export const DATA_DIR = path.join(HOME, '.openrc');
fs.mkdirSync(DATA_DIR, { recursive: true });

const TAILSCALE_CANDIDATES = [
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];
const CLAUDE_CANDIDATES = [
  path.join(HOME, '.local/bin/claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
];

function claudeVersion(bin) {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? m.slice(1).map(Number) : null;
  } catch {
    return null;
  }
}

const newer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// Several installs can coexist (Homebrew, the native installer, npm), and an
// old one can shadow the one you just updated. Use the newest, rechecking
// every minute so `claude update` takes effect without restarting openRC.
let claudeCache = { at: 0, path: null, version: null };
export function newestClaude(pinned) {
  if (pinned) return pinned;
  if (Date.now() - claudeCache.at < 60_000 && claudeCache.path) return claudeCache.path;
  let best = null;
  const seen = new Set();
  for (const c of CLAUDE_CANDIDATES) {
    if (!fs.existsSync(c)) continue;
    const real = fs.realpathSync(c);
    if (seen.has(real)) continue;
    seen.add(real);
    const v = claudeVersion(c);
    if (v && (!best || newer(v, best.v) > 0)) best = { path: c, v };
  }
  claudeCache = { at: Date.now(), path: best?.path || null, version: best?.v.join('.') || null };
  return claudeCache.path;
}
export const claudeInfo = () => claudeCache;

export function tailscaleBin() {
  return TAILSCALE_CANDIDATES.find((p) => fs.existsSync(p)) || null;
}

function tailscaleSelf() {
  const bin = tailscaleBin();
  if (!bin) return null;
  try {
    const st = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8', timeout: 5000 }));
    const self = st.Self || {};
    const user = st.User?.[self.UserID] || {};
    return {
      dnsName: (self.DNSName || '').replace(/\.$/, ''),
      login: user.LoginName || null,
      peers: Object.values(st.Peer || {}).map((p) => ({
        host: p.HostName,
        dnsName: (p.DNSName || '').replace(/\.$/, ''),
        os: p.OS,
      })),
    };
  } catch {
    return null;
  }
}

// launchd gives a bare PATH; Claude's Bash tool should see the user's real one.
function loginShellPath() {
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf "__P__%s__P__" "$PATH"'], {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = out.match(/__P__(.*)__P__/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function loadConfig() {
  const file = process.env.OPENRC_CONFIG || path.join(ROOT, 'config.json');
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const ts = tailscaleSelf();
  const p = loginShellPath();
  if (p) process.env.PATH = p;

  const selfUrl = raw.selfUrl || (ts?.dnsName ? `https://${ts.dnsName}` : null);
  return {
    hostName: raw.hostName || os.hostname().replace(/\.local$/, ''),
    port: Number(process.env.OPENRC_PORT || raw.port || 4777),
    allowedLogins: raw.allowedLogins || (ts?.login ? [ts.login] : []),
    // Every host the UI should connect to, including this one.
    hosts: raw.hosts || (selfUrl ? [{ name: raw.hostName || os.hostname(), url: selfUrl }] : []),
    selfUrl,
    claudePath: raw.claudePath || null, // null = newest installed, see newestClaude()
    defaultPermissionMode: raw.defaultPermissionMode || 'default',
    // Hand the thread back quickly so the desktop app can pick it up again.
    releaseAfterSeconds: raw.releaseAfterSeconds ?? 90,
    devNoAuth: process.env.OPENRC_DEV_NOAUTH === '1',
  };
}
