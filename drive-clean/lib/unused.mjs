// unused.mjs — "오래 안 씀": folders, big files, programs and Steam games not used for the chosen period.
// This PC does not record last-access times, so "last used" is the newest file date inside a folder,
// Steam's own last-played date for games, and for programs the newest date of their settings folders
// (or Prefetch when running as administrator).
import fs from 'node:fs/promises';
import { norm, key, isUnder, expandEnv, userHome } from './paths.mjs';
import { isProtected } from './protect.mjs';
import { findNode, measure, MIN_DIR, BIG_FILE } from './walk.mjs';
import { makeItem } from './item.mjs';

const MONTH = 30.44 * 24 * 3600 * 1000;
const GROUP_OVER = 10;      // more stale files than this in one folder become one row
const MAX_ROWS = 400;

const GAME_MAKER = /riot games|blizzard|battle\.net|ubisoft|epic games|nexon|smilegate|krafton|valve|electronic arts|rockstar|battlestate|ncsoft|pearl abyss|kakao games|wargaming|mihoyo|hoyoverse|cognosphere|bethesda|2k games|square enix|capcom|sega|bandai|neople|netmarble|com2us|gravity|nimble neuron|embark|tencent|netease|garena|supercell|넥슨|스마일게이트|스토브|stove|카카오게임|엔씨소프트|펄어비스|크래프톤|넷마블|네오플/i;

const STOP = new Set(['x64', 'x86', 'bit', 'version', 'edition', 'the', 'for', 'and', 'inc', 'ltd', 'corp', 'corporation',
  'co', 'llc', 'gmbh', 'software', 'app', 'apps', 'setup', 'update', 'microsoft', 'windows', 'win', 'en', 'us', 'ko', 'kr']);

function tokens(s) {
  return String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z0-9가-힣]+/)
    .filter(t => t && !/^v?\d/.test(t) && !STOP.has(t));
}

/**
 * Where a program lives when its install record has no folder: the folder of its uninstaller ("…/Nox/bin/x.exe"
 * → "…/Nox"). Windows' own uninstallers (msiexec, Package Cache, InstallShield) say nothing and give ''.
 */
export function guessLocation(p) {
  const m = String(p.uninstallString || '').match(/^\s*"?([A-Za-z]:[^"]+?\.exe)/i);
  if (!m) return '';
  let dir = norm(m[1]).replace(/\/[^/]+$/, '');
  const k = key(dir);
  if (k.startsWith(key(expandEnv('%windir%')) + '/') || /installshield|package cache|common files|\/installer$/.test(k)) return '';
  const parts = dir.split('/');
  const nameTok = new Set(tokens(p.name));
  const parentTok = parts.length >= 3 ? tokens(parts[parts.length - 2]) : [];
  if (/^(bin|uninstall|uninst|setup|installer|x64|x86)$/i.test(parts[parts.length - 1])
    || (parentTok.length && parentTok.every(t => nameTok.has(t)))) dir = parts.slice(0, -1).join('/');
  if (dir.split('/').length < 2 || /^[a-z]:\/program files( \(x86\))?$/i.test(dir)) return '';
  return dir;
}

const GAME_FILE = /^(unityplayer\.dll|gameassembly\.dll|.*-win64-shipping\.exe|.*\.pak|.*\.unity3d|.*\.assets|.*\.ress|.*\.bundle|.*\.vpk|.*\.forge|.*\.rpf)$/i;
/** A folder that holds game engine data (big Unity / Unreal / Source files) a few levels down. */
function looksLikeGame(node, depth = 0) {
  if ((node.f || []).some(f => GAME_FILE.test(f[0]))) return true;
  if (depth >= 4) return false;
  return (node.k || []).some(c => looksLikeGame(c, depth + 1));
}

/** Zones on the system drive that other categories own (rules, leftovers, programs). */
function ownedZones() {
  const home = userHome();
  return [
    home + '/AppData', expandEnv('%ProgramData%'), expandEnv('%ProgramFiles%'), expandEnv('%ProgramFiles(x86)%'),
    'C:/Users/Public', 'C:/Users/Default', 'C:/Users/All Users', 'C:/Users/Default User',
  ].map(key);
}

async function listDirs(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && !e.isSymbolicLink()).map(e => e.name);
  } catch { return []; }
}

/** Settings folders (one and two levels under AppData and Documents) as { path, tok:Set }. */
async function settingsDirs() {
  const home = userHome();
  const roots = [home + '/AppData/Roaming', home + '/AppData/Local', home + '/AppData/LocalLow', home + '/Documents'];
  const out = [];
  await Promise.all(roots.map(async r => {
    for (const a of await listDirs(r)) {
      const ta = tokens(a);
      out.push({ path: r + '/' + a, tok: ta });
      for (const b of await listDirs(r + '/' + a)) out.push({ path: r + '/' + a + '/' + b, tok: [...ta, ...tokens(b)] });
    }
  }));
  return out.filter(d => d.tok.length);
}

function bestSettings(progTok, dirs) {
  const want = new Set(progTok);
  let best = 0, hits = [];
  for (const d of dirs) {
    if (!d.tok.every(t => want.has(t))) continue;
    const score = new Set(d.tok).size;
    if (score > best) { best = score; hits = [d.path]; }
    else if (score === best) hits.push(d.path);
  }
  if (!best) return [];
  if (best >= 2 || best === want.size || best / want.size >= 0.5) return hits;
  return [];
}

/**
 * Gather what "unused" needs once per scan (async part). Then computeUnused() can be called again and
 * again with another period without reading the disk.
 * opts: { walks: Map<drive, walk>, installed, elevated }
 */
export async function prepareUnused({ walks, installed, elevated = false }) {
  const walkOf = p => walks.get(norm(p)[0]);
  const programs = [];
  const seenLoc = new Set();
  const dirs = await settingsDirs();
  let prefetch = null;
  if (elevated) {
    prefetch = new Map();
    try {
      const pf = expandEnv('%windir%') + '/Prefetch';
      for (const n of await fs.readdir(pf)) {
        const m = n.match(/^(.+\.EXE)-[0-9A-F]+\.pf$/i);
        if (!m) continue;
        try {
          const t = (await fs.stat(pf + '/' + n)).mtimeMs;
          const k = m[1].toLowerCase();
          if (t > (prefetch.get(k) || 0)) prefetch.set(k, t);
        } catch { /* unreadable entry */ }
      }
    } catch { prefetch = null; }
  }
  const steamDirs = new Set((installed?.steam?.apps || []).map(a => key(a.dir)));
  const usedSettings = new Map();    // settings path -> how many programs matched it
  const pending = [];
  const allProgramDirs = [];
  for (const p of installed?.programs || []) {
    const loc = p.installLocation ? norm(p.installLocation) : guessLocation(p);
    if (loc && loc.split('/').length >= 2 && loc.length > 3 && !isProtected(loc)) allProgramDirs.push(key(loc));
    if (!loc || seenLoc.has(key(loc)) || /^steam app/i.test(p.key || '') || steamDirs.has(key(loc))) continue;
    if (isProtected(loc)) continue;
    const w = walkOf(loc);
    const node = w && findNode(w, loc);
    if (!node || node.s < MIN_DIR || node.p) continue;
    seenLoc.add(key(loc));
    const tok = [...new Set([...tokens(p.name), ...tokens(loc.split('/').pop())])];
    const settings = bestSettings(tok, dirs);
    for (const s of settings) usedSettings.set(s, (usedSettings.get(s) || 0) + 1);
    pending.push({ p, loc, node, settings });
  }
  for (const x of pending) {
    const { p, loc, node } = x;
    let lastUsed = 0, basis = 'install';
    const own = x.settings.filter(s => usedSettings.get(s) === 1);   // shared by several programs: no signal
    for (const s of own) {
      const m = await measure(s, { maxFiles: 30000 });
      if (m.newest > lastUsed) { lastUsed = m.newest; basis = 'settings'; }
    }
    if (prefetch) {
      let exes = [];
      try { exes = (await fs.readdir(loc)).filter(n => /\.exe$/i.test(n)); } catch { /* unreadable */ }
      for (const e of exes) {
        const t = prefetch.get(e.toLowerCase());
        if (t && t > lastUsed) { lastUsed = t; basis = 'prefetch'; }
      }
    }
    if (!lastUsed) lastUsed = node.m;
    const isGame = GAME_MAKER.test(p.publisher || '') || GAME_MAKER.test(p.name || '');
    programs.push({ name: p.name, loc, size: node.s, count: node.c, newest: node.m, lastUsed, basis,
      uninstall: p.uninstallString ? { type: 'registry', command: p.uninstallString, name: p.name } : null, isGame });
  }
  const games = [];
  for (const a of installed?.steam?.apps || []) {
    if (!a.exists || !a.dir || isProtected(a.dir)) continue;
    const w = walkOf(a.dir);
    const node = w && findNode(w, a.dir);
    const size = node ? node.s : (a.sizeOnDisk || 0);
    if (size < MIN_DIR) continue;
    games.push({ name: a.name, dir: norm(a.dir), size, count: node ? node.c : 0, newest: node ? node.m : 0,
      lastUsed: a.lastPlayedMs || (node ? node.m : 0), appid: String(a.appid) });
  }
  const steamZones = (installed?.steam?.libraries || []).map(l => key(l + '/steamapps'));
  const exeDirs = [...new Set((installed?.exeDirs || []).map(key))];
  return { walks, programs, games, programDirs: [...new Set(allProgramDirs)], steamZones, zones: ownedZones(), exeDirs,
    homeDot: key(userHome()) + '/.' };
}

/** Rows for the chosen period (months). Pure computation over what prepareUnused() gathered. */
export function computeUnused(ctx, months = 12) {
  const cutoff = Date.now() - months * MONTH;
  const items = [];
  const blocked = p => {
    const k = key(p);
    return ctx.zones.some(z => k === z || k.startsWith(z + '/'))
      || ctx.steamZones.some(z => k === z || k.startsWith(z + '/'))
      || ctx.programDirs.some(z => k === z || k.startsWith(z + '/'))
      || (ctx.homeDot && k.startsWith(ctx.homeDot));          // ~/.vscode, ~/.nuget …: kept by the tools that own them
  };
  const containsOwned = p => {
    const k = key(p) + '/';
    return /^[a-z]:\/program files( \(x86\))?\/$/.test(k)       // a "Program Files" folder on any drive is never one row
      || ctx.zones.some(z => z.startsWith(k)) || ctx.steamZones.some(z => z.startsWith(k))
      || ctx.programDirs.some(z => z.startsWith(k));
  };
  const hasExe = p => { const k = key(p); return (ctx.exeDirs || []).some(z => z === k || z.startsWith(k + '/')); };

  const descend = (node, path) => {
    for (const c of node.k || []) {
      const cp = path.endsWith('/') ? path + c.n : path + '/' + c.n;
      if (blocked(cp)) continue;
      const stale = c.m > 0 && c.m < cutoff;
      if (stale && c.s >= MIN_DIR && !c.p && !containsOwned(cp) && !isProtected(cp)) {
        const game = looksLikeGame(c);
        items.push(makeItem({ category: 'unused', name: c.n, keyPath: cp, paths: [cp], size: c.s, count: c.c,
          newest: c.m, verdict: 'check', source: 'walk', tags: game ? ['folder', 'installed-game'] : ['folder'],
          note: game ? '게임 폴더' : hasExe(cp) ? '실행 파일 있음' : '' }));
        continue;
      }
      descend(c, cp);
    }
    const old = (node.f || []).filter(f => f[2] < cutoff && f[1] >= BIG_FILE);
    if (!old.length) return;
    const paths = old.map(f => (path.endsWith('/') ? path : path + '/') + f[0]).filter(p => !isProtected(p));
    if (!paths.length) return;
    if (old.length > GROUP_OVER) {
      const size = old.reduce((a, f) => a + f[1], 0);
      const newest = Math.max(...old.map(f => f[2]));
      items.push(makeItem({ category: 'unused', name: `${path.split('/').pop() || path} 내 오래된 파일`, keyPath: path, idSalt: 'files',
        paths, size, count: old.length, newest, verdict: 'check', source: 'walk', tags: ['files'],
        keepKey: path, note: `파일 ${old.length}개` }));
    } else {
      old.forEach(f => {
        const p = (path.endsWith('/') ? path : path + '/') + f[0];
        if (isProtected(p)) return;
        items.push(makeItem({ category: 'unused', name: f[0], keyPath: p, paths: [p], size: f[1], count: 1,
          newest: f[2], verdict: 'check', source: 'walk', tags: ['file'] }));
      });
    }
  };
  for (const w of ctx.walks.values()) descend(w.tree, w.root);

  for (const p of ctx.programs) {
    if (!(p.lastUsed > 0 && p.lastUsed < cutoff)) continue;
    items.push(makeItem({ category: 'unused', name: p.name, keyPath: p.loc, paths: [p.loc], size: p.size, count: p.count,
      newest: p.newest, lastUsedMs: p.lastUsed, verdict: 'check', source: 'installed',
      tags: p.isGame ? ['installed-program', 'installed-game'] : ['installed-program'],
      action: { type: 'uninstall-only' }, uninstall: p.uninstall, note: '설치된 프로그램' }));
  }
  for (const g of ctx.games) {
    if (!(g.lastUsed > 0 && g.lastUsed < cutoff)) continue;
    items.push(makeItem({ category: 'unused', name: g.name, keyPath: g.dir, paths: [g.dir], size: g.size, count: g.count,
      newest: g.newest, lastUsedMs: g.lastUsed, verdict: 'check', source: 'installed', tags: ['installed-game'],
      action: { type: 'uninstall-only' }, uninstall: { type: 'steam', appid: g.appid }, note: 'Steam 게임' }));
  }
  items.sort((a, b) => b.size - a.size);
  return items.slice(0, MAX_ROWS);
}

export { isUnder };
