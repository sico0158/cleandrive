// update-zip.mjs — looks into a downloaded zip before anything is unpacked, then unpacks it with the tar.exe of Windows.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isFile, mkerr, safeRel } from '../swap.mjs';

/** The first word of a .sha256 file ("<64 hex>  <file name>"), or ''. */
export function hashOfText(text) {
  const m = /^\uFEFF?\s*([0-9a-fA-F]{64})(?:\s|$)/.exec(String(text));
  return m ? m[1].toLowerCase() : '';
}

/** Names and sizes from the zip's own table of contents. */
export function readZipIndex(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) throw mkerr('EZIP', 'not a zip');
    const tail = Buffer.alloc(Math.min(size, 65557));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw mkerr('EZIP', 'not a zip');
    const total = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF || cdOff + cdSize > size) throw mkerr('EZIP', 'zip table broken');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const out = [];
    for (let i = 0, p = 0; i < total; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw mkerr('EZIP', 'zip table broken');
      const flags = cd.readUInt16LE(p + 8), nlen = cd.readUInt16LE(p + 28), elen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
      const name = cd.subarray(p + 46, p + 46 + nlen).toString(flags & 0x800 ? 'utf8' : 'latin1');
      out.push({ name, size: cd.readUInt32LE(p + 24), symlink: ((cd.readUInt32LE(p + 38) >>> 16) & 0xF000) === 0xA000 });
      p += 46 + nlen + elen + clen;
    }
    return out;
  } finally { fs.closeSync(fd); }
}

/** Throws when a name would leave the folder, is a link, or the whole is empty or far too big. */
export function checkZipNames(index, { maxFiles = 20000, maxTotal = 2 * 1024 ** 3 } = {}) {
  if (!index.length) throw mkerr('EZIP', 'empty zip');
  if (index.length > maxFiles) throw mkerr('EZIP', 'too many files');
  const seen = new Set();
  let total = 0;
  for (const e of index) {
    const n = e.name.endsWith('/') ? e.name.slice(0, -1) : e.name;
    if (!safeRel(n) || e.symlink) throw mkerr('EZIPNAME', `unsafe name: ${e.name.slice(0, 80)}`);
    if (seen.has(n.toLowerCase())) throw mkerr('EZIPNAME', `name twice: ${n.slice(0, 80)}`);
    seen.add(n.toLowerCase());
    total += e.size;
  }
  if (total > maxTotal) throw mkerr('EZIP', 'too big when unpacked');
}

/** System32\tar.exe reads zip files. (A tar found on PATH can be GNU tar, which does not.) */
export function extractZip(zip, dir, { timeoutMs = 300000 } = {}) {
  checkZipNames(readZipIndex(zip));
  const tar = path.join(process.env.SystemRoot || process.env.windir || 'C:/Windows', 'System32', 'tar.exe');
  if (!isFile(tar)) throw mkerr('ETAR', 'tar.exe missing');
  fs.mkdirSync(dir, { recursive: true });
  return new Promise((resolve, reject) => {
    const c = spawn(tar, ['-xf', zip, '-C', dir], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
    const t = setTimeout(() => { try { c.kill(); } catch { /* over */ } }, timeoutMs);
    c.on('error', (e) => { clearTimeout(t); reject(mkerr('ETAR', e.message)); });
    c.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(); else reject(mkerr('ETAR', `tar.exe ${code}: ${err.trim().split('\n')[0]}`)); });
  });
}
