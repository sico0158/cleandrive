// delete.mjs — everything that removes data. preview() counts, remove() acts.
//
// Order for every row (remove):
//   1. isProtected() again for each thing the row would touch      → skipped "protected"
//   2. linkAbove() again (junction / symlink at or above the path) → that path is left, "link"
//   3. the row's app is running (one tasklist call)                 → skipped "running"
//   4. admin rows when this process is not elevated                 → one elevated helper run, or "admin"
//   5. verdict "check": measure again against snapshot              → skipped "changed" when anything new appeared
//   6. the action: delete | recycle (check rows) | command | vacuum | recycle-entries | foreign-bin | uninstall-only
//
// Folders are walked by hand with fs.promises only (fs.rmSync dies on Korean paths on this Node/Windows).
// Junctions and symlinks are never entered and never removed. Locked files are counted and left.
import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { norm, key, driveOf, isUnder } from './paths.mjs';
import { isProtected, linkAbove, testRootPath, protectedNames } from './protect.mjs';
import { appendLog, logFile } from './log.mjs';
import { recycleInfo, remainingOf, sendToRecycle, MAX_SHELL_PATH } from './recycle.mjs';
import { isElevated, writeJob, runElevated, cleanupJob } from './elevate.mjs';
import { cfaInfo, cfaHit } from './cfa.mjs';
import { edgeRunsBesidesUs } from './drives.mjs';
import { loadKeep, isKept } from './keep.mjs';
import { newFix, fixAccess, deadSids } from './acl.mjs';

const fsp = fs.promises;
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const GONE_CODES = new Set(['ENOENT', 'ENOTDIR']);
const DENIED_CODES = new Set(['EPERM', 'EACCES']);
const QUOTA_MARGIN = 1024 * 1024;       // keep 1MB clear of the bin limit
const MTIME_SLACK_MS = 2;               // rounding between two measurements of the same file
const SIDE_BY_SIDE = 32;                // files of one folder handled at the same time

function sys32(exe) {
  // back-slashes on purpose: cmd.exe started as "C:/Windows/..." reads its own path as switches and fails
  return (norm(process.env.SystemRoot || process.env.windir || 'C:/Windows') + '/System32/' + exe).replace(/\//g, '\\');
}

// ───────────────────────── measuring ─────────────────────────

/**
 * Walk one path without following links.
 * → { exists, isDir, isLink, size, count, newestMtimeMs, links, errors, maxLen, units:[{path,size,count}] }
 * units = what to hand to the Recycle Bin so that no link goes with it: the path itself when nothing below
 * it is a link, otherwise its link-free children (links stay where they are).
 */
export async function survey(p) {
  const root = norm(p);
  const out = { exists: false, isDir: false, isLink: false, size: 0, count: 0, newestMtimeMs: 0, links: 0, guards: 0, errors: 0, maxLen: 0, units: [] };
  const top = await walk(root, out, true);
  if (top) out.units = top.units;
  return out;
}

async function walk(p, out, isTop) {
  let st;
  try { st = await fsp.lstat(p); } catch (e) {
    if (!GONE_CODES.has(e.code)) out.errors++;
    return null;
  }
  if (isTop) { out.exists = true; out.isDir = st.isDirectory(); out.isLink = st.isSymbolicLink(); }
  if (p.length > out.maxLen) out.maxLen = p.length;
  if (st.isSymbolicLink()) { out.links++; return { units: [], size: 0, count: 0, links: 1 }; }
  if (!st.isDirectory()) {
    out.size += st.size; out.count++;
    // same rule as the scanner (walk.mjs): a copied-in file keeps an old mtime but gets a new birth time
    const t = Math.max(st.mtimeMs, st.birthtimeMs || 0);
    if (t > out.newestMtimeMs) out.newestMtimeMs = t;
    return { units: [{ path: p, size: st.size, count: 1 }], size: st.size, count: 1, links: 0 };
  }
  let entries;
  try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch (e) {
    if (!GONE_CODES.has(e.code)) out.errors++;
    return { units: [{ path: p, size: 0, count: 0 }], size: 0, count: 0, links: 0 };
  }
  // a work folder that appeared since the scan: left where it is, like a link (see keptFolder)
  if (keptFolder(p, entries)) { out.guards++; return { units: [], size: 0, count: 0, links: 1 }; }
  const me = { units: [], size: 0, count: 0, links: 0 };
  const take = sub => {
    if (!sub) return;
    me.size += sub.size; me.count += sub.count; me.links += sub.links;
    for (const u of sub.units) me.units.push(u);
  };
  const files = [], dirs = [];
  for (const e of entries) {
    const child = p + '/' + e.name;
    if (e.isSymbolicLink()) {
      out.links++; me.links++;
      if (child.length > out.maxLen) out.maxLen = child.length;
    } else if (e.isDirectory()) dirs.push(child);
    else files.push(child);
  }
  // files of one folder side by side, folders one after another (keeps the number of open calls small)
  for (let n = 0; n < files.length; n += SIDE_BY_SIDE) {
    for (const sub of await Promise.all(files.slice(n, n + SIDE_BY_SIDE).map(f => walk(f, out, false)))) take(sub);
  }
  for (const d of dirs) take(await walk(d, out, false));
  if (me.links === 0) me.units = [{ path: p, size: me.size, count: me.count }];
  return me;
}

async function surveyAll(paths) {
  const sum = { size: 0, count: 0, newestMtimeMs: 0, links: 0, guards: 0, errors: 0, maxLen: 0, units: [], exists: false };
  for (const p of paths) {
    const s = await survey(p);
    sum.size += s.size; sum.count += s.count; sum.links += s.links; sum.guards += s.guards; sum.errors += s.errors;
    sum.newestMtimeMs = Math.max(sum.newestMtimeMs, s.newestMtimeMs);
    sum.maxLen = Math.max(sum.maxLen, s.maxLen);
    sum.exists = sum.exists || s.exists;
    for (const u of s.units) sum.units.push(u);
  }
  return sum;
}

/** true when something was written after the scan: more files, more bytes, or a newer file. */
export function hasChanged(snapshot, now) {
  if (!snapshot) return true;                       // nothing to compare against: do not guess
  if (Number.isFinite(snapshot.count) && now.count > snapshot.count) return true;
  if (Number.isFinite(snapshot.size) && now.size > snapshot.size) return true;
  if (Number.isFinite(snapshot.newestMtimeMs) && snapshot.newestMtimeMs > 0
    && now.newestMtimeMs > snapshot.newestMtimeMs + MTIME_SLACK_MS) return true;
  return false;
}

function snapshotOf(item) {
  if (item.snapshot && (Number.isFinite(item.snapshot.size) || Number.isFinite(item.snapshot.count))) return item.snapshot;
  if (Number.isFinite(item.size) && Number.isFinite(item.count)) return { size: item.size, count: item.count, newestMtimeMs: null };
  return null;
}

// ───────────────────────── deleting ─────────────────────────

function newAcc() { return { freed: 0, files: 0, locked: 0, links: 0, errors: 0, protected: 0, unverified: 0 }; }

/**
 * The kept-place answer for the name Windows would really open, when that differs from the path as written
 * ("a/../b", "a/./b", "PROGRA~1", "name."). → reason | null. A path that does not exist has no real name: null.
 */
export function realProtected(p) {
  let real;
  try { real = norm(fs.realpathSync.native(p)); } catch { return null; }
  if (!real || key(real) === key(p)) return null;
  return isProtected(real) || null;
}

/**
 * Last net inside the walk, for folders that appeared between scan and removal: a folder whose name is on the
 * kept-names list (pc.json "protectNames") or one holding ".git" (a work folder) is never entered and never removed.
 * Looks at the name and the listing only — it does not ask isProtected(), so it also holds inside the test root.
 */
export function keptFolder(p, entries) {
  const name = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  if (protectedNames().has(name)) return true;
  return entries.some(e => String(e.name ?? e).toLowerCase() === '.git');
}

async function deleteFile(p, st, acc, fix = null) {
  const tryUnlink = async () => { await fsp.unlink(p); };
  try { await tryUnlink(); } catch (e) {
    if (GONE_CODES.has(e.code)) return true;
    let err = e;
    // A read-only file refuses unlink with EPERM: clear the flag once and try again.
    if (LOCK_CODES.has(e.code) && (st.mode & 0o200) === 0) {
      try { await fsp.chmod(p, 0o666); await tryUnlink(); err = null; } catch (e2) { err = e2; }
    }
    // A row marked "tangled": give this process the right to delete — first on the folder the file is in
    // (one fix covers every file there), then on the file itself. Both stay inside the row's own path.
    if (err && fix && DENIED_CODES.has(err.code)) {
      const dir = p.slice(0, p.lastIndexOf('/'));
      try { if (await fixAccess(dir, fix)) { await tryUnlink(); err = null; } } catch (e3) { err = e3; }
      if (err && DENIED_CODES.has(err.code)) {
        try {
          if (await fixAccess(p, fix)) { await fsp.chmod(p, 0o666).catch(() => {}); await tryUnlink(); err = null; }
        } catch (e4) { err = e4; }
      }
    }
    if (err) {
      if (GONE_CODES.has(err.code)) return true;
      if (LOCK_CODES.has(err.code)) acc.locked++; else acc.errors++;
      return false;
    }
  }
  acc.freed += st.size; acc.files++;
  return true;
}

/**
 * Remove a file or a folder tree. Returns true when the path is gone.
 * Links are counted and left (never entered, never removed); locked files are counted and left.
 * guard (default on): folders caught by keptFolder() are counted as protected and left with everything in them.
 * Only Recycle Bin entries turn it off — what lies there was thrown away by the user already.
 * fix (default off): a newFix(rowPath) state. With it, a folder or file that refuses with "access denied" gets its
 * owner and permission set for this process (that one path only, see acl.mjs) and is tried once more.
 */
export async function deleteTree(p, acc, { guard = true, fix = null } = {}) {
  let st;
  try { st = await fsp.lstat(p); } catch (e) {
    if (GONE_CODES.has(e.code)) return true;
    if (LOCK_CODES.has(e.code)) acc.locked++; else acc.errors++;
    return false;
  }
  if (st.isSymbolicLink()) { acc.links++; return false; }
  if (!st.isDirectory()) return deleteFile(p, st, acc, fix);
  let entries;
  try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch (e) {
    let err = e;
    if (fix && DENIED_CODES.has(e.code) && await fixAccess(p, fix)) {
      try { entries = await fsp.readdir(p, { withFileTypes: true }); err = null; } catch (e2) { err = e2; }
    }
    if (err) {
      if (GONE_CODES.has(err.code)) return true;
      if (LOCK_CODES.has(err.code)) acc.locked++; else acc.errors++;
      return false;
    }
  }
  if (guard && keptFolder(p, entries)) { acc.protected = (acc.protected || 0) + 1; return false; }
  let empty = true;
  const files = [], dirs = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) { acc.links++; empty = false; continue; }
    (e.isDirectory() ? dirs : files).push(p + '/' + e.name);
  }
  // deleteTree() looks at every path itself again (lstat) before touching it, whatever readdir said
  for (let n = 0; n < files.length; n += SIDE_BY_SIDE) {
    const gone = await Promise.all(files.slice(n, n + SIDE_BY_SIDE).map(f => deleteTree(f, acc, { guard, fix })));
    if (gone.includes(false)) empty = false;
  }
  for (const d of dirs) if (!(await deleteTree(d, acc, { guard, fix }))) empty = false;
  if (!empty) return false;
  try { await fsp.rmdir(p); return true; } catch (e) {
    let err = e;
    if (fix && DENIED_CODES.has(e.code) && await fixAccess(p, fix)) {
      try { await fsp.rmdir(p); return true; } catch (e2) { err = e2; }
    }
    if (GONE_CODES.has(err.code)) return true;
    if (err.code === 'ENOTEMPTY') return false;       // something appeared meanwhile: leave it
    if (LOCK_CODES.has(err.code)) acc.locked++; else acc.errors++;
    return false;
  }
}

// ───────────────────────── running apps ─────────────────────────

/** Lower-case image names of running processes (one tasklist call), or null when the list could not be read. */
export function runningSet() {
  return new Promise(resolve => {
    execFile(sys32('tasklist.exe'), ['/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      const set = new Set();
      for (const line of String(out).split(/\r?\n/)) {
        const m = /^"([^"]+)"/.exec(line);
        if (m) set.add(m[1].toLowerCase());
      }
      resolve(set.size ? set : null);
    });
  });
}

/**
 * The running names for these rows, or null when no row names a program. Edge is taken out when the only Edge
 * running is this tool's own window (same rule as the list on screen, drives.mjs refreshRunning).
 */
async function runningFor(list) {
  if (!list.some(it => (it.procs || []).length)) return null;
  const set = await runningSet();
  const edge = 'msedge.exe';
  if (set && set.has(edge) && list.some(it => (it.procs || []).some(n => String(n).toLowerCase() === edge))) {
    if (!(await edgeRunsBesidesUs())) set.delete(edge);
  }
  return set;
}

function isRunning(item, set) {
  const procs = (item.procs || []).filter(Boolean);
  if (!procs.length) return false;
  if (!set) return true;                            // could not look: treat the app as running
  return procs.some(n => set.has(String(n).toLowerCase()));
}

// ───────────────────────── official cleanup command ─────────────────────────

async function resolveCommand(cmd) {
  const c = String(cmd);
  const hasDir = /[\\/]/.test(c);
  const exts = /\.[A-Za-z0-9]{1,4}$/.test(c) ? [''] : ['.com', '.exe', '.bat', '.cmd'];
  const dirs = hasDir ? [''] : String(process.env.PATH || process.env.Path || '').split(';').filter(Boolean);
  for (const d of dirs) {
    for (const x of exts) {
      const full = hasDir ? c + x : norm(d) + '/' + c + x;
      try { if ((await fsp.stat(full)).isFile()) return norm(full); } catch { /* next */ }
    }
  }
  return null;
}

function cmdQuote(a) {
  const s = String(a);
  return /[\s&|<>^()%!"]/.test(s) || s === '' ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** Run a command hidden. → { code, error } (code null when it could not start or was stopped). */
export async function runCommand(cmd, args = [], { timeoutMs = 15 * 60 * 1000 } = {}) {
  const exe = await resolveCommand(cmd);
  if (!exe) return { code: null, error: 'not-found' };
  return new Promise(resolve => {
    let child;
    const opt = { windowsHide: true, stdio: 'ignore' };
    try {
      if (/\.(bat|cmd)$/i.test(exe)) {
        const line = [exe.replace(/\//g, '\\'), ...args].map(cmdQuote).join(' ');
        child = spawn(sys32('cmd.exe'), ['/d', '/s', '/c', '"' + line + '"'], { ...opt, windowsVerbatimArguments: true });
      } else {
        child = spawn(exe, args.map(String), opt);
      }
    } catch (e) { return resolve({ code: null, error: String(e.code || e.message) }); }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // stop the whole tree by the PID we were given when we started it
      execFile(sys32('taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
    }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); resolve({ code: null, error: String(e.code || e.message) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: timedOut ? null : code, error: timedOut ? 'timeout' : null }); });
  });
}

// ───────────────────────── browser DB vacuum ─────────────────────────

async function fileSize(p) {
  try { const st = await fsp.lstat(p); return st.isFile() ? st.size : 0; } catch { return 0; }
}

async function dbSize(db) {
  return (await fileSize(db)) + (await fileSize(db + '-wal'));
}

async function vacuumDb(db, acc) {
  let st;
  try { st = await fsp.lstat(db); } catch (e) {
    if (!GONE_CODES.has(e.code)) acc.errors++;
    return;                                         // never create a database that was not there
  }
  if (st.isSymbolicLink()) { acc.links++; return; }
  if (!st.isFile()) { acc.errors++; return; }
  const before = await dbSize(db);
  const { DatabaseSync } = await import('node:sqlite');
  let h = null;
  try {
    h = new DatabaseSync(db);
    h.exec('PRAGMA busy_timeout = 1500');
    h.exec('VACUUM');
  } catch (e) {
    if (/locked|busy/i.test(String(e.message)) || LOCK_CODES.has(e.code)) acc.locked++; else acc.errors++;
    return;
  } finally {
    try { h?.close(); } catch { /* already closed */ }
  }
  const after = await dbSize(db);
  acc.freed += Math.max(0, before - after);
  acc.files++;
}

// ───────────────────────── recycle-bin rows ─────────────────────────

const BIN_R = /^[A-Z]:\/\$RECYCLE\.BIN\/(?:S-[0-9-]+\/)?\$R[^/]+$/i;

function entryOk(e) {
  if (!e || !e.r) return false;
  const r = norm(e.r);
  if (!BIN_R.test(r)) return false;
  if (e.i == null) return true;
  const i = norm(e.i);
  const cut = r.lastIndexOf('/');
  return key(i) === key(r.slice(0, cut + 1) + '$I' + r.slice(cut + 3));
}

// An index file with nothing behind it: "X:/$RECYCLE.BIN/<account id>/$I…" (a row lists them as action.strays).
const BIN_I = /^[A-Z]:\/\$RECYCLE\.BIN\/S-[0-9-]+\/\$I[^/]+$/i;
const STRAY_MAX = 128 * 1024;         // an index file is a header and one path; a bigger "$I…" is something else

/**
 * Remove one stray index file. Looked at again right now: still a plain small file, and still nothing behind it
 * (a $R of the same name means the entry is whole and belongs to the bin). Anything else is left as it is.
 */
async function dropStray(p, acc) {
  let st;
  try { st = await fsp.lstat(p); } catch { return; }                       // already gone
  if (!st.isFile() || st.isSymbolicLink() || st.size > STRAY_MAX) { acc.errors++; return; }
  const cut = p.lastIndexOf('/');
  const twin = p.slice(0, cut + 1) + '$R' + p.slice(cut + 3);
  try { await fsp.lstat(twin); return; } catch (e) { if (e.code !== 'ENOENT') { acc.errors++; return; } }
  await deleteTree(p, acc, { guard: false });
}

// A whole recycle bin folder of another account: "X:/$RECYCLE.BIN/<account id>" and nothing else
// (tests: the same two names at the end of a path below the test folder).
const FOREIGN_BIN = /^[A-Z]:\/\$RECYCLE\.BIN\/(S-1-(?:5-21|12-1)-[0-9-]+)$/i;
const FOREIGN_BIN_TEST = /\/\$RECYCLE\.BIN\/(S-1-(?:5-21|12-1)-[0-9-]+)$/i;

/** The account id a foreign-bin path names, or null when the path is not such a folder. */
function foreignBinSid(p) {
  const s = norm(p);
  let m = FOREIGN_BIN.exec(s);
  if (!m) {
    const t = testRootPath();
    if (t && isUnder(s, t)) m = FOREIGN_BIN_TEST.exec(s);
  }
  return m ? m[1] : null;
}

/**
 * Empty the recycle bin of an account that is gone, then remove the emptied folder.
 * Entries are taken one by one and pass isProtected() like any other bin entry; links are left.
 */
async function emptyForeignBin(bin, acc, fixOn) {
  const fix = fixOn ? newFix(bin) : null;
  let names;
  try { names = await fsp.readdir(bin); } catch (e) {
    let err = e;
    if (fix && DENIED_CODES.has(e.code) && await fixAccess(bin, fix)) {
      try { names = await fsp.readdir(bin); err = null; } catch (e2) { err = e2; }
    }
    if (err) {
      if (GONE_CODES.has(err.code)) return;
      if (LOCK_CODES.has(err.code)) acc.locked++; else acc.errors++;
      return;
    }
  }
  let empty = true;
  for (const n of names) {
    const child = bin + '/' + n;
    if (isProtected(child)) { acc.protected++; empty = false; continue; }
    if (!(await deleteTree(child, acc, { guard: false, fix }))) empty = false;
  }
  if (!empty) return;
  try { await fsp.rmdir(bin); } catch (e) {
    if (fix && DENIED_CODES.has(e.code) && await fixAccess(bin, fix)) await fsp.rmdir(bin).catch(() => {});
  }
}

// ───────────────────────── rows ─────────────────────────

function actionType(item) { return item?.action?.type || 'delete'; }

function willRecycle(item, recycleCheck) {
  return item.verdict === 'check' && recycleCheck && actionType(item) === 'delete';
}

/** Every path a row would touch (normalised). null when the row is malformed. */
function targetsOf(item) {
  const a = item.action || { type: 'delete' };
  switch (actionType(item)) {
    case 'delete': return Array.isArray(item.paths) && item.paths.length ? item.paths.map(norm) : null;
    case 'command': {
      if (!item.keyPath || !a.cmd) return null;
      // with fallback:"delete" the row's paths may be removed by hand, so they pass the same checks
      const extra = a.fallback === 'delete' && Array.isArray(item.paths) ? item.paths.map(norm) : [];
      return [norm(item.keyPath), ...extra.filter(p => key(p) !== key(item.keyPath))];
    }
    case 'vacuum': return Array.isArray(a.dbs) && a.dbs.length ? a.dbs.map(norm) : null;
    case 'foreign-bin': return a.bin && foreignBinSid(a.bin) ? [norm(a.bin)] : null;
    case 'recycle-entries': {
      const strays = a.strays == null ? [] : a.strays;
      if (!Array.isArray(a.entries) || !Array.isArray(strays) || (!a.entries.length && !strays.length)) return null;
      const out = [];
      for (const e of a.entries) {
        if (!entryOk(e)) return null;
        out.push(norm(e.r));
        if (e.i) out.push(norm(e.i));
      }
      for (const s of strays) {
        if (typeof s !== 'string' || !BIN_I.test(norm(s))) return null;
        out.push(norm(s));
      }
      return out;
    }
    default: return null;
  }
}

function drivesOf(paths) { return [...new Set(paths.map(driveOf).filter(Boolean))]; }

/** Recycle decision for one row: null = fits, or "over-quota" | "not-supported". Takes the room when it fits. */
function quotaVerdict(paths, sv, info, room) {
  const drives = drivesOf(paths);
  if (!drives.length || drives.some(l => !info?.drives?.[l]?.supported)) return 'not-supported';
  if (paths.some(p => !driveOf(p))) return 'not-supported';
  if (sv.maxLen > MAX_SHELL_PATH) return 'not-supported';     // the shell cannot recycle long paths
  const need = new Map();
  for (const u of sv.units) need.set(driveOf(u.path), (need.get(driveOf(u.path)) || 0) + u.size);
  for (const [l, bytes] of need) if (bytes + QUOTA_MARGIN > (room.get(l) ?? 0)) return 'over-quota';
  for (const [l, bytes] of need) room.set(l, room.get(l) - bytes);
  return null;
}

function roomOf(info) {
  const room = new Map();
  for (const l of Object.keys(info?.drives || {})) room.set(l, remainingOf(info, l));
  return room;
}

/**
 * What the confirm window needs before anything is removed.
 * → { count, size, checkCount, adminCount, noRecycle:[{id, size, reason:"over-quota"|"not-supported"}], running:[id] }
 * opts.quotaOverride (tests): see recycleInfo().
 */
export async function preview(items, { recycleCheck = true, quotaOverride = null } = {}) {
  const list = (items || []).filter(it => actionType(it) !== 'uninstall-only');
  const out = { count: list.length, size: 0, checkCount: 0, adminCount: 0, noRecycle: [], running: [] };
  const procs = await runningFor(list);
  const cand = [];
  for (const it of list) {
    out.size += Number(it.size) || 0;
    if (it.verdict === 'check') out.checkCount++;
    if (it.admin) out.adminCount++;
    if (isRunning(it, procs)) { out.running.push(it.id); continue; }
    // a tangled row never goes to the Recycle Bin: it would arrive there with the same broken permissions
    // (the bin cannot empty it then). The user picks "delete now" or "skip" like for a row over the bin's limit.
    if (willRecycle(it, recycleCheck) && it.tangled) { out.noRecycle.push({ id: it.id, size: Number(it.size) || 0, reason: 'tangled' }); continue; }
    if (willRecycle(it, recycleCheck) && Array.isArray(it.paths) && it.paths.length) cand.push(it);
  }
  if (cand.length) {
    const info = await recycleInfo(drivesOf(cand.flatMap(it => it.paths.map(norm))), { quotaOverride });
    const room = roomOf(info);
    for (const it of cand) {
      const paths = it.paths.map(norm);
      const sv = await surveyAll(paths);
      // rows this process cannot read (admin) are judged by the size the scan measured
      if (sv.errors || !sv.exists) sv.units = [{ path: paths[0], size: Number(it.size) || 0, count: Number(it.count) || 0 }];
      const why = quotaVerdict(paths, sv, info, room);
      if (why) out.noRecycle.push({ id: it.id, size: sv.errors || !sv.exists ? (Number(it.size) || 0) : sv.size, reason: why });
    }
  }
  return out;
}

/**
 * Remove rows.
 * opts: recycleCheck(true) · overQuota{ [id]: "delete"|"skip" } · onProgress({ id, state, freed, index, total })
 *       elevate(true; false = never ask for administrator, admin rows are skipped "admin") · quotaOverride(tests)
 * → { freed, recycled, done:[id], skipped:[{ id, reason, files, partial }], unverified:[{ id, files, size }], logFile }
 *   reason: running | locked | changed | protected | link | error | uninstall | admin | over-quota | not-supported | unverified | guard | kept
 *   A row that was handled in part is in done AND in skipped (partial:true, files = what stayed behind).
 *   unverified: rows sent to the Recycle Bin whose record could not be found afterwards (probably deleted for good).
 *     Their bytes are in freed, never in recycled, and the row also has a skipped entry
 *     { reason:"unverified", partial:true, files }. The rest of that send is held back (still on disk, "error").
 */
export async function remove(items, opts = {}) {
  const { recycleCheck = true, overQuota = {}, onProgress = null, elevate = true, quotaOverride = null } = opts;
  // opts.fixAccess (tests only): lets a "tangled" row be fixed without administrator rights. Left out, fixing
  // happens only in an elevated process, which is where such rows are sent.
  const list = items || [];
  const total = list.length;
  const res = { freed: 0, recycled: 0, done: [], skipped: [], unverified: [], logFile: logFile() };
  const indexOf = new Map(list.map((it, n) => [it, n]));

  const emit = (item, state, freed = 0) => {
    if (!onProgress) return;
    try { onProgress({ id: item.id, state, freed, index: indexOf.get(item), total }); } catch { /* the caller's problem */ }
  };
  const methodOf = item => {
    const t = actionType(item);
    if (t === 'uninstall-only') return 'none';
    return t === 'delete' && willRecycle(item, recycleCheck) ? 'recycle' : t;
  };
  const skip = async (item, reason, files = 0, method = methodOf(item)) => {
    res.skipped.push({ id: item.id, reason, files, partial: false });
    await appendLog({ method, size: 0, path: item.keyPath, result: 'skipped:' + reason + (files ? ` files=${files}` : '') });
    emit(item, 'skipped', 0);
  };
  // Close a row that went through its action. acc: { freed, files, locked, links, errors }
  const finish = async (item, method, acc, { recycled = false, extra = '' } = {}) => {
    const left = [];
    if (acc.locked) left.push(['locked', acc.locked]);
    if (acc.links) left.push(['link', acc.links]);
    if (acc.protected) left.push(['protected', acc.protected]);
    if (acc.unverified) left.push(['unverified', acc.unverified]);
    if (acc.errors) left.push(['error', acc.errors]);
    const didSomething = acc.freed > 0 || acc.files > 0 || !left.length;
    if (!didSomething) {
      for (const [reason, files] of left) res.skipped.push({ id: item.id, reason, files, partial: false });
      await appendLog({ method, size: 0, path: item.keyPath, result: 'skipped:' + left.map(([r, n]) => `${r}=${n}`).join(' ') + extra });
      emit(item, 'skipped', 0);
      return;
    }
    if (recycled) res.recycled += acc.freed; else res.freed += acc.freed;
    res.done.push(item.id);
    for (const [reason, files] of left) res.skipped.push({ id: item.id, reason, files, partial: true });
    const result = (left.length ? 'partial ' + left.map(([r, n]) => `${r}=${n}`).join(' ') : 'ok') + extra;
    await appendLog({ method, size: acc.freed, path: item.keyPath, result });
    emit(item, 'done', acc.freed);
  };

  const elevated = await isElevated();
  const cfa = await cfaInfo();
  let keeps = [];
  try { keeps = loadKeep(); } catch { keeps = []; }
  const procs = await runningFor(list);
  const fixOn = opts.fixAccess ?? elevated;
  const fixFor = (item, p) => (item.tangled && fixOn ? newFix(p) : null);

  // Bin limits for every drive a "check" row could be sent on: one PowerShell call.
  let info = null, room = new Map();
  const binDrives = drivesOf(list.filter(it => willRecycle(it, recycleCheck) && Array.isArray(it.paths)).flatMap(it => it.paths.map(norm)));
  if (binDrives.length) {
    try { info = await recycleInfo(binDrives, { quotaOverride }); } catch { info = { sid: null, drives: {} }; }
    room = roomOf(info);
  }

  const adminRows = [];
  const sendRows = [];      // { item, units, linkCount }
  const binRows = [];       // recycle-entries rows, handled after the send

  for (const item of list) {
    emit(item, 'start', 0);
    const type = actionType(item);
    if (type === 'uninstall-only') { await skip(item, 'uninstall'); continue; }

    let targets = targetsOf(item);
    if (!targets) { await skip(item, 'error'); continue; }

    // 1a. bin rows: an entry that is a kept place (a recycled work folder still holding .git, a kept name …) stays in
    //     the bin and is counted as "protected"; the other entries still go. One such entry used to stop the whole row.
    let guardedKeys = null;
    if (type === 'recycle-entries') {
      guardedKeys = new Set();
      let guarded = 0;
      const kept = (p) => !/^[A-Z]:\/[^/]/.test(p) || !!isProtected(p) || !!realProtected(p);
      for (const e of item.action.entries) {
        const r = norm(e.r), i = e.i ? norm(e.i) : null;
        if (kept(r) || (i && kept(i))) { guarded++; guardedKeys.add(key(r)); if (i) guardedKeys.add(key(i)); }
      }
      for (const s of item.action.strays || []) if (kept(norm(s))) { guarded++; guardedKeys.add(key(norm(s))); }
      targets = targets.filter(p => !guardedKeys.has(key(p)));
      if (!targets.length) { await skip(item, 'protected', guarded); continue; }
    }

    // 1. kept places, checked again for every path
    if (type === 'foreign-bin') {
      // The folder of a recycle bin is a kept place for every account that exists. This row is let through only
      // while Windows still says, right now, that nobody on this PC has that account id.
      const who = foreignBinSid(targets[0]);
      let gone = false;
      try { gone = !!who && (await deadSids([who])).has(who); } catch { gone = false; }
      if (!gone) { await skip(item, 'protected'); continue; }
    } else if (targets.some(p => !/^[A-Z]:\/[^/]/.test(p) || isProtected(p))) { await skip(item, 'protected'); continue; }

    // 2. a link at or above a path: that path is left alone
    //    (delete and bin rows go on with their other paths; command and vacuum rows stop)
    const open = [];
    let linkHits = 0;
    for (const p of targets) {
      if (await linkAbove(p)) linkHits++; else open.push(p);
    }
    const perPath = type === 'delete' || type === 'recycle-entries';
    if (!open.length || (linkHits && !perPath)) { await skip(item, 'link', linkHits); continue; }
    const openKeys = new Set(open.map(key));

    // 2b. the same place under another spelling ("..", "./", a short 8.3 name, a dot at the end): judge the real name too
    if (open.some(p => realProtected(p))) { await skip(item, 'protected'); continue; }

    // 2d. the keep list ("항상 두기"): the row itself, or a kept place inside it
    if (keeps.length && isKept(item, keeps)) { await skip(item, 'kept'); continue; }

    // 2e. a duplicate goes only while the file it copies is still there with the same size
    if (item.category === 'duplicate' && item.original) {
      let same = false;
      try { const o = await fsp.stat(item.original); same = o.isFile() && o.size === Number(item.size); } catch { same = false; }
      if (!same) { await skip(item, 'changed'); continue; }
    }

    // 2c. Windows Security guards this folder: node and PowerShell are refused there and each try shows a notice
    if (cfaHit([...open, ...(item.action?.dbs || [])], cfa)) { await skip(item, 'guard'); continue; }

    // 3. the app is running
    if (isRunning(item, procs)) { await skip(item, 'running'); continue; }

    // 4. needs administrator
    if (item.admin && !elevated) {
      if (elevate === false) await skip(item, 'admin'); else adminRows.push(item);
      continue;
    }

    try {
      if (type === 'delete') {
        const recycle = willRecycle(item, recycleCheck);
        let sv = null;
        // 5. "check" rows: measure again
        if (item.verdict === 'check') {
          sv = await surveyAll(open);
          if (hasChanged(snapshotOf(item), sv)) { await skip(item, 'changed'); continue; }
        }
        if (recycle) {
          const why = item.tangled ? 'tangled' : quotaVerdict(open, sv, info, room);
          if (why && overQuota[item.id] !== 'delete') { await skip(item, why); continue; }
          if (!why) { sendRows.push({ item, units: sv.units, links: sv.links + linkHits, guards: sv.guards }); continue; }
          // over the limit and the user chose "delete now": falls through to a plain delete
        }
        const acc = newAcc();
        acc.links += linkHits;
        for (const p of open) await deleteTree(p, acc, { fix: fixFor(item, p) });
        await finish(item, 'delete', acc);
      } else if (type === 'command') {
        const before = (await survey(open[0])).size;
        const run = await runCommand(item.action.cmd, item.action.args || []);
        // the tool itself is not installed: remove the row's paths by hand when the rule allows it
        // (an "ok" row, so no Recycle Bin). A command that exists but fails stays an error.
        if (item.action.fallback === 'delete' && (run.error === 'not-found' || run.error === 'ENOENT')) {
          const paths = Array.isArray(item.paths) ? item.paths.map(norm) : [];
          if (!paths.length) { await skip(item, 'error'); continue; }
          const acc = newAcc();
          for (const p of paths) await deleteTree(p, acc);
          await finish(item, 'delete', acc, { extra: ' command-missing' });
          continue;
        }
        const after = (await survey(open[0])).size;
        const acc = newAcc();
        acc.freed = Math.max(0, before - after);
        if (run.code !== 0) acc.errors = 1;
        await finish(item, 'command', acc, { extra: run.code === 0 ? '' : ` exit=${run.error || run.code}` });
      } else if (type === 'vacuum') {
        const acc = newAcc();
        for (const db of open) await vacuumDb(db, acc);
        await finish(item, 'vacuum', acc);
      } else if (type === 'recycle-entries') {
        binRows.push({ item, openKeys, guardedKeys });
      } else if (type === 'foreign-bin') {
        const acc = newAcc();
        await emptyForeignBin(open[0], acc, item.tangled && fixOn);
        await finish(item, 'foreign-bin', acc);
      }
    } catch (e) {
      await skip(item, 'error');
    }
  }

  // 6a. one PowerShell call sends every unit, then the bin itself is read to confirm each one
  const sentNow = new Set();
  if (sendRows.length) {
    const flat = sendRows.flatMap(row => row.units.map(u => u.path));
    let sent;
    try { sent = await sendToRecycle(flat, { info }); } catch (e) {
      sent = flat.map(p => ({ path: p, verified: false, gone: false, code: null, error: String(e.message || e) }));
    }
    let n = 0;
    for (const row of sendRows) {
      const acc = newAcc();
      acc.links = row.links;
      acc.protected = row.guards || 0;
      let lost = 0, lostBytes = 0, stopped = 0;
      for (const u of row.units) {
        const r = sent[n++];
        if (r.verified) {
          sentNow.add(key(r.r)); sentNow.add(key(r.i));
          if (r.gone) { acc.freed += u.size; acc.files += Math.max(1, u.count); }
          else { acc.locked++; }                        // a record exists but part of it stayed behind
        } else if (r.gone && r.error !== 'missing') { lost++; lostBytes += u.size; acc.files += Math.max(1, u.count); }
        else if (r.error === 'missing') { /* already gone before we came */ }
        else if (r.error === 'stopped') { stopped++; acc.errors++; }      // held back after a loss, still on disk
        else if (r.code === 32 || r.code === 5 || r.code === 0x78) acc.locked++;
        else acc.errors++;
      }
      // Gone from the disk with no bin record: most likely deleted for good. Never reported as recycled:
      // the bytes count as freed, the row carries a partial "unverified" entry, and it is listed in unverified.
      if (lost) {
        res.unverified.push({ id: row.item.id, files: lost, size: lostBytes });
        res.freed += lostBytes;
        acc.unverified = lost;
      }
      const extra = (lost ? ` lost-bytes=${lostBytes}` : '') + (stopped ? ` recycle-stopped=${stopped}` : '');
      await finish(row.item, 'recycle', acc, { recycled: true, extra });
    }
  }

  // 6b. bin rows: only the listed $R/$I pairs, never anything sent during this run
  for (const { item, openKeys, guardedKeys } of binRows) {
    const acc = newAcc();
    try {
      for (const e of item.action.entries) {
        const r = norm(e.r), i = e.i ? norm(e.i) : null;
        if (guardedKeys?.has(key(r))) { acc.protected++; continue; }
        if (sentNow.has(key(r)) || (i && sentNow.has(key(i)))) { acc.errors++; continue; }
        // an entry that is itself a link (a recycled junction) is left for the bin's own "empty"
        if (!openKeys.has(key(r)) || (i && !openKeys.has(key(i)))) { acc.links++; continue; }
        const gone = await deleteTree(r, acc, { guard: false, fix: fixFor(item, r) });
        if (gone && i) await deleteTree(i, acc, { guard: false });
      }
      for (const s of item.action.strays || []) {
        const p = norm(s);
        if (guardedKeys?.has(key(p))) { acc.protected++; continue; }
        if (sentNow.has(key(p))) { acc.errors++; continue; }
        if (!openKeys.has(key(p))) { acc.links++; continue; }
        await dropStray(p, acc);
      }
      await finish(item, 'recycle-entries', acc);
    } catch { await skip(item, 'error'); }
  }

  // 4b. administrator rows: one elevated helper run for all of them
  if (adminRows.length) {
    let result = null, jobFile = null;
    try {
      jobFile = await writeJob(adminRows, { recycleCheck, overQuota, quotaOverride });
      const back = await runElevated(jobFile);
      if (back?.ok && back.result) result = back.result;
    } catch { result = null; }
    finally { if (jobFile) await cleanupJob(jobFile); }
    if (!result) {
      for (const item of adminRows) await skip(item, 'admin');
    } else {
      // the helper wrote its own log lines
      res.freed += result.freed || 0;
      res.recycled += result.recycled || 0;
      const doneIds = new Set(result.done || []);
      for (const s of result.skipped || []) res.skipped.push(s);
      for (const u of result.unverified || []) res.unverified.push(u);
      const seen = new Set([...(result.done || []), ...(result.skipped || []).map(s => s.id)]);
      for (const item of adminRows) {
        if (doneIds.has(item.id)) { res.done.push(item.id); emit(item, 'done', 0); }
        else if (seen.has(item.id)) emit(item, 'skipped', 0);
        else await skip(item, 'admin');
      }
    }
  }

  return res;
}
