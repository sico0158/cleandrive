// shellmenu.mjs — the Explorer menu "드라이브 정리: 항상 두기" on folders.
//   Written under HKCU only (HKCU\Software\Classes\Directory\shell\DriveCleanKeep), so no administrator is needed.
//   Clicking it runs the launcher with --keep "<folder>", which calls keep-cli.mjs and shows the result.
//   Windows 11 shows HKCU verbs like this one under "추가 옵션 표시" unless the PC uses the full (classic) menu.
// Tests point DRIVE_CLEAN_MENU_KEY at a key of their own under HKCU:\Software\.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPowerShell } from './recycle.mjs';

export const MENU_LABEL = '드라이브 정리: 제외 목록에 추가';
const DEFAULT_KEY = 'HKCU:\\Software\\Classes\\Directory\\shell\\DriveCleanKeep';

/** The registry key (PowerShell provider form). Only keys below HKCU:\Software\ are accepted. */
export function menuKey() {
  const k = process.env.DRIVE_CLEAN_MENU_KEY || DEFAULT_KEY;
  if (!/^HKCU:\\Software\\[^\\]/i.test(k) || /["'`$]/.test(k)) throw new Error('menu key must be below HKCU:\\Software\\');
  return k;
}

/** The tool folder (the one holding drive-clean/). */
function toolRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * What the menu runs. The exe that started this server (DRIVE_CLEAN_LAUNCHER, set by the launcher) when it is
 * still there, else an exe under its usual name next to drive-clean/, else the spare launcher
 * "드라이브 정리.wsf" through wscript. null when none exists.
 */
export function menuTarget({ root = toolRoot(), launcher = process.env.DRIVE_CLEAN_LAUNCHER } = {}) {
  // started without the launcher (keep-cli, start.cmd): the exe under its usual names next to drive-clean/
  if (!launcher) launcher = ['드라이브 정리.exe', 'cleandrive.exe'].map(n => path.join(root, n)).find(f => fs.existsSync(f));
  if (launcher && /\.exe$/i.test(launcher) && fs.existsSync(launcher)) {
    const exe = path.resolve(launcher);
    return { kind: 'exe', file: exe, command: `"${exe}" --keep "%1"`, icon: `"${exe}",0` };
  }
  const wsf = path.join(root, '드라이브 정리.wsf');
  if (fs.existsSync(wsf)) {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const wscript = path.join(sysRoot, 'System32', 'wscript.exe');
    return { kind: 'wsf', file: wsf, command: `"${wscript}" "${wsf}" //job:Keep "%1"`, icon: null };
  }
  return null;
}

/** The file a saved command starts: the first quoted part, or for wscript the .wsf after it. */
function fileOf(command) {
  const parts = [...String(command || '').matchAll(/"([^"]*)"/g)].map(m => m[1]);
  if (!parts.length) return null;
  if (/\\wscript\.exe$/i.test(parts[0])) return parts[1] || null;
  return parts[0];
}

/**
 * { state, command, file, expected }
 *   state: "on"    the menu is there and runs this copy of the tool
 *          "off"   no menu
 *          "other" a menu is there but runs another copy, or a file that is gone
 */
export async function menuStatus(opts = {}) {
  const key = menuKey();
  const out = await runPowerShell(`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$k = $env:DC_KEY + '\\command'
if (Test-Path -LiteralPath $k) { [Console]::Out.Write((Get-Item -LiteralPath $k).GetValue('')) } else { [Console]::Out.Write([char]0) }
`, { env: { DC_KEY: key } });
  const target = menuTarget(opts);
  const expected = target ? target.command : null;
  if (out === '\0') return { state: 'off', command: null, file: null, expected };
  const file = fileOf(out);
  const same = !!expected && out === expected && !!file && fs.existsSync(file);
  return { state: same ? 'on' : 'other', command: out, file, expected };
}

/** Put the menu in (or point it at this copy). Throws when there is nothing to run. */
export async function menuOn(opts = {}) {
  const target = menuTarget(opts);
  if (!target) throw new Error('no launcher');
  await runPowerShell(`
$ErrorActionPreference = 'Stop'
$k = $env:DC_KEY
$c = $k + '\\command'
if (-not (Test-Path -LiteralPath $c)) { New-Item -Path $c -Force | Out-Null }
Set-ItemProperty -LiteralPath $k -Name '(default)' -Value $env:DC_LABEL
if ($env:DC_ICON) { Set-ItemProperty -LiteralPath $k -Name 'Icon' -Value $env:DC_ICON }
elseif ($null -ne (Get-Item -LiteralPath $k).GetValue('Icon')) { Remove-ItemProperty -LiteralPath $k -Name 'Icon' }
Set-ItemProperty -LiteralPath $c -Name '(default)' -Value $env:DC_CMD
`, { env: { DC_KEY: menuKey(), DC_LABEL: MENU_LABEL, DC_ICON: target.icon || '', DC_CMD: target.command } });
  return menuStatus(opts);
}

/** Take the menu out. Nothing else under Directory\shell is touched. */
export async function menuOff(opts = {}) {
  await runPowerShell(`
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $env:DC_KEY) { Remove-Item -LiteralPath $env:DC_KEY -Recurse -Force }
`, { env: { DC_KEY: menuKey() } });
  return menuStatus(opts);
}

/**
 * The Windows folder picker, on top of other windows. → the chosen folder ("C:\…") or null when closed.
 * Runs until the user answers (up to 10 minutes).
 */
export async function pickFolder() {
  const out = await runPowerShell(`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.FormBorderStyle = 'None'; $owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = $env:DC_TITLE
$d.ShowNewFolderButton = $false
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
$owner.Close()
`, { env: { DC_TITLE: '제외 목록에 추가' }, timeoutMs: 10 * 60 * 1000 });
  return out.trim() || null;
}
