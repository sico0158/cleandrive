// pcconf.mjs — values a PC owner sets by hand: extra kept places, folder names that are always kept,
// and what the "항상 두기" list starts with.
// Read from two files of the same shape and merged (lists are joined, nothing is taken away):
//   <tool>/rules/pc.json                 ships with the tool (general defaults)
//   <state folder>/pc.json               this PC's own values (%LOCALAPPDATA%/drive-clean/pc.json), never in the repository
// In each file the "*" entry applies to every PC and an entry named like the PC (hostname) applies to that PC only.
//   { "*": { "protect": ["D:/Work"], "protectNames": ["projects"], "keepSeed": [{ "key": "D:/Games", "label": "게임" }] } }
import fs from 'node:fs';
import os from 'node:os';
import { homeDir, toolDir } from './paths.mjs';

function entries(file) {
  let all;
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  if (!all || typeof all !== 'object') return [];
  const host = os.hostname().toLowerCase();
  const out = [];
  for (const [name, v] of Object.entries(all)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    if (name === '*' || name.toLowerCase() === host) out.push(v);
  }
  return out;
}

/** { protect:[path], protectNames:[lower-case folder name], keepSeed:[{key,label}] } for this PC. Read fresh each call. */
export function pcConf() {
  const protect = [], protectNames = [], keepSeed = [];
  for (const file of [toolDir() + '/rules/pc.json', homeDir() + '/pc.json']) {
    for (const e of entries(file)) {
      for (const p of Array.isArray(e.protect) ? e.protect : []) if (typeof p === 'string' && p.trim()) protect.push(p.trim());
      for (const n of Array.isArray(e.protectNames) ? e.protectNames : []) {
        // one folder name, not a path
        if (typeof n === 'string' && n.trim() && !/[\\/:*?"<>|]/.test(n)) protectNames.push(n.trim().toLowerCase());
      }
      for (const k of Array.isArray(e.keepSeed) ? e.keepSeed : []) {
        if (k && typeof k.key === 'string' && k.key.trim()) keepSeed.push({ key: k.key.trim(), label: typeof k.label === 'string' && k.label ? k.label : k.key.trim() });
      }
    }
  }
  return { protect: [...new Set(protect)], protectNames: [...new Set(protectNames)], keepSeed };
}
