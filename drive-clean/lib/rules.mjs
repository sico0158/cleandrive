// rules.mjs — turns rules/rules.json (our own list of cache / installer / log places) into items.
import fs from 'node:fs/promises';
import { norm, key, isUnder, driveOf, expandEnv, toolDir } from './paths.mjs';
import { isProtected, linkAbove } from './protect.mjs';
import { measure } from './walk.mjs';
import { makeItem, needsAdmin } from './item.mjs';

const MIN_RULE = 1024 * 1024;   // lines under 1MB are not worth a row

export async function loadRules(file = toolDir() + '/rules/rules.json') {
  const j = JSON.parse(await fs.readFile(file, 'utf8'));
  return j.rules || [];
}

function wildcard(pat) {
  const esc = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

/** Expand paths that have a star inside a part (the star matches folder or file names). Links are not entered. */
export async function globPath(spec) {
  const parts = norm(spec).split('/');
  let cur = [parts[0] + '/'];
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const next = [];
    if (/[*?]/.test(part)) {
      const re = wildcard(part);
      for (const base of cur) {
        let ents;
        try { ents = await fs.readdir(base, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) {
          if (e.isSymbolicLink()) continue;
          if (re.test(e.name)) next.push(norm(base + '/' + e.name));
        }
      }
    } else {
      for (const base of cur) next.push(norm(base + '/' + part));
    }
    cur = next;
    if (!cur.length) return [];
  }
  const out = [];
  for (const p of cur) {
    try { const st = await fs.lstat(p); if (!st.isSymbolicLink()) out.push(p); } catch { /* not there */ }
  }
  return out;
}

/** Replace {steamlib} {steamcommon} {steamroot} {install:regex} with every real place they stand for. */
function expandTokens(spec, installed) {
  const m = spec.match(/\{([a-z]+)(?::([^}]*))?\}/i);
  if (!m) return [spec];
  const [tok, name, arg] = m;
  let vals = [];
  const steam = installed?.steam || { libraries: [], apps: [] };
  if (name === 'steamlib') vals = steam.libraries || [];
  else if (name === 'steamcommon') vals = (steam.libraries || []).map(l => l + '/steamapps/common');
  else if (name === 'steamroot') vals = steam.root ? [steam.root] : (steam.libraries || []).slice(0, 1);
  else if (name === 'install') {
    let re; try { re = new RegExp(arg, 'i'); } catch { re = null; }
    if (re) vals = (installed?.programs || []).filter(p => p.installLocation && re.test(p.name)).map(p => p.installLocation);
  }
  const uniq = [...new Set(vals.map(norm).filter(Boolean))];
  return uniq.flatMap(v => expandTokens(spec.replace(tok, v), installed));
}

async function listChildren(dir) {
  try {
    const ents = await fs.readdir(dir, { withFileTypes: true });
    return ents.filter(e => !e.isSymbolicLink()).map(e => ({ path: norm(dir + '/' + e.name), dir: e.isDirectory() }));
  } catch { return []; }
}

async function matchFiles(dir, patterns, recurse, out = [], depth = 0) {
  const res = patterns.map(wildcard);
  let ents;
  try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    const full = norm(dir + '/' + e.name);
    if (e.isDirectory()) { if (recurse && depth < 12) await matchFiles(full, patterns, recurse, out, depth + 1); }
    else if (res.some(r => r.test(e.name))) out.push(full);
  }
  return out;
}

/**
 * Resolve one rule to the concrete things it would delete.
 * Returns [{ root, targets:[paths] }] — root is the place the rule names, targets what would go.
 */
export async function resolveRule(rule, installed) {
  const groups = [];
  for (const raw of rule.paths || []) {
    for (const spec of expandTokens(expandEnv(raw), installed)) {
      if (/%[^%/]+%/.test(spec) || /\{[a-z]+/i.test(spec)) continue;       // unknown variable: skip
      for (const root of await globPath(spec)) {
        if (isProtected(root)) continue;
        if (await linkAbove(root)) continue;
        let targets;
        if (rule.patterns) targets = await matchFiles(root, rule.patterns, !!rule.recurse);
        else if (rule.keepNewest) {
          const kids = await listChildren(root);
          const withTime = [];
          for (const k of kids) {
            try { withTime.push({ ...k, t: (await fs.lstat(k.path)).mtimeMs }); } catch { /* gone */ }
          }
          withTime.sort((a, b) => b.t - a.t);
          const dirs = withTime.filter(k => k.dir);
          targets = dirs.slice(rule.keepNewest).map(k => k.path);
        } else if (rule.children) targets = (await listChildren(root)).map(k => k.path);
        // the folder itself stays (the program expects it to be there); only what is inside goes
        else targets = rule.removeSelf ? [root] : (await listChildren(root)).map(k => k.path);
        targets = targets.filter(t => !isProtected(t));
        if (targets.length) groups.push({ root, targets });
      }
    }
  }
  return groups;
}

/**
 * All rule items for the chosen drives.
 * opts: { installed, drives:["C","D"], onItem(item), elevated:bool }
 */
export async function scanRules({ installed, drives, onItem, elevated = false, rules } = {}) {
  const list = rules || await loadRules();
  const want = new Set((drives || []).map(d => d.toUpperCase()));
  const items = [];
  await Promise.all(list.map(async rule => {
    let groups;
    try { groups = await resolveRule(rule, installed); } catch { return; }
    const byDrive = new Map();
    for (const g of groups) {
      const d = driveOf(g.root);
      if (want.size && !want.has(d)) continue;
      if (!byDrive.has(d)) byDrive.set(d, []);
      byDrive.get(d).push(g);
    }
    for (const [drive, gs] of byDrive) {
      const paths = gs.flatMap(g => g.targets);
      let size = 0, count = 0, newest = 0, denied = false;
      for (const p of paths) {
        const m = await measure(p);
        size += m.size; count += m.count; denied = denied || m.denied;
        if (m.newest > newest) newest = m.newest;
      }
      if (size < MIN_RULE) continue;
      const useCommand = rule.command && !rule.children && !rule.patterns && !rule.keepNewest;
      const item = makeItem({
        category: rule.category,
        name: rule.name,
        drive,
        keyPath: gs[0].root,
        paths,
        size, count, newest,
        verdict: rule.verdict || 'ok',
        procs: rule.procs || [],
        tags: rule.tags || [],
        source: 'rules',
        keepKey: 'rule:' + rule.id,
        ruleId: rule.id,
        admin: !elevated && (denied || await needsAdmin(paths)),
        action: useCommand
          ? { type: 'command', cmd: rule.command.cmd, args: rule.command.args, fallback: 'delete' }
          : { type: 'delete' },
      });
      items.push(item);
      onItem && onItem(item);
    }
  }));
  return items;
}

/** true when a (from winapp2 or elsewhere) overlaps a place one of our own rule items already covers. */
export function coveredByRules(pathsToCheck, ruleItems) {
  const roots = ruleItems.flatMap(it => [it.keyPath, ...it.paths]);
  return pathsToCheck.some(p => roots.some(r => isUnder(p, r) || isUnder(r, p)));
}

export { key };
