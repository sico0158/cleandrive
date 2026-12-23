// drives.mjs — finds the drives attached to this PC (letter, kind, free space) and the size of the
// Windows files that are measured but never listed (page file, hibernation file).
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { runPs } from './installed.mjs';
import { sysTool, homeDir } from './paths.mjs';

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$media = @{}
try {
  foreach ($p in Get-Partition) {
    if (-not $p.DriveLetter) { continue }
    $d = Get-Disk -Number $p.DiskNumber
    $pd = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq "$($p.DiskNumber)" } | Select-Object -First 1
    $media["$($p.DriveLetter)"] = @{ media = "$($pd.MediaType)"; bus = "$($d.BusType)" }
  }
} catch {}
$out = @()
foreach ($l in Get-CimInstance Win32_LogicalDisk) {
  $letter = $l.DeviceID.Substring(0,1)
  $sys = @{}
  if ($l.DriveType -eq 3) {
    foreach ($f in [System.IO.Directory]::GetFiles($l.DeviceID + '\\', '*.sys')) {
      $n = [System.IO.Path]::GetFileName($f).ToLower()
      if ('pagefile.sys','hiberfil.sys','swapfile.sys' -contains $n) { $sys[$n] = (New-Object System.IO.FileInfo $f).Length }
    }
  }
  $m = $media[$letter]
  $out += [pscustomobject]@{
    letter = $letter; type = [int]$l.DriveType; label = "$($l.VolumeName)"
    size = [double]$l.Size; free = [double]$l.FreeSpace
    media = $(if ($m) { $m.media } else { '' }); bus = $(if ($m) { $m.bus } else { '' }); system = $sys
  }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress
`;

/**
 * [{ letter:"C", label, kind:"SSD"|"HDD"|"USB"|"네트워크"|"디스크", removable:bool, size, free,
 *    system:{ pagefile, hiberfil, swapfile } }]
 * Fixed internal drives come first. CD drives and drives without media are left out.
 */
export async function listDrives() {
  let rows = [];
  try { rows = JSON.parse(await runPs(SCRIPT, { timeoutMs: 30000 })); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [rows];
  const out = [];
  for (const r of rows) {
    if (!r || !r.size || r.type === 5) continue;
    const usb = /usb|sd|mmc/i.test(r.bus || '') || r.type === 2;
    const net = r.type === 4;
    let kind = '디스크';
    if (net) kind = '네트워크';
    else if (usb) kind = 'USB';
    else if (/ssd/i.test(r.media) || /nvme/i.test(r.bus)) kind = 'SSD';
    else if (/hdd/i.test(r.media)) kind = 'HDD';
    const sys = r.system || {};
    out.push({
      letter: String(r.letter).toUpperCase(), label: r.label || '', kind,
      removable: usb || net, size: r.size, free: r.free,
      system: { pagefile: sys['pagefile.sys'] || 0, hiberfil: sys['hiberfil.sys'] || 0, swapfile: sys['swapfile.sys'] || 0 },
    });
  }
  out.sort((a, b) => (a.removable - b.removable) || a.letter.localeCompare(b.letter));
  return out;
}

/**
 * { C: bytes free now } for the given drive letters. One quick question per drive to Windows, no file is opened.
 * A drive that cannot be read (unplugged meanwhile) is left out.
 */
export async function freeSpace(letters) {
  const out = {};
  for (const l of new Set((letters || []).map(x => String(x).toUpperCase()))) {
    if (!/^[A-Z]$/.test(l)) continue;
    try { const s = await fs.statfs(l + ':/'); out[l] = Number(s.bavail) * Number(s.bsize); } catch { /* not there */ }
  }
  return out;
}

/** Lower-case names of the programs running now (one tasklist call). */
export function runningNames() {
  return new Promise(resolve => {
    execFile(sysTool('tasklist.exe'), ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      const set = new Set();
      for (const line of String(out || '').split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)"/);
        if (m) set.add(m[1].toLowerCase());
      }
      resolve(set);
    });
  });
}

const EDGE = 'msedge.exe';
const EDGE_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$out = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ForEach-Object { "$($_.CommandLine)" })
ConvertTo-Json -InputObject @($out) -Compress
`;
let edgeSeen = { at: 0, value: true };

/**
 * true when an Edge that is not this tool's own window is running. The tool's window is an Edge started with its
 * own profile folder (homeDir()/edge-profile), so by name alone Edge would always look "running" while the tool is open.
 * A process whose command line cannot be read counts as the user's Edge.
 */
export async function edgeRunsBesidesUs() {
  if (Date.now() - edgeSeen.at < 3000) return edgeSeen.value;
  let value = true;
  try {
    const mine = (homeDir() + '/edge-profile').toLowerCase();
    const lines = JSON.parse(await runPs(EDGE_SCRIPT) || '[]');
    value = (Array.isArray(lines) ? lines : [lines]).some(cl => !String(cl || '').toLowerCase().replace(/\\/g, '/').includes(mine));
  } catch { value = true; }
  edgeSeen = { at: Date.now(), value };
  return value;
}

/** Fill item.running from item.procs. */
export async function refreshRunning(items) {
  const names = await runningNames();
  if (names.has(EDGE) && items.some(it => (it.procs || []).some(p => String(p).toLowerCase() === EDGE))) {
    if (!(await edgeRunsBesidesUs())) names.delete(EDGE);
  }
  for (const it of items) it.running = (it.procs || []).some(p => names.has(String(p).toLowerCase()));
  return items;
}
