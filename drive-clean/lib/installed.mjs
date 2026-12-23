// installed.mjs — what is installed on this PC (read-only).
// Sources: registry uninstall lists (HKLM, HKLM WOW6432Node, HKCU), store apps, Steam manifests, and
// "exeDirs": folders that hold an executable some part of Windows still points at (shortcuts, App Paths,
// services, Run keys, running processes, PATH, portable apps on the desktop / drive roots).
// exeDirs exist so leftover.mjs does not call a folder "left over" when its program was installed
// somewhere the uninstall lists do not know about.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { norm, key, isUnder, expandEnv } from './paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE = '한글';

/** Run a PowerShell 5.1 script hidden, return stdout as UTF-8 text. stdin text is optional. */
export function runPs(scriptText, { timeoutMs = 60000, stdin = null } = {}) {
  // Comment lines are dropped so the encoded command stays well under the 32K command line limit.
  const body = scriptText.split(/\r?\n/).filter(l => !/^\s*#/.test(l)).join('\n');
  const b64 = Buffer.from(body, 'utf16le').toString('base64');
  const env = { ...process.env };
  // A PowerShell 7 parent leaves its module path behind and 5.1 then fails to load Appx: let 5.1 use its own.
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  let args, tmp = null;
  if (b64.length < 30000) {
    args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64];
  } else {
    throw new Error('PowerShell script too long for -EncodedCommand (' + b64.length + ')');
  }
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', args, {
      windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, env,
    }, (err, stdout) => {
      if (tmp) fs.promises.unlink(tmp).catch(() => {});
      const text = Buffer.from(stdout || []).toString('utf8').replace(/^\uFEFF/, '');
      if (err && !text.trim()) return reject(err);
      resolve(text);
    });
    if (stdin != null) child.stdin.end(Buffer.from(stdin, 'utf8')); else child.stdin.end();
  });
}

/** Executable path inside a command line / ImagePath / plain path. null when none. */
export function exeFromCommand(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/^\\\?\?\\/, '').replace(/^\\SystemRoot\\/i, '%SystemRoot%\\').replace(/^system32\\/i, '%SystemRoot%\\system32\\');
  s = expandEnv(s);
  let p;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    p = end > 0 ? s.slice(1, end) : s.slice(1);
  } else {
    const m = /^(.*?\.(?:exe|com|bat|cmd|sys|dll|scr|msc))(?=$|[\s,"])/i.exec(s);
    p = m ? m[1] : s;
  }
  p = norm(p);
  if (!/^[A-Z]:\/.+\.[A-Za-z0-9]{2,4}$/.test(p)) return null;
  return p;
}

/** Valve KeyValues text → nested object (later duplicate keys win). */
export function parseVdf(text) {
  const re = /"((?:\\.|[^"\\])*)"|([{}])/g;
  const root = {};
  const stack = [root];
  let pendingKey = null, m;
  const un = s => s.replace(/\\(.)/g, (x, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  while ((m = re.exec(text))) {
    const cur = stack[stack.length - 1];
    if (m[2] === '{') {
      const o = {};
      if (pendingKey != null) cur[pendingKey] = o;
      stack.push(o); pendingKey = null;
    } else if (m[2] === '}') {
      if (stack.length > 1) stack.pop();
      pendingKey = null;
    } else if (pendingKey == null) {
      pendingKey = un(m[1]);
    } else {
      cur[pendingKey] = un(m[1]); pendingKey = null;
    }
  }
  return root;
}

function getCI(o, name) {
  if (!o || typeof o !== 'object') return undefined;
  const k = Object.keys(o).find(x => x.toLowerCase() === name.toLowerCase());
  return k ? o[k] : undefined;
}

/**
 * Steam libraries and games. steamPath comes from the registry; extraLibraries are folders to try as well
 * (a "SteamLibrary" on a drive that the current Steam no longer lists still has its own manifests).
 */
export async function loadSteam(steamPath, extraLibraries = []) {
  const libs = new Map();   // key → norm
  const addLib = p => {
    const n = norm(p);
    if (n && fs.existsSync(n + '/steamapps')) libs.set(key(n), n);
  };
  if (steamPath) {
    addLib(steamPath);
    for (const f of ['/steamapps/libraryfolders.vdf', '/config/libraryfolders.vdf']) {
      let txt;
      try { txt = await fs.promises.readFile(norm(steamPath) + f, 'utf8'); } catch { continue; }
      const lf = getCI(parseVdf(txt), 'libraryfolders') || {};
      for (const [k, v] of Object.entries(lf)) {
        if (!/^\d+$/.test(k)) continue;
        if (typeof v === 'string') addLib(v);               // old format: "1" "D:\\SteamLibrary"
        else if (getCI(v, 'path')) addLib(getCI(v, 'path'));
      }
    }
  }
  for (const p of extraLibraries) addLib(p);

  const apps = [];
  for (const lib of libs.values()) {
    let names;
    try { names = await fs.promises.readdir(lib + '/steamapps'); } catch { continue; }
    for (const n of names) {
      if (!/^appmanifest_\d+\.acf$/i.test(n)) continue;
      let st;
      try { st = getCI(parseVdf(await fs.promises.readFile(lib + '/steamapps/' + n, 'utf8')), 'AppState'); } catch { continue; }
      if (!st) continue;
      const installdir = getCI(st, 'installdir');
      if (!installdir) continue;
      const dir = norm(lib + '/steamapps/common/' + installdir);
      const lp = Number(getCI(st, 'LastPlayed') || 0);
      apps.push({
        appid: String(getCI(st, 'appid') || n.replace(/\D/g, '')),
        name: String(getCI(st, 'name') || installdir),
        dir,
        lastPlayedMs: lp > 0 ? lp * 1000 : null,
        sizeOnDisk: Number(getCI(st, 'SizeOnDisk') || 0),
        exists: fs.existsSync(dir),
        library: lib,
      });
    }
  }
  return { libraries: [...libs.values()], apps };
}

const EXE_EXT = /\.(exe|cmd|bat|com)$/i;
const SKIP_ROOT = new Set(['$recycle.bin', 'system volume information', 'windows', 'users', 'programdata',
  'program files', 'program files (x86)', 'recovery', 'perflogs', 'msocache', '$winreagent', 'config.msi',
  'documents and settings', 'steamlibrary', 'node_modules', '.git']);

/** Folders up to `depth` levels below `root` that directly hold an .exe (portable programs). Links are not entered. */
async function scanExeDirs(root, depth, found, budget) {
  if (budget.left <= 0) return;
  let ents;
  try { ents = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
  budget.left--;
  const subs = [];
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    if (e.isFile()) { if (/\.exe$/i.test(e.name)) found.push(norm(root + '/' + e.name)); }
    else if (e.isDirectory() && depth > 0) {
      const low = e.name.toLowerCase();
      if (SKIP_ROOT.has(low) || low.startsWith('$')) continue;
      subs.push(root.replace(/\/$/, '') + '/' + e.name);
    }
  }
  await Promise.all(subs.map(s => scanExeDirs(s, depth - 1, found, budget)));
}

/**
 * @returns {Promise<{programs:object[], appx:object[], steam:{libraries:string[], apps:object[]},
 *   exeDirs:string[], exePaths:string[], shortcutNames:string[], fixedDrives:string[], tookMs:number}>}
 * exePaths / shortcutNames / fixedDrives are extras on top of the contract (leftover.mjs matches names with them).
 */
export async function loadInstalled({ portableScan = true } = {}) {
  const t0 = Date.now();
  const script = await fs.promises.readFile(path.join(HERE, 'ps', 'installed.ps1'), 'utf8');
  const text = await runPs(script);
  const start = text.indexOf('{');
  if (start < 0) throw new Error('installed: PowerShell returned no JSON: ' + text.slice(0, 200));
  const raw = JSON.parse(text.slice(start));
  if (raw.probe !== PROBE) throw new Error('installed: PowerShell output is not UTF-8 (probe ' + JSON.stringify(raw.probe) + ')');
  const arr = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

  const programs = arr(raw.programs).map(p => ({
    name: p.name,
    publisher: p.publisher || '',
    installLocation: p.installLocation && /^"?[A-Za-z]:/.test(p.installLocation.trim()) ? norm(p.installLocation) : null,
    uninstallString: p.uninstallString || '',
    quietUninstallString: p.quietUninstallString || '',
    sizeKB: Number(p.sizeKB) || 0,
    key: p.key,
    systemComponent: !!p.systemComponent,
    displayIcon: p.displayIcon || '',
  }));
  const appx = arr(raw.appx).map(a => ({
    name: a.name, family: a.family, installLocation: a.installLocation ? norm(a.installLocation) : null,
  }));

  const fixedDrives = arr(raw.fixedDrives).map(d => norm(d));
  const extraLibs = [];
  for (const d of fixedDrives) extraLibs.push(d + 'SteamLibrary', d + 'Program Files (x86)/Steam', d + 'Steam');
  const steam = await loadSteam(raw.steamPath || '', extraLibs);

  // executables Windows still points at
  const exe = new Map();   // key → norm path
  const addExe = p => { if (p) exe.set(key(p), p); };
  for (const c of arr(raw.commands)) addExe(exeFromCommand(c));
  const shortcutNames = [];
  for (const l of arr(raw.shortcuts)) {
    const p = exeFromCommand(l.target);
    if (p && fs.existsSync(p)) { addExe(p); shortcutNames.push(l.name); }
  }
  for (const p of programs) {
    addExe(exeFromCommand(p.displayIcon));
    addExe(exeFromCommand(p.uninstallString));
  }
  // PATH: command line tools (npm globals, uv, scoop shims …) are installed without any registry entry
  for (const d of String(process.env.PATH || process.env.Path || '').split(';')) {
    const dir = norm(expandEnv(d));
    if (!/^[A-Z]:\//.test(dir)) continue;
    let names;
    try { names = await fs.promises.readdir(dir); } catch { continue; }
    for (const n of names) if (EXE_EXT.test(n)) addExe(dir + '/' + n);
  }
  if (portableScan) {
    const found = [];
    const budget = { left: 6000 };
    const jobs = [];
    if (raw.desktop) jobs.push(scanExeDirs(norm(raw.desktop), 2, found, budget));
    for (const d of fixedDrives) jobs.push(scanExeDirs(d, 2, found, budget));
    await Promise.all(jobs);
    for (const p of found) addExe(p);
  }

  const win = norm(expandEnv('%SystemRoot%'));
  const exePaths = [];
  const dirs = new Map();
  for (const p of exe.values()) {
    if (isUnder(p, win)) continue;
    if (!fs.existsSync(p)) continue;        // a shortcut or service whose program is gone is not a trace
    exePaths.push(p);
    const d = p.replace(/\/[^/]+$/, '');
    dirs.set(key(d), norm(d));
  }
  return {
    programs, appx, steam,
    exeDirs: [...dirs.values()].sort(),
    exePaths: exePaths.sort(),
    shortcutNames,
    fixedDrives,
    tookMs: Date.now() - t0,
  };
}
