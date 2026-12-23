// extra.mjs — rows that come from the shared community rule list (Winapp2, read at run time and never
// stored in the repository) and from browser history databases that can be compacted.
import fs from 'node:fs/promises';
import { norm, key, driveOf, homeDir } from './paths.mjs';
import { isProtected } from './protect.mjs';
import { measure } from './walk.mjs';
import { coveredByRules } from './rules.mjs';
import { makeItem, needsAdmin } from './item.mjs';
import { loadWinapp2, matchWinapp2, expandTargets, holdsDb } from './winapp2.mjs';
import { findBrowserDbs } from './browserdb.mjs';

const MIN_ROW = 1024 * 1024;
const CAT = { cache: 'cache', log: 'log', temp: 'temp' };

async function childrenOf(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter(e => !e.isSymbolicLink()).map(e => norm(dir + '/' + e.name));
  } catch { return []; }
}

async function sizeOfFiles(files) {
  let size = 0, newest = 0, count = 0;
  for (let i = 0; i < files.length; i += 64) {
    await Promise.all(files.slice(i, i + 64).map(async f => {
      try {
        const st = await fs.lstat(f);
        size += st.size; count++;
        const t = Math.max(st.mtimeMs, st.birthtimeMs || 0);
        if (t > newest) newest = t;
      } catch { /* gone or locked: not counted */ }
    }));
  }
  return { size, newest, count };
}

/**
 * Rows from the community list. Our own rule rows win when both name the same place.
 * Returns { items, info:{ source, date, entries, matched } }.
 */
export async function scanWinapp2({ drives, ruleItems = [], elevated = false, fetchIfOld = true } = {}) {
  const lib = await loadWinapp2({ home: homeDir(), fetchIfOld });
  const info = { source: lib.source, date: lib.date || null, entries: (lib.entries || []).length, matched: 0 };
  if (!lib.entries || !lib.entries.length) return { items: [], info };
  const rows = await matchWinapp2(lib.entries);
  info.matched = rows.length;
  const want = new Set((drives || []).map(d => d.toUpperCase()));
  const claimed = new Set();
  const items = [];
  for (const row of rows) {
    const cat = CAT[row.category];
    if (!cat) continue;
    const byDrive = new Map();
    for (const t of row.targets) {
      const d = driveOf(t.dir);
      if (want.size && !want.has(d)) continue;
      if (isProtected(t.dir) || claimed.has(key(t.dir))) continue;
      if (coveredByRules([t.dir], ruleItems)) continue;
      if (!byDrive.has(d)) byDrive.set(d, []);
      byDrive.get(d).push(t);
    }
    for (const [drive, targets] of byDrive) {
      const paths = [];
      let size = 0, count = 0, newest = 0, denied = false;
      for (const t of targets) {
        const whole = t.patterns.some(p => p === '*.*' || p === '*') && t.recurse;
        // a kept place or a database folder inside: never remove the folder as one piece, list the files instead
        // (expandTargets leaves database folders and their log files alone)
        const touched = (row.excludes || []).some(x => key(x).startsWith(key(t.dir))) || (t.db ?? await holdsDb(t.dir));
        if ((t.removeSelf || whole) && !touched) {
          const list = t.removeSelf ? [t.dir] : await childrenOf(t.dir);
          for (const p of list) {
            if (isProtected(p)) continue;
            const m = await measure(p);
            paths.push(p); size += m.size; count += m.count; denied = denied || m.denied;
            if (m.newest > newest) newest = m.newest;
          }
        } else {
          const files = (await expandTargets([t], row.excludes)).filter(f => !isProtected(f));
          const s = await sizeOfFiles(files);
          paths.push(...files); size += s.size; count += s.count;
          if (s.newest > newest) newest = s.newest;
        }
      }
      if (size < MIN_ROW || !paths.length) continue;
      for (const t of targets) claimed.add(key(t.dir));
      let name = row.name.replace(/\s*\*\s*$/, '');
      // our own list already shows a row of this name: this one is what the shared list adds to it
      if (ruleItems.some(r => r.name === name && r.drive === drive)) name += ' (기타)';
      items.push(makeItem({
        category: cat, name, drive, keyPath: targets[0].dir, paths, size, count, newest,
        verdict: row.warning || row.sure === false ? 'check' : 'ok', procs: row.procs || [], tags: row.tags || [],
        source: 'winapp2', keepKey: 'winapp2:' + name, idSalt: 'winapp2:' + name,
        admin: !elevated && (denied || await needsAdmin(paths)),
      }));
    }
  }
  return { items, info };
}

/** One row per browser: history databases whose unused pages can be given back (VACUUM, nothing is lost). */
export async function scanBrowserDbs({ drives } = {}) {
  const want = new Set((drives || []).map(d => d.toUpperCase()));
  const byBrowser = new Map();
  for (const d of await findBrowserDbs()) {
    if (!d.freeBytes || isProtected(d.db)) continue;
    if (want.size && !want.has(driveOf(d.db))) continue;
    if (!byBrowser.has(d.browser)) byBrowser.set(d.browser, []);
    byBrowser.get(d.browser).push(d);
  }
  const items = [];
  for (const [browser, dbs] of byBrowser) {
    const free = dbs.reduce((a, d) => a + d.freeBytes, 0);
    if (free < MIN_ROW) continue;
    const paths = dbs.map(d => norm(d.db));
    let newest = 0;
    for (const p of paths) { try { const t = (await fs.lstat(p)).mtimeMs; if (t > newest) newest = t; } catch { /* locked */ } }
    items.push(makeItem({
      category: 'cache', name: `${browser} 기록 DB 압축`, keyPath: paths[0].replace(/\/[^/]+$/, ''), paths,
      size: free, count: dbs.length, newest, verdict: 'ok',
      procs: [...new Set(dbs.flatMap(d => d.procs || []))], tags: ['browser-db'], source: 'browserdb',
      keepKey: 'rule:browser-db-' + browser.toLowerCase(), idSalt: 'vacuum',
      action: { type: 'vacuum', dbs: paths }, note: `DB ${dbs.length}개`,
    }));
  }
  return items;
}
