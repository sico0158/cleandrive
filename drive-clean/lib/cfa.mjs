// cfa.mjs — Windows Security "controlled folder access". When it is on, programs it does not trust (node, PowerShell)
// cannot change files under the protected folders, and every try puts a "change blocked" notice on the user's screen.
// Rows under those folders are marked when scanning and skipped when deleting, so this tool never tries.
import { runPs } from './installed.mjs';
import { norm, isUnder } from './paths.mjs';

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$mode = -1; $extra = @()
try { $p = Get-MpPreference -ErrorAction Stop; $mode = [int]$p.EnableControlledFolderAccess; $extra = @($p.ControlledFolderAccessProtectedFolders | Where-Object { $_ }) } catch {}
$own = @('MyDocuments','MyPictures','MyVideos','MyMusic','Favorites','CommonDocuments','CommonPictures','CommonVideos','CommonMusic') |
  ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ }
ConvertTo-Json -InputObject ([pscustomobject]@{ mode = $mode; folders = @($own) + @($extra) }) -Compress
`;

let cache = null;

/**
 * { on:bool, folders:[path] }. on is true only for mode 1 (changes are blocked); audit modes only write a log.
 * When the setting cannot be read (another antivirus, no Defender) it counts as off.
 */
export function cfaInfo() {
  if (!cache) {
    cache = (async () => {
      try {
        const r = JSON.parse(await runPs(SCRIPT, { timeoutMs: 20000 }));
        const folders = [...new Set((Array.isArray(r.folders) ? r.folders : [r.folders]).filter(Boolean).map(norm))];
        return { on: Number(r.mode) === 1, folders };
      } catch { return { on: false, folders: [] }; }
    })();
  }
  return cache;
}

/** Tests: set the answer by hand, or pass null to read it again. */
export function setCfaInfo(info) { cache = info ? Promise.resolve(info) : null; }

/** true when any of these paths is a protected folder or lies under one. */
export function cfaHit(paths, info) {
  if (!info || !info.on) return false;
  return (paths || []).some(p => p && info.folders.some(f => isUnder(norm(p), f)));
}

/** Fill item.guard for rows this tool must not touch while controlled folder access is on. */
export async function markGuard(items) {
  const info = await cfaInfo();
  for (const it of items) {
    if (it.action?.type === 'uninstall-only') { it.guard = false; continue; }
    const targets = [...(Array.isArray(it.paths) ? it.paths : []), it.keyPath, ...(it.action?.dbs || [])];
    it.guard = cfaHit(targets, info);
  }
  return items;
}
