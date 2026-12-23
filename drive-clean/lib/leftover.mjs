// leftover.mjs — folders that look like they were left behind by a program that is no longer installed.
// Read-only. A wrong "left over" is the biggest risk of the whole tool, so every rule leans toward
// NOT listing: any trace of an installed program (name, publisher, install folder, executable) drops the folder.
// Sizes are not measured here (the caller fills them from its walk and drops small ones).
import fs from 'node:fs';
import os from 'node:os';
import { norm, key, isUnder, expandEnv } from './paths.mjs';
import { isProtected, protectedNames } from './protect.mjs';

// Folders that belong to Windows or are shared by many programs: never candidates.
const SYSTEM_NAMES = new Set([
  'packages', 'temp', 'tmp', 'package cache', 'crashdumps', 'd3dscache', 'connecteddevicesplatform', 'comms',
  'placeholdertilelogofolder', 'publishers', 'virtualstore', 'peerdistrepub', 'isolatedstorage', 'application data',
  'history', 'temporary internet files', 'elevateddiagnostics', 'squirreltemp', 'common files', 'windowsapps',
  'modifiablewindowsapps', 'internet explorer', 'reference assemblies', 'msbuild', 'dotnet', 'uninstall information',
  'usoprivate', 'usoshared', 'softwaredistribution', 'ssh', 'desktop', 'documents', 'start menu', 'templates',
  'identities', 'installshield installation information', 'installshield', 'downloaded installations', 'media center programs',
  'adobe', 'intel', 'amd', 'nvidia', 'nvidia corporation', 'realtek', 'oem', 'dell', 'hp', 'lenovo', 'asus', 'msi', 'gigabyte',
  'ntuser.pol', 'cache', 'caches', 'logs', 'diagnostics', 'fonts', 'icons', 'programs', 'apps', 'recovery', 'regid', 'network',
  'ruxim', 'whesvc', 'boost_interprocess', 'gnupg', 'npki', 'gpki', 'epki',
  'python', 'pip', 'npm', 'npm-cache', 'node-gyp', 'nuget', 'gradle', 'maven', 'cargo', 'go-build', 'yarn', 'pnpm', 'uv',
]);
// Folders that only hold other programs: their children are looked at as if they were top level.
const CONTAINER_NAMES = new Set(['programs']);
// Inside a publisher folder these names are shared parts, not one program.
const GENERIC_NAMES = new Set([
  'common', 'shared', 'settings', 'cache', 'caches', 'logs', 'log', 'crashreports', 'crash reports', 'crashpad', 'temp', 'tmp',
  'data', 'config', 'configs', 'update', 'updater', 'updates', 'installer', 'installers', 'licenses', 'license', 'licensing',
  'slcache', 'slstore', 'fonts', 'plugins', 'plug-ins', 'extensions', 'profiles', 'user', 'users', 'preferences', 'presets',
  'resources', 'bin', 'lib', 'libs', 'tools', 'drivers', 'driver', 'services', 'service', 'telemetry', 'analytics', 'reports',
  'backup', 'backups', 'downloads', 'download', 'packages', 'modules', 'components', 'runtime', 'redist', 'help', 'docs',
  'user data', 'userdata', 'saved', 'saves', 'save', 'savegames', 'saved games',
  'webcache', 'gpucache', 'storage', 'local storage', 'session storage', 'identity', 'credentials', 'tokens', 'oobe',
]);
// Words too common to prove that two names are the same program.
const STOP_TOKENS = new Set([
  'the', 'for', 'and', 'app', 'apps', 'application', 'software', 'soft', 'game', 'games', 'gaming', 'studio', 'studios',
  'launcher', 'client', 'tools', 'tool', 'desktop', 'player', 'engine', 'data', 'corp', 'corporation', 'inc', 'ltd', 'llc',
  'gmbh', 'sro', 'entertainment', 'interactive', 'technologies', 'technology', 'online', 'service', 'services', 'update',
  'updater', 'runtime', 'driver', 'drivers', 'system', 'team', 'project', 'labs', 'lab', 'digital', 'media', 'world', 'mobile',
  'setup', 'files', 'file', 'common', 'shared', 'local', 'user', 'users', 'x64', 'x86', 'win64', 'win32', 'windows', 'version',
  'edition', 'free', 'pro', 'beta', 'demo', 'new', 'old', 'web', 'net', 'pc', 'co', 'company', 'group', 'limited', 'systems',
  'manager', 'helper', 'support', 'center', 'control', 'panel', 'viewer', 'editor', 'server', 'plugin', 'plugins', 'cache',
  'config', 'settings', 'install', 'installer', 'uninstall', 'bin', 'lib', 'core', 'main', 'default', 'temp', 'logs', 'log',
]);
const DULL_DIR_NAMES = new Set(['bin', 'x64', 'x86', 'win64', 'win32', 'binaries', 'app', 'application', 'current', 'resources',
  'tools', 'scripts', 'cmd', 'release', 'debug', 'build', 'dist', 'program', 'programs', 'shims', 'links', 'windowsapps']);
// `why` ends up on screen as the row's note, so it is a short state, not a sentence. The less certain kind
// (found inside a folder whose publisher still has something installed) is told apart by `weak`, not by text.
const WHY_LIST = '설치 목록에 없음';
const WHY_STEAM = 'Steam 기록에 없음';
const RECENT_DAYS = 90;        // touched within this many days = still in use, never a candidate
const STEAM_OWN = new Set(['steam controller configs', 'steamworks shared']);

const nkey = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function tokensOf(s) {
  return String(s || '').normalize('NFKC')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
const goodTokens = s => tokensOf(s).filter(t => t.length >= 3 && !STOP_TOKENS.has(t) && !/^\d+$/.test(t));
const pubKeyOf = s => tokensOf(s).filter(t => !['inc', 'llc', 'ltd', 'corp', 'corporation', 'co', 'gmbh', 'sro', 'ab', 'sa', 'bv',
  'limited', 'company', 'incorporated', 'pte', 'srl', 'oy', 'kk', 'plc', 'ag'].includes(t)).join('');

/** Everything leftover matching needs, built once from loadInstalled(). */
export function buildIndex(installed) {
  const names = new Set();      // normalised whole names
  const toks = new Set();       // meaningful words
  const pubs = new Set();       // normalised publisher names
  const anchors = [];           // lower-case paths where something installed lives
  const homes = [];             // lower-case install folders (a folder inside one belongs to that program)
  const addName = s => {
    const k = nkey(s);
    if (k.length >= 2) names.add(k);
    for (const t of goodTokens(s)) toks.add(t);
  };
  for (const p of installed.programs || []) {
    addName(p.name);
    const pk = pubKeyOf(p.publisher);
    if (pk.length >= 2) pubs.add(pk);
    if (p.installLocation) { anchors.push(key(p.installLocation)); homes.push({ k: key(p.installLocation), steamKey: /Steam App \d+$/i.test(p.key || '') }); }
  }
  for (const a of installed.appx || []) {
    addName(a.name);
    for (const part of String(a.name || '').split('.')) addName(part);
    if (a.installLocation) anchors.push(key(a.installLocation));
  }
  for (const g of installed.steam?.apps || []) {
    addName(g.name);
    addName(g.dir.split('/').pop());
    if (g.exists) anchors.push(key(g.dir));
  }
  for (const n of installed.shortcutNames || []) addName(n);
  for (const d of installed.exeDirs || []) {
    anchors.push(key(d));
    const seg = d.split('/');
    for (const s of seg.slice(-2)) {
      const low = s.toLowerCase();
      if (seg.indexOf(s) < 1 || DULL_DIR_NAMES.has(low) || /^(app-)?v?\d+(\.\d+)*$/.test(low)) continue;
      if (/^(users|program files( \(x86\))?|programdata|appdata|local|roaming|desktop|documents|downloads)$/i.test(s)) continue;
      addName(s);
    }
  }
  for (const p of installed.exePaths || []) addName(p.split('/').pop().replace(/\.[^.]+$/, ''));
  return { names, toks, pubs, anchors, homes, nameList: [...names] };
}

function anchorsUnder(idx, dir) {
  const k = key(dir), pre = k + '/';
  let direct = false, deep = false;
  for (const a of idx.anchors) {
    if (a === k) direct = true;
    else if (a.startsWith(pre)) deep = true;
  }
  return { direct, deep };
}
function insideHome(idx, dir, { ignoreSteamKeys = false } = {}) {
  const k = key(dir);
  return idx.homes.some(h => (!ignoreSteamKeys || !h.steamKey) && h.k.length > 3 && (k === h.k || k.startsWith(h.k + '/')));
}

/** Which installed thing a folder name matches, or null. `strip` = words to ignore (the publisher's own). */
export function matchName(idx, name, strip = null) {
  let toks = tokensOf(name);
  if (strip) toks = toks.filter(t => !strip.has(t));
  const fk = strip ? toks.join('') : nkey(name);
  if (!fk) return 'generic';
  if (idx.names.has(fk)) return 'name';
  if (fk.length >= 4) for (const n of idx.nameList) if (n.includes(fk)) return 'name-part';
  for (const n of idx.nameList) if (n.length >= 5 && fk.includes(n)) return 'name-inside';
  for (const t of toks) if (t.length >= 3 && !STOP_TOKENS.has(t) && !/^\d+$/.test(t) && idx.toks.has(t)) return 'word';
  return null;
}
function isPublisherName(idx, name) {
  const pk = pubKeyOf(name);
  if (pk.length < 2) return false;
  if (idx.pubs.has(pk)) return true;
  if (pk.length >= 4) for (const p of idx.pubs) if (p.length >= 4 && (p.startsWith(pk) || pk.startsWith(p))) return true;
  return false;
}

async function subDirs(dir) {
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return null; }
  // junctions and symbolic links are never entered and never listed
  return ents.filter(e => e.isDirectory() && !e.isSymbolicLink()).map(e => e.name);
}
/** Newest change time found in a bounded breadth-first look (links not entered). Infinity when unreadable. */
export async function newestChange(dir, maxEntries = 600, maxDepth = 5) {
  let newest = 0, seen = 0;
  let level = [dir];
  try { newest = (await fs.promises.stat(dir)).mtimeMs; } catch { return Infinity; }
  for (let depth = 0; depth <= maxDepth && level.length && seen < maxEntries; depth++) {
    const next = [];
    for (const d of level) {
      let ents;
      try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (seen++ >= maxEntries) break;
        if (e.isSymbolicLink()) continue;
        const p = d + '/' + e.name;
        try { const m = (await fs.promises.stat(p)).mtimeMs; if (m > newest) newest = m; } catch { /* locked: skip */ }
        if (e.isDirectory()) next.push(p);
      }
      if (seen >= maxEntries) break;
    }
    level = next;
  }
  return newest;
}
async function recentlyUsed(dir, days, now) {
  return (await newestChange(dir)) > now - days * 86400000;
}
const CERT_STORES = new Set(['npki', 'gpki', 'epki']);
const keptNode = p => { const names = protectedNames(); return key(p).split('/').slice(1).some(x => CERT_STORES.has(x) || names.has(x)); };   // certificate stores, kept folder names
const isSystemName = low => SYSTEM_NAMES.has(low) || low.startsWith('microsoft') || low.startsWith('windows')
  || low.startsWith('.net') || /^\{[0-9a-f-]{30,}\}$/.test(low) || low.startsWith('regid.');

const INSTALL_CHILD_SKIP = new Set(['engine', 'content', 'saved', 'locales', 'redist', '_commonredist', 'directx', 'vcredist',
  'easyanticheat', 'battleye', 'mods', 'assets', 'lang', 'languages', 'locale', 'i18n', 'swiftshader', 'uninstall', 'install',
  'support', 'system', 'launcher', 'game', 'client']);
/**
 * Names found right inside installed programs (Unreal games keep settings in AppData/Local/<ProjectName>,
 * and <ProjectName> is a folder inside the game: PUBG → TslGame). Adds child folder and exe names.
 */
async function addInstallChildren(idx, installed) {
  const dirs = [];
  for (const g of installed.steam?.apps || []) if (g.exists) dirs.push(g.dir);
  for (const p of installed.programs || []) if (p.installLocation && p.installLocation.split('/').length >= 3) dirs.push(p.installLocation);
  await Promise.all(dirs.map(async d => {
    let ents;
    try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.slice(0, 400)) {
      const low = e.name.toLowerCase();
      if (e.isDirectory()) {
        if (low.length < 3 || DULL_DIR_NAMES.has(low) || GENERIC_NAMES.has(low) || STOP_TOKENS.has(low) || INSTALL_CHILD_SKIP.has(low)) continue;
        idx.names.add(nkey(e.name));
      } else if (low.endsWith('.exe')) {
        const k = nkey(e.name.slice(0, -4));
        if (k.length >= 3) idx.names.add(k);
      }
    }
  }));
  idx.nameList = [...idx.names];
}

/** Default places to look. Tests pass their own. */
export function defaultRoots() {
  const home = norm(os.homedir());
  return [
    { root: 'appdata-local', dir: norm(expandEnv('%LOCALAPPDATA%')) },
    { root: 'appdata-roaming', dir: norm(expandEnv('%APPDATA%')) },
    { root: 'appdata-locallow', dir: home + '/AppData/LocalLow' },
    { root: 'programdata', dir: norm(expandEnv('%ProgramData%')) },
    { root: 'program-files', dir: norm(expandEnv('%ProgramFiles%')) },
    { root: 'program-files', dir: norm(expandEnv('%ProgramFiles(x86)%')) },
  ];
}

/**
 * @param installed result of loadInstalled()
 * @param opts.roots [{root, dir}] instead of the real AppData / ProgramData / Program Files
 * @returns {Promise<Array<{path:string,name:string,root:string,why:string,weak:boolean}>>}
 *   weak = found inside a folder whose publisher still has something installed (less certain).
 */
export async function findLeftovers(installed, opts = {}) {
  const idx = buildIndex(installed);
  await addInstallChildren(idx, installed);
  const roots = opts.roots || defaultRoots();
  const now = opts.now || Date.now();
  const recentDays = opts.recentDays ?? RECENT_DAYS;
  const out = [];
  const seen = new Set();
  // A kept place (a folder name the PC owner set, certificate store, anything protect.mjs names) up to two levels inside a
  // candidate also drops the whole candidate: the item would be removed as one folder.
  async function holdsKept(dir, depth) {
    for (const c of (await subDirs(dir)) || []) {
      const p = dir + '/' + c;
      if (keptNode(p) || isProtected(p)) return true;
      if (depth > 1 && await holdsKept(p, depth - 1)) return true;
    }
    return false;
  }
  const push = async (p, name, root, why, weak) => {
    const n = norm(p);
    if (seen.has(key(n))) return;
    if (keptNode(n) || isProtected(n)) return;      // kept names and kept places: never, whatever matched
    if (await holdsKept(n, 2)) return;
    seen.add(key(n));
    out.push({ path: n, name, root, why, weak });
  };

  // Children of a folder that is alive (publisher folder or holds something installed): weaker evidence,
  // so every candidate must also be untouched for RECENT_DAYS.
  async function descend(dir, parentName, root, why) {
    const kids = await subDirs(dir);
    if (!kids || !kids.length) return;
    const strip = new Set([...tokensOf(parentName), 'inc', 'llc', 'ltd', 'corp', 'corporation']);
    const cands = [];
    let kept = 0;
    for (const c of kids) {
      const p = dir + '/' + c, low = c.toLowerCase();
      if (keptNode(p) || isProtected(p) || isSystemName(low) || GENERIC_NAMES.has(low)) { kept++; continue; }
      const a = anchorsUnder(idx, p);
      if (a.direct || a.deep || insideHome(idx, p)) { kept++; continue; }
      if (matchName(idx, c) || matchName(idx, c, strip)) { kept++; continue; }
      if (await recentlyUsed(p, recentDays, now)) { kept++; continue; }
      cands.push(c);
    }
    for (const c of cands) await push(dir + '/' + c, parentName + '/' + c, root, why, true);
  }

  async function look(dir, name, root) {
    const low = name.toLowerCase();
    if (CONTAINER_NAMES.has(low)) {
      for (const c of (await subDirs(dir)) || []) await look(dir + '/' + c, c, root);
      return;
    }
    if (isSystemName(low) || keptNode(dir) || isProtected(dir)) return;
    if (insideHome(idx, dir)) return;
    const a = anchorsUnder(idx, dir);
    if (a.direct) return;                                   // something installed sits right in it
    if (a.deep) return descend(dir, name, root, WHY_LIST);
    const m = matchName(idx, name);
    if (m === 'name') return;                               // same name as an installed program
    if (isPublisherName(idx, name)) return descend(dir, name, root, WHY_LIST);
    if (m) return;
    // nothing matched the folder itself: a child that matches means the folder is a live publisher folder
    const kids = (await subDirs(dir)) || [];
    for (const c of kids) {
      const p = dir + '/' + c;
      const ca = anchorsUnder(idx, p);
      const cm = GENERIC_NAMES.has(c.toLowerCase()) ? null : matchName(idx, c);
      if (ca.direct || ca.deep || (cm && cm !== 'generic')) {
        return descend(dir, name, root, WHY_LIST);
      }
    }
    if (await recentlyUsed(dir, recentDays, now)) return;   // something still writes here: in use, whatever the lists say
    await push(dir, name, root, WHY_LIST, false);
  }

  for (const r of roots) {
    for (const n of (await subDirs(r.dir)) || []) await look(r.dir + '/' + n, n, r.root);
  }

  // Steam: a game folder with no manifest in any library
  const manifestDirs = new Set((installed.steam?.apps || []).map(g => key(g.dir)));
  for (const lib of installed.steam?.libraries || []) {
    const common = norm(lib) + '/steamapps/common';
    for (const n of (await subDirs(common)) || []) {
      const p = common + '/' + n;
      if (manifestDirs.has(key(p)) || STEAM_OWN.has(n.toLowerCase())) continue;
      if (insideHome(idx, p, { ignoreSteamKeys: true })) continue;   // a non-Steam program installed there
      if (idx.homes.some(h => !h.steamKey && isUnder(h.k, p))) continue;
      await push(p, n, 'steam-common', WHY_STEAM, false);
    }
  }
  return out;
}
