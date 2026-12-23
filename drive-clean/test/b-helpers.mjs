// Shared by the delete / recycle / log tests. Everything they touch lives below
// temp/test-run/b-test (the only folder protect.mjs lets tests delete in).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const fsp = fs.promises;
const here = path.dirname(fileURLToPath(import.meta.url));

export const BT = path.resolve(here, '../../temp/test-run/b-test').replace(/\\/g, '/');

// Folders of one test run carry the process id, so two runs at the same time (another session, a mutation
// copy) never empty each other's folders or bin records.
const RUN_DIR = /^(?:delete|recycle|log)-(?:run|home)-(\d+)$/;
const RUN_IN_PATH = /\/(?:delete|recycle|log)-run-(\d+)(?:\/|$)/;

// The state folder's own pc.json for a test run: one folder name that is kept wherever it is (see lib/pcconf.mjs).
const PC_CONF = JSON.stringify({ '*': { protectNames: ['corpdata'] } });

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Point the tool at the test folders. Call before importing anything from lib/. */
export function setupEnv(name) {
  fs.mkdirSync(BT, { recursive: true });
  if (!fs.existsSync(BT + '/.drive-clean-test')) fs.writeFileSync(BT + '/.drive-clean-test', '');
  const home = `${BT}/${name}-home-${process.pid}`;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(home + '/pc.json', PC_CONF);
  process.env.DRIVE_CLEAN_HOME = home;
  process.env.DRIVE_CLEAN_TEST_ROOT = BT;
  process.env.DRIVE_CLEAN_NO_ELEVATE = '1';      // a UAC window must never open from a test
  return { home, work: `${BT}/${name}-run-${process.pid}` };
}

/** Remove this run's own folders, and folders left by runs whose process is gone. */
export async function endRun(env) {
  for (const d of [env.work, env.home]) await fsp.rm(d, { recursive: true, force: true, maxRetries: 3 });
  for (const n of await fsp.readdir(BT)) {
    const m = RUN_DIR.exec(n);
    if (m && !alive(Number(m[1]))) await fsp.rm(`${BT}/${n}`, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Empty and recreate a work folder (only ever a folder below BT). */
export async function freshDir(dir) {
  if (!dir.toLowerCase().startsWith(BT.toLowerCase() + '/')) throw new Error('not a test folder: ' + dir);
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  await fsp.mkdir(dir, { recursive: true });
  if (/-home-\d+$/.test(dir)) await fsp.writeFile(dir + '/pc.json', PC_CONF);   // an emptied state folder keeps its pc.json
  return dir;
}

/** Write files: { "a/b.txt": 1000 } (bytes) or { "a/b.txt": "text" }. Returns total bytes. */
export async function makeTree(root, files) {
  let total = 0;
  for (const [rel, v] of Object.entries(files)) {
    const full = `${root}/${rel}`;
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const data = typeof v === 'number' ? Buffer.alloc(v, 0x61) : Buffer.from(v, 'utf8');
    await fsp.writeFile(full, data);
    total += data.length;
  }
  return total;
}

/** Measure a tree the way a scan would (files only, links not followed). */
export async function snap(paths) {
  const out = { size: 0, count: 0, newestMtimeMs: 0 };
  const visit = async p => {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) {
      out.size += st.size; out.count++; out.newestMtimeMs = Math.max(out.newestMtimeMs, st.mtimeMs, st.birthtimeMs || 0);
      return;
    }
    for (const e of await fsp.readdir(p)) await visit(`${p}/${e}`);
  };
  for (const p of [].concat(paths)) await visit(p);
  return out;
}

/** Build an Item the way the scanner does. */
export async function makeItem(category, keyPath, extra = {}) {
  const paths = extra.paths || [keyPath];
  let s = { size: 0, count: 0, newestMtimeMs: 0 };
  try { s = await snap(paths); } catch { /* path may not exist for some cases */ }
  const id = category[0] + '-' + crypto.createHash('sha1').update(category + keyPath).digest('hex').slice(0, 10);
  return {
    id, category, name: path.basename(keyPath), drive: keyPath[0].toUpperCase(), keyPath, paths,
    size: s.size, count: s.count, lastUsed: null, verdict: 'ok', admin: false, procs: [], running: false,
    action: { type: 'delete' }, uninstall: null, source: 'rules', snapshot: s, ...extra,
  };
}

export async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

/**
 * Remove from the real Recycle Bin only the records these tests made: the original path is below `below`
 * (this run's work folder), or below a test run folder in BT whose process no longer exists.
 * Nothing else in the bin is touched. Returns how many pairs were removed.
 */
export async function cleanupBin(recycle, below) {
  if (!below || !below.toLowerCase().startsWith(BT.toLowerCase() + '/')) throw new Error('not a test folder: ' + below);
  const { recycleInfo, listBin } = recycle;
  const info = await recycleInfo([BT[0]]);
  const dir = info.drives[BT[0].toUpperCase()]?.binDir;
  if (!dir) return 0;
  let n = 0;
  for (const rec of await listBin(dir)) {
    const orig = rec.original.toLowerCase();
    if (!orig.startsWith(BT.toLowerCase() + '/')) continue;
    const mine = orig.startsWith(below.toLowerCase() + '/');
    const m = RUN_IN_PATH.exec(orig);
    const stale = m && !alive(Number(m[1]));
    if (!mine && !stale) continue;
    await fsp.rm(rec.r, { recursive: true, force: true, maxRetries: 3 });
    await fsp.rm(rec.i, { force: true });
    n++;
  }
  return n;
}
