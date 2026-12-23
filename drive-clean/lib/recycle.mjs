// recycle.mjs — send things to the Recycle Bin without ever losing them silently.
//   recycleInfo()   : per drive limit (registry BitBucket MaxCapacity / NukeOnDelete) and bytes in use (SHQueryRecycleBin)
//   sendToRecycle() : one hidden PowerShell call for a batch of paths, then reads $RECYCLE.BIN/<SID> to confirm
//                     that a new $I record pointing at each original path really exists
// Never calls an "empty the bin" API.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { norm, key, driveOf, homeDir } from './paths.mjs';

const fsp = fs.promises;
const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Shell paths at or over this length (back-slash form) are not sent: the shell cannot recycle them. */
export const MAX_SHELL_PATH = 259;

function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || 'C:/Windows';
  return (norm(root) + '/System32/WindowsPowerShell/v1.0/powershell.exe').replace(/\//g, '\\');
}

/** Run a PowerShell 5.1 script hidden, return stdout. The script text travels as -EncodedCommand (UTF-16LE). */
export function runPowerShell(script, { env = {}, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(powershellExe(),
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '', err = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`powershell exit ${code}: ${err.slice(0, 400)}`));
    });
  });
}

// C# shared by both scripts. SHFILEOPSTRUCT uses natural (64-bit) packing: this runs in 64-bit PowerShell.
const CS = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DcShell {
  [StructLayout(LayoutKind.Sequential)]
  public struct SHQUERYRBINFO { public uint cbSize; public long i64Size; public long i64NumItems; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHQueryRecycleBinW(string pszRootPath, ref SHQUERYRBINFO pSHQueryRBInfo);
  public static long[] Query(string root) {
    SHQUERYRBINFO info = new SHQUERYRBINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(SHQUERYRBINFO));
    int hr = SHQueryRecycleBinW(root, ref info);
    return new long[] { hr, info.i64Size, info.i64NumItems };
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct SHFILEOPSTRUCT {
    public IntPtr hwnd; public uint wFunc; public IntPtr pFrom; public IntPtr pTo; public ushort fFlags;
    public int fAnyOperationsAborted; public IntPtr hNameMappings; public IntPtr lpszProgressTitle;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHFileOperationW(ref SHFILEOPSTRUCT lpFileOp);
  // FO_DELETE with FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_NO_CONNECTED_ELEMENTS
  // FOF_WANTNUKEWARNING is left out on purpose: it opens a dialog from this hidden process. The guard against a
  // silent permanent delete is in the send loop (first path alone, the bin must grow after every group).
  public static int[] Recycle(string path) { return RecycleMany(new string[] { path }); }
  // several paths in one shell operation (each still gets its own bin record)
  public static int[] RecycleMany(string[] paths) {
    SHFILEOPSTRUCT op = new SHFILEOPSTRUCT();
    op.wFunc = 3;
    op.fFlags = 0x0040 | 0x0010 | 0x0400 | 0x0004 | 0x2000;
    op.pFrom = Marshal.StringToHGlobalUni(string.Join("\\0", paths) + "\\0\\0");
    try {
      int rc = SHFileOperationW(ref op);
      return new int[] { rc, op.fAnyOperationsAborted };
    } finally { Marshal.FreeHGlobal(op.pFrom); }
  }
}
'@
`;

const PS_INFO = `
$ErrorActionPreference = 'Stop'
${CS}
$letters = $env:DC_LETTERS -split ','
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$disks = @{}
Get-CimInstance Win32_LogicalDisk | ForEach-Object { $disks[$_.DeviceID.Substring(0,1).ToUpper()] = $_ }
$vols = @{}
Get-CimInstance Win32_Volume | Where-Object { $_.DriveLetter } | ForEach-Object { $vols[$_.DriveLetter.Substring(0,1).ToUpper()] = $_ }
$out = @{ sid = $sid; drives = @{}; policy = @{ off = $false; pct = $null } }
# group policy: "do not move deleted files to the Recycle Bin" and "maximum Recycle Bin size (percent)"
foreach ($root in 'HKCU:', 'HKLM:') {
  $pp = Get-ItemProperty -LiteralPath ($root + '\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer') -ErrorAction SilentlyContinue
  if ($pp) {
    if ($null -ne $pp.NoRecycleFiles -and [int]$pp.NoRecycleFiles -ne 0) { $out.policy.off = $true }
    if ($null -ne $pp.RecycleBinSize) {
      $v = [int]$pp.RecycleBinSize
      if ($null -eq $out.policy.pct -or $v -lt $out.policy.pct) { $out.policy.pct = $v }
    }
  }
}
foreach ($l in $letters) {
  if (-not $l) { continue }
  $d = @{ type = -1; guid = $null; capacity = 0; fs = $null; maxMB = $null; nuke = $null; used = $null; items = $null; hr = $null }
  if ($disks.ContainsKey($l)) { $d.type = [int]$disks[$l].DriveType; $d.capacity = [long]$disks[$l].Size; $d.fs = $disks[$l].FileSystem }
  if ($vols.ContainsKey($l)) {
    $m = [regex]::Match($vols[$l].DeviceID, '\\{[0-9a-fA-F-]+\\}')
    if ($m.Success) {
      $d.guid = $m.Value
      $k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\' + $m.Value
      $p = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue
      if ($p) {
        if ($null -ne $p.MaxCapacity) { $d.maxMB = [long]$p.MaxCapacity }
        if ($null -ne $p.NukeOnDelete) { $d.nuke = [int]$p.NukeOnDelete }
      }
    }
  }
  if ($d.type -eq 3) {
    $q = [DcShell]::Query($l + ':\\')
    $d.hr = $q[0]; $d.used = $q[1]; $d.items = $q[2]
  }
  $out.drives[$l] = $d
}
$out | ConvertTo-Json -Depth 5 -Compress
`;

/** Paths handed to the shell in one operation. One by one costs about 23ms a path (3000 paths: 70s). */
const SEND_CHUNK = 100;

const PS_SEND = `
$ErrorActionPreference = 'Stop'
${CS}
$in = Get-Content -LiteralPath $env:DC_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$res = New-Object System.Collections.ArrayList
$all = @($in.paths)
$bins = @($in.bins)
$step = ${SEND_CHUNK}
function BinCount {
  $c = 0
  foreach ($d in $bins) { try { $c += [IO.Directory]::GetFiles($d, '$I*').Length } catch { } }
  return $c
}
function Here($p) { return ([IO.File]::Exists($p) -or [IO.Directory]::Exists($p)) }
# The shell deletes for good, without a word, what it cannot put in the bin (policy, a limit we misread).
# So the first path goes alone, and after every group the bin must hold more records than before:
# if something left the disk and no record appeared, nothing more is sent (code -2).
$stopped = $false
$n = 0
$size = 1
while ($n -lt $all.Count) {
  $last = [Math]::Min($n + $size, $all.Count) - 1
  $part = [string[]]@($all[$n..$last])
  $n = $last + 1
  $size = $step
  if ($stopped) {
    foreach ($p in $part) { [void]$res.Add(@{ code = -2; aborted = 0 }) }
    continue
  }
  $had = BinCount
  $ok = $false
  try { $r = [DcShell]::RecycleMany($part); $ok = ($r[0] -eq 0 -and $r[1] -eq 0) } catch { $ok = $false }
  if ($ok) {
    foreach ($p in $part) { [void]$res.Add(@{ code = 0; aborted = 0 }) }
  } else {
    # the group stopped somewhere (a locked file, a long path): go through what is still there one by one
    foreach ($p in $part) {
      if (-not (Here $p)) { [void]$res.Add(@{ code = 0; aborted = 0 }); continue }
      try {
        $one = [DcShell]::Recycle($p)
        [void]$res.Add(@{ code = $one[0]; aborted = $one[1] })
      } catch {
        [void]$res.Add(@{ code = -1; aborted = 0 })
      }
    }
  }
  $goneN = 0
  foreach ($p in $part) { if (-not (Here $p)) { $goneN++ } }
  if ($goneN -gt 0) {
    $grew = $false
    for ($t = 0; ($t -lt 4) -and (-not $grew); $t++) {
      if ((BinCount) -gt $had) { $grew = $true } else { Start-Sleep -Milliseconds 300 }
    }
    if (-not $grew) { $stopped = $true }
  }
}
ConvertTo-Json -InputObject @($res) -Depth 4 -Compress
`;

/** Windows' own default when the registry has no MaxCapacity yet: 10% of the first 40GB + 5% of the rest. */
export function defaultMaxBytes(capacity) {
  if (!capacity || capacity <= 0) return 0;
  return Math.floor(Math.min(capacity, 40 * GB) * 0.10 + Math.max(0, capacity - 40 * GB) * 0.05);
}

/**
 * What one drive's bin can take, from the raw values PowerShell read.
 * d: { type, capacity, maxMB, nuke, used, hr } · policy: { off, pct } (group policy keys, HKCU and HKLM)
 * Not supported (so nothing is sent, the caller asks first): not a fixed drive, the bin switched off for the drive,
 * the policy "do not move deleted files to the Recycle Bin", or the query failed.
 */
export function driveState(d, policy = null) {
  d = d || { type: -1 };
  const out = { supported: true, why: null, maxBytes: 0, usedBytes: 0, binDir: null, type: d.type };
  if (d.type !== 3) { out.supported = false; out.why = d.type === 4 ? 'network' : d.type === 2 ? 'removable' : 'no-drive'; }
  else if (policy?.off) { out.supported = false; out.why = 'policy-off'; }
  else if (d.nuke === 1) { out.supported = false; out.why = 'bin-off'; }
  else if (d.hr !== 0 || d.used == null) { out.supported = false; out.why = 'query-failed'; }
  out.maxBytes = d.maxMB != null ? d.maxMB * MB : defaultMaxBytes(d.capacity);
  // policy "maximum allowed Recycle Bin size" is a percent of the drive: the smaller limit wins
  const pct = Number(policy?.pct);
  if (policy?.pct != null && pct >= 0 && pct <= 100 && d.capacity > 0) {
    out.maxBytes = Math.min(out.maxBytes, Math.floor(d.capacity * pct / 100));
  }
  out.usedBytes = d.used ?? 0;
  return out;
}

/**
 * Recycle Bin state for drive letters.
 * → { sid, drives: { C: { supported, why, maxBytes, usedBytes, binDir } } }
 * quotaOverride (tests): { C: { maxBytes?, usedBytes?, supported? }, '*': {...} } replaces the measured values.
 */
export async function recycleInfo(letters, { quotaOverride = null } = {}) {
  const want = [...new Set((letters || []).map(l => String(l || '').slice(0, 1).toUpperCase()).filter(l => /^[A-Z]$/.test(l)))];
  const info = { sid: null, drives: {} };
  if (!want.length) return info;
  const raw = JSON.parse(await runPowerShell(PS_INFO, { env: { DC_LETTERS: want.join(',') } }));
  info.sid = quotaOverride?.sid || raw.sid;      // sid override: tests only (the check then looks in an empty bin folder)
  for (const l of want) {
    const out = driveState(raw.drives?.[l], raw.policy);
    const ov = quotaOverride && (quotaOverride[l] || quotaOverride['*']);
    if (ov) {
      if (ov.maxBytes != null) out.maxBytes = ov.maxBytes;
      if (ov.usedBytes != null) out.usedBytes = ov.usedBytes;
      if (ov.supported != null) { out.supported = !!ov.supported; out.why = ov.supported ? null : (ov.why || 'override'); }
    }
    out.binDir = await binDirOf(l, info.sid);
    info.drives[l] = out;
  }
  return info;
}

/** Bytes still free in a drive's bin (0 when not supported). */
export function remainingOf(info, letter) {
  const d = info?.drives?.[letter];
  if (!d || !d.supported) return 0;
  return Math.max(0, d.maxBytes - d.usedBytes);
}

/** "<L>:/$RECYCLE.BIN/<SID>" (NTFS) or "<L>:/$RECYCLE.BIN" (no per-user folder). The folder may not exist yet. */
export async function binDirOf(letter, sid) {
  const base = `${letter}:/$RECYCLE.BIN`;
  if (sid) {
    try { if ((await fsp.lstat(`${base}/${sid}`)).isDirectory()) return `${base}/${sid}`; } catch { /* fall through */ }
  }
  try {
    const names = await fsp.readdir(base);
    if (sid && !names.some(n => /^S-1-/i.test(n))) return base;
  } catch { /* no bin yet */ }
  return sid ? `${base}/${sid}` : base;
}

/** Parse a $I record. → { version, size, deletedMs, original(norm) } or null. */
export function parseIFile(buf) {
  if (!buf || buf.length < 24) return null;
  const version = Number(buf.readBigInt64LE(0));
  const size = Number(buf.readBigInt64LE(8));
  const ft = buf.readBigInt64LE(16);
  const deletedMs = Number(ft / 10000n) - 11644473600000;
  let name;
  if (version === 2) {
    if (buf.length < 28) return null;
    const chars = buf.readInt32LE(24);
    name = buf.subarray(28, Math.min(buf.length, 28 + chars * 2)).toString('utf16le');
  } else if (version === 1) {
    name = buf.subarray(24, Math.min(buf.length, 24 + 520)).toString('utf16le');
  } else return null;
  const nul = name.indexOf('\u0000');
  if (nul >= 0) name = name.slice(0, nul);
  return { version, size, deletedMs, original: norm(name) };
}

async function listINames(binDir) {
  try { return (await fsp.readdir(binDir)).filter(n => /^\$I/i.test(n)); } catch { return []; }
}

/** Every readable $I record in a bin folder: [{ i, r, original, size, deletedMs, rExists }]. */
export async function listBin(binDir, { only = null } = {}) {
  const out = [];
  for (const n of await listINames(binDir)) {
    if (only && !only.has(n)) continue;
    let rec = null;
    try { rec = parseIFile(await fsp.readFile(`${binDir}/${n}`)); } catch { rec = null; }
    if (!rec) continue;
    const r = `${binDir}/$R${n.slice(2)}`;
    let rExists = false;
    try { await fsp.lstat(r); rExists = true; } catch { rExists = false; }
    out.push({ i: `${binDir}/${n}`, r, original: rec.original, size: rec.size, deletedMs: rec.deletedMs, rExists });
  }
  return out;
}

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; }
}

let seq = 0;

/**
 * Send paths to the Recycle Bin (one PowerShell call), then confirm each one.
 * → [{ path, code, gone, verified, i, r, error }]
 *   verified : a new $I record whose original path is this path exists, and its $R is there
 *   gone     : the original path no longer exists
 * A path that is gone but not verified was NOT provably recycled — the caller must report it.
 * `info` is the result of recycleInfo() for the drives involved (needed for the SID / bin folders).
 */
export async function sendToRecycle(paths, { info, timeoutMs = 600000 } = {}) {
  const list = (paths || []).map(norm);
  const results = list.map(p => ({ path: p, code: null, gone: false, verified: false, i: null, r: null, error: null }));
  if (!list.length) return results;
  if (!info) info = await recycleInfo([...new Set(list.map(driveOf))]);

  // Only paths the shell can handle are handed over.
  const send = [];
  for (const r of results) {
    const l = driveOf(r.path);
    if (!l || !info.drives[l]) { r.error = 'no-drive'; continue; }
    if (r.path.length > MAX_SHELL_PATH) { r.error = 'path-too-long'; continue; }
    if (!(await exists(r.path))) { r.error = 'missing'; r.gone = true; continue; }
    send.push(r);
  }
  if (!send.length) return results;

  const letters = [...new Set(send.map(r => driveOf(r.path)))];
  const before = new Map();
  for (const l of letters) before.set(l, new Set(await listINames(await binDirOf(l, info.sid))));

  const jobFile = `${homeDir()}/recycle-${process.pid}-${Date.now()}-${++seq}.json`;
  const bins = [];
  for (const l of letters) bins.push((await binDirOf(l, info.sid)).replace(/\//g, '\\'));
  await fsp.writeFile(jobFile, JSON.stringify({ paths: send.map(r => r.path.replace(/\//g, '\\')), bins }), 'utf8');
  let codes = null, psError = null;
  try {
    const out = await runPowerShell(PS_SEND, { env: { DC_IN: jobFile.replace(/\//g, '\\') }, timeoutMs });
    const parsed = JSON.parse(out.trim() || '[]');
    codes = Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) { psError = String(e.message || e); }
  finally { try { await fsp.unlink(jobFile); } catch { /* already gone */ } }

  // Confirm from the bin itself, whatever PowerShell said. The record can lag a moment behind the call.
  for (let attempt = 0; attempt < 6; attempt++) {
    const found = new Map();
    for (const l of letters) {
      const dir = await binDirOf(l, info.sid);
      const fresh = new Set((await listINames(dir)).filter(n => !before.get(l).has(n)));
      if (!fresh.size) continue;
      for (const rec of await listBin(dir, { only: fresh })) found.set(key(rec.original), rec);
    }
    let pending = 0;
    for (let n = 0; n < send.length; n++) {
      const r = send[n];
      r.code = codes?.[n]?.code ?? null;
      r.gone = !(await exists(r.path));
      const rec = found.get(key(r.path));
      if (rec && rec.rExists) { r.verified = true; r.i = norm(rec.i); r.r = norm(rec.r); }
      else if (r.gone) pending++;
    }
    if (!pending) break;
    await new Promise(res => setTimeout(res, 200));
  }
  for (let n = 0; n < send.length; n++) {
    const r = send[n];
    if (r.verified) continue;
    if (psError) r.error = psError;
    else if (r.code === -2 && !r.gone) r.error = 'stopped';      // not sent: an earlier path left no record
    else if (r.code !== 0 && r.code != null) r.error = 'shell-' + r.code;
    else if (r.gone) r.error = 'unverified';
    else r.error = 'not-moved';
  }
  return results;
}
