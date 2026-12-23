// protect.mjs — places this tool never lists and never deletes ("늘 두는 자리").
// Checked twice: when scanning (so they never show up) and again right before deleting.
import fs from 'node:fs';
import path from 'node:path';
import { norm, key, isUnder, homeDir, toolDir, userHome, expandEnv } from './paths.mjs';
import { pcConf } from './pcconf.mjs';

// Names at a drive root that belong to Windows.
const ROOT_SYSTEM = new Set([
  'system volume information', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'recovery', '$winreagent',
  'config.msi', 'documents and settings', '$sysreset', '$windows.~bt', '$windows.~ws', 'windows.old',
  'dumpstack.log.tmp', 'bootmgr', 'boot', 'efi', 'msocache', 'perflogs',
]);

let cache = null;

function pcExtra() {
  return pcConf().protect.map(p => norm(expandEnv(p)));
}

function build() {
  const home = userHome();
  const roots = [];   // { path, why }  — the path and everything below it
  const broad = [];   // exact paths that are too wide to ever be one item
  const add = (p, why) => { if (p) roots.push({ path: norm(p), why }); };

  add(expandEnv('%windir%'), 'Windows');
  add(toolDir(), '이 도구');
  const pack = norm(path.dirname(toolDir()));     // the folder this program was unpacked into
  add(home + '/.ssh', '계정 키');
  add(home + '/.gitconfig', '설정');
  add(home + '/.claude', '개발 도구 기록');
  add(home + '/.codex', '개발 도구 설정');
  add(home + '/.agents', '개발 도구 설정');
  // cloud-synced folders: a delete here is copied to the cloud and to the other PCs, and files kept online only take no room on this disk
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) if (process.env[name]) add(process.env[name], '클라우드 동기화 폴더');
  add(homeDir(), '이 도구 상태');
  for (const p of pcExtra()) add(p, 'PC별 보호 위치');

  for (const p of [
    'C:/Users', home, home + '/AppData', home + '/AppData/Local', home + '/AppData/Roaming', home + '/AppData/LocalLow',
    home + '/Desktop', home + '/Documents', home + '/Downloads', home + '/Pictures', home + '/Videos', home + '/Music',
    expandEnv('%ProgramFiles%'), expandEnv('%ProgramFiles(x86)%'), expandEnv('%ProgramData%'), expandEnv('%TEMP%'),
    'C:/Users/Public', expandEnv('%ProgramFiles%') + '/WindowsApps', expandEnv('%ProgramData%') + '/Microsoft',
  ]) broad.push(key(p));

  // The whole unpacked folder stays: the exe, runtime/, the version kept for going back (.update-prev). Unpacked right into
  // a wide folder (a drive root, Downloads, one with mostly other things in it), only what belongs to the program stays and the rest of that folder is looked at.
  if (fs.existsSync(pack + '/version.json') || fs.existsSync(pack + '/드라이브 정리.exe')) {
    if (!/^[A-Z]:\/?$/.test(pack) && !broad.includes(key(pack)) && !crowded(pack)) add(pack, '이 도구');
    else for (const n of programNames(pack)) add(`${pack.replace(/\/$/, '')}/${n}`, '이 도구');
  }

  // Test escape: a folder under some /temp/ that holds a ".drive-clean-test" marker is not protected,
  // so delete tests can run inside the repository's temp folder. Never set outside tests.
  let testRoot = null;
  const t = process.env.DRIVE_CLEAN_TEST_ROOT ? norm(process.env.DRIVE_CLEAN_TEST_ROOT) : null;
  if (t && /\/temp\//i.test(t + '/') && fs.existsSync(t + '/.drive-clean-test')) testRoot = t;

  return { roots, broad: new Set(broad), names: new Set(pcConf().protectNames), testRoot, git: new Map() };
}

/** Top-level names of an unpacked release: its file list plus what an update leaves next to it. */
function programNames(pack) {
  const names = new Set(['드라이브 정리.exe', '드라이브 정리.wsf', 'version.json', 'files.json', 'runtime', '.update-prev', '.update-prev-old', '.update-prev-new']);
  try { for (const f of JSON.parse(fs.readFileSync(pack + '/files.json', 'utf8'))) if (typeof f?.path === 'string') names.add(f.path.split('/')[0]); } catch { /* the fixed names are enough */ }
  return [...names].filter(n => n && n !== '..' && n !== '.');
}

/** More other things than parts of the program: not a folder of its own (a Downloads folder moved to another drive). */
function crowded(pack) {
  const own = new Set([...programNames(pack), 'drive-clean'].map(n => n.toLowerCase()));
  try { const all = fs.readdirSync(pack), mine = all.filter(n => own.has(n.toLowerCase())).length; return all.length - mine > mine; } catch { return false; }
}

function state() { return cache || (cache = build()); }

/** Forget cached lists (tests change env between cases). */
export function resetProtect() { cache = null; }

/** The folder tests may delete in (null outside tests). */
export function testRootPath() { return state().testRoot || null; }

/** Folder names (lower case) that are kept wherever they are: rules/pc.json "protectNames". */
export function protectedNames() { return new Set(state().names); }

/** Roots list, for the scanner (it skips these without calling isProtected per folder). */
export function protectedRoots() { return state().roots.map(r => ({ ...r })); }

function hasGit(dir, st) {
  const k = key(dir);
  if (st.git.has(k)) return st.git.get(k);
  let v = false;
  try { v = fs.existsSync(dir + '/.git'); } catch { v = false; }
  st.git.set(k, v);
  return v;
}

/**
 * The form Windows would really open: "." parts dropped, dots and spaces at the end of a name dropped
 * ("C:/a./b " is "C:/a/b"), 8.3 short names ("WINDOW~1") turned into the real name when that part exists.
 */
export function canon(p) {
  const parts = norm(p).split('/');
  const out = [parts[0]];
  for (const x of parts.slice(1)) {
    if (x === '' || x === '.') continue;
    out.push(x === '..' ? x : (x.replace(/[. ]+$/, '') || x));
  }
  let s = out.join('/');
  if (/^[A-Za-z]:$/.test(s)) s += '/';
  if (s.includes('~')) {
    // longest part that exists gets its real name; what is below it is kept as written
    const seg = s.split('/');
    for (let n = seg.length; n >= 2; n--) {
      const head = seg.slice(0, n).join('/');
      try {
        const real = norm(fs.realpathSync.native(head));
        s = [real.replace(/\/$/, ''), ...seg.slice(n)].join('/');
        break;
      } catch { /* this part does not exist: try one level up */ }
    }
  }
  return norm(s);
}

/**
 * Why this path must not be listed or deleted, or null when it may be.
 * A path is protected when it is a kept place, below one, above one, a too-wide folder, a Windows file,
 * a folder whose name is on the kept-names list, or inside a work folder (.git).
 */
export function isProtected(p) {
  const st = state();
  const s = canon(p);
  if (!s) return '빈 경로';
  const k = key(s);
  if (/^[a-z]:\/?$/.test(k) || /^\/\/[^/]+(\/[^/]+)?$/.test(k)) return '드라이브 맨 위';
  if (!/^[a-z]:\//.test(k)) return '드라이브 경로가 아님';
  if (k.includes('/../') || k.endsWith('/..')) return '상대 경로';
  const seg = k.split('/');
  if (st.names.size && seg.slice(1).some(x => st.names.has(x))) return '보호 폴더 이름';
  if (st.testRoot && isUnder(s, st.testRoot) && key(s) !== key(st.testRoot)) return null;

  if (seg.length >= 2 && ROOT_SYSTEM.has(seg[1])) return 'Windows 파일';
  if (/^(ntuser|usrclass)\.dat/.test(seg[seg.length - 1])) return 'Windows 파일';        // a user's registry
  if (seg.length >= 3 && seg[1] === 'program files' && seg[2] === 'windowsapps') return 'Windows 앱';
  if (seg[1] === '$recycle.bin' && seg.length < 4) return '휴지통 폴더 자체';
  if (st.broad.has(k)) return '너무 넓은 폴더';

  for (const r of st.roots) {
    if (isUnder(s, r.path)) return r.why;
    if (isUnder(r.path, s)) return r.why + ' 포함';
  }
  // inside a work folder: the path itself or any folder above it holds .git
  let d = s;
  for (let i = 0; i < 40; i++) {
    if (d.length <= 3) break;
    if (hasGit(d, st)) return '작업 폴더(.git)';
    const up = d.replace(/\/[^/]+$/, '');
    if (up === d) break;
    d = up.length === 2 ? up + '/' : up;
  }
  return null;
}

/** First junction / symbolic link among p and the folders above it, or null. Missing parts are skipped. */
export async function linkAbove(p) {
  const s = norm(p);
  const parts = s.split('/');
  let cur = parts[0];
  for (let i = 1; i < parts.length; i++) {
    cur += '/' + parts[i];
    try {
      const st = await fs.promises.lstat(cur);
      if (st.isSymbolicLink()) return cur;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
    }
  }
  return null;
}
