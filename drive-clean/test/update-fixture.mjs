// update-fixture.mjs — small releases made from this working copy, and a stand-in for the GitHub releases address.
// Used by update.test.mjs and update-ui-check.mjs. Everything is made below the folder the caller gives; nothing leaves the PC.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.dirname(TOOL);
const PARTS = ['README.md', 'LICENSE', '드라이브 정리.wsf', 'docs/keep-folder.md', 'drive-clean/server.mjs', 'drive-clean/admin-helper.mjs', 'drive-clean/keep-cli.mjs',
  'drive-clean/start.cmd', 'drive-clean/swap.mjs', 'drive-clean/lib', 'drive-clean/ui', 'drive-clean/rules'];
export const EXE = '드라이브 정리.exe';
export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function copy(from, to) {
  if (fs.statSync(from).isDirectory()) { for (const n of fs.readdirSync(from)) copy(path.join(from, n), path.join(to, n)); return; }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}
export function list(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? list(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')])).sort();
}
/** path → sha256 of every file below dir (skip: top-level names to leave out). */
export const shaMap = (dir, skip = []) => Object.fromEntries(list(dir).filter(p => !skip.includes(p.split('/')[0])).map(p => [p, sha256(fs.readFileSync(path.join(dir, p)))]));

/** files.json for what is in the folder now. */
export function writeList(dir) {
  const files = list(dir).filter(p => p !== 'files.json' && p !== 'version.json' && !p.startsWith('.update-'));
  fs.writeFileSync(path.join(dir, 'files.json'), JSON.stringify(files.map(p => { const b = fs.readFileSync(path.join(dir, p)); return { path: p, size: b.length, sha256: sha256(b) }; }), null, 1));
}

/**
 * An unpacked release. extra: { path: text } on top; without: paths left out; edit(dir) runs before the file list is made.
 * node / exe: files put in as runtime/node.exe and the exe (without them the running node is used and no exe is started).
 */
export function makePackage(dir, version, { extra = {}, without = [], edit, node, exe, repo = 'example/cleandrive' } = {}) {
  for (const p of PARTS) if (!without.includes(p)) copy(path.join(ROOT, p), path.join(dir, p));
  if (node) { fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true }); fs.linkSync(node, path.join(dir, 'runtime', 'node.exe')); }
  if (exe) fs.copyFileSync(exe, path.join(dir, EXE));
  fs.writeFileSync(path.join(dir, 'LICENSES.md'), `licenses of ${version}\n`);
  for (const [p, text] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); }
  edit?.(dir);
  fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ name: 'cleandrive', package: 'cleandrive', version, platform: 'win-x64', repo, built: '2026-01-01T00:00:00Z', commit: '0000000' }, null, 1));
  writeList(dir);
  return dir;
}

/** <out>/cleandrive-<version>-win-x64.zip and its .sha256 → { zip, sum } */
export function zipPackage(dir, out, version) {
  fs.mkdirSync(out, { recursive: true });
  const zip = path.join(out, `cleandrive-${version}-win-x64.zip`);
  const tar = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
  const r = spawnSync(tar, ['-a', '-c', '-f', zip, '-C', dir, ...fs.readdirSync(dir).filter(n => !n.startsWith('.update-'))], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`tar ${r.status}: ${r.stderr}`);
  fs.writeFileSync(`${zip}.sha256`, `${sha256(fs.readFileSync(zip))}  ${path.basename(zip)}\n`);
  return { zip, sum: `${zip}.sha256` };
}

/** Zip with exactly these entries, stored: { name, data, mode } (to make names no zip program would write). */
export function rawZip(entries) {
  const local = [], central = [];
  let at = 0;
  for (const { name, data = '', mode = 0o100644, size } of entries) {
    const n = Buffer.from(name, 'utf8'), d = Buffer.from(data);
    const crc = crc32(d);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x800, 6); l.writeUInt32LE(crc, 14); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(size ?? d.length, 24); c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE((mode << 16) >>> 0, 38); c.writeUInt32LE(at, 42);
    local.push(l, n, d); central.push(c, n);
    at += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...local, cd, e]);
}
function crc32(b) { let c = ~0; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; }

const UNSAFE = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const opened = new Set();
export function closeAll() { for (const s of opened) { s.closeAllConnections(); s.close(); } opened.clear(); }
export async function listen(server) {
  opened.add(server);
  for (;;) {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    if (!UNSAFE.has(port)) return port;
    await new Promise(r => server.close(r));
  }
}

/**
 * Stand-in for api.github.com and the download host. mode (changeable while it runs):
 *   ok · none (404) · limit (403 with no requests left) · html · draft · nosum · silent (never answers) · slow (zip in small steps)
 */
export async function releaseServer({ version, zip, sum, mode = 'ok' }) {
  const s = { mode, version, zip, sum, asked: [], heads: [] };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    s.asked.push(req.url); s.heads.push(req.headers);
    if (s.mode === 'silent') return;
    if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(req.url)) {
      if (s.mode === 'none') { res.statusCode = 404; return res.end('{"message":"Not Found"}'); }
      if (s.mode === 'limit') { res.writeHead(403, { 'x-ratelimit-remaining': '0' }); return res.end('{}'); }
      if (s.mode === 'html') return res.end('<html>login</html>');
      const name = `cleandrive-${s.version}-win-x64.zip`;
      const url = (n) => `http://127.0.0.1:${port}/dl/${n}`;
      const assets = [{ name, size: s.zip ? fs.statSync(s.zip).size : 1000, browser_download_url: url(name) }];
      if (s.mode !== 'nosum') assets.push({ name: `${name}.sha256`, size: 90, browser_download_url: url(`${name}.sha256`) });
      return res.end(JSON.stringify({ tag_name: `v${s.version}`, draft: s.mode === 'draft', prerelease: false, assets }));
    }
    if (req.url.startsWith('/dl/')) {      // GitHub answers a download with a redirect to its storage host
      res.writeHead(302, { location: `http://127.0.0.1:${port}/store/${req.url.slice(4)}` });
      return res.end();
    }
    const file = req.url.endsWith('.sha256') ? s.sum : s.zip;
    if (!req.url.startsWith('/store/') || !file) { res.statusCode = 404; return res.end(); }
    const b = fs.readFileSync(file);
    res.writeHead(200, { 'content-length': b.length });
    if (s.mode !== 'slow' || file === s.sum) return res.end(b);
    let at = 0;
    const step = Math.max(1, b.length >> 7);
    const t = setInterval(() => { if (at >= b.length) { clearInterval(t); return res.end(); } res.write(b.subarray(at, at + step)); at += step; }, 150);
    res.on('close', () => clearInterval(t));
  });
  server.on('connection', c => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
  const port = await listen(server);
  return Object.assign(s, {
    port, url: `http://127.0.0.1:${port}`,
    env: { DRIVE_CLEAN_UPDATE_API: `http://127.0.0.1:${port}`, DRIVE_CLEAN_UPDATE_HOSTS: `127.0.0.1:${port}` },
    close: () => new Promise(r => { for (const c of sockets) c.destroy(); server.close(r); }),
  });
}
