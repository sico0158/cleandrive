// server.mjs — local HTTP server + Edge app window for the drive clean tool.
//
//   node server.mjs              start, open the app window, exit when the window closes
//   node server.mjs --no-window  server only; prints one JSON line {url, port, pid, token} on stdout
//   node server.mjs --selftest <folder>  is this copy whole and able to start? No window, state in <folder>;
//                                ends with "SELFTEST OK <version>" and exit code 0 (used before and after an update)
//
// Environment
//   DRIVE_CLEAN_BACKEND    module to use instead of ./lib/backend.mjs (tests: test/fake-backend.mjs)
//   DRIVE_CLEAN_HOME       per-PC state folder (lib/paths.mjs homeDir)
//   DRIVE_CLEAN_NO_WINDOW  "1" = same as --no-window
//   DRIVE_CLEAN_IDLE_MS    quit this long after the last page went away (window: 10000, no-window: 0 = never)
//   DRIVE_CLEAN_READONLY   "1" = /api/remove, /api/uninstall, /api/open and the update actions answer 403 (captures on a real PC)
//   DRIVE_CLEAN_UPDATE_*   see lib/update.mjs
//
// Only 127.0.0.1, a free port. Every /api call needs the token made at start (header x-dc-token,
// or ?t= for the event stream) and a matching Host/Origin, so another web page cannot drive it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homeDir } from './lib/paths.mjs';
import { whyOf } from './lib/why.mjs';
import { parsePeriod, periodMonths, PERIOD_DEFAULT } from './lib/period.mjs';
import { runPowerShell } from './lib/recycle.mjs';
import { createUpdater, thisPackage } from './lib/update.mjs';
import { nodeOf, recover } from './swap.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(HERE, 'ui');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const CSP = "default-src 'self'; style-src 'self' https://cdn.jsdelivr.net; font-src https://cdn.jsdelivr.net; "
  + "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// Browsers refuse these ports (ERR_UNSAFE_PORT, the fetch standard's "bad ports" from 1024 up). Windows hands them out like
// any other on PCs where the range for free ports starts at 1024, and the window would then stay empty.
const UNSAFE_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export const CATEGORIES = ['cache', 'installer', 'log', 'temp', 'leftover', 'recycle', 'unused', 'duplicate'];

// ---------------------------------------------------------------- pure helpers (tested directly)

/** What the page needs to draw one row. Paths to delete, snapshots and commands stay on the server. */
export function viewItem(it) {
  const actionType = it.action?.type || 'delete';
  return {
    id: it.id,
    category: it.category,
    name: it.name,
    drive: it.drive,
    keyPath: it.keyPath,
    size: it.size || 0,
    count: it.count || 0,
    lastUsed: it.lastUsed || null,
    verdict: it.verdict === 'ok' ? 'ok' : 'check',
    admin: !!it.admin,
    running: !!it.running,
    guard: !!it.guard,
    tangled: !!it.tangled,
    actionType,
    selectable: actionType !== 'uninstall-only',
    uninstall: it.uninstall ? it.uninstall.type : null,
    tags: Array.isArray(it.tags) ? it.tags.map(String) : [],
    note: it.note ? String(it.note) : '',
    why: whyOf(it),
  };
}

export function sortItems(list) {
  return list.sort((a, b) => (b.size - a.size) || String(a.name).localeCompare(String(b.name), 'ko'));
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/**
 * Gate for every request. Returns null when allowed, or { status, error }.
 * - Host must be 127.0.0.1:<port> (a rebinding page arrives with its own host name)
 * - Origin, when the browser sends one, must be this server
 * - "/" needs ?t=<token>; /api/* needs header x-dc-token (the event stream may use ?t=)
 */
export function checkRequest({ method, headers, url }, { token, port }) {
  const self = `127.0.0.1:${port}`;
  if ((headers.host || '') !== self) return { status: 403, error: 'host' };
  const origin = headers.origin;
  if (origin !== undefined && origin !== `http://${self}`) return { status: 403, error: 'origin' };
  if (headers['sec-fetch-site'] === 'cross-site') return { status: 403, error: 'cross-site' };
  let u;
  try { u = new URL(url, `http://${self}`); } catch { return { status: 400, error: 'url' }; }
  const p = u.pathname;
  if (p === '/api/ping') return method === 'GET' ? null : { status: 405, error: 'method' };
  if (p.startsWith('/api/')) {
    const fromHeader = headers['x-dc-token'];
    const fromQuery = (p === '/api/events' && method === 'GET') ? u.searchParams.get('t') : null;
    if (!sameSecret(fromHeader ?? fromQuery, token)) return { status: 403, error: 'token' };
    return null;
  }
  if (method !== 'GET') return { status: 405, error: 'method' };
  if (p === '/') return sameSecret(u.searchParams.get('t'), token) ? null : { status: 403, error: 'token' };
  if (STATIC[p]) return null;
  return { status: 404, error: 'not found' };
}

/** Explorer command that shows the item's place. Falls back to the nearest folder that still exists. */
export function openCommand(item, exists = fs.existsSync) {
  const p = String(item?.keyPath || '');
  if (!/^[A-Za-z]:\//.test(p) || p.includes('"')) return null;
  let target = p;
  while (!exists(target)) {
    const cut = target.lastIndexOf('/');
    if (cut < 2) return null;
    const up = cut === 2 ? target.slice(0, 3) : target.slice(0, cut);
    if (up === target) return null;
    target = up;
  }
  const win = target.replace(/\//g, '\\');
  return { file: 'explorer.exe', args: [target === p ? `/select,"${win}"` : `"${win}"`], verbatim: true, hide: false };
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * A registry uninstall line split into the program and its arguments, the way Windows reads it:
 * a quoted program; or an unquoted path with spaces ("C:\Battlestate Games\…\Uninstall.exe"), where the
 * first cut at a space that names an existing file is the program; or a bare name found on PATH ("MsiExec.exe /X{…}").
 * missing: an absolute program that is not there.
 */
export function splitCommandLine(line, fileThere = isFile) {
  const s = String(line || '').trim();
  if (!s) return null;
  if (s[0] === '"') {
    const end = s.indexOf('"', 1);
    if (end < 2) return null;
    const file = s.slice(1, end);
    return { file, args: s.slice(end + 1).trim(), missing: /^[A-Za-z]:[\\/]/.test(file) && !fileThere(file) };
  }
  if (!/^[A-Za-z]:[\\/]/.test(s)) {
    const cut = s.search(/\s/);
    return cut < 0 ? { file: s, args: '', missing: false } : { file: s.slice(0, cut), args: s.slice(cut).trim(), missing: false };
  }
  const cuts = [...s.matchAll(/\s/g)].map(m => m.index).concat(s.length);
  for (const at of cuts) {
    const file = s.slice(0, at);
    if (fileThere(file)) return { file, args: s.slice(at).trim(), missing: false };
  }
  const exe = s.match(/^.+?\.exe(?=\s|$)/i);
  return exe ? { file: exe[0], args: s.slice(exe[0].length).trim(), missing: true } : { file: s, args: '', missing: true };
}

/**
 * How to start the program's own uninstaller (registry) or Steam's uninstall dialog.
 * registry → { shell, file, args, cwd, missing }: started through ShellExecute (Start-Process), so an uninstaller that
 * asks for administrator rights gets the UAC prompt and its window shows. (cmd /c read an unquoted path with spaces
 * as "C:\Battlestate" and failed without a word, and its hidden console hid the windows it started too.)
 */
export function uninstallCommand(item, fileThere = isFile) {
  const u = item?.uninstall;
  if (!u) return null;
  if (u.type === 'steam') {
    if (!/^\d+$/.test(String(u.appid))) return null;
    return { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', `steam://uninstall/${u.appid}`], verbatim: false, hide: false };
  }
  if (u.type === 'registry' && typeof u.command === 'string' && u.command.trim()) {
    const c = splitCommandLine(u.command, fileThere);
    if (!c) return null;
    const cwd = /^[A-Za-z]:[\\/]/.test(c.file) ? path.win32.dirname(c.file) : '';
    return { shell: true, file: c.file, args: c.args, cwd, missing: c.missing };
  }
  return null;
}

// ShellExecute (UseShellExecute) waits through the UAC prompt; the answer is ok or a Win32 error code
// (1223: the prompt was refused, 2: no such file).
const START_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$si = New-Object System.Diagnostics.ProcessStartInfo
$si.FileName = $env:DC_FILE
$si.Arguments = $env:DC_ARGS
$si.UseShellExecute = $true
$si.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Normal
if ($env:DC_CWD -and (Test-Path -LiteralPath $env:DC_CWD -PathType Container)) { $si.WorkingDirectory = $env:DC_CWD }
try { $null = [System.Diagnostics.Process]::Start($si); 'ok' }
catch {
  $e = $_.Exception; $code = 0; $msg = $e.Message
  while ($e) { if ($e -is [System.ComponentModel.Win32Exception]) { $code = $e.NativeErrorCode; $msg = $e.Message; break }; $e = $e.InnerException }
  "fail\`t$code\`t$msg"
}`;

/** Why an uninstaller did not start, in the window's words. */
export function startFailText(code, message = '') {
  if (code === 1223) return '관리자 확인 창에서 거절해 제거 프로그램을 안 켬';
  if (code === 2 || code === 3) return '제거 프로그램 파일이 없음';
  if (code === 5) return '제거 프로그램을 켤 권한이 없음';
  return `제거 프로그램을 못 켬${message ? `: ${message}` : ''}`;
}

/** Start a { shell } command with a normal window. Resolves when it started, rejects with the reason in Korean. */
export async function startShell(cmd, { runPs = runPowerShell, timeoutMs = 5 * 60 * 1000 } = {}) {
  let out;
  try {
    out = await runPs(START_PS, { env: { DC_FILE: cmd.file, DC_ARGS: cmd.args || '', DC_CWD: cmd.cwd || '' }, timeoutMs });
  } catch (e) {
    throw new Error(`제거 프로그램을 못 켬: ${String(e?.message || e).slice(0, 200)}`);
  }
  const line = String(out).trim().split(/\r?\n/).pop() || '';
  if (line === 'ok') return;
  const [, code, ...msg] = line.split('\t');
  throw new Error(startFailText(Number(code), msg.join(' ').trim()));
}

/** Edge first, then Chrome. Returns the exe path or null. */
export function findBrowser(env = process.env, exists = fs.existsSync) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    for (const root of roots) {
      const exe = path.join(root, rel);
      if (exists(exe)) return exe;
    }
  }
  return null;
}

export function browserArgs(url, profileDir) {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir.replace(/\//g, '\\')}`,
    '--window-size=1180,780',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
  ];
}

// ---------------------------------------------------------------- settings / lock

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function ping(port, ms = 1500) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(ms) });
    const j = await r.json();
    return j && j.app === 'drive-clean' ? j : null;
  } catch { return null; }
}

/** The instance already running for this home folder, or null (a stale lock file is ignored). */
export async function findRunning(home) {
  const lock = readJson(path.join(home, 'server.lock'), null);
  if (!lock || !pidAlive(lock.pid)) return null;
  const pong = await ping(lock.port);
  return pong && pong.pid === lock.pid ? { pid: lock.pid, port: lock.port } : null;
}

// ---------------------------------------------------------------- server

/**
 * Start the HTTP server. backend = the module described in the build contract (or null + backendError).
 * Returns { url, port, token, close(), onQuit(fn), clients() }.
 */
export async function startServer({ backend, backendError = null, home, idleMs = 0, readonly = false, log = () => {}, update = {} }) {
  const token = crypto.randomBytes(24).toString('hex');
  const settingsFile = path.join(home, 'settings.json');
  const clients = new Set();
  const quitHandlers = [];
  let everConnected = false;
  let idleTimer = null;
  let removeDone = null;        // pending while a delete runs; the process must not end before it settles
  let uninstallers = 0;         // uninstallers being started right now (the UAC prompt may be up)
  let port = 0;
  let closed = false;

  const S = { scan: null, state: 'idle', period: PERIOD_DEFAULT, drives: [], progress: {}, walk: null, error: null, seq: 0, removing: false, lastRunning: 0, stopped: false };

  const settings = () => {
    const s = readJson(settingsFile, {});
    // "period" is a token (12m, 45d); "months" is the older whole-month form
    const saved = parsePeriod(s?.period) || parsePeriod(s?.months);
    return { drives: (s && typeof s.drives === 'object' && s.drives) || {}, recycleCheck: s?.recycleCheck !== false,
      period: saved || PERIOD_DEFAULT, periodSaved: !!saved, ...(s?.update && typeof s.update === 'object' ? { update: s.update } : {}) };
  };
  const saveSettings = (patch) => {
    const { periodSaved, ...cur } = settings();
    if (!periodSaved) delete cur.period;   // the default is not written: only a chosen period is kept
    if (patch.drives && typeof patch.drives === 'object') {
      for (const [k, v] of Object.entries(patch.drives)) if (/^[A-Z]$/.test(k)) cur.drives[k] = !!v;
    }
    if (typeof patch.recycleCheck === 'boolean') cur.recycleCheck = patch.recycleCheck;
    if (parsePeriod(patch.period)) cur.period = parsePeriod(patch.period);
    if (patch.update) cur.update = patch.update;
    writeJson(settingsFile, cur);
    return cur;
  };

  S.period = settings().period;

  const rawItems = () => (S.scan ? S.scan.items() : []);
  const viewItems = () => sortItems(rawItems().map(viewItem));
  // { C: bytes free now }. A backend that cannot tell gives nothing, and the result screen then leaves the drive out.
  const freeNow = async (letters) => {
    try { return (await backend.freeSpace?.(letters)) || {}; } catch { return {}; }
  };
  const snapshot = () => ({ state: S.state, seq: S.seq, period: S.period, months: periodMonths(S.period), drives: S.drives, progress: S.progress, walk: S.walk, error: S.error, removing: S.removing, stopped: S.stopped, items: viewItems() });

  function send(event, data) {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(chunk);
  }
  let itemsTimer = null;
  function queueItems() {
    if (itemsTimer) return;
    itemsTimer = setTimeout(() => { itemsTimer = null; send('items', { items: viewItems() }); }, 120);
  }

  // Why the program cannot be replaced right now, in the window's words ('' = it can).
  const busyReason = () => (updater.applying() ? '업데이트 적용 중' : S.state === 'scanning' ? '검사 중' : S.removing || removeDone ? '삭제 진행 중' : uninstallers > 0 ? '제거 프로그램 실행 중' : '');
  const updater = createUpdater({
    home, log,
    busy: busyReason,
    removing: () => S.removing || !!removeDone,
    settings: () => { const x = settings().update || {}; return { auto: x.auto !== false, proxy: typeof x.proxy === 'string' ? x.proxy : '' }; },
    saveSettings: (x) => saveSettings({ update: { auto: x.auto, proxy: x.proxy } }),
    changed: (snap) => send('update', snap),
    quit: () => quit('update'),
    ...update,
  });
  const UPDATING = { status: 409, error: 'updating', message: '업데이트 적용 중' };

  function startScan(drives, period) {
    const months = periodMonths(period);
    const seq = ++S.seq;
    try { S.scan?.cancel(); } catch { /* old scan already finished */ }
    S.state = 'scanning'; S.period = period; S.drives = drives; S.walk = null; S.error = null; S.stopped = false;
    S.progress = Object.fromEntries(CATEGORIES.map(c => [c, { state: 'wait', count: 0, size: 0 }]));
    const scan = backend.createScan({
      drives, months,
      onProgress: (p) => {
        if (seq !== S.seq || S.stopped || !p) return;
        if (p.category === 'walk') S.walk = p.state === 'done' ? null : (p.detail || '');
        else if (S.progress[p.category]) S.progress[p.category] = { state: p.state === 'done' ? 'done' : 'running', count: p.count || 0, size: p.size || 0, detail: p.detail || '' };
        send('progress', { progress: S.progress, walk: S.walk });
      },
      onItems: () => { if (seq === S.seq && !S.stopped) queueItems(); },
    });
    S.scan = scan;
    send('state', snapshot());
    updater.tell();
    Promise.resolve(scan.done).then(() => {
      if (seq !== S.seq || S.stopped) return;       // a stopped scan already told the page it is over
      S.state = 'done'; S.walk = null;
      for (const c of CATEGORIES) S.progress[c] = { ...S.progress[c], state: 'done' };
      send('done', snapshot());
      updater.tell();
    }, (err) => {
      if (seq !== S.seq || S.stopped) return;
      S.state = 'error'; S.walk = null; S.error = String(err?.message || err);
      log('scan failed: ' + (err?.stack || err));
      send('done', snapshot());
      updater.tell();
    });
  }

  // Rows that can be removed now: every row once the scan is over (finished or stopped),
  // and while it runs the rows of the categories whose finder is through (no more rows come for those).
  const ready = (it) => S.state === 'done' || (S.state === 'scanning' && S.progress[it.category]?.state === 'done');

  const pick = (ids) => {
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    return rawItems().filter(it => want.has(it.id));
  };

  function run(cmd) {
    // /api/open and /api/uninstall put a window on the user's screen on purpose. Tests never call them.
    const child = spawn(cmd.file, cmd.args, { detached: true, stdio: 'ignore', windowsHide: !!cmd.hide, windowsVerbatimArguments: !!cmd.verbatim });
    child.on('error', (e) => log(`run ${cmd.file}: ${e.message}`));
    child.unref();
  }

  const routes = {
    'GET /api/ping': async () => ({ app: 'drive-clean', pid: process.pid }),

    'GET /api/drives': async () => {
      const set = settings();
      const drives = (await backend.listDrives()).map(d => ({
        letter: d.letter, label: d.label || '', kind: d.kind || '', removable: !!d.removable, size: d.size || 0, free: d.free || 0, system: d.system || null,
        checked: typeof set.drives[d.letter] === 'boolean' ? set.drives[d.letter] : !d.removable,
      }));
      let elevated = false;
      try { elevated = !!(await backend.isElevated()); } catch { /* shown as not elevated */ }
      return { drives, recycleCheck: set.recycleCheck, elevated, period: S.period, months: periodMonths(S.period), readonly };
    },

    // the period goes through /api/months and /api/scan only, the update part through /api/update/settings
    'POST /api/settings': async (b) => saveSettings({ ...(b || {}), period: undefined, update: undefined }),

    'POST /api/scan': async (b) => {
      if (updater.applying()) return UPDATING;
      if (S.removing) return { status: 409, error: 'removing' };
      const drives = [...new Set((Array.isArray(b?.drives) ? b.drives : []).map(x => String(x).toUpperCase()).filter(x => /^[A-Z]$/.test(x)))];
      // { period: "45d" | "45" (unit from b.unit) } or the older { months: 12 }; nothing usable: the saved period
      const asked = parsePeriod(b?.period ?? b?.months, b?.unit);
      const period = asked || settings().period;
      if (asked) saveSettings({ period });
      startScan(drives, period);
      return { ok: true, drives, period, months: periodMonths(period) };
    },

    // Stop the scan where it is. What was found stays on the list and can be removed.
    'POST /api/stop': async () => {
      if (S.state !== 'scanning') return { status: 409, error: 'not scanning' };
      try { S.scan?.cancel(); } catch { /* already over */ }
      S.stopped = true; S.state = 'done'; S.walk = null;
      for (const c of CATEGORIES) if (S.progress[c]?.state !== 'done') S.progress[c] = { ...S.progress[c], state: 'stopped' };
      if (itemsTimer) { clearTimeout(itemsTimer); itemsTimer = null; }
      const snap = snapshot();
      send('done', snap);
      updater.tell();
      return snap;
    },

    'GET /api/items': async (b, u) => {
      if (u.searchParams.get('running') === '1' && S.state === 'done' && !S.removing && Date.now() - S.lastRunning > 3000) {
        S.lastRunning = Date.now();
        await backend.refreshRunning(rawItems());
      }
      return snapshot();
    },

    'POST /api/months': async (b) => {
      const period = parsePeriod(b?.period ?? b?.months, b?.unit);
      if (!period) return { refused: 'period', ...snapshot() };   // typed text that is not a period: an answer, not an error (the box just goes back)
      const months = periodMonths(period);
      if (!S.scan || S.state !== 'done' || S.stopped) return { status: 409, error: 'scan not finished' };
      S.period = period;
      saveSettings({ period });
      await S.scan.setMonths(months);
      const snap = snapshot();
      send('items', { items: snap.items, period, months });
      return snap;
    },

    'GET /api/keep': async () => ({ keep: await backend.loadKeep() }),

    'POST /api/keep': async (b) => {
      // { path: "D:/Games" }: a folder typed in or picked; it and everything below it stay
      if (typeof b?.path === 'string') {
        let r;
        try { r = await backend.addKeepFolder(b.path); } catch (e) {
          // a path that cannot be kept: an answer, not an error (the screen says why, the list stays)
          if (['not-local', 'missing', 'not-folder', 'unreadable', 'busy'].includes(e?.code)) return { refused: e.code, keep: await backend.loadKeep() };
          throw e;
        }
        const items = viewItems();      // the scan reads the list again: rows under the folder go
        send('items', { items });
        return { keep: await backend.loadKeep(), items, added: r.added, key: r.key };
      }
      const [item] = pick([b?.id]);
      if (!item) return { status: 404, error: 'item' };
      await backend.addKeep({ key: item.keepKey || item.keyPath, label: item.name });
      S.scan.drop([item.id]);
      const items = viewItems();
      send('items', { items });
      return { keep: await backend.loadKeep(), items };
    },

    'DELETE /api/keep': async (b) => {
      if (typeof b?.key !== 'string' || !b.key) return { status: 400, error: 'key' };
      await backend.removeKeep(b.key);
      return { keep: await backend.loadKeep() };
    },

    // the Windows folder picker for the keep list's path box → { path } (null when closed)
    'POST /api/keep/pick': async () => {
      if (readonly) return { status: 403, error: 'readonly' };
      return { path: (await backend.pickFolder?.()) || null };
    },

    // the Explorer folder menu "드라이브 정리: 항상 두기" (HKCU) → { state: "on" | "off" | "other" }
    'GET /api/shell-menu': async () => {
      if (!backend.menuStatus) return { state: 'off' };
      try { return { state: (await backend.menuStatus()).state }; } catch { return { state: 'unknown' }; }
    },
    'POST /api/shell-menu': async () => {
      if (readonly) return { status: 403, error: 'readonly' };
      try { return { state: (await backend.menuOn()).state }; } catch (e) { return { status: 500, error: e?.message === 'no launcher' ? 'no-launcher' : 'menu' }; }
    },
    'DELETE /api/shell-menu': async () => {
      if (readonly) return { status: 403, error: 'readonly' };
      try { return { state: (await backend.menuOff()).state }; } catch { return { status: 500, error: 'menu' }; }
    },

    'POST /api/preview': async (b) => {
      const items = pick(b?.ids).filter(it => it.action?.type !== 'uninstall-only');
      await backend.refreshRunning(items);
      const pre = await backend.preview(items, { recycleCheck: b?.recycleCheck !== false });
      return { ...pre, ids: items.map(it => it.id) };
    },

    'POST /api/remove': async (b) => {
      if (readonly) return { status: 403, error: 'readonly' };
      if (updater.applying()) return UPDATING;
      if (S.removing) return { status: 409, error: 'removing' };
      const picked = pick(b?.ids).filter(it => it.action?.type !== 'uninstall-only');
      const items = picked.filter(ready);       // while the scan runs: rows of finished categories only
      if (!items.length) return picked.length || (S.state !== 'done' && S.state !== 'scanning') ? { status: 409, error: 'scan not finished' } : { status: 400, error: 'nothing selected' };
      const scan = S.scan;
      const overQuota = {};
      for (const [id, v] of Object.entries(b?.overQuota || {})) if (v === 'delete' || v === 'skip') overQuota[id] = v;
      const recycleCheck = b?.recycleCheck !== false;
      saveSettings({ recycleCheck });
      S.removing = true;
      let release;
      removeDone = new Promise(r => { release = r; });
      send('removing', { total: items.length });
      updater.tell();
      try {
        // free space of the drives these rows are on, read right before and right after: what the delete really gave back
        const letters = [...new Set(items.map(it => String(it.drive || '').toUpperCase()).filter(l => /^[A-Z]$/.test(l)))].sort();
        const before = await freeNow(letters);
        const result = await backend.remove(items, { recycleCheck, overQuota, onProgress: (p) => send('removing', { total: items.length, ...p }) });
        const after = await freeNow(letters);
        const space = letters.filter(l => Number.isFinite(before[l]) && Number.isFinite(after[l])).map(l => ({ letter: l, before: before[l], after: after[l] }));
        const done = Array.isArray(result?.done) ? result.done : [];
        if (done.length) scan.drop(done);
        return { freed: result?.freed || 0, recycled: result?.recycled || 0, done, skipped: result?.skipped || [], unverified: Array.isArray(result?.unverified) ? result.unverified : [], logFile: result?.logFile || null, space };
      } finally {
        S.removing = false;
        removeDone = null;
        send('items', { items: viewItems(), removing: false });
        release();
        updater.tell();
        armIdle();          // the page may have gone while the delete ran
      }
    },

    'POST /api/open': async (b) => {
      if (readonly) return { status: 403, error: 'readonly' };
      const [item] = pick([b?.id]);
      const cmd = item && openCommand(item);
      if (!cmd) return { status: 404, error: 'item' };
      run(cmd);
      return { started: true };
    },

    'POST /api/uninstall': async (b) => {
      if (readonly) return { status: 403, error: 'readonly' };
      if (updater.applying()) return UPDATING;
      const [item] = pick([b?.id]);
      const cmd = item && uninstallCommand(item);
      // what kept it from starting is an answer, not an error: { started: false, why } (the window shows why)
      if (!cmd) return { started: false, why: item ? '제거 명령이 없음' : '목록에 없는 항목, 다시 검사 필요' };
      if (cmd.missing) return { started: false, why: `제거 프로그램 파일이 없음: ${cmd.file}` };
      if (!cmd.shell) { run(cmd); return { started: true }; }
      uninstallers++;
      updater.tell();
      try { await startShell(cmd); } catch (e) {
        log(`uninstall ${cmd.file}: ${e.message}`);
        return { started: false, why: e.message };
      } finally { uninstallers--; updater.tell(); }
      return { started: true };
    },

    // the program itself: newer release, download, swap, settings (lib/update.mjs)
    'GET /api/update': async () => updater.snapshot(),
    'GET /api/ready': async () => updater.readiness(),
    'POST /api/update/check': async (b) => updater.check(b || {}),
    'POST /api/update/cancel': async () => updater.cancel(),
    'POST /api/update/later': async () => updater.later(),
    'POST /api/update/ack': async () => updater.ack(),
    'POST /api/update/settings': async (b) => updater.settings(b || {}),
    'POST /api/update/download': async () => (readonly ? { status: 403, error: 'readonly' } : updater.download()),
    'POST /api/update/file': async (b) => (readonly ? { status: 403, error: 'readonly' } : updater.file(b || {})),
    'POST /api/update/apply': async () => (readonly ? { status: 403, error: 'readonly' } : updater.apply()),
    'POST /api/update/rollback': async () => (readonly ? { status: 403, error: 'readonly' } : updater.rollback()),

    'POST /api/quit': async () => { setTimeout(() => quit('quit'), 50); return { ok: true }; },
  };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const parts = [];
      req.on('data', (c) => { size += c.length; if (size > 1_000_000) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else parts.push(c); });
      req.on('end', () => {
        if (!parts.length) return resolve(null);
        try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  // these work without the scan part: a broken version must still be able to update
  const NO_BACKEND = /^\/api\/(ping|quit|ready|update(\/.*)?)$/;
  function json(res, status, body) {
    res.writeHead(status, { ...baseHeaders, 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  function armIdle() {
    clearTimeout(idleTimer);
    if (idleMs > 0 && everConnected && clients.size === 0 && !S.removing) idleTimer = setTimeout(() => { if (clients.size === 0) quit('idle'); }, idleMs);
  }

  const server = http.createServer(async (req, res) => {
    const denied = checkRequest(req, { token, port });
    if (denied) return json(res, denied.status, { error: denied.error });
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (STATIC[u.pathname] && req.method === 'GET') {
        const [file, type] = STATIC[u.pathname];
        const body = await fs.promises.readFile(path.join(UI_DIR, file));
        res.writeHead(200, { ...baseHeaders, 'content-type': type, 'content-security-policy': CSP });
        return res.end(body);
      }
      if (u.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { ...baseHeaders, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
        res.write(`retry: 1000\nevent: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res); everConnected = true; clearTimeout(idleTimer);
        req.on('close', () => { clients.delete(res); armIdle(); });
        return;
      }
      const handler = routes[`${req.method} ${u.pathname}`];
      if (!handler) return json(res, 404, { error: 'not found' });
      if (!backend && !NO_BACKEND.test(u.pathname)) return json(res, 500, { error: backendError || 'backend missing' });
      const body = req.method === 'GET' ? null : await readBody(req);
      const out = await handler(body, u);
      if (out && typeof out.status === 'number' && typeof out.error === 'string') return json(res, out.status, { error: out.error, ...(out.message ? { message: out.message } : {}) });
      return json(res, 200, out ?? {});
    } catch (err) {
      if (err?.error && err.status && !res.headersSent) return json(res, err.status, { error: err.error, message: err.text || '' });   // a refused update action
      log(`${req.method} ${u.pathname}: ${err?.stack || err}`);
      if (!res.headersSent) json(res, err?.status || 500, { error: String(err?.message || err) });
      else res.end();
    }
  });

  const beat = setInterval(() => { for (const res of clients) res.write(': keep\n\n'); }, 20000);
  beat.unref();

  for (let i = 0; ; i++) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    port = server.address().port;
    if (!UNSAFE_PORTS.has(port) || i >= 100) break;
    await new Promise(r => server.close(r));
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(beat); clearTimeout(idleTimer); clearTimeout(itemsTimer);
    updater.stop();
    try { S.scan?.cancel(); } catch { /* nothing to cancel */ }
    for (const res of clients) res.end();
    clients.clear();
    server.closeAllConnections?.();
    await new Promise(r => server.close(() => r()));
  }
  function quit(why) { for (const fn of quitHandlers) fn(why); }

  return {
    url: `http://127.0.0.1:${port}/?t=${token}`,
    host: server.address().address, port, token, close,
    onQuit: (fn) => quitHandlers.push(fn),
    clients: () => clients.size,
    updater,
    everConnected: () => everConnected,
    /** Resolves when no delete is running (at once when idle). Returns true when it had to wait. */
    settled: async () => { let waited = false; while (removeDone) { waited = true; await removeDone; } return waited; },
  };
}

// ---------------------------------------------------------------- main

async function loadBackend() {
  const spec = process.env.DRIVE_CLEAN_BACKEND;
  const href = spec ? pathToFileURL(path.resolve(spec)).href : new URL('./lib/backend.mjs', import.meta.url).href;
  return import(href);
}

/** Runs this copy once without a window. Everything it needs has to be there and answer. */
async function selftest(dir) {
  const say = (code, line) => { process.stdout.write(line + '\n', () => process.exit(code)); };
  const sec = Math.max(10, Number(process.env.DRIVE_CLEAN_SELFTEST_SEC) || 0);
  setTimeout(() => say(1, `selftest: no answer in ${sec}s`), sec * 1000).unref();
  try {
    if (!dir) throw new Error('folder missing');
    fs.mkdirSync(dir, { recursive: true });
    process.env.DRIVE_CLEAN_HOME = path.resolve(dir);
    const { version, packaged } = thisPackage();
    if (!packaged) throw new Error('version.json, files.json');
    const backend = await import(new URL('./lib/backend.mjs', import.meta.url).href);
    for (const name of ['createScan', 'listDrives', 'preview', 'remove', 'loadKeep']) if (typeof backend[name] !== 'function') throw new Error(`backend ${name}`);
    const app = await startServer({ backend, home: homeDir() });
    const base = `http://127.0.0.1:${app.port}`;
    const pong = await (await fetch(`${base}/api/ping`)).json();
    if (pong.pid !== process.pid) throw new Error('ping');
    for (const u of [app.url, `${base}/app.js`, `${base}/style.css`]) {
      const r = await fetch(u);
      if (r.status !== 200 || !(await r.text()).trim()) throw new Error(`${new URL(u).pathname} ${r.status}`);
    }
    await app.close();
    say(0, `SELFTEST OK ${version}`);
  } catch (e) { say(1, `selftest: ${e?.message || e}`); }
}

/** An update that was cut off is undone before anything else. true: this process has nothing more to do. */
async function undoCutOff(home, log) {
  const { root } = thisPackage();
  let r;
  try { r = await recover({ data: home, pkg: root }); } catch (e) { log(`recover: ${e?.stack || e}`); return false; }
  if (r.state === 'applying') { console.log(JSON.stringify({ updating: true })); return true; }
  if (r.state !== 'recovered') return false;
  // the files under this process have just changed: start again from the ones that are there now
  const c = spawn(nodeOf(root), process.argv.slice(1), { cwd: HERE, detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
  await new Promise((done) => { c.once('spawn', done); c.once('error', (e) => { log(`start: ${e.message}`); done(); }); });
  c.unref();
  return true;
}

async function main() {
  const noWindow = process.argv.includes('--no-window') || process.env.DRIVE_CLEAN_NO_WINDOW === '1';
  const home = homeDir();
  const lockFile = path.join(home, 'server.lock');
  const log = (line) => { try { fs.appendFileSync(path.join(home, 'server-error.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* log only */ } };

  const other = await findRunning(home);
  if (other) { console.log(JSON.stringify({ already: true, ...other })); return; }

  if (await undoCutOff(home, log)) return;

  let backend = null, backendError = null;
  try { backend = await loadBackend(); } catch (e) { backendError = String(e?.message || e); log('backend: ' + (e?.stack || e)); }

  const envIdle = Number(process.env.DRIVE_CLEAN_IDLE_MS);
  const idleMs = Number.isFinite(envIdle) && process.env.DRIVE_CLEAN_IDLE_MS !== undefined && process.env.DRIVE_CLEAN_IDLE_MS !== '' ? envIdle : (noWindow ? 0 : 10000);
  const app = await startServer({ backend, backendError, home, idleMs, readonly: process.env.DRIVE_CLEAN_READONLY === '1', log });

  // One instance per home folder: exclusive create; a file left by a dead process is replaced once.
  const lockBody = JSON.stringify({ pid: process.pid, port: app.port, started: new Date().toISOString() });
  let locked = false;
  for (let attempt = 0; attempt < 2 && !locked; attempt++) {
    try { fs.writeFileSync(lockFile, lockBody, { flag: 'wx' }); locked = true; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const again = await findRunning(home);
      if (again) { await app.close(); console.log(JSON.stringify({ already: true, ...again })); return; }
      try { fs.unlinkSync(lockFile); } catch { /* someone else replaced it; next try decides */ }
    }
  }
  if (!locked) { await app.close(); console.log(JSON.stringify({ already: true })); return; }

  let browser = null;
  let ending = false;
  async function end(why) {
    if (ending) return;
    ending = true;
    // A delete in flight is never cut off (closed window, quit, idle): it finishes, writes its log and answers first.
    while (await app.settled()) await new Promise(r => setTimeout(r, 300));
    try { if (readJson(lockFile, {}).pid === process.pid) fs.unlinkSync(lockFile); } catch { /* already gone */ }
    if (browser && browser.exitCode === null && browser.signalCode === null) { try { browser.kill(); } catch { /* already closed */ } }
    await app.close();
    process.exit(0);
  }
  app.onQuit(end);
  process.on('SIGINT', () => end('sigint'));
  process.on('SIGTERM', () => end('sigterm'));
  process.on('uncaughtException', (e) => { log('uncaught: ' + (e?.stack || e)); });
  process.on('unhandledRejection', (e) => { log('unhandled: ' + (e?.stack || e)); });

  console.log(JSON.stringify({ url: app.url, host: app.host, port: app.port, pid: process.pid, token: app.token }));
  app.updater.boot();
  if (noWindow) return;

  const exe = findBrowser();
  if (!exe) {
    // No Edge or Chrome: hand the address to the default browser. Nothing to watch, so the idle rule ends the server.
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', app.url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    // The app window is the product, so it is not hidden. Tests always run with --no-window and never reach this line.
    const started = Date.now();
    browser = spawn(exe, browserArgs(app.url, path.join(home, 'edge-profile')), { stdio: 'ignore' });
    browser.on('error', (e) => log('browser: ' + e.message));
    browser.on('exit', () => {
      // Normal case: the window closed. If the process handed the window to another Edge process and left
      // right away, pages are still connected (or about to be) and the idle rule decides instead.
      const quick = Date.now() - started < 5000 && !app.everConnected();
      setTimeout(() => { if (app.clients() === 0) end('window closed'); }, quick ? 20000 : 1500);
    });
  }
  // The window never showed up at all: do not stay behind as a hidden process.
  setTimeout(() => { if (!app.everConnected()) end('no window'); }, 60000).unref();
}

const isMain = (() => {
  try { return !!process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
})();
if (isMain) (process.argv[2] === '--selftest' ? selftest(process.argv[3]) : main()).catch((e) => { console.error(e?.stack || e); process.exit(1); });
