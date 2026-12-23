// winapp2.mjs — reads the community cleaning rules (Winapp2.ini) and says which cache / log / temp rules
// apply to this PC. Read-only: nothing is deleted here.
// The rule file is CC-BY-SA-4.0, so it is downloaded to the per-PC state folder and never stored in the repository.
//
// Result row of matchWinapp2:
//   { name, category:"cache"|"log"|"temp", targets:[{dir, patterns:["*.*"], recurse, removeSelf}],
//     excludes:[string], procs:[], warning|null, detectHit, tags:[], paths:[dir…], files:[pattern…] }
// excludes strings (all normalised "C:/..."):
//   no wildcard          → that path and everything below it is kept
//   "C:/a/*.dat"         → files matching in that folder          (* and ? never cross a "/")
//   "C:/a/**/*.dat"      → files matching in that folder or below
import fs from 'node:fs';
import os from 'node:os';
import { norm, key, isUnder, homeDir, expandEnv } from './paths.mjs';
import { isProtected, linkAbove } from './protect.mjs';
import { runPs } from './installed.mjs';

export const WINAPP2_URL = 'https://raw.githubusercontent.com/MoscaDotTo/Winapp2/master/Winapp2.ini';
const MAX_AGE_MS = 7 * 86400000;

/** Ini text → entries. Only what this tool uses is kept (RegKey lines are dropped on purpose). */
export function parseWinapp2(text) {
  const entries = [];
  let cur = null;
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      cur = { name: sec[1].replace(/\s*\*\s*$/, '').trim(), section: '', langSecRef: '', detects: [], detectFiles: [],
        detectOS: '', specialDetect: '', warning: '', fileKeys: [], excludeKeys: [] };
      entries.push(cur);
      continue;
    }
    if (!cur) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim().toLowerCase(), v = line.slice(eq + 1).trim();
    if (!v) continue;
    if (/^detectfile\d*$/.test(k)) cur.detectFiles.push(v);
    else if (/^detect\d*$/.test(k)) cur.detects.push(v);
    else if (k === 'detectos') cur.detectOS = v;
    else if (k === 'specialdetect') cur.specialDetect = v;
    else if (k === 'warning') cur.warning = v;
    else if (k === 'section') cur.section = v;
    else if (k === 'langsecref') cur.langSecRef = v;
    else if (/^filekey\d*$/.test(k)) {
      const parts = v.split('|');
      const flag = (parts[2] || '').trim().toUpperCase();
      cur.fileKeys.push({
        path: parts[0].trim(),
        patterns: (parts[1] || '*.*').split(';').map(s => s.trim()).filter(Boolean),
        recurse: flag === 'RECURSE' || flag === 'REMOVESELF',
        removeSelf: flag === 'REMOVESELF',
      });
    } else if (/^excludekey\d*$/.test(k)) {
      const parts = v.split('|');
      const type = parts[0].trim().toUpperCase();
      if (type === 'FILE' || type === 'PATH') {
        cur.excludeKeys.push({ type, path: (parts[1] || '').trim(), patterns: (parts[2] || '').split(';').map(s => s.trim()).filter(Boolean) });
      }
    }
  }
  return entries;
}

/**
 * Load the rules. The copy lives in `home`/winapp2.ini; when it is missing or older than 7 days it is
 * downloaded again (5 s limit). A failed download falls back to the copy, or to nothing.
 * @returns {Promise<{entries:object[], source:"fresh"|"cached"|"none", date:string|null}>}
 */
export async function loadWinapp2({ home, fetchIfOld = true, url = WINAPP2_URL, timeoutMs = 5000, now = Date.now() } = {}) {
  const dir = norm(home || homeDir());
  const file = dir + '/winapp2.ini';
  let st = null;
  try { st = await fs.promises.stat(file); } catch { st = null; }
  let source = st ? 'cached' : 'none';
  if (fetchIfOld && (!st || now - st.mtimeMs > MAX_AGE_MS)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      if (!/^\s*\[.+\]\s*$/m.test(text) || !/^FileKey\d*=/mi.test(text)) throw new Error('not a rule file');
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = file + '.tmp-' + process.pid;
      await fs.promises.writeFile(tmp, text, 'utf8');
      await fs.promises.rename(tmp, file);
      st = await fs.promises.stat(file);
      source = 'fresh';
    } catch { /* keep whatever copy there was */ }
  }
  if (!st) return { entries: [], source: 'none', date: null };
  const entries = parseWinapp2(await fs.promises.readFile(file, 'utf8'));
  return { entries, source, date: new Date(st.mtimeMs).toISOString().slice(0, 10) };
}

// --- which rules we dare to use -------------------------------------------------------------------
const DENY = /histor|cookie|session|password|passwd|\bmru\b|recent|autofill|auto-?complete|\bforms?\b|saved|\bsaves?\b|login|bookmark|typed|search|jump ?list|backup|setting|preference|database|\bdb\b|storage|offline|sync|profile|document|download|screenshot|replay|record|chat|message|mail|contact|account|credential|licen[sc]e|\bkeys?\b|favorit|playlist|librar|compact|vacuum|registry|shortcut|\bsent\b|draft|\bnotes?\b|wallet|\bsaved\b/i;
/** cache | log | temp for a rule name, or null when the rule is not one we use. */
export function classify(name) {
  const n = String(name || '');
  if (DENY.test(n)) return null;
  if (/\bcach(e|es|ed)\b|\bshader ?cach/i.test(n) || /cache\b/i.test(n)) return 'cache';
  if (/\blogs?\b|\blog files?\b|\bdumps?\b|\bmemory dumps?\b|\bcrash(es)?( ?reports?| ?dumps?)?\b|\bminidumps?\b/i.test(n)) return 'log';
  if (/\btemp\b|\btemporary\b|\btmp\b/i.test(n)) return 'temp';
  return null;
}

// "CRLogs", "logs", "Log" count; "Catalog" and "Dialogs" do not (lower-case "log" must start the name or follow a non-letter).
const SAFE_DIR = { test: s => /cache|temp|tmp|dump|crash|shader/i.test(s) || /(?:^|[^A-Za-z])[Ll]ogs?$|[a-zA-Z]Logs?$|^[Ll]ogs?(?![a-z])/.test(s) };
const SAFE_PATTERN = /^\*\.(log|tmp|temp|dmp|mdmp|etl|old)$/i;

// Database folders keep files that look like throw-away ones: an ESE database writes edb.log / edb00001.log /
// edb.chk next to its .edb, a LevelDB store writes 000008.log / LOG / CURRENT / MANIFEST-…. Removing those breaks
// the database, so such folders and files are never targets, whatever rule or pattern points at them.
const DB_DIR = /database|leveldb|indexeddb/i;
const DB_FILE = /^edb[^/]*\.(log|chk|jrs)$|\.(edb|jrs|chk)$|database/i;   // also "Affiliation Database", "… Database-journal"
/** true when a folder name says "database" (Database, AutofillStrikeDatabase, leveldb, IndexedDB …). */
export function isDbDirName(name) { return DB_DIR.test(String(name || '')); }
/** true when any part of the path is a database folder. */
export function inDbFolder(p) { return norm(p).split('/').slice(1).some(isDbDirName); }
/** true when a folder's own file names show a database lives right in it (ESE or LevelDB). */
export function namesShowDb(names) { return names.some(n => /\.(edb|jrs)$/i.test(n) || /^MANIFEST-\d+$/.test(n) || /^edb[^/]*\.(log|chk)$/i.test(n)); }
/**
 * true when a database folder sits inside `dir` (looked at up to `depth` levels, links not entered).
 * Callers that would remove `dir` as one whole folder must use expandTargets instead when this is true.
 */
export async function holdsDb(dir, depth = 3) {
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return false; }
  if (namesShowDb(ents.filter(e => e.isFile()).map(e => e.name))) return true;
  for (const e of ents) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (isDbDirName(e.name)) return true;
    if (depth > 1 && await holdsDb(dir + '/' + e.name, depth - 1)) return true;
  }
  return false;
}
/**
 * A rule named "… Caches" can still carry lines for databases or certificates (journals, cert9.db).
 * So each folder line is checked again: "every file" lines must point at a folder that itself is named like a
 * cache / log / temp / dump folder (last two path parts), other lines may only name throw-away file types.
 */
export function safeTarget(dir, patterns) {
  const pats = patterns && patterns.length ? patterns : ['*.*'];
  if (pats.every(p => p === '*.*' || p === '*')) return norm(dir).split('/').slice(-2).some(s => SAFE_DIR.test(s));
  return pats.every(p => SAFE_PATTERN.test(p));
}

const KIND_WORD = { cache: '캐시', log: '로그·덤프', temp: '임시 파일' };
// Folder names every program uses for throw-away files. "LocalCache", "avatarcache", "Media Cache Files" are not
// here on purpose: some programs keep real data under such names, so those rows are shown as "check first".
const SURE_LEAF = /^(cache|caches|code cache|gpucache|grshadercache|shadercache|shader[-_ ]?cache|dawn[a-z]*cache|graphitedawncache|[a-z_]*crx_cache|htmlcache|httpcache|webcache\d*|dxcache|dxccache|glcache|vkcache|d3dscache|nv_cache|logs?|crashpad|crash ?reports?|crashes|crashlogs|crashdumps|dumps?|tempstate|te?mp|squirreltemp)$/i;
/** True when a folder line may be removed without asking: a throw-away file type, or a folder named like one. */
export function sureTarget(dir, patterns) {
  const pats = patterns && patterns.length ? patterns : ['*.*'];
  if (!pats.every(p => p === '*.*' || p === '*')) return true;      // safeTarget already limited these to *.log, *.tmp …
  return SURE_LEAF.test(norm(dir).split('/').pop());
}
/** cache | log | temp for one folder line of a rule whose name does not say which. */
export function kindOfTarget(dir, patterns) {
  const pats = patterns && patterns.length ? patterns : ['*.*'];
  const tail = norm(dir).split('/').slice(-2).join('/');
  if (!pats.every(p => p === '*.*' || p === '*')) return pats.every(p => /\.(log|dmp|mdmp|etl)$/i.test(p)) ? 'log' : 'temp';
  if (/cache|shader/i.test(tail)) return 'cache';
  if (/dump|crash|logs?$|logs?\//i.test(tail)) return 'log';
  if (/te?mp/i.test(tail)) return 'temp';
  return 'cache';
}

// --- variables and wildcards ----------------------------------------------------------------------
function knownFolders() {
  const home = norm(os.homedir());
  const pf = norm(expandEnv('%ProgramFiles%')), pf86 = norm(expandEnv('%ProgramFiles(x86)%'));
  const one = process.env.OneDrive ? norm(process.env.OneDrive) : null;
  const user = sub => [home + '/' + sub, ...(one ? [one + '/' + sub] : [])];
  return {
    programfiles: [...new Set([pf, pf86])],
    commonprogramfiles: [...new Set([pf + '/Common Files', pf86 + '/Common Files'])],
    documents: user('Documents'), music: user('Music'), pictures: user('Pictures'), video: user('Videos'), videos: user('Videos'),
    homedrive: [norm(expandEnv('%SystemDrive%')).replace(/\/$/, '')], rootdir: [norm(expandEnv('%SystemDrive%')).replace(/\/$/, '')],
  };
}
/** "%LocalAppData%\\X\\*" → every concrete normalised form (ProgramFiles gives two). Unknown variable → []. */
export function expandVars(p) {
  const kf = knownFolders();
  let outs = [String(p)];
  const m = /%([^%]+)%/.exec(outs[0]);
  if (m && kf[m[1].toLowerCase()]) outs = kf[m[1].toLowerCase()].map(v => outs[0].replace(m[0], v));
  return outs.map(s => norm(expandEnv(s))).filter(s => !s.includes('%') && /^[A-Z]:\//.test(s));
}
const HAS_WILD = /[*?]/;
function wildRe(seg) {
  return new RegExp('^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$', 'i');
}
/** File name test for winapp2 patterns ("*.*" and "*" mean every file). */
export function fileMatcher(patterns) {
  const pats = (patterns && patterns.length ? patterns : ['*.*']);
  if (pats.some(p => p === '*.*' || p === '*')) return () => true;
  const res = pats.map(wildRe);
  return name => res.some(r => r.test(name));
}
/** Paths (files or folders) matching a normalised pattern whose folder parts may hold * or ?. Links are not entered. */
export async function defaultGlob(pattern) {
  const parts = norm(pattern).split('/');
  let cur = [parts[0]];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i], last = i === parts.length - 1;
    const next = [];
    if (!HAS_WILD.test(seg)) {
      for (const c of cur) next.push(c + '/' + seg);
    } else {
      const re = wildRe(seg);
      for (const c of cur) {
        let ents;
        try { ents = await fs.promises.readdir(c + '/', { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          if (e.isSymbolicLink() || !re.test(e.name)) continue;
          if (last || e.isDirectory()) next.push(c + '/' + e.name);
        }
      }
    }
    cur = next;
    if (!cur.length) return [];
  }
  const out = [];
  for (const c of cur) { try { await fs.promises.lstat(c); out.push(norm(c)); } catch { /* not there */ } }
  return out;
}
async function defaultExists(p) { try { await fs.promises.lstat(p); return true; } catch { return false; } }
async function defaultIsDir(p) { try { const s = await fs.promises.lstat(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } }

const REG_PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$views = @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)
$sb = New-Object System.Text.StringBuilder
foreach ($line in [Console]::In.ReadToEnd().Split([char]10)) {
  $k = $line.Trim()
  if (-not $k) { continue }
  $found = $false
  $i = $k.IndexOf('\')
  if ($i -gt 0) {
    $h = $k.Substring(0, $i).ToUpper()
    $sub = $k.Substring($i + 1)
    $hive = $null
    if ($h -eq 'HKCU' -or $h -eq 'HKEY_CURRENT_USER') { $hive = [Microsoft.Win32.RegistryHive]::CurrentUser }
    elseif ($h -eq 'HKLM' -or $h -eq 'HKEY_LOCAL_MACHINE') { $hive = [Microsoft.Win32.RegistryHive]::LocalMachine }
    elseif ($h -eq 'HKCR' -or $h -eq 'HKEY_CLASSES_ROOT') { $hive = [Microsoft.Win32.RegistryHive]::ClassesRoot }
    elseif ($h -eq 'HKU' -or $h -eq 'HKEY_USERS') { $hive = [Microsoft.Win32.RegistryHive]::Users }
    if ($null -ne $hive) {
      foreach ($v in $views) {
        $b = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $v)
        $o = $b.OpenSubKey($sub)
        if ($null -ne $o) { $found = $true; $o.Close(); break }
      }
    }
  }
  if ($found) { [void]$sb.Append('1') } else { [void]$sb.Append('0') }
}
$sb.ToString()
`;
/** Which of these registry keys exist (one hidden PowerShell run). Returns a Set of the lower-cased keys. */
export async function defaultRegExists(keys) {
  const list = [...new Set(keys.map(k => k.trim()).filter(Boolean))];
  const hit = new Set();
  if (!list.length) return hit;
  const out = (await runPs(REG_PS, { stdin: list.join('\n') + '\n' })).trim();
  if (out.length !== list.length) throw new Error('winapp2: registry check returned ' + out.length + ' answers for ' + list.length + ' keys');
  list.forEach((k, i) => { if (out[i] === '1') hit.add(k.toLowerCase()); });
  return hit;
}

function osOk(spec) {
  if (!spec) return true;
  const [min, max] = spec.split('|').map(s => s.trim());
  const cur = os.release().split('.').slice(0, 2).map(Number);
  const cmp = v => { const p = v.split('.').map(Number); return (cur[0] - (p[0] || 0)) || (cur[1] - (p[1] || 0)); };
  if (min && cmp(min) < 0) return false;
  if (max && cmp(max) > 0) return false;
  return true;
}
const SPECIAL = {
  DET_CHROME: ['%LocalAppData%/Google/Chrome/User Data'], DET_MOZILLA: ['%AppData%/Mozilla/Firefox'],
  DET_THUNDERBIRD: ['%AppData%/Thunderbird'], DET_OPERA: ['%AppData%/Opera Software'],
};
const BROWSER_DIRS = [
  ['%LocalAppData%/Google/Chrome', 'chrome.exe'], ['%LocalAppData%/Microsoft/Edge', 'msedge.exe'],
  ['%AppData%/Mozilla/Firefox', 'firefox.exe'], ['%LocalAppData%/Mozilla/Firefox', 'firefox.exe'],
  ['%LocalAppData%/BraveSoftware', 'brave.exe'], ['%LocalAppData%/Naver/Naver Whale', 'whale.exe'],
  ['%AppData%/Opera Software', 'opera.exe'], ['%LocalAppData%/Opera Software', 'opera.exe'],
  ['%LocalAppData%/Vivaldi', 'vivaldi.exe'], ['%LocalAppData%/Chromium', 'chrome.exe'],
];
const KNOWN_PROCS = [
  [/discord/i, ['Discord.exe']], [/\bsteam\b/i, ['steam.exe']], [/spotify/i, ['Spotify.exe']], [/slack/i, ['slack.exe']],
  [/\bteams\b/i, ['ms-teams.exe', 'Teams.exe']], [/visual studio code|vs ?code/i, ['Code.exe']], [/zoom/i, ['Zoom.exe']],
  [/telegram/i, ['Telegram.exe']], [/notion/i, ['Notion.exe']], [/battle\.?net/i, ['Battle.net.exe']],
  [/epic games/i, ['EpicGamesLauncher.exe']], [/unity hub/i, ['Unity Hub.exe']], [/\bobs\b/i, ['obs64.exe']],
  [/kakao ?talk/i, ['KakaoTalk.exe']], [/whatsapp/i, ['WhatsApp.exe']], [/\bskype\b/i, ['Skype.exe']],
  [/google chrome|\bchrome\b/i, ['chrome.exe']], [/\bedge\b/i, ['msedge.exe']], [/firefox/i, ['firefox.exe']],
  [/\bbrave\b/i, ['brave.exe']], [/\bopera\b/i, ['opera.exe']], [/vivaldi/i, ['vivaldi.exe']], [/whale/i, ['whale.exe']],
];

/**
 * Rules that apply to this PC. opts.exists / glob / isDir / regExists can be replaced (tests).
 * A rule is returned only when its name is a cache / log / temp kind, its detection passes, and at least one
 * FileKey folder exists outside every protected place.
 */
export async function matchWinapp2(entries, opts = {}) {
  const exists = opts.exists || defaultExists;
  const glob = opts.glob || defaultGlob;
  const isDir = opts.isDir || defaultIsDir;
  const regExists = opts.regExists || defaultRegExists;

  // Most rules in the list are named after the program only ("Discord *"), so the name alone decides little.
  // A rule is dropped when its name says private data (history, cookies, saved …). Otherwise every folder line
  // is judged by itself (safeTarget) and the row's kind comes from the name, or from the folder when the name is silent.
  const picked = [];
  for (const e of entries) {
    if (!e.fileKeys.length || !osOk(e.detectOS)) continue;
    if (e.langSecRef === '3025' || /^windows\b/i.test(e.name)) continue;   // Windows' own files: not this tool's business
    if (DENY.test(e.name)) continue;
    picked.push({ e, category: classify(e.name) });
  }
  const tempDir = norm(expandEnv('%TEMP%'));
  const regHit = await regExists(picked.flatMap(p => p.e.detects));
  const browserDirs = BROWSER_DIRS.map(([d, exe]) => [norm(expandEnv(d)), exe]);
  const rows = [];

  for (const { e, category } of picked) {
    // detection
    let detectHit = null;
    const hasDetect = e.detects.length || e.detectFiles.length || e.specialDetect;
    if (!hasDetect) detectHit = 'always';
    for (const d of e.detects) { if (!detectHit && regHit.has(d.trim().toLowerCase())) detectHit = 'reg:' + d; }
    let detectExe = null;
    for (const d of e.detectFiles) {
      if (detectHit) break;
      for (const p of expandVars(d)) {
        const found = HAS_WILD.test(p) ? (await glob(p)).length > 0 : await exists(p);
        if (found) { detectHit = 'file:' + p; if (/\.exe$/i.test(p) && !HAS_WILD.test(p)) detectExe = p.split('/').pop(); break; }
      }
    }
    if (!detectHit && e.specialDetect && SPECIAL[e.specialDetect.toUpperCase()]) {
      for (const p of SPECIAL[e.specialDetect.toUpperCase()]) if (await exists(norm(expandEnv(p)))) detectHit = 'special:' + e.specialDetect;
    }
    if (!detectHit) continue;

    // folders to clean
    const targets = [];
    const seen = new Set();
    for (const fk of e.fileKeys) {
      for (const p of expandVars(fk.path)) {
        const dirs = HAS_WILD.test(p) ? await glob(p) : [p];
        for (const d of dirs) {
          const dir = norm(d);
          const id = key(dir) + '|' + fk.patterns.join(';') + '|' + fk.recurse + fk.removeSelf;
          if (seen.has(id)) continue;
          seen.add(id);
          if (!safeTarget(dir, fk.patterns) || isUnder(dir, tempDir)) continue;   // the temp folder has its own rule (older than a day)
          if (inDbFolder(dir)) continue;                                           // "*.log" inside a database folder is the database
          // the folder's own name says private data ("Session Storage", "TokenCache"), or it is Office's not-yet-uploaded documents
          if (DENY.test(dir.split('/').pop()) || /token|identity/i.test(dir.split('/').pop()) || /officefilecache/i.test(dir)) continue;
          if (!(await isDir(dir))) continue;
          if (isProtected(dir) || (!opts.skipLinkCheck && await linkAbove(dir))) continue;
          targets.push({
            dir, patterns: [...fk.patterns], recurse: fk.recurse, removeSelf: fk.removeSelf, cat: category || kindOfTarget(dir, fk.patterns),
            // db: a database folder sits inside. expandTargets leaves it alone, the folder must not be removed whole,
            // and the row is no longer "sure" (a cache folder that holds databases is closer to a profile).
            db: (fk.recurse || fk.removeSelf) ? await holdsDb(dir) : false,
          });
        }
      }
    }
    if (!targets.length) continue;

    const excludes = [];
    for (const x of e.excludeKeys) {
      for (const base of expandVars(x.path)) {
        if (!x.patterns.length || x.patterns.some(p => p === '*.*' || p === '*')) { excludes.push(base); continue; }
        for (const pat of x.patterns) excludes.push(base + (x.type === 'PATH' ? '/**/' : '/') + pat);
      }
    }

    const procs = new Set();
    const tags = [];
    for (const t of targets) for (const [bd, exe] of browserDirs) if (isUnder(t.dir, bd)) { procs.add(exe); if (category === 'cache' && !tags.includes('browser-cache')) tags.push('browser-cache'); }
    if (detectExe) procs.add(detectExe);
    for (const [re, list] of KNOWN_PROCS) if (re.test(e.name) || re.test(e.section)) list.forEach(x => procs.add(x));
    if (category === 'cache' && !tags.length && /chrome|chromium|\bedge\b|firefox|brave|opera|vivaldi|whale|browser/i.test(e.name + ' ' + e.section)) tags.push('browser-cache');

    if (/battle\.?net|blizzard|starcraft/i.test(e.name + ' ' + e.section) && !tags.includes('battlenet')) tags.push('battlenet');
    const bare = e.name.replace(/\s*\*\s*$/, '');
    for (const cat of ['cache', 'log', 'temp']) {
      const mine = targets.filter(t => t.cat === cat);
      if (!mine.length) continue;
      rows.push({
        name: category ? e.name : bare + ' ' + KIND_WORD[cat], category: cat, targets: mine, excludes, procs: [...procs],
        // sure: the rule's own name says cache / log / temp, or every folder is a well-known throw-away folder
        sure: (!!category || mine.every(t => sureTarget(t.dir, t.patterns))) && !mine.some(t => t.db),
        warning: e.warning || null, detectHit, tags: cat === 'cache' ? tags : [],
        paths: [...new Set(mine.map(t => t.dir))], files: [...new Set(mine.flatMap(t => t.patterns))],
      });
    }
  }
  return rows;
}

function excluder(excludes) {
  const plain = [], res = [];
  for (const x of excludes || []) {
    const s = norm(x);
    if (!HAS_WILD.test(s)) { plain.push(s); continue; }
    const body = s.split('/**/').map(part => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('/(?:.*/)?');
    res.push(new RegExp('^' + body + '(?:/.*)?$', 'i'));
  }
  return p => plain.some(x => isUnder(p, x)) || res.some(r => r.test(p));
}

/**
 * The real files a row would remove (normalised). Junctions and symbolic links are never entered or returned.
 * With { dirs:true } returns { files, dirs }: dirs are the folders of removeSelf targets, deepest first
 * (a folder that still holds a kept file simply will not be empty).
 */
export async function expandTargets(targets, excludes = [], opts = {}) {
  const skip = excluder(excludes);
  const files = new Set(), dirs = [];
  async function walk(dir, t, match, top) {
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    // a database lives right here (ESE / LevelDB files): nothing in this folder or below is touched
    if (namesShowDb(ents.filter(e => e.isFile()).map(e => e.name))) return;
    for (const e of ents) {
      const p = dir + '/' + e.name;
      if (e.isSymbolicLink() || skip(p)) continue;
      if (e.isDirectory()) { if ((t.recurse || t.removeSelf) && !isDbDirName(e.name)) await walk(p, t, match, false); }
      else if (e.isFile() && match(e.name) && !DB_FILE.test(e.name)) files.add(p);
    }
    if (t.removeSelf && !skip(dir)) dirs.push(dir);
  }
  for (const t of targets || []) {
    const dir = norm(t.dir);
    if (isProtected(dir) || inDbFolder(dir) || await linkAbove(dir)) continue;
    await walk(dir, t, fileMatcher(t.patterns), true);
  }
  const list = [...files];
  return opts.dirs ? { files: list, dirs } : list;
}
