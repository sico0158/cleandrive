// build.mjs — builds "드라이브 정리.exe" with the C# compiler that comes with Windows (.NET Framework 4). No download, no SDK.
//
//   node drive-clean/launcher/build.mjs [--version 1.2.3] [--out <folder>]
//
// Version: --version, otherwise "version" of dist.json in the repository root, otherwise 0.0.0. Output: launcher/bin/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXE = '드라이브 정리.exe';

export function findCsc(windir = process.env.SystemRoot || 'C:/Windows') {
  for (const f of ['Framework64', 'Framework']) {
    const root = path.join(windir, 'Microsoft.NET', f);
    let names = [];
    try { names = fs.readdirSync(root).filter(n => /^v4\./.test(n)).sort().reverse(); } catch { continue; }
    for (const n of names) { const exe = path.join(root, n, 'csc.exe'); if (fs.existsSync(exe)) return exe; }
  }
  return null;
}

function versionOf() {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'dist.json'), 'utf8')).version; } catch { return '0.0.0'; }
}

/** → path of the exe. Throws with the compiler's own text. */
export function build({ version = versionOf(), out = path.join(HERE, 'bin') } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version: ${version}`);
  const csc = findCsc();
  if (!csc) throw new Error('csc.exe not found (.NET Framework 4)');
  fs.mkdirSync(out, { recursive: true });
  const exe = path.join(out, EXE);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-clean-build-'));
  try {
    const info = path.join(tmp, 'AssemblyInfo.cs');
    fs.writeFileSync(info, `using System.Reflection;
[assembly: AssemblyTitle("드라이브 정리")]
[assembly: AssemblyProduct("드라이브 정리")]
[assembly: AssemblyVersion("${version}.0")]
[assembly: AssemblyFileVersion("${version}.0")]
[assembly: AssemblyInformationalVersion("${version}")]
`);
    const r = spawnSync(csc, ['/nologo', '/target:winexe', '/codepage:65001', '/r:System.Web.Extensions.dll', `/out:${exe}`, path.join(HERE, 'DriveCleanLauncher.cs'), info], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`csc ${r.status}: ${(r.stdout || '') + (r.stderr || '') + (r.error?.message || '')}`);
  } finally {
    for (const n of fs.readdirSync(tmp)) fs.unlinkSync(path.join(tmp, n));
    fs.rmdirSync(tmp);
  }
  return exe;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const get = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  try {
    const exe = build({ version: get('version'), out: get('out') });
    console.log(`${path.relative(process.cwd(), exe).split(path.sep).join('/')} ${fs.statSync(exe).size} bytes`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
