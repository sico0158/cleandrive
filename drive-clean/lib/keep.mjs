// keep.mjs — "두는 목록": places the user chose to always keep. Saved per PC under homeDir() (outside
// the repository). A key is one of:
//   a path            – walk-found rows (unused, duplicate, leftover, temp, recycle) at or below it are hidden
//   "rule:<id>"       – that rule's row is hidden          "winapp2:<name>" likewise
//   "kind:<tag>"      – every row carrying that tag is hidden (installed-game, browser-cache, thumbcache …)
import fs from 'node:fs';
import path from 'node:path';
import { norm, key, isUnder, homeDir, expandEnv } from './paths.mjs';
import { pcConf } from './pcconf.mjs';

const PATH_CATEGORIES = new Set(['unused', 'duplicate', 'leftover', 'temp', 'recycle']);

function file() { return homeDir() + '/keep.json'; }

function seed() {
  const out = [];
  for (const k of pcConf().keepSeed) {
    const nk = normKey(expandEnv(k.key));
    if (!out.some(o => o.key.toLowerCase() === nk.toLowerCase())) out.push({ key: nk, label: k.label });
  }
  return out;
}

function normKey(k) { return /^(rule|kind|winapp2):/.test(k) ? k : norm(k); }

// keep.json is written by the screen's server and by keep-cli.mjs (the Explorer menu, one process per folder
// when several are picked). So: a write goes to a side file first and is renamed over keep.json (a reader never
// sees half a file), every read-change-write holds keep.lock, and a list that cannot be read is never
// replaced by the seed — only a missing keep.json starts from the seed.
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const LOCK_STALE_MS = 10000;

function readItems() {
  const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
  return Array.isArray(j.items) ? j.items : [];
}

/**
 * The list. Created from this PC's seed (pcconf.mjs: rules/pc.json and the state folder's pc.json) the first time.
 * A keep.json that is there but cannot be read is tried again a few times; still broken, the seed is used for
 * this call only and the file is left as it is.
 */
export function loadKeep() {
  for (let i = 0; i < 5; i++) {
    try { return readItems(); } catch (e) {
      if (e.code === 'ENOENT') {
        const items = seed();
        try { withLock(() => { if (!fs.existsSync(file())) save(items); }); } catch { return items; }   // never throws: delete.mjs reads this
        try { return readItems(); } catch { return items; }
      }
      sleepSync(40);
    }
  }
  return seed();
}

/** loadKeep for a change: a list that cannot be read stops the change (Error code "unreadable"). */
function loadForChange() {
  for (let i = 0; i < 5; i++) {
    try { return readItems(); } catch (e) {
      if (e.code === 'ENOENT') return seed();
      sleepSync(40);
    }
  }
  throw Object.assign(new Error('unreadable'), { code: 'unreadable' });
}

function save(items) {
  const f = file();
  const side = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(side, JSON.stringify({ version: 1, items }, null, 2));
  for (let i = 0; ; i++) {
    try { fs.renameSync(side, f); return; } catch (e) {
      // another process has keep.json open this very moment (Windows refuses the rename): try again shortly
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { try { fs.unlinkSync(side); } catch { /* gone */ } throw e; }
      sleepSync(25);
    }
  }
}

/** Run fn holding keep.lock (one writer at a time across processes). A lock older than 10 s is taken over. */
function withLock(fn) {
  const lock = homeDir() + '/keep.lock';
  let fd = null;
  for (let i = 0; fd === null; i++) {
    try { fd = fs.openSync(lock, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // a lock left by a dead process: moved aside under a name of our own, and dropped only when the one we
      // moved is still that old one (another process may have taken it over and made a fresh lock meanwhile)
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const aside = `${lock}.${process.pid}.old`;
          fs.renameSync(lock, aside);
          if (Date.now() - fs.statSync(aside).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(aside);
          else { try { fs.renameSync(aside, lock); } catch { fs.unlinkSync(aside); } }
          continue;
        }
      } catch { continue; }
      if (i >= 400) throw Object.assign(new Error('busy'), { code: 'busy' });      // about 10 s
      sleepSync(25);
    }
  }
  try { return fn(); } finally {
    try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(lock); } catch { /* gone */ }
  }
}

export function addKeep({ key: k, label }) {
  return withLock(() => {
    const items = loadForChange();
    const nk = normKey(k);
    if (!items.some(i => i.key.toLowerCase() === nk.toLowerCase())) items.push({ key: nk, label: label || nk });
    save(items);
    return items;
  });
}

export function removeKeep(k) {
  return withLock(() => {
    const low = String(k).toLowerCase();
    const items = loadForChange().filter(i => i.key.toLowerCase() !== low);
    save(items);
    return items;
  });
}

/** The path keys of the list (not rule: / kind: / winapp2: keys). */
export function keepPaths(keeps = loadKeep()) {
  return keeps.map(k => k.key).filter(k => !/^(rule|kind|winapp2):/.test(k));
}

/** Everything a row would remove: its paths, or its key path when it has none. */
function targetsOf(item) {
  const list = Array.isArray(item.paths) && item.paths.length ? item.paths : [item.keyPath];
  return list.filter(Boolean);
}

/** The kept place inside one of the row's targets (the row is a folder above it), or null. Any category. */
export function keptInside(item, keeps) {
  if (item.action?.type === 'uninstall-only') return null;
  const targets = targetsOf(item);
  for (const kk of keepPaths(keeps)) {
    if (targets.some(t => isUnder(kk, t))) return kk;
  }
  return null;
}

/** true when the row is covered by the list, or would take a kept place with it. */
export function isKept(item, keeps) {
  if (keptInside(item, keeps)) return true;
  for (const k of keeps) {
    const kk = k.key;
    if (kk.startsWith('kind:')) { if ((item.tags || []).includes(kk.slice(5))) return true; continue; }
    if (/^(rule|winapp2):/.test(kk)) { if (item.keepKey === kk) return true; continue; }
    if (item.keepKey && key(item.keepKey) === key(kk)) return true;
    if (PATH_CATEGORIES.has(item.category)) {
      if (isUnder(item.keyPath, kk)) return true;
      if ((item.paths || []).length && item.paths.every(p => isUnder(p, kk))) return true;
    }
  }
  return false;
}

/**
 * A folder typed in on the screen or sent from the Explorer menu → { key, label }.
 * Throws an Error whose code is "not-local" (not "X:/…" or "X:\\…"), "missing" or "not-folder".
 */
export function folderKey(p) {
  const fail = (code) => Object.assign(new Error(code), { code });
  const raw = String(p ?? '').trim().replace(/^"|"$/g, '');
  if (!/^[A-Za-z]:[\\/]/.test(raw)) throw fail('not-local');
  const s = norm(path.win32.resolve(raw));            // "D:/a/./b/../c" → "D:/a/c", the way scan paths are written
  let st;
  try { st = fs.statSync(s); } catch { throw fail('missing'); }
  if (!st.isDirectory()) throw fail('not-folder');
  return { key: s, label: s.length > 3 ? s.slice(s.lastIndexOf('/') + 1) : s };
}

/**
 * Add a folder from outside the screen (keep-cli.mjs) or typed in on it. Never starts the list again from the
 * seed: a keep.json that cannot be read stops it (Error code "unreadable"), another writer holding the lock too
 * long too ("busy").
 * → { added: bool, key, label }
 */
export async function addKeepFolder(p) {
  const { key: k, label } = folderKey(p);
  return withLock(() => {
    const items = loadForChange();
    const had = items.some(i => i.key.toLowerCase() === k.toLowerCase());
    if (!had) { items.push({ key: k, label }); save(items); }
    return { added: !had, key: k, label };
  });
}
