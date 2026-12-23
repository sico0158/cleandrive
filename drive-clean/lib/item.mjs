// item.mjs — the one shape every found thing has (scanner makes it, deleter and screen read it).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { norm, key, driveOf, isUnder, userHome } from './paths.mjs';

const LETTER = { cache: 'c', installer: 'i', log: 'l', temp: 't', leftover: 'o', recycle: 'r', unused: 'u', duplicate: 'd' };

export function dateOf(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Build an item. `newest` is the newest file time in ms (0 when unknown).
 * verdict: "ok" (safe, starts checked, deleted outright) | "check" (starts unchecked, goes to the recycle bin).
 */
export function makeItem(o) {
  const keyPath = norm(o.keyPath);
  const id = (LETTER[o.category] || 'x') + '-' + crypto.createHash('sha1')
    .update(o.category + '|' + key(keyPath) + '|' + (o.idSalt || '')).digest('hex').slice(0, 10);
  const newest = Math.round(o.newest || 0);
  return {
    id,
    category: o.category,
    name: o.name,
    drive: o.drive || driveOf(keyPath),
    keyPath,
    paths: (o.paths || [keyPath]).map(norm),
    size: o.size || 0,
    count: o.count || 0,
    lastUsed: dateOf(o.lastUsedMs || newest),
    lastUsedMs: Math.round(o.lastUsedMs || newest) || null,
    verdict: o.verdict || 'check',
    admin: !!o.admin,
    procs: o.procs || [],
    running: false,
    action: o.action || { type: 'delete' },
    uninstall: o.uninstall || null,
    source: o.source || 'rules',
    tags: o.tags || [],
    keepKey: o.keepKey || keyPath,
    note: o.note || '',          // short extra label for the row (for example "목록 없는 찌꺼기")
    ruleId: o.ruleId || null,
    original: o.original ? norm(o.original) : null,   // duplicate rows: the same file that stays
    snapshot: { size: o.size || 0, newestMtimeMs: newest, count: o.count || 0 },
  };
}

async function firstFile(p, depth = 0) {
  let st;
  try { st = await fs.lstat(p); } catch (e) { return { err: e.code }; }
  if (st.isSymbolicLink()) return {};
  if (!st.isDirectory()) return { file: p };
  if (depth > 3) return {};
  let ents;
  try { ents = await fs.readdir(p, { withFileTypes: true }); } catch (e) { return { err: e.code }; }
  for (const e of ents) if (e.isFile()) return { file: p + '/' + e.name };
  for (const e of ents) {
    if (e.isDirectory() && !e.isSymbolicLink()) {
      const r = await firstFile(p + '/' + e.name, depth + 1);
      if (r.file || r.err) return r;
    }
  }
  return {};
}

/** Folders an ordinary user cannot change: Windows, both Program Files, another user's profile. */
function adminPlace(p) {
  const s = norm(p);
  for (const name of ['windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const root = process.env[name];
    if (root && isUnder(s, norm(root))) return true;
  }
  const m = key(s).match(/^[a-z]:\/users\/([^/]+)\//);
  if (m && !['public', 'default'].includes(m[1])) {
    const me = key(userHome()).match(/^[a-z]:\/users\/([^/]+)$/);
    if (me && me[1] !== m[1]) return true;
  }
  return false;
}

/**
 * Guess whether deleting these paths needs administrator rights. Nothing is opened for writing: a scan must never
 * ask Windows for write access to a user's file (Windows Security blocks that in protected folders and shows a notice).
 * The guess comes from where the path is and from whether its folder can be read.
 */
export async function needsAdmin(paths) {
  let denied = 0, ok = 0;
  for (const p of paths.slice(0, 3)) {
    if (adminPlace(p)) { denied++; continue; }
    const r = await firstFile(p);
    if (r.err === 'EPERM' || r.err === 'EACCES') denied++; else ok++;
  }
  return denied > 0 && ok === 0;
}
