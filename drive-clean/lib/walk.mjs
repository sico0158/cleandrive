// walk.mjs — reads whole drives (read only) in child processes and answers size questions about folders.
import { fork } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { norm, key, expandEnv } from './paths.mjs';
import { protectedRoots, protectedNames } from './protect.mjs';
import { keepPaths } from './keep.mjs';

export const MIN_DIR = 50 * 1024 * 1024;     // folders smaller than this are not kept in the tree
export const BIG_FILE = 20 * 1024 * 1024;    // files smaller than this are not kept one by one

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'walk-worker.mjs');

/**
 * Walk one drive root ("D:/"). Resolves { root, tree, stats }.
 * Never enters: junctions/links, Windows, System Volume Information, the recycle bin (read separately),
 * kept places (protect.mjs), work folders (.git), folders whose name is on the kept-names list.
 */
export function walkDrive(root, { onTick, signal } = {}) {
  const r = norm(root);
  const low = r.toLowerCase();
  const skip = [
    low + '$recycle.bin', low + 'system volume information', low + 'recovery', low + '$winreagent',
    low + 'config.msi', low + 'documents and settings', low + 'windows.old',
    key(expandEnv('%windir%')), key(expandEnv('%ProgramFiles%') + '/WindowsApps'),
  ];
  const prot = protectedRoots().map(x => key(x.path)).filter(p => p.startsWith(low));
  // kept places (두는 목록): the folders above one must never be offered as one whole row
  const mark = keepPaths().map(key).filter(p => p.startsWith(low));
  return new Promise((resolve, reject) => {
    const child = fork(WORKER, [], {
      env: { ...process.env, UV_THREADPOOL_SIZE: '24' },
      windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    child.on('message', m => {
      if (m.type === 'tick') onTick && onTick(m);
      else if (m.type === 'done') finish(resolve, { root: r, tree: m.tree, stats: m.stats });
      else if (m.type === 'error') finish(reject, new Error(m.message));
    });
    child.on('exit', code => finish(reject, new Error('walk worker ended: ' + code)));
    child.on('error', e => finish(reject, e));
    if (signal) signal.addEventListener('abort', () => { try { child.kill(); } catch { /* already gone */ } });
    child.send({ root: r, skip, prot, names: [...protectedNames()], mark, minDir: MIN_DIR, bigFile: BIG_FILE });
  });
}

/** Find the tree node for a path, or null when the walk did not keep it (too small / skipped). */
export function findNode(walk, p) {
  const s = norm(p);
  if (!walk || !key(s).startsWith(key(walk.root))) return null;
  const rest = s.slice(walk.root.length).split('/').filter(Boolean);
  let node = walk.tree;
  for (const part of rest) {
    const low = part.toLowerCase();
    const next = (node.k || []).find(c => c.n.toLowerCase() === low);
    if (!next) return null;
    node = next;
  }
  return node;
}

/**
 * Measure a folder or a file directly (for rule lines; fast because those are small next to a drive).
 * Returns { size, count, newest (ms), exists, denied (bool) }. Links are not followed.
 */
export async function measure(p, { maxFiles = 400000 } = {}) {
  const out = { size: 0, count: 0, newest: 0, exists: false, denied: false };
  let st;
  try { st = await fs.lstat(p); } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') out.denied = true; return out; }
  if (st.isSymbolicLink()) return out;
  out.exists = true;
  if (!st.isDirectory()) {
    out.size = st.size; out.count = 1; out.newest = Math.max(st.mtimeMs, st.birthtimeMs || 0);
    return out;
  }
  const stack = [norm(p)];
  while (stack.length && out.count < maxFiles) {
    const batch = stack.splice(0, 16);
    await Promise.all(batch.map(async d => {
      let ents;
      try { ents = await fs.readdir(d, { withFileTypes: true }); }
      catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') out.denied = true; return; }
      const files = [];
      for (const e of ents) {
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) stack.push(d + '/' + e.name); else files.push(e.name);
      }
      for (let i = 0; i < files.length; i += 64) {
        await Promise.all(files.slice(i, i + 64).map(async fn => {
          try {
            const s = await fs.lstat(d + '/' + fn);
            out.size += s.size; out.count++;
            const t = Math.max(s.mtimeMs, s.birthtimeMs || 0);
            if (t > out.newest) out.newest = t;
          } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') out.denied = true; }
        }));
      }
    }));
  }
  out.newest = Math.round(out.newest);
  return out;
}

/** Sum of measure() over several paths. */
export async function measureAll(paths) {
  const total = { size: 0, count: 0, newest: 0, exists: false, denied: false };
  for (const p of paths) {
    const m = await measure(p);
    total.size += m.size; total.count += m.count;
    if (m.newest > total.newest) total.newest = m.newest;
    total.exists = total.exists || m.exists; total.denied = total.denied || m.denied;
  }
  return total;
}
