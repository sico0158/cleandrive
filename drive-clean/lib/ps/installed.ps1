# installed.ps1 - read-only inventory of what is installed on this PC. Prints one JSON object (UTF-8).
# ASCII only (Windows PowerShell 5.1 reads BOM-less files as ANSI). Run by lib/installed.mjs.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

$out = @{}
# Two Hangul letters built from code points: installed.mjs compares them to prove the pipe is UTF-8.
$out.probe = ([string][char]0xD55C) + ([string][char]0xAE00)

# --- registry uninstall lists (three places) ---
$progs = New-Object System.Collections.ArrayList
$hklm64 = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
$hklm32 = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry32)
$hkcu = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Default)
$unPath = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
foreach ($pair in @(@('HKLM', $hklm64), @('HKLM32', $hklm32), @('HKCU', $hkcu))) {
  $k = $pair[1].OpenSubKey($unPath)
  if ($null -eq $k) { continue }
  foreach ($n in $k.GetSubKeyNames()) {
    $s = $k.OpenSubKey($n)
    if ($null -eq $s) { continue }
    $dn = [string]$s.GetValue('DisplayName')
    if ($dn) {
      $size = $s.GetValue('EstimatedSize')
      if ($null -eq $size) { $size = 0 }
      [void]$progs.Add(@{
        name = $dn
        publisher = [string]$s.GetValue('Publisher')
        installLocation = [string]$s.GetValue('InstallLocation')
        uninstallString = [string]$s.GetValue('UninstallString')
        quietUninstallString = [string]$s.GetValue('QuietUninstallString')
        displayIcon = [string]$s.GetValue('DisplayIcon')
        sizeKB = [long]$size
        systemComponent = ([string]$s.GetValue('SystemComponent') -eq '1')
        key = ($pair[0] + '\' + $n)
      })
    }
    $s.Close()
  }
  $k.Close()
}
$out.programs = $progs

# --- store apps ---
$appx = New-Object System.Collections.ArrayList
foreach ($a in @(Get-AppxPackage)) {
  if ($null -eq $a) { continue }
  [void]$appx.Add(@{ name = [string]$a.Name; family = [string]$a.PackageFamilyName; installLocation = [string]$a.InstallLocation })
}
if ($appx.Count -eq 0) {
  # Get-AppxPackage can fail when the module path is polluted: fall back to the per-user package repository.
  $rk = $hkcu.OpenSubKey('Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages')
  if ($null -ne $rk) {
    foreach ($n in $rk.GetSubKeyNames()) {
      $s = $rk.OpenSubKey($n)
      $parts = $n.Split('_')
      $fam = $parts[0]
      if ($parts.Length -ge 5) { $fam = $parts[0] + '_' + $parts[$parts.Length - 1] }
      [void]$appx.Add(@{ name = $parts[0]; family = $fam; installLocation = [string]$s.GetValue('PackageRootFolder') })
      $s.Close()
    }
  }
}
$out.appx = $appx

# --- Steam ---
$steamPath = ''
$sk = $hkcu.OpenSubKey('Software\Valve\Steam')
if ($null -ne $sk) { $steamPath = [string]$sk.GetValue('SteamPath') }
if (-not $steamPath) {
  $sk = $hklm32.OpenSubKey('SOFTWARE\Valve\Steam')
  if ($null -ne $sk) { $steamPath = [string]$sk.GetValue('InstallPath') }
}
$out.steamPath = $steamPath

# --- traces of programs that are not in the uninstall lists ---
$cmds = New-Object System.Collections.ArrayList     # raw command lines / exe paths
$links = New-Object System.Collections.ArrayList    # shortcuts: name + target

$sh = New-Object -ComObject WScript.Shell
$deskUser = [Environment]::GetFolderPath('Desktop')
$deskAll = [Environment]::GetFolderPath('CommonDesktopDirectory')
$lnkDirs = @(
  @($deskUser, $false), @($deskAll, $false),
  @([Environment]::GetFolderPath('StartMenu'), $true), @([Environment]::GetFolderPath('CommonStartMenu'), $true),
  @(($env:APPDATA + '\Microsoft\Internet Explorer\Quick Launch'), $true)
)
foreach ($d in $lnkDirs) {
  if (-not $d[0] -or -not (Test-Path -LiteralPath $d[0])) { continue }
  if ($d[1]) { $files = Get-ChildItem -LiteralPath $d[0] -Recurse -Filter *.lnk -File -Force }
  else { $files = Get-ChildItem -LiteralPath $d[0] -Filter *.lnk -File -Force }
  foreach ($f in @($files)) {
    if ($null -eq $f) { continue }
    $t = ''
    try { $t = [string]$sh.CreateShortcut($f.FullName).TargetPath } catch { $t = '' }
    if ($t) { [void]$links.Add(@{ name = [string]$f.BaseName; target = $t }) }
  }
}
$out.shortcuts = $links
$out.desktop = $deskUser

foreach ($base in @($hklm64, $hklm32, $hkcu)) {
  $k = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths')
  if ($null -ne $k) {
    foreach ($n in $k.GetSubKeyNames()) {
      $s = $k.OpenSubKey($n)
      if ($null -eq $s) { continue }
      $v = [string]$s.GetValue('')
      if ($v) { [void]$cmds.Add($v) }
      $s.Close()
    }
    $k.Close()
  }
  $k = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Run')
  if ($null -ne $k) {
    foreach ($n in $k.GetValueNames()) { $v = [string]$k.GetValue($n); if ($v) { [void]$cmds.Add($v) } }
    $k.Close()
  }
}
$k = $hklm64.OpenSubKey('SYSTEM\CurrentControlSet\Services')
if ($null -ne $k) {
  foreach ($n in $k.GetSubKeyNames()) {
    $s = $k.OpenSubKey($n)
    if ($null -eq $s) { continue }
    $v = [string]$s.GetValue('ImagePath')
    if ($v) { [void]$cmds.Add($v) }
    $s.Close()
  }
  $k.Close()
}
foreach ($p in @(Get-Process)) {
  $v = ''
  try { $v = [string]$p.Path } catch { $v = '' }
  if ($v) { [void]$cmds.Add($v) }
}
$out.commands = $cmds

$drives = New-Object System.Collections.ArrayList
foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
  if ($d.DriveType -eq [System.IO.DriveType]::Fixed -and $d.IsReady) { [void]$drives.Add([string]$d.Name) }
}
$out.fixedDrives = $drives

$out | ConvertTo-Json -Depth 4 -Compress
