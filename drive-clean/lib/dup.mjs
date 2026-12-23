// dup.mjs — "겹친 사본": files of 100MB or more with the same size whose first, middle and last 1MB are equal.
// The oldest (then shortest-path) file of a set is treated as the one to keep; the others become rows.
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { key, expandEnv, userHome } from './paths.mjs';
import { isProtected } from './protect.mjs';
import { makeItem } from './item.mjs';

export const DUP_MIN = 100 * 1024 * 1024;
const CHUNK = 1024 * 1024;

async function edgeHash(file, size) {
  let h;
  try { h = await fs.open(file, 'r'); } catch { return null; }
  try {
    const hash = crypto.createHash('sha1');
    const buf = Buffer.alloc(CHUNK);
    let r = await h.read(buf, 0, CHUNK, 0);
    hash.update(buf.subarray(0, r.bytesRead));
    r = await h.read(buf, 0, CHUNK, Math.max(0, size - CHUNK));
    hash.update(buf.subarray(0, r.bytesRead));
    if (size > 3 * CHUNK) {
      r = await h.read(buf, 0, CHUNK, Math.floor(size / 2));
      hash.update(buf.subarray(0, r.bytesRead));
    }
    return hash.digest('hex');
  } catch { return null; } finally { await h.close().catch(() => {}); }
}

/**
 * opts: { walks: Map<drive, walk>, skipZones:[lower-case paths] }
 * Program folders and Steam libraries are skipped: games ship equal data files on purpose.
 */
export async function findDuplicates({ walks, skipZones = [] }) {
  const zones = [
    ...skipZones, key(expandEnv('%ProgramFiles%')), key(expandEnv('%ProgramFiles(x86)%')),
    key(expandEnv('%ProgramData%')), key(userHome() + '/AppData'),
  ];
  // package stores keep one file under many names on purpose (and mostly as hard links)
  const STORE = /\/(node_modules|\.pnpm-store|\.pnpm|\.yarn|\.nuget|\.gradle|\.m2|\.cargo|site-packages)(\/|$)/;
  const inZone = k => STORE.test(k) || zones.some(z => k === z || k.startsWith(z + '/'));
  const bySize = new Map();
  for (const w of walks.values()) {
    const walkNode = (node, path) => {
      const base = path.endsWith('/') ? path : path + '/';
      if (inZone(key(path))) return;
      for (const f of node.f || []) {
        if (f[1] < DUP_MIN) continue;
        if (!bySize.has(f[1])) bySize.set(f[1], []);
        bySize.get(f[1]).push({ path: base + f[0], name: f[0], size: f[1], t: f[2] });
      }
      for (const c of node.k || []) walkNode(c, base + c.n);
    };
    walkNode(w.tree, w.root);
  }
  const items = [];
  for (const [size, files] of bySize) {
    if (files.length < 2) continue;
    const byHash = new Map();
    const seenFile = new Set();
    for (const f of files) {
      // two names of one file (hard link) are not copies: removing one frees nothing
      try {
        const st = await fs.stat(f.path, { bigint: true });
        const id = st.dev + ':' + st.ino;
        if (st.nlink > 1n) { if (seenFile.has(id)) continue; seenFile.add(id); }
      } catch { continue; }
      const h = await edgeHash(f.path, size);
      if (!h) continue;
      if (!byHash.has(h)) byHash.set(h, []);
      byHash.get(h).push(f);
    }
    for (const set of byHash.values()) {
      if (set.length < 2) continue;
      set.sort((a, b) => a.t - b.t || a.path.length - b.path.length);
      const original = set[0];
      for (const copy of set.slice(1)) {
        if (isProtected(copy.path)) continue;
        items.push(makeItem({ category: 'duplicate', name: copy.name, keyPath: copy.path, paths: [copy.path],
          size: copy.size, count: 1, newest: copy.t, verdict: 'check', source: 'walk',
          note: `같은 파일: ${original.path}`, original: original.path }));
      }
    }
  }
  items.sort((a, b) => b.size - a.size);
  return items;
}
