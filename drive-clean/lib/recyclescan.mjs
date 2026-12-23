// recyclescan.mjs — what sits in each drive's recycle bin for this account, including leftovers that the
// recycle bin window does not show ($R… with no $I… index file) and index files left with nothing behind
// them ($I… with no $R…). Only the entries seen here are ever deleted; "empty recycle bin" is never used.
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { norm, sysTool } from './paths.mjs';
import { measure, MIN_DIR } from './walk.mjs';
import { makeItem, needsAdmin } from './item.mjs';
import { deadSids } from './acl.mjs';

let sidCache = null;
export function mySid() {
  if (sidCache) return sidCache;
  sidCache = new Promise(resolve => {
    execFile(sysTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, out) => {
      const m = String(out || '').match(/S-1-[0-9-]+/);
      resolve(m ? m[0] : null);
    });
  });
  return sidCache;
}

/** Read a $I index file: { size, deletedMs, original }. */
export async function readIndex(file) {
  try {
    const b = await fs.readFile(file);
    if (b.length < 24) return null;
    const version = Number(b.readBigInt64LE(0));
    const size = Number(b.readBigInt64LE(8));
    const ft = b.readBigInt64LE(16);
    const deletedMs = Number(ft / 10000n - 11644473600000n);
    let original = '';
    if (version >= 2 && b.length >= 28) {
      const chars = b.readInt32LE(24);
      original = b.subarray(28, 28 + chars * 2).toString('utf16le');
    } else original = b.subarray(24).toString('utf16le');
    original = original.replace(/\0.*$/s, '');
    return { size, deletedMs, original: norm(original) };
  } catch { return null; }
}

/**
 * Recycle bins on one drive that belong to accounts which are gone from this PC (an old Windows, a removed user).
 * The recycle bin window never shows them and emptying the bin leaves them. Bins of accounts that still exist
 * (another user of this PC, SYSTEM) are never listed: what is in them is theirs.
 * binRoot: "D:/$RECYCLE.BIN". opts.dead (tests): replaces deadSids().
 */
export async function foreignBins(binRoot, drive, mine, { dead = deadSids, elevated = false } = {}) {
  let names;
  try { names = await fs.readdir(binRoot); } catch { return []; }
  const me = String(mine || '').toUpperCase();
  const others = names.filter(n => /^S-1-/i.test(n) && n.toUpperCase() !== me);
  if (!me || !others.length) return [];
  const gone = await dead(others);
  const items = [];
  for (const n of others) {
    if (!gone.has(n)) continue;
    const p = `${norm(binRoot)}/${n}`;
    let st;
    try { st = await fs.lstat(p); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const m = await measure(p);
    if (!m.denied && m.size < 1024 * 1024) continue;       // only its desktop.ini is left
    const item = makeItem({
      category: 'recycle', name: `${drive} 드라이브 휴지통 (삭제된 계정)`, drive, keyPath: p, paths: [p],
      size: m.size, count: m.count, newest: m.newest, verdict: 'check', admin: !elevated,
      action: { type: 'foreign-bin', bin: p },
      source: 'recycle', keepKey: p, note: m.denied ? '크기 알 수 없음' : '휴지통에 표시 안 됨',
    });
    item.tangled = true;
    items.push(item);
  }
  return items;
}

// An index file ($I…) is a few hundred bytes: a header and the path the entry came from. Anything bigger is not one.
export const STRAY_MAX = 128 * 1024;
// A $I younger than this may belong to something Windows is sending to the bin right now (the $I is written first).
const STRAY_AGE_MS = 60 * 1000;

/**
 * Index files in one bin folder whose $R is gone: nothing can be restored from them, they are what is left
 * after the content was removed some other way. names: the folder listing. Returns [{ path, size, mtimeMs }].
 */
export async function strayIndexes(dir, names, { now = Date.now() } = {}) {
  const have = new Set(names.map(n => n.toUpperCase()));
  const out = [];
  for (const n of names) {
    const up = n.toUpperCase();
    if (!up.startsWith('$I') || up.length < 3 || have.has('$R' + up.slice(2))) continue;
    let st;
    try { st = await fs.lstat(`${dir}/${n}`); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > STRAY_MAX || now - st.mtimeMs < STRAY_AGE_MS) continue;
    out.push({ path: `${dir}/${n}`, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/** opts: { drives:["C","D"], onItem, elevated, since } — since: see ownBin */
export async function scanRecycle({ drives, onItem, elevated = false, since = 0 } = {}) {
  const sid = await mySid();
  const items = [];
  if (!sid) return items;
  await Promise.all((drives || []).map(async d => {
    try {
      for (const item of await foreignBins(`${d.toUpperCase()}:/$RECYCLE.BIN`, d.toUpperCase(), sid, { elevated })) {
        items.push(item); onItem && onItem(item);
      }
    } catch { /* this drive's other bins could not be read: the own bin below is still listed */ }
    for (const item of await ownBin(`${d.toUpperCase()}:/$RECYCLE.BIN/${sid}`, d.toUpperCase(), { elevated, since })) {
      items.push(item); onItem && onItem(item);
    }
  }));
  return items;
}

/**
 * The rows of one bin folder of this account. dir: "D:/$RECYCLE.BIN/<account id>".
 * opts.since: entries thrown away at or after this time (ms) are left out — the time the scan began, so that what
 *   was sent to the bin while the scan ran (rows can be removed before it ends) never shows up as "in the bin".
 * opts.now (tests): the time the age of an index file is measured from.
 */
export async function ownBin(dir, drive, { elevated = false, since = 0, now = Date.now() } = {}) {
  const items = [];
  let names;
  try { names = await fs.readdir(dir); } catch { return items; }
  const have = new Set(names.map(n => n.toUpperCase()));
  let paired = [];
  const orphans = [];
  for (const n of names) {
    const up = n.toUpperCase();
    if (!up.startsWith('$R')) continue;
    const iName = '$I' + n.slice(2);
    if (have.has(iName.toUpperCase())) paired.push({ r: `${dir}/${n}`, i: `${dir}/${iName}` });
    else orphans.push(`${dir}/${n}`);
  }
  const strays = await strayIndexes(dir, names, { now });
  const straySize = strays.reduce((a, s) => a + s.size, 0);
  // entries the recycle bin window shows
  let big = false;
  if (paired.length) {
    let size = 0, newest = 0;
    for (let k = 0; k < paired.length; k += 32) {
      await Promise.all(paired.slice(k, k + 32).map(async e => {
        const info = await readIndex(e.i);
        if (info) { e.size = info.size; e.deletedMs = info.deletedMs; e.original = info.original; }
      }));
    }
    if (since) paired = paired.filter(e => !(e.deletedMs >= since));
    for (const e of paired) { size += e.size || 0; if (e.deletedMs > newest) newest = e.deletedMs; }
    big = size >= 1024 * 1024;
    // a bin worth a row takes its leftover index files along: the row is "everything in this bin"
    if (big) {
      const item = makeItem({
        category: 'recycle', name: `${drive} 드라이브 휴지통`, drive,
        keyPath: dir, paths: [...paired.flatMap(e => [e.r, e.i]), ...strays.map(s => s.path)],
        size: size + straySize, count: paired.length + strays.length, newest, verdict: 'ok',
        admin: !elevated && await needsAdmin(paired.slice(0, 3).map(e => e.r)),
        action: { type: 'recycle-entries', entries: paired.map(e => ({ r: e.r, i: e.i })), strays: strays.map(s => s.path) },
        source: 'recycle', keepKey: dir, note: strays.length ? `${paired.length}개 · 기록만 남은 항목 ${strays.length}개` : `${paired.length}개`,
      });
      items.push(item);
    }
  }
  // index files with nothing behind them, in a bin too small for a row of its own: a row for them alone.
  // The few real entries of such a bin are not on it — they can still be restored and nobody asked to lose them.
  if (strays.length && !big) {
    items.push(makeItem({
      category: 'recycle', name: `${drive} 드라이브 휴지통 잔여 기록`, drive,
      keyPath: dir, idSalt: 'strays', paths: strays.map(s => s.path), size: straySize, count: strays.length,
      newest: Math.max(...strays.map(s => s.mtimeMs)), verdict: 'ok', admin: false,
      action: { type: 'recycle-entries', entries: [], strays: strays.map(s => s.path) },
      source: 'recycle', keepKey: dir + '#strays', note: `기록만 남은 항목 ${strays.length}개`,
    }));
  }
  // leftovers without an index file: big ones get their own row with a hint of what is inside
  const small = [];
  let smallSize = 0, smallNewest = 0, smallDenied = false;
  for (const p of orphans) {
    const m = await measure(p);
    if (!m.exists && !m.denied) continue;
    if (m.size >= MIN_DIR || m.denied) {
      let inside = [];
      try { inside = (await fs.readdir(p)).slice(0, 2); } catch { /* a file, or not readable */ }
      const item = makeItem({
        category: 'recycle', name: inside.length ? `휴지통 잔여 폴더 (${inside.join(', ')})` : '휴지통 잔여 항목',
        drive, keyPath: p, paths: [p], size: m.size, count: m.count, newest: m.newest, verdict: 'ok',
        admin: !elevated && (m.denied || await needsAdmin([p])),
        action: { type: 'recycle-entries', entries: [{ r: p, i: null }] },
        source: 'recycle', keepKey: p, note: '휴지통에 표시 안 됨',
      });
      items.push(item);
    } else if (m.size > 0) {
      small.push(p); smallSize += m.size; smallDenied = smallDenied || m.denied;
      if (m.newest > smallNewest) smallNewest = m.newest;
    }
  }
  if (small.length && smallSize >= 1024 * 1024) {
    const item = makeItem({
      category: 'recycle', name: `${drive} 드라이브 휴지통 잔여 소형 파일`, drive,
      keyPath: dir, idSalt: 'orphans', paths: small, size: smallSize, count: small.length, newest: smallNewest,
      verdict: 'ok', admin: !elevated && (smallDenied || await needsAdmin(small.slice(0, 3))),
      action: { type: 'recycle-entries', entries: small.map(p => ({ r: p, i: null })) },
      source: 'recycle', keepKey: dir + '#orphans', note: `휴지통에 표시 안 됨 ${small.length}개`,
    });
    items.push(item);
  }
  return items;
}
