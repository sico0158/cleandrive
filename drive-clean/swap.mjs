// swap.mjs — puts a checked new version in place of the program folder, tries it, and puts the old one back when it fails.
//
//   node swap.mjs --data <state folder> --pkg <program folder> --wait-pid <pid> --relaunch    do what updates/pending.json says
//   node swap.mjs --recover --data <state folder> --pkg <program folder>                      undo a swap that was cut off
//
// The server copies this file and a node.exe into <state>/updates/helper and starts them from there, so nothing in the
// program folder is in use while it is replaced. That is why this file imports node modules only.
//
// Order of a swap (each step may be the last one the PC lives through):
//   1 wait for the window's server to end (20 s)      5 updates/swap.json: from here on a cut-off swap is undone at the next start
//   2 check the new files again                       6 new files in place, files that are no longer part of it removed
//   3 refuse when a new file would cover a user file  7 self test of the new version in its real place
//   4 copy the current version to .update-prev        8 fine: note the result, drop swap.json · not fine: copy .update-prev back
// Only files on the package's own list (files.json) are replaced or removed; anything else in the folder stays.
// fs.rmSync and fs.cpSync end the process on paths with Korean letters in some Node 24 builds, so folders are walked by hand.
//
// Exit codes: 0 done or nothing to do, 1 failed (old version is back), 2 wrong use, 3 the server did not end,
//   --recover: 0 nothing left or undone, 5 a swap is running right now, 6 another window is open, 7 could not undo,
//   8 could not undo for the second time, 9 the record belongs to another folder
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const EXE_NAME = '드라이브 정리.exe';
export const META = ['version.json', 'files.json'];
export const PREV = '.update-prev', PREV_OLD = '.update-prev-old', PREV_NEW = '.update-prev-new';
const NEW_EXT = '.update-new', OLD_EXT = '.update-old';

// ---------------------------------------------------------------- files

export const mkerr = (code, message) => Object.assign(new Error(message || code), { code });
export const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
export const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
export function readJson(file, fallback = null) {
  try { const t = fs.readFileSync(file, 'utf8'); return JSON.parse(t.charCodeAt(0) === 0xFEFF ? t.slice(1) : t); } catch { return fallback; }
}
export const samePath = (a, b) => path.resolve(String(a || '.')).toLowerCase() === path.resolve(String(b || '.')).toLowerCase();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// a virus scanner holds a new file for a moment: Windows then answers EBUSY or EPERM
export function retry(fn, tries = 6) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      if (i >= tries - 1 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e;
      sleepSync(120 * (i + 1));
    }
  }
}

export function rmTree(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink()) { try { retry(() => fs.unlinkSync(p)); } catch { retry(() => fs.rmdirSync(p)); } return; }
  if (st.isDirectory()) { for (const n of fs.readdirSync(p)) rmTree(path.join(p, n)); retry(() => fs.rmdirSync(p)); return; }
  try { retry(() => fs.unlinkSync(p), 2); } catch (e) {
    if (e.code === 'ENOENT') return;
    fs.chmodSync(p, 0o666);              // a read-only file
    retry(() => fs.unlinkSync(p));
  }
}

export function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base)); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

export function sha256Of(file) {
  const h = crypto.createHash('sha256');
  const fd = retry(() => fs.openSync(file, 'r'));
  const b = Buffer.allocUnsafe(1 << 20);
  try { for (let n; (n = fs.readSync(fd, b, 0, b.length, null)) > 0;) h.update(b.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function flush(file) { const fd = retry(() => fs.openSync(file, 'r+'), 8); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

/** The whole text or the old file, never half of it, also when the power goes. */
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text); flush(tmp); retry(() => fs.renameSync(tmp, file)); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* not made */ } throw e; }
}
export const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 1) + '\n');
const drop = (file) => { try { retry(() => fs.unlinkSync(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } };

function copyFlush(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  retry(() => fs.copyFileSync(from, to));
  try { fs.chmodSync(to, 0o666); } catch { /* the copy is fine as it is */ }
  flush(to);
}

/** Copy next to the target, then rename over it. aside: a target that is running right now is renamed out of the way. */
function place(from, to, { aside = false } = {}) {
  const tmp = to + NEW_EXT;
  copyFlush(from, tmp);
  if (/\.(exe|wsf|cmd)$/i.test(to)) { try { fs.unlinkSync(`${tmp}:Zone.Identifier`); } catch { /* no "from the internet" mark */ } }
  try { if (fs.existsSync(to)) fs.chmodSync(to, 0o666); } catch { /* the rename tells */ }
  try { retry(() => fs.renameSync(tmp, to), aside ? 3 : 8); return; } catch (e) { if (!aside) { try { fs.unlinkSync(tmp); } catch { /* left over */ } throw e; } }
  let parked = to + OLD_EXT;
  for (let n = 2; n < 9 && fs.existsSync(parked); n++) { try { fs.unlinkSync(parked); } catch { parked = to + OLD_EXT + n; } }
  retry(() => fs.renameSync(to, parked));
  retry(() => fs.renameSync(tmp, to));
}

// ---------------------------------------------------------------- the package list

/** A relative path that stays inside the folder: no "..", drive, back-slash, ":" (streams) or names Windows would change. */
export function safeRel(p) {
  if (typeof p !== 'string' || !p || p.length > 400) return false;
  if (p.includes('\\') || p.includes(':') || p.startsWith('/')) return false;
  for (let i = 0; i < p.length; i++) if (p.charCodeAt(i) < 32) return false;
  return p.split('/').every(s => s && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !/[<>"|?*]/.test(s) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(s));
}
const at = (dir, rel) => path.join(dir, ...rel.split('/'));

/** files.json of a package folder as [{ path, size, sha256 }], or null when it is missing or not in order. */
export function readList(dir) {
  const j = readJson(path.join(dir, 'files.json'));
  if (!Array.isArray(j) || !j.length) return null;
  const seen = new Set();
  for (const f of j) {
    if (!f || !safeRel(f.path) || !Number.isInteger(f.size) || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
    const k = f.path.toLowerCase();
    if (seen.has(k) || META.includes(k) || k.startsWith('.update-')) return null;
    seen.add(k);
  }
  return j;
}

/** '' when every listed file is there with its size and hash (strict: and nothing else), otherwise what is wrong. */
export function checkTree(dir, { strict = false } = {}) {
  const list = readList(dir);
  if (!list || !readJson(path.join(dir, 'version.json'))) return 'files.json';
  for (const f of list) {
    const p = at(dir, f.path);
    let st;
    try { st = fs.lstatSync(p); } catch { return f.path; }
    if (!st.isFile() || st.size !== f.size || sha256Of(p) !== f.sha256) return f.path;
  }
  if (strict) {
    const known = new Set([...list.map(f => f.path.toLowerCase()), ...META]);
    const extra = walk(dir).find(p => !known.has(p.toLowerCase()));
    if (extra) return extra;
  }
  return '';
}

function rmEmptyDirs(root, rels) {
  const dirs = new Set();
  for (const r of rels) for (let d = path.posix.dirname(r); d && d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) { try { fs.rmdirSync(at(root, d)); } catch { /* not empty */ } }
}

// ---------------------------------------------------------------- who is running

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** The window's server of this state folder answers (a lock file left by a crash does not count). */
export function serverAlive(data) {
  const lock = readJson(path.join(data, 'server.lock'));
  if (!lock || lock.pid === process.pid || !pidAlive(lock.pid)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port: lock.port, path: '/api/ping', timeout: 1500 }, (res) => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => { try { resolve(JSON.parse(b).pid === lock.pid); } catch { resolve(false); } });
    });
    r.on('timeout', () => { r.destroy(); resolve(false); });
    r.on('error', () => resolve(false));
  });
}

/** Windows does not open the file of a running program for writing: that tells whether the helper is at work. */
export function helperBusy(data) {
  const exe = path.join(data, 'updates', 'helper', 'node.exe');
  if (samePath(exe, process.execPath)) return false;       // this is the helper
  for (let i = 0; i < 4; i++) {
    try { fs.closeSync(fs.openSync(exe, 'r+')); return false; } catch (e) { if (e.code === 'ENOENT') return false; }
    sleepSync(150);
  }
  return true;
}

// ---------------------------------------------------------------- self test

export const nodeOf = (pkg) => { const n = path.join(pkg, 'runtime', 'node.exe'); return isFile(n) ? n : process.execPath; };
const selftestSeconds = () => { const n = Number(process.env.DRIVE_CLEAN_SELFTEST_SEC); return n > 0 ? n : 15; };

/** Runs a version's own check without a window, on a throw-away state folder. → { ok, detail } */
export function selfTest(pkg, version, scratch) {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DRIVE_CLEAN_|NODE_)/i.test(k)));
    if (process.env.DRIVE_CLEAN_SELFTEST_SEC) env.DRIVE_CLEAN_SELFTEST_SEC = process.env.DRIVE_CLEAN_SELFTEST_SEC;
    Object.assign(env, { DIST_FIRSTRUN: '1', DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_UPDATE_NO_BOOT: '1' });
    let out = '', over = false;
    const end = (ok, detail) => { clearTimeout(t); try { rmTree(scratch); } catch { /* cleaned at the next start */ } resolve({ ok, detail }); };
    let child;
    const t = setTimeout(() => {
      over = true;
      if (child?.pid) spawnSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    }, selftestSeconds() * 1000);
    try {
      fs.mkdirSync(scratch, { recursive: true });
      child = spawn(nodeOf(pkg), [path.join(pkg, 'drive-clean', 'server.mjs'), '--selftest', scratch], { cwd: pkg, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return end(false, e.message); }
    const take = (d) => { if (out.length < 20000) out += d; };
    child.stdout.on('data', take); child.stderr.on('data', take);
    child.on('error', (e) => end(false, e.message));
    child.on('close', (code) => {
      const lines = out.trim().split(/\r?\n/);
      if (over) end(false, `no end in ${selftestSeconds()}s`);
      else if (code === 0 && lines.at(-1) === `SELFTEST OK ${version}`) end(true, '');
      else end(false, `exit ${code}: ${lines.slice(-2).join(' / ').slice(0, 300)}`);
    });
  });
}

// ---------------------------------------------------------------- swap

function logger(data) {
  return (m) => { try { fs.mkdirSync(path.join(data, 'updates'), { recursive: true }); fs.appendFileSync(path.join(data, 'updates', 'swap.log'), `${new Date().toISOString()} ${m}\n`); } catch { /* the log is an extra */ } };
}

/**
 * The record of a swap that lies in the program folder itself, next to the copies: from before the first replaced file until
 * the end. It goes along when the folder is moved or renamed; updates/swap.json only knows where the folder was.
 */
export const recordOf = (pkg) => path.join(pkg, PREV, 'swap.json');

/** A cut-off swap of this folder is not undone yet. A record of another folder does not count: that one has its own copy of it. */
export function unfinished(data, pkg) {
  const marker = path.join(data, 'updates', 'swap.json');
  if (fs.existsSync(recordOf(pkg))) return true;
  const m = fs.existsSync(marker) && readJson(marker, {});
  return !!m && (!m.pkgDir || samePath(m.pkgDir, pkg));
}

/** Backup folders as they should be when no swap is under way. A cut-off backup is dropped, the one before it comes back. */
export function tidyBackups(pkg) {
  const prev = path.join(pkg, PREV), old = path.join(pkg, PREV_OLD);
  if (fs.existsSync(recordOf(pkg))) return;       // not undone yet: every copy is needed
  rmTree(path.join(pkg, PREV_NEW));
  if (!isDir(old)) return;
  const v = (d) => readJson(path.join(d, 'version.json'))?.version;
  if (isDir(prev) && v(prev) !== v(pkg)) { rmTree(old); return; }     // the swap went through, only the clean-up was missing
  // same version twice: the copy is dropped only when nothing in the folder needs it any more
  if (isDir(prev) && checkTree(pkg) !== '' && walk(prev).some(r => !isFile(at(pkg, r)) || sha256Of(at(pkg, r)) !== sha256Of(at(prev, r)))) return;
  // renamed first: half removed under its own name it could pass for the copy of another version at the next start
  if (isDir(prev)) retry(() => fs.renameSync(prev, path.join(pkg, PREV_NEW)));
  retry(() => fs.renameSync(old, prev));
  rmTree(path.join(pkg, PREV_NEW));
}

/** Everything back as it was before the swap: files from the backup, new files gone. Untouched files are left alone. */
function restore(pkg, backup, tracked, placed) {
  if (!tracked.length || !isFile(path.join(backup, 'version.json')) || !tracked.every(r => safeRel(r) && isFile(at(backup, r)))) throw mkerr('ENOBACKUP', 'backup incomplete');
  for (const rel of tracked) {
    const from = at(backup, rel), to = at(pkg, rel), want = sha256Of(from);
    if (isFile(to) && sha256Of(to) === want) continue;
    place(from, to, { aside: true });
    if (sha256Of(to) !== want) throw mkerr('ERESTORE', rel);
  }
  const kept = new Set(tracked.map(r => r.toLowerCase()));
  const gone = placed.filter(r => safeRel(r) && !kept.has(r.toLowerCase()));
  for (const rel of placed) if (safeRel(rel)) drop(at(pkg, rel) + NEW_EXT);
  for (const rel of gone) drop(at(pkg, rel));
  rmEmptyDirs(pkg, gone);
}

async function swap({ data, pkg, pending, log, fault }) {
  const U = path.join(data, 'updates'), marker = path.join(U, 'swap.json');
  const prev = path.join(pkg, PREV), old = path.join(pkg, PREV_OLD), fresh = path.join(pkg, PREV_NEW);
  const undo = pending.action === 'rollback';
  const no = (reason, detail = '', rolledBack = false) => { log(`${reason} ${detail}`); return { ok: false, rolledBack, reason, detail }; };
  tidyBackups(pkg);

  let src = undo ? prev : path.resolve(String(pending.stagedDir || ''));
  if (!undo && !samePath(path.dirname(src), path.join(U, 'staged'))) return no('staged', 'not in the staged folder');
  const bad = checkTree(src);
  if (bad) return no('staged', bad);
  if (readJson(path.join(src, 'version.json')).version !== pending.version) return no('staged', 'version');
  const now = readList(pkg), next = readList(src);
  if (!now) return no('package', 'files.json');
  const mine = new Set([...now.map(f => f.path.toLowerCase()), ...META]);
  const theirs = next.find(f => !mine.has(f.path.toLowerCase()) && fs.existsSync(at(pkg, f.path)));
  if (theirs) return no('conflict', theirs.path);

  const placed = [...next.map(f => f.path), ...META];
  const tracked = [...now.map(f => f.path), ...META].filter(r => isFile(at(pkg, r)));
  const record = { state: 'swapping', pkgDir: pkg, backupDir: prev, action: pending.action, from: pending.from, to: pending.version, tracked, placed, tries: 0, at: Date.now() };
  try {
    for (const rel of tracked) {
      copyFlush(at(pkg, rel), at(fresh, rel));
      if (fault === 'die-backup') process.exit(99);
      if (sha256Of(at(pkg, rel)) !== sha256Of(at(fresh, rel))) throw mkerr('EBACKUP', rel);
    }
    writeJson(path.join(fresh, 'swap.json'), record);       // there at the moment the copies are
    if (isDir(prev)) { rmTree(old); retry(() => fs.renameSync(prev, old)); }
    retry(() => fs.renameSync(fresh, prev));
  } catch (e) {
    try { rmTree(fresh); tidyBackups(pkg); } catch { /* tidied at the next start */ }
    return no('backup', e.message);
  }
  if (undo) src = old;
  try { writeJson(marker, record); } catch (e) { drop(recordOf(pkg)); return no('backup', e.message); }       // nothing was replaced yet

  let reason = '', detail = '';
  try {
    for (const [n, rel] of placed.entries()) {
      place(at(src, rel), at(pkg, rel));
      if (n === placed.length >> 1) { if (fault === 'die') process.exit(99); if (fault === 'copy') throw new Error('fault: copy'); }
    }
    const keep = new Set(placed.map(r => r.toLowerCase()));
    const gone = tracked.filter(r => !keep.has(r.toLowerCase()));
    for (const rel of gone) drop(at(pkg, rel));
    rmEmptyDirs(pkg, gone);
  } catch (e) { reason = 'copy'; detail = e.message; }
  if (!reason) {
    const t = await selfTest(pkg, pending.version, path.join(U, `selftest-${process.pid}`));
    if (!t.ok) { reason = 'selftest'; detail = t.detail; }
  }
  if (reason) {
    log(`${reason}: ${detail} → back to ${pending.from}`);
    try { restore(pkg, prev, tracked, placed); } catch (e) { return no('restore', `${reason}, ${e.message}`); }    // swap.json stays: the next start tries again
    return { ok: false, rolledBack: true, reason, detail };
  }
  return { ok: true, rolledBack: false, reason: '', detail: '' };
}

/** Do what updates/pending.json says. → { code, result } */
export async function runSwap({ data, pkg, waitPid = 0, relaunch = false, fault = process.env.DRIVE_CLEAN_SWAP_FAULT || '', waitMs = 20000 }) {
  data = path.resolve(data); pkg = path.resolve(pkg);
  const U = path.join(data, 'updates'), log = logger(data);
  const pendingFile = path.join(U, 'pending.json'), marker = path.join(U, 'swap.json');
  const pending = readJson(pendingFile);
  if (!pending || !samePath(pending.pkgDir, pkg)) return { code: 0, result: null };
  log(`${pending.action} ${pending.from} → ${pending.version} in ${pkg}`);

  let r, gone = false;
  for (const t0 = Date.now(); !gone && Date.now() - t0 < waitMs;) { gone = !pidAlive(waitPid) && !(await serverAlive(data)); if (!gone) await sleep(150); }
  try {
    if (!gone) r = { ok: false, rolledBack: false, reason: 'running', detail: '' };
    else if (unfinished(data, pkg)) r = { ok: false, rolledBack: false, reason: 'unfinished', detail: '' };
    else r = await swap({ data, pkg, pending, log, fault });
  } catch (e) { log(e.stack || String(e)); r = { ok: false, rolledBack: false, reason: 'error', detail: String(e.message || e).slice(0, 200) }; }

  const result = { ok: r.ok, action: pending.action, from: pending.from, to: pending.version, rolledBack: r.rolledBack, reason: r.reason, detail: r.detail, at: Date.now(), acked: false };
  try { writeJson(path.join(U, 'last-swap.json'), result); } catch (e) { log(`last-swap: ${e.message}`); }
  if (r.ok || r.rolledBack) { drop(recordOf(pkg)); drop(marker); }
  try { drop(pendingFile); } catch (e) { log(`pending: ${e.message}`); }
  try {
    if (r.ok || r.rolledBack) tidyBackups(pkg);
    if (r.ok || r.reason === 'selftest' || r.reason === 'staged') { const s = path.join(U, 'staged', String(pending.version)); if (safeRel(String(pending.version))) rmTree(s); }
  } catch (e) { log(`clean-up: ${e.message}`); }
  log(r.ok ? 'done' : `failed: ${r.reason}`);
  if (relaunch && gone) startProgram(pkg, log, pending.node);
  return { code: r.ok ? 0 : r.reason === 'running' ? 3 : 1, result };
}

// node: the one the window ran on (a copy without runtime/); the helper's own node.exe would keep its folder in use
function startProgram(pkg, log, node) {
  const env = { ...process.env };
  delete env.DRIVE_CLEAN_SWAP_FAULT; delete env.DRIVE_CLEAN_LAUNCHER;
  const exe = path.join(pkg, EXE_NAME);
  const own = path.join(pkg, 'runtime', 'node.exe');
  const [file, args] = isFile(exe) ? [exe, []] : [isFile(own) ? own : isFile(String(node)) ? node : process.execPath, [path.join(pkg, 'drive-clean', 'server.mjs')]];
  try {
    const c = spawn(file, args, { cwd: pkg, env, detached: true, stdio: 'ignore', windowsHide: file !== exe });
    c.on('error', e => log(`start: ${e.message}`));
    c.unref();
  } catch (e) { log(`start: ${e.message}`); }
}

// ---------------------------------------------------------------- a swap that was cut off

/** A record, or null when it is not there or not readable (one that is held for a moment is asked again). */
function readRecord(file) {
  let m = null;
  try { m = JSON.parse(retry(() => fs.readFileSync(file, 'utf8'))); } catch { /* missing or damaged */ }
  return m && typeof m === 'object' && !Array.isArray(m) && Array.isArray(m.tracked) && m.tracked.length ? m : null;
}
/** The record made up from the copies, when the written one is damaged: what the version before had comes back. */
function fromCopies(pkg) {
  const prev = path.join(pkg, PREV), names = (dir) => (readList(dir) || []).map(f => f.path);
  const list = names(prev), tracked = list.length ? [...list, ...META] : [];       // no list: nothing is known, nothing is touched (restore refuses)
  return { action: 'apply', from: readJson(path.join(prev, 'version.json'))?.version || '', to: '', tracked, placed: names(pkg), tries: Number(readJson(recordOf(pkg))?.tries) || 0, at: 0 };
}

/**
 * What a start of the program does about updates/swap.json. → { state, ... }
 *   none · applying (the helper is at work) · busy (another window is open) · recovered · failed { tries }
 *   other { pkgDir } (another folder's record) · other-gone { pkgDir } (that folder is no more: the record is removed;
 *   moved to another place it is still undone there, from the record in its .update-prev)
 *   cleared (put back failed twice, but the folder is a whole version again, unpacked anew: the record is removed)
 */
export async function recover({ data, pkg }) {
  data = path.resolve(data); pkg = path.resolve(pkg);
  const U = path.join(data, 'updates'), marker = path.join(U, 'swap.json'), pendingFile = path.join(U, 'pending.json'), log = logger(data);
  const own = recordOf(pkg), here = fs.existsSync(own);
  if (!here && !fs.existsSync(marker) && !fs.existsSync(pendingFile)) return { state: 'none' };
  if (helperBusy(data)) return { state: 'applying' };
  const home = readRecord(marker);
  const m = here ? readRecord(own) || (home && samePath(home.pkgDir, pkg) ? home : fromCopies(pkg)) : home;
  const note = (o) => writeJson(path.join(U, 'last-swap.json'), { ok: false, rolledBack: false, reason: 'interrupted', detail: '', at: Date.now(), acked: false, ...o });
  if (!m) {
    // the helper ended before it changed anything
    const p = readJson(pendingFile);
    if (p && samePath(p.pkgDir, pkg)) note({ action: p.action, from: p.from, to: p.version });
    drop(marker); drop(pendingFile);
    return { state: 'none' };
  }
  if (!here && !samePath(m.pkgDir, pkg)) {
    // still there, or on a drive that is not connected now
    if (isFile(path.join(String(m.pkgDir), EXE_NAME)) || !isDir(path.parse(path.resolve(String(m.pkgDir))).root)) return { state: 'other', pkgDir: m.pkgDir };
    log(`record of a folder that is gone: ${m.pkgDir}`);
    drop(marker); drop(pendingFile);
    return { state: 'other-gone', pkgDir: m.pkgDir };
  }
  if (await serverAlive(data)) return { state: 'busy' };
  // the record of the state folder goes when it tells of the same swap (or cannot be read); one of another folder stays
  const mine = !home || samePath(home.pkgDir, pkg) || home.at === m.at;
  const close = () => { drop(own); if (mine) drop(marker); drop(pendingFile); };
  const tries = Number(m.tries) || 0;
  if (tries >= 2 && checkTree(pkg) === '') {
    log('put back failed before, the folder is whole now: record removed');
    close();
    return { state: 'cleared' };
  }
  try {
    restore(pkg, path.join(pkg, PREV), Array.isArray(m.tracked) ? m.tracked : [], Array.isArray(m.placed) ? m.placed : []);
    note({ action: m.action, from: m.from, to: m.to, rolledBack: true });
    close();
    try { tidyBackups(pkg); } catch (e) { log(`clean-up: ${e.message}`); }
    log(`cut-off swap undone, back to ${m.from}`);
    return { state: 'recovered', from: m.from, to: m.to };
  } catch (e) {
    log(`undo failed (${tries + 1}): ${e.message}`);
    for (const f of [here && own, home && mine && marker]) if (f) try { writeJson(f, { ...m, tries: tries + 1 }); } catch { /* counted next time */ }
    return { state: 'failed', tries: tries + 1 };
  }
}

/** Files renamed out of the way while they were running, and half copies. Called at a normal start. */
export function sweep(pkg) {
  const dirs = new Set(['']);
  for (const f of readList(pkg) || []) dirs.add(path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path));
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(d ? at(pkg, d) : pkg); } catch { continue; }
    for (const n of names) if (/\.update-(new|old[0-9]?)$/.test(n)) { try { fs.unlinkSync(path.join(d ? at(pkg, d) : pkg, n)); } catch { /* still running: next time */ } }
  }
}

// ---------------------------------------------------------------- command line

async function main(argv) {
  const get = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : ''; };
  const data = get('data'), pkg = get('pkg');
  if (!data || !pkg) { console.error('node swap.mjs --data <state folder> --pkg <program folder> [--wait-pid <pid>] [--relaunch] | --recover'); return 2; }
  if (argv.includes('--recover')) {
    const r = await recover({ data, pkg });
    console.log(JSON.stringify(r));
    return { applying: 5, busy: 6, other: 9 }[r.state] || (r.state === 'failed' ? (r.tries >= 2 ? 8 : 7) : 0);
  }
  return (await runSwap({ data, pkg, waitPid: Number(get('wait-pid')) || 0, relaunch: argv.includes('--relaunch') })).code;
}

const isMain = (() => { try { return !!process.argv[1] && samePath(fs.realpathSync(process.argv[1]), fs.realpathSync(fileURLToPath(import.meta.url))); } catch { return false; } })();
if (isMain) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e?.stack || e); process.exitCode = 1; });
