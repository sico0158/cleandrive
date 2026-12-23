// elevate.mjs — is this process elevated, and run admin-helper.mjs once with a Windows permission prompt.
// Tests never call runElevated(): it shows a UAC window. DRIVE_CLEAN_NO_ELEVATE=1 makes it refuse outright.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { norm, homeDir, toolDir } from './paths.mjs';
import { runPowerShell } from './recycle.mjs';

const fsp = fs.promises;
export const JOB_VERSION = 1;

let elevatedCache = null;

function sys32(exe) {
  return (norm(process.env.SystemRoot || process.env.windir || 'C:/Windows') + '/System32/' + exe).replace(/\//g, '\\');
}

/** true when this process holds the High (or System) integrity level, i.e. runs as administrator. */
export function isElevated() {
  if (elevatedCache) return elevatedCache;
  elevatedCache = new Promise(resolve => {
    execFile(sys32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8' }, (err, out) => {
      if (err) return resolve(false);
      resolve(/S-1-16-12288|S-1-16-16384/.test(String(out)));
    });
  });
  return elevatedCache;
}

/** Folder for job / result files (below the tool's state folder). */
export function jobDir() {
  const d = homeDir() + '/admin';
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function resultFileOf(jobFile) {
  return norm(jobFile).replace(/\.json$/i, '') + '.result.json';
}

/** Places of the user who asked. The helper judges kept places by these, also when another account approves the prompt. */
export const USER_ENV = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'];

const written = new Map();      // job file (lower case) → sha256 of what this process wrote

export function hashOf(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }

/** sha256 of the job as this process wrote it (null for a file it did not write). */
export function jobHash(jobFile) { return written.get(norm(jobFile).toLowerCase()) || null; }

/**
 * Write the work file the admin helper reads.
 * { version, home, user:{ USERPROFILE, … }, createdAt, opts:{ recycleCheck, overQuota, quotaOverride }, items:[Item…] }
 * The helper only runs a job whose bytes still have the hash remembered here (handed over on its command line),
 * so a file changed by another program between writing and the permission prompt is refused.
 */
export async function writeJob(items, opts = {}) {
  const file = `${jobDir()}/job-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}.json`;
  const user = {};
  for (const n of USER_ENV) if (process.env[n]) user[n] = process.env[n];
  const job = {
    version: JOB_VERSION,
    home: homeDir(),
    user,
    createdAt: new Date().toISOString(),
    opts: {
      recycleCheck: opts.recycleCheck !== false,
      overQuota: opts.overQuota || {},
      quotaOverride: opts.quotaOverride || null,
    },
    items,
  };
  const text = JSON.stringify(job);
  await fsp.writeFile(file, text, 'utf8');
  written.set(norm(file).toLowerCase(), hashOf(text));
  return file;
}

export function parseJob(text) {
  const job = JSON.parse(text);
  if (job?.version !== JOB_VERSION || !Array.isArray(job.items)) throw new Error('bad job file');
  return job;
}

export async function readJob(jobFile) { return parseJob(await fsp.readFile(jobFile, 'utf8')); }

/**
 * Result file: { version, ok, error, finishedAt, elevated, result:{ freed, recycled, done, skipped, unverified } }
 * Written to a side file first, then renamed, so a reader never sees half a file.
 */
export async function writeResult(jobFile, body) {
  const file = resultFileOf(jobFile);
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ version: JOB_VERSION, finishedAt: new Date().toISOString(), ...body }), 'utf8');
  await fsp.rename(tmp, file);
  return file;
}

export async function readResult(jobFile) {
  try {
    const r = JSON.parse(await fsp.readFile(resultFileOf(jobFile), 'utf8'));
    return r?.version === JOB_VERSION ? r : null;
  } catch { return null; }
}

/** Remove the job and result files of one run (they live in the tool's own state folder). */
export async function cleanupJob(jobFile) {
  written.delete(norm(jobFile).toLowerCase());
  for (const f of [jobFile, resultFileOf(jobFile), resultFileOf(jobFile) + '.tmp']) {
    try { await fsp.unlink(f); } catch { /* not there */ }
  }
}

export function helperPath() { return toolDir() + '/admin-helper.mjs'; }

/**
 * Start admin-helper.mjs elevated (one Windows permission prompt), wait for it, return its result or null
 * (prompt refused, helper failed, or no result file).
 */
export async function runElevated(jobFile, { timeoutMs = 30 * 60 * 1000 } = {}) {
  if (process.env.DRIVE_CLEAN_NO_ELEVATE === '1') throw new Error('elevation is switched off (DRIVE_CLEAN_NO_ELEVATE)');
  const hash = jobHash(jobFile);
  if (!hash) throw new Error('job file was not written by this process');
  const script = `
$ErrorActionPreference = 'Stop'
$a = @(('"' + $env:DC_HELPER + '"'), ('"' + $env:DC_JOB + '"'), $env:DC_HASH)
try {
  $p = Start-Process -FilePath $env:DC_NODE -ArgumentList $a -Verb RunAs -WindowStyle Hidden -Wait -PassThru
  'exit=' + $p.ExitCode
} catch {
  'refused'
}
`;
  const win = p => path.win32.normalize(p);
  let out = '';
  try {
    out = await runPowerShell(script, {
      env: { DC_NODE: win(process.execPath), DC_HELPER: win(helperPath()), DC_JOB: win(jobFile), DC_HASH: hash },
      timeoutMs,
    });
  } catch { return null; }
  if (/refused/.test(out)) return null;
  return readResult(jobFile);
}
