// tempscan.mjs — temp folders: only things untouched for more than a day.
import fs from 'node:fs/promises';
import { norm, expandEnv, driveOf } from './paths.mjs';
import { isProtected } from './protect.mjs';
import { measure } from './walk.mjs';
import { makeItem } from './item.mjs';

const DAY = 24 * 3600 * 1000;
// Folders running tools may still use (kept even when old).
const LIVE = /^(claude|drive-clean)/i;

async function oldChildren(dir, now) {
  let ents;
  try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { return { denied: e.code === 'EPERM' || e.code === 'EACCES', list: [] }; }
  const list = [];
  let size = 0, count = 0, newest = 0, denied = false;
  for (let i = 0; i < ents.length; i += 24) {
    await Promise.all(ents.slice(i, i + 24).map(async e => {
      if (e.isSymbolicLink() || LIVE.test(e.name)) return;
      const p = norm(dir + '/' + e.name);
      if (isProtected(p)) return;
      const m = await measure(p);
      if (m.denied) denied = true;
      if (!m.exists) return;
      let t = m.newest;
      if (!t) { try { t = (await fs.lstat(p)).mtimeMs; } catch { return; } }   // empty folder: its own date
      if (now - t < DAY) return;
      list.push(p); size += m.size; count += m.count;
      if (t > newest) newest = t;
    }));
  }
  return { list, size, count, newest, denied };
}

/** opts: { drives:["C"], onItem, elevated } */
export async function scanTemp({ drives, onItem, elevated = false } = {}) {
  const want = new Set((drives || []).map(d => d.toUpperCase()));
  const now = Date.now();
  const places = [
    { dir: norm(expandEnv('%TEMP%')), name: '임시 파일', admin: false },
  ];
  const items = [];
  for (const pl of places) {
    if (want.size && !want.has(driveOf(pl.dir))) continue;
    const r = await oldChildren(pl.dir, now);
    if (!r.list.length || r.size < 1024 * 1024) continue;
    const item = makeItem({
      category: 'temp', name: pl.name, keyPath: pl.dir, paths: r.list,
      size: r.size, count: r.count, newest: r.newest, verdict: 'ok',
      admin: !elevated && (pl.admin || r.denied), source: 'temp', keepKey: pl.dir,
      note: `하루 넘은 것 ${r.list.length}개`,
    });
    items.push(item);
    onItem && onItem(item);
  }
  return items;
}
