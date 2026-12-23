// acl.mjs — rows this account can see but cannot delete because of how their permissions are set
// (a folder moved over from another Windows, a recycle bin left by an account that is gone, ...).
// Scanning only READS permission lists, never opens anything for writing (see cfa.mjs for why).
// Deleting such a row runs as administrator; fixAccess() is the one place that changes an owner or a permission,
// and it changes exactly one path at a time: Windows tools never walk a tree for us (no /r, no /t),
// so a link inside the folder is never followed.
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { runPs } from './installed.mjs';
import { norm, key, isUnder, sysTool, userHome } from './paths.mjs';
import { isElevated } from './elevate.mjs';

const PROBE = '한글';
const PER_ITEM = 12;          // paths looked at per row

// Input: one path per line on stdin (UTF-8). Output: { probe, bad:[line numbers this token cannot delete] }.
// A path counts as bad when: it has no DELETE right and its parent gives no DELETE_CHILD, or it is a folder that
// cannot be listed, or one of the first entries inside (two levels, four entries each) is bad the same way.
// Anything that cannot be judged (path too long, gone meanwhile) is left out: only clear cases are reported.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ms = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($ms)
$lines = [System.Text.Encoding]::UTF8.GetString($ms.ToArray()) -split [char]10
$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$mine = @{}
$mine[$id.User.Value] = $true
foreach ($g in $id.Groups) { $mine[$g.Value] = $true }
$sidType = [System.Security.Principal.SecurityIdentifier]
$parents = @{}

function Get-Rights([string]$p, [bool]$dir) {
  $acl = $null
  try {
    if ($dir) { $acl = [System.IO.Directory]::GetAccessControl($p, 'Access, Owner') }
    else { $acl = [System.IO.File]::GetAccessControl($p, 'Access, Owner') }
  } catch [System.UnauthorizedAccessException] { return -1 } catch { return -2 }
  $owner = $false
  try { $o = $acl.GetOwner($sidType); if ($o -and $mine.ContainsKey($o.Value)) { $owner = $true } } catch {}
  $allow = 0; $deny = 0
  foreach ($r in $acl.GetAccessRules($true, $true, $sidType)) {
    if (([int]$r.PropagationFlags -band 2) -ne 0) { continue }
    $s = $r.IdentityReference.Value
    if (-not ($mine.ContainsKey($s) -or ($owner -and $s -eq 'S-1-3-4'))) { continue }
    $m = [int]$r.FileSystemRights
    if (($m -band 0x10000000) -ne 0) { $m = 0x1F01FF }
    if ([string]$r.AccessControlType -eq 'Allow') { $allow = $allow -bor $m } else { $deny = $deny -bor $m }
  }
  return ($allow -band (-bnot $deny))
}

function Test-Node([string]$p, [int]$parentRights, [int]$depth) {
  $attr = 0
  try { $attr = [int][System.IO.File]::GetAttributes($p) } catch { return $false }
  if (($attr -band 0x400) -ne 0) { return $false }
  $dir = (($attr -band 0x10) -ne 0)
  $own = Get-Rights $p $dir
  if ($own -eq -2) { return $false }
  if ($own -eq -1) { $own = 0 }
  if ((($own -band 0x10000) -eq 0) -and (($parentRights -band 0x40) -eq 0)) { return $true }
  if (-not $dir -or $depth -ge 2) { return $false }
  $kids = @()
  try {
    foreach ($e in [System.IO.Directory]::EnumerateFileSystemEntries($p)) { $kids += $e; if ($kids.Count -ge 4) { break } }
  } catch [System.UnauthorizedAccessException] { return $true } catch { return $false }
  foreach ($k in $kids) { if (Test-Node $k $own ($depth + 1)) { return $true } }
  return $false
}

$bad = @()
for ($n = 0; $n -lt $lines.Count; $n++) {
  $p = $lines[$n].Trim()
  if (-not $p) { continue }
  try {
    $up = [System.IO.Path]::GetDirectoryName($p)
    $pr = 0
    if ($up) {
      if (-not $parents.ContainsKey($up)) { $parents[$up] = Get-Rights $up $true }
      $pr = $parents[$up]
      if ($pr -lt 0) { $pr = 0 }
    }
    if (Test-Node $p $pr 0) { $bad += $n }
  } catch {}
}
ConvertTo-Json -InputObject ([pscustomobject]@{ probe = '${PROBE}'; bad = @($bad) }) -Compress
`;

/** Places where "needs administrator" is the normal state, so a row there is not called tangled. */
export function systemPlace(p) {
  const s = norm(p);
  for (const name of ['windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData']) {
    const root = process.env[name];
    if (root && isUnder(s, norm(root))) return true;
  }
  const m = key(s).match(/^[a-z]:\/users\/([^/]+)\//);
  if (m && !['public', 'default'].includes(m[1])) {
    const me = key(userHome()).match(/^[a-z]:\/users\/([^/]+)$/);
    if (me && me[1] !== m[1]) return true;
  }
  return false;
}

/** Which of these paths this account cannot delete. Returns a Set of the paths (as given). Reads only. */
export async function cannotDelete(paths) {
  const list = [...new Set((paths || []).filter(Boolean).map(norm))];
  if (!list.length) return new Set();
  const text = await runPs(SCRIPT, { timeoutMs: 60000, stdin: list.map(p => p.replace(/\//g, '\\')).join('\n') + '\n' });
  const start = text.indexOf('{');
  if (start < 0) return new Set();
  const r = JSON.parse(text.slice(start));
  if (r.probe !== PROBE) return new Set();
  const bad = Array.isArray(r.bad) ? r.bad : r.bad == null ? [] : [r.bad];
  return new Set(bad.map(n => list[n]).filter(Boolean));
}

function pathsToJudge(it) {
  const type = it.action?.type || 'delete';
  if (type === 'recycle-entries') return (it.action.entries || []).map(e => e.r).filter(Boolean).slice(0, PER_ITEM);
  if (type === 'foreign-bin') return [];      // marked by the scan itself (recyclescan.mjs foreignBins)
  if (type === 'delete') return (Array.isArray(it.paths) ? it.paths : []).slice(0, PER_ITEM);
  return [];      // commands, database clean-ups and uninstall-only rows delete nothing themselves
}

/**
 * Fill item.tangled: the row is in a place of the user's own, yet this account has no right to delete it.
 * Such a row also gets admin = true (unless this process is already elevated), so deleting goes through the helper.
 * A row in a system place only gets admin = true: there "needs administrator" is how Windows is meant to be.
 * opts.judge (tests): replaces the PowerShell call, same contract as cannotDelete().
 */
export async function markTangled(items, { judge = cannotDelete, elevated = null } = {}) {
  const rows = (items || []).map(it => ({ it, paths: pathsToJudge(it).map(norm) }));
  for (const { it } of rows) if (it.tangled == null) it.tangled = false;
  const all = rows.flatMap(r => r.paths);
  if (!all.length) return items;
  let bad;
  try { bad = await judge(all); } catch { return items; }
  if (!bad.size) return items;
  const high = elevated == null ? await isElevated() : elevated;
  for (const { it, paths } of rows) {
    const hit = paths.filter(p => bad.has(p));
    if (!hit.length) continue;
    if (!high) it.admin = true;
    it.tangled = hit.some(p => !systemPlace(p));
  }
  return items;
}

// ───────────────────────── recycle bins of accounts that are gone ─────────────────────────

const DEAD_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$dead = @()
foreach ($s in @([Console]::In.ReadToEnd() -split '[\\r\\n]+')) {
  $s = $s.Trim()
  if ($s -notmatch '^S-1-(5-21|12-1)-[0-9-]+$') { continue }
  $known = $false
  try { $null = (New-Object System.Security.Principal.SecurityIdentifier($s)).Translate([System.Security.Principal.NTAccount]); $known = $true } catch {}
  if (-not $known -and (Test-Path -LiteralPath ('HKLM:/SOFTWARE/Microsoft/Windows NT/CurrentVersion/ProfileList/' + $s))) { $known = $true }
  if (-not $known) { $dead += $s }
}
ConvertTo-Json -InputObject ([pscustomobject]@{ ok = $true; dead = @($dead) }) -Compress
`;

/**
 * Of these account ids (SIDs), the ones that belong to nobody on this PC any more: Windows cannot name the account
 * AND no profile is registered for it. Anything else (a live account, SYSTEM, an unreadable answer) is not in the set.
 */
export async function deadSids(sids) {
  const list = [...new Set((sids || []).filter(s => /^S-1-(5-21|12-1)-[0-9-]+$/i.test(String(s))))];
  if (!list.length) return new Set();
  if (deadJudge) return new Set([...await deadJudge(list)].filter(s => list.includes(s)));
  try {
    const text = await runPs(DEAD_SCRIPT, { timeoutMs: 30000, stdin: list.join('\n') + '\n' });
    const r = JSON.parse(text.slice(text.indexOf('{')));
    if (!r.ok) return new Set();
    const dead = Array.isArray(r.dead) ? r.dead : r.dead == null ? [] : [r.dead];
    const asked = new Map(list.map(s => [s.toUpperCase(), s]));
    return new Set(dead.map(s => asked.get(String(s).toUpperCase())).filter(Boolean));
  } catch { return new Set(); }
}

let deadJudge = null;
/** Tests: answer deadSids() by hand (async list => Set), or pass null to ask Windows again. */
export function setDeadJudge(fn) { deadJudge = fn || null; }

// ───────────────────────── fixing one path ─────────────────────────

let tokenSidCache = null;
/** The account this process runs as (in the helper that is the administrator who approved the prompt). */
function tokenSid() {
  if (!tokenSidCache) {
    tokenSidCache = new Promise(resolve => {
      execFile(sysTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (err, out) => {
        const m = String(out || '').match(/S-1-[0-9-]+/);
        resolve(m ? m[0] : null);
      });
    });
  }
  return tokenSidCache;
}

function run(exe, args) {
  return new Promise(resolve => {
    execFile(sysTool(exe), args, { windowsHide: true, timeout: 30000 }, err => resolve(!err));
  });
}

/** Start the bookkeeping for one row path: fixes stay at or below `root`, and each path is fixed once. */
export function newFix(root) {
  return { root: norm(root), done: new Map(), count: 0 };
}

/**
 * Make ONE path deletable for this process: take ownership of it, then give this account full control of it.
 * Returns true when both steps were tried and the permission step worked.
 * Refuses (false) when: there is no fix state, the path is not at or below fix.root, it cannot be looked at,
 * or it is a link (a link is never ours to change — its target lies somewhere else).
 * A path is worked on once; asking again gives the first answer.
 * Nothing recursive is ever asked of takeown / icacls; the caller walks the tree itself.
 */
export function fixAccess(p, fix) {
  if (!fix || !fix.root) return Promise.resolve(false);
  const s = norm(p);
  if (!/^[A-Z]:\/[^/]/.test(s) || /(^|\/)\.\.?(\/|$)/.test(s)) return Promise.resolve(false);
  if (!isUnder(s, fix.root)) return Promise.resolve(false);
  const k = key(s);
  if (!fix.done.has(k)) fix.done.set(k, fixOne(s, fix).catch(() => false));
  return fix.done.get(k);
}

async function fixOne(s, fix) {
  // every step from the row's path down to this one must be a real folder: a path that runs through a link
  // names something that lies outside the row
  let cur = fix.root, at;
  const steps = s.length > fix.root.length ? s.slice(fix.root.length + 1).split('/') : [];
  for (let n = 0; ; n++) {
    try { at = await fs.lstat(cur); } catch { return false; }
    if (n >= steps.length) break;
    if (at.isSymbolicLink() || !at.isDirectory()) return false;
    cur += '/' + steps[n];
  }
  if (at.isSymbolicLink() || !(at.isDirectory() || at.isFile())) return false;
  // a file with more than one name shares its owner and permission with the other names, and those lie outside the row
  if (at.isFile() && at.nlink > 1) return false;
  const sid = await tokenSid();
  if (!sid) return false;
  const win = s.replace(/\//g, '\\');
  await run('takeown.exe', ['/f', win]);                 // fails harmlessly when we own it already or may not take it
  const ok = await run('icacls.exe', [win, '/grant', `*${sid}:F`, '/L', '/C', '/Q']);
  if (ok) fix.count++;
  return ok;
}
