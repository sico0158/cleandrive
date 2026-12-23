// walk-worker.mjs — child process that reads one drive to the end (read only) and sends back a pruned
// folder tree. Forked by walk.mjs with UV_THREADPOOL_SIZE raised so many stat calls run at once.
// Message in:  { root, skip:[lower-case paths not entered], prot:[lower-case paths marked protected, not entered],
//                names:[lower-case folder names marked protected, not entered],
//                mark:[lower-case paths read as usual but flagged like protected ones], minDir, bigFile }
// Messages out: { type:'tick', files, dirs } every second, then { type:'done', tree, stats }.
import fs from 'node:fs/promises';

const LIMIT = 48;
let active = 0;
// The whole drive's frontier waits here (often a million entries or more), so taking one out must not
// move the rest: Array.shift() copies a large array each time, which made a big drive's read crawl for hours.
let waiting = [];
let head = 0;
function take() {
  if (active < LIMIT) { active++; return Promise.resolve(); }
  return new Promise(r => waiting.push(r));
}
function give() {
  if (head < waiting.length) {
    const n = waiting[head];
    waiting[head++] = undefined;
    if (head > 65536 && head * 2 > waiting.length) { waiting = waiting.slice(head); head = 0; }
    n();
  } else active--;
}

const stats = { files: 0, dirs: 0, errs: 0, links: 0, bytes: 0 };
let cfg = null;
let skip = new Set();
let prot = new Set();
let names = new Set();
let mark = new Set();   // read as usual, but flagged p: places the user chose to keep (files or folders)

// Node: { n:name, s:size, c:file count, m:newest ms, p:1 when something protected or unread is inside,
//         f:[[name,size,ms]] big files directly here, k:[child nodes worth keeping] }
async function visit(dir, name) {
  const node = { n: name, s: 0, c: 0, m: 0 };
  if (mark.size && mark.has(dir.toLowerCase())) node.p = 1;
  let ents;
  await take();
  try { ents = await fs.readdir(dir, { withFileTypes: true }); }
  catch { stats.errs++; node.p = 1; give(); return node; }
  give();
  stats.dirs++;
  const base = dir.endsWith('/') ? dir : dir + '/';
  const subs = [];
  const files = [];
  for (const e of ents) {
    if (e.isSymbolicLink()) { stats.links++; continue; }   // junctions too: never followed, never counted
    if (e.name.toLowerCase() === '.git') { node.p = 1; node.g = 1; continue; }
    if (e.isDirectory()) {
      const low = e.name.toLowerCase();
      const full = base + e.name;
      const lowFull = full.toLowerCase();
      if (names.has(low) || prot.has(lowFull)) { node.p = 1; continue; }
      if (skip.has(lowFull)) continue;
      subs.push([full, e.name]);
    } else if (e.isFile()) {
      if (mark.size && mark.has((base + e.name).toLowerCase())) node.p = 1;
      files.push(e.name);
    }
  }
  if (node.g) {            // a work folder (.git inside): do not read it, never list it
    return { n: name, s: 0, c: 0, m: 0, p: 1 };
  }
  const big = [];
  await Promise.all(files.map(async fn => {
    await take();
    try {
      const st = await fs.lstat(base + fn);
      const t = Math.max(st.mtimeMs, st.birthtimeMs || 0);
      node.s += st.size; node.c++;
      if (t > node.m) node.m = t;
      if (st.size >= cfg.bigFile) big.push([fn, st.size, Math.round(t)]);
      stats.files++; stats.bytes += st.size;
    } catch { stats.errs++; node.p = 1; }
    give();
  }));
  if (big.length) node.f = big;
  const kids = await Promise.all(subs.map(([full, nm]) => visit(full, nm)));
  const keep = [];
  for (const k of kids) {
    node.s += k.s; node.c += k.c;
    if (k.m > node.m) node.m = k.m;
    if (k.p) node.p = 1;
    if (k.s >= cfg.minDir || k.f || (k.k && k.k.length) ) keep.push(k);
    else if (k.p) keep.push({ n: k.n, s: k.s, c: k.c, m: k.m, p: 1 });
  }
  if (keep.length) node.k = keep;
  node.m = Math.round(node.m);
  return node;
}

process.on('message', async msg => {
  cfg = msg;
  skip = new Set(msg.skip || []);
  prot = new Set(msg.prot || []);
  names = new Set(msg.names || []);
  mark = new Set(msg.mark || []);
  const t0 = Date.now();
  const timer = setInterval(() => process.send({ type: 'tick', files: stats.files, dirs: stats.dirs }), 1000);
  try {
    const tree = await visit(msg.root, msg.root);
    clearInterval(timer);
    process.send({ type: 'done', tree, stats: { ...stats, sec: (Date.now() - t0) / 1000 } }, () => process.exit(0));
  } catch (e) {
    clearInterval(timer);
    process.send({ type: 'error', message: String(e && e.stack || e) }, () => process.exit(1));
  }
});
