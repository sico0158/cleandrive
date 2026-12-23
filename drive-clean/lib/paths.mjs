// paths.mjs — path helpers shared by every part of the tool.
// Inside the tool every path is "C:/..." (forward slashes, upper-case drive letter, no trailing slash).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Normalise to "C:/a/b": forward slashes, upper-case drive letter, no trailing slash (drive root stays "C:/"). */
export function norm(p) {
  if (!p) return '';
  let s = String(p).trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
  s = s.replace(/^\/\/\?\//, '');                 // \\?\C:\...  ->  C:/...
  s = s.replace(/\/{2,}/g, (m, off) => (off === 0 ? '//' : '/'));   // keep a leading // (network share)
  if (/^[a-zA-Z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  if (/^[A-Z]:$/.test(s)) return s + '/';
  if (s.length > 3 && s.endsWith('/')) s = s.replace(/\/+$/, '');
  return s;
}

/** Lower-case form used only for comparing (Windows paths are case-insensitive). */
export function key(p) { return norm(p).toLowerCase(); }

/** true when child is parent itself or anything below it (case-insensitive). */
export function isUnder(child, parent) {
  const c = key(child), q = key(parent);
  if (!c || !q) return false;
  if (c === q) return true;
  return c.startsWith(q.endsWith('/') ? q : q + '/');
}

/** Drive letter ("C") of a normalised path, or '' for network paths. */
export function driveOf(p) {
  const s = norm(p);
  return /^[A-Z]:/.test(s) ? s[0] : '';
}

/** Per-PC state folder. Tests point DRIVE_CLEAN_HOME at a temp folder. Created when missing. */
export function homeDir() {
  const base = process.env.DRIVE_CLEAN_HOME
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'drive-clean');
  fs.mkdirSync(base, { recursive: true });
  return norm(base);
}

const ENV_ALIAS = {
  localappdata: () => process.env.LOCALAPPDATA,
  appdata: () => process.env.APPDATA,
  locallowappdata: () => path.join(os.homedir(), 'AppData', 'LocalLow'),
  userprofile: () => os.homedir(),
  programdata: () => process.env.ProgramData || 'C:/ProgramData',
  commonappdata: () => process.env.ProgramData || 'C:/ProgramData',
  programfiles: () => process.env.ProgramFiles || 'C:/Program Files',
  'programfiles(x86)': () => process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
  windir: () => process.env.windir || process.env.SystemRoot || 'C:/Windows',
  systemroot: () => process.env.SystemRoot || 'C:/Windows',
  systemdrive: () => process.env.SystemDrive || 'C:',
  temp: () => process.env.TEMP || path.join(os.homedir(), 'AppData', 'Local', 'Temp'),
  public: () => process.env.PUBLIC || 'C:/Users/Public',
};

/** Expand %NAME% (case-insensitive). Unknown names are left as they are. */
export function expandEnv(s) {
  return String(s).replace(/%([^%]+)%/g, (m, name) => {
    const k = name.toLowerCase();
    const v = ENV_ALIAS[k] ? ENV_ALIAS[k]() : (process.env[name] ?? process.env[name.toUpperCase()]);
    return v ? norm(v) : m;
  });
}

/** Folder holding this tool (…/drive-clean). */
export function toolDir() {
  return norm(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
}

export function userHome() { return norm(os.homedir()); }

/** Full path of a Windows tool ("whoami.exe"). A bare name can pick up another program of the same name from PATH. */
export function sysTool(exe) {
  // back-slashes on purpose: cmd.exe started by a forward-slash path reads its own path as a switch and quits
  return (norm(process.env.SystemRoot || process.env.windir || 'C:/Windows') + '/System32/' + exe).replace(/\//g, '\\');
}

/** "12.3GB" style, 1GB = 1024MB like Explorer. */
export function fmtSize(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i >= 3 ? v.toFixed(1) : Math.round(v)) + u[i];
}
