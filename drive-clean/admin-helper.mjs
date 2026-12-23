// admin-helper.mjs — the worker that runs with administrator rights.
//   node admin-helper.mjs <job file> <sha256 of the job file>
// Reads the job file written by lib/elevate.mjs writeJob(), runs the same remove() (so every safety check —
// kept places, links, running apps, changed rows — happens again here), writes "<job>.result.json" and exits.
// It never asks for more rights itself (elevate:false): rows it cannot handle come back as skipped "admin".
// The file is read once; its bytes must have the hash given on the command line (the asking process fixed that
// hash when it wrote the file), so a job changed by another program afterwards is not run.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const jobArg = process.argv[2];
const wantHash = String(process.argv[3] || '').toLowerCase();
if (!jobArg || !/^[0-9a-f]{64}$/.test(wantHash)) { console.error('usage: node admin-helper.mjs <job file> <sha256>'); process.exit(2); }
const jobFile = path.resolve(jobArg).replace(/\\/g, '/');

let home = null, text = null, raw = null;
try {
  text = fs.readFileSync(jobFile, 'utf8');
  raw = JSON.parse(text);
  if (typeof raw.home === 'string' && raw.home) home = raw.home.replace(/\\/g, '/');
} catch (e) {
  console.error('cannot read job file: ' + e.message);
  process.exit(2);
}
if (crypto.createHash('sha256').update(text, 'utf8').digest('hex') !== wantHash) {
  console.error('job file is not the one that was written');
  process.exit(2);
}
// The job file must sit in "<home>/admin/": nothing else is accepted as a job.
if (!home || path.dirname(jobFile).toLowerCase() !== (home.replace(/\/+$/, '') + '/admin').toLowerCase()) {
  console.error('job file is not in the tool state folder');
  process.exit(2);
}
// Same state folder (log) as the process that asked, and the asking user's own places: when another
// administrator account approves the prompt, kept places (home, .ssh, OneDrive) are still that user's.
process.env.DRIVE_CLEAN_HOME = home;
const USER_ENV = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'];
if (raw.user && typeof raw.user === 'object') {
  for (const n of USER_ENV) if (typeof raw.user[n] === 'string' && raw.user[n]) process.env[n] = raw.user[n];
}

const { parseJob, writeResult, isElevated } = await import('./lib/elevate.mjs');
const { remove } = await import('./lib/delete.mjs');

let code = 0;
try {
  const job = parseJob(text);
  const elevated = await isElevated();
  const result = await remove(job.items, {
    recycleCheck: job.opts?.recycleCheck !== false,
    overQuota: job.opts?.overQuota || {},
    quotaOverride: job.opts?.quotaOverride || null,
    elevate: false,
  });
  await writeResult(jobFile, { ok: true, error: null, elevated, result });
} catch (e) {
  code = 1;
  try { await writeResult(jobFile, { ok: false, error: String(e?.message || e), elevated: null, result: null }); } catch { /* nothing more to do */ }
}
process.exit(code);
