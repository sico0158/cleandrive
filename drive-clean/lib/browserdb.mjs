// browserdb.mjs — browser history databases that would shrink if compacted (read-only).
// The free part is read from the SQLite file header (page size at byte 16, free-list page count at byte 36),
// which is the same number as "PRAGMA freelist_count * page_size" but needs no database connection:
// opening a real profile database, even read-only, can create -wal/-shm files next to it and fails while
// the browser holds its lock. test/browserdb.test.mjs checks the header value against node:sqlite.
import fs from 'node:fs';
import { norm, expandEnv } from './paths.mjs';

const MIN_SIZE = 1024 * 1024;
const CHROMIUM_DBS = ['History', 'Favicons', 'Web Data', 'Top Sites', 'Shortcuts', 'Network Action Predictor'];
const FIREFOX_DBS = ['places.sqlite', 'favicons.sqlite', 'formhistory.sqlite'];

function browsers(local, roaming) {
  return [
    { browser: 'Chrome', kind: 'chromium', dir: local + '/Google/Chrome/User Data', procs: ['chrome.exe'] },
    { browser: 'Edge', kind: 'chromium', dir: local + '/Microsoft/Edge/User Data', procs: ['msedge.exe'] },
    { browser: 'Brave', kind: 'chromium', dir: local + '/BraveSoftware/Brave-Browser/User Data', procs: ['brave.exe'] },
    { browser: 'Whale', kind: 'chromium', dir: local + '/Naver/Naver Whale/User Data', procs: ['whale.exe'] },
    { browser: 'Firefox', kind: 'firefox', dir: roaming + '/Mozilla/Firefox/Profiles', procs: ['firefox.exe'] },
  ];
}

/** { size, pageSize, freePages } from a SQLite file header, or null when it is not a SQLite 3 file / unreadable. */
export async function readSqliteHeader(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(100);
    const { bytesRead } = await fh.read(buf, 0, 100, 0);
    if (bytesRead < 100 || buf.toString('latin1', 0, 16) !== 'SQLite format 3\u0000') return null;
    let pageSize = buf.readUInt16BE(16);
    if (pageSize === 1) pageSize = 65536;
    return { pageSize, freePages: buf.readUInt32BE(36) };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * @param opts.localAppData / opts.appData  other roots (tests)
 * @returns {Promise<Array<{browser:string, profile:string, db:string, size:number, freeBytes:number|null, procs:string[]}>>}
 */
export async function findBrowserDbs(opts = {}) {
  const local = norm(opts.localAppData || expandEnv('%LOCALAPPDATA%'));
  const roaming = norm(opts.appData || expandEnv('%APPDATA%'));
  const out = [];
  for (const b of browsers(local, roaming)) {
    let ents;
    try { ents = await fs.promises.readdir(b.dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;      // profile folders only, links not entered
      for (const name of (b.kind === 'chromium' ? CHROMIUM_DBS : FIREFOX_DBS)) {
        const db = b.dir + '/' + e.name + '/' + name;
        let st;
        try { st = await fs.promises.lstat(db); } catch { continue; }
        if (!st.isFile() || st.size < MIN_SIZE) continue;
        const h = await readSqliteHeader(db);
        if (h === null) {
          // unreadable (locked) keeps the row with an unknown gain; a file that is readable but not SQLite is dropped
          let readable = true;
          try { const fh = await fs.promises.open(db, 'r'); await fh.close(); } catch { readable = false; }
          if (readable) continue;
        }
        out.push({
          browser: b.browser, profile: e.name, db: norm(db), size: st.size,
          freeBytes: h ? Math.min(st.size, h.freePages * h.pageSize) : null,
          procs: [...b.procs],
        });
      }
    }
  }
  return out;
}
