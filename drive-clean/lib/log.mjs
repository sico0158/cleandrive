// log.mjs — one line per handled row in homeDir()/log.tsv.
// Columns: time \t method(delete|recycle|command|vacuum|recycle-entries|foreign-bin|none) \t bytes \t place \t result
import fs from 'node:fs';
import { homeDir } from './paths.mjs';

export const LOG_COLUMNS = ['time', 'method', 'size', 'path', 'result'];

export function logFile() { return homeDir() + '/log.tsv'; }

function pad(n, w = 2) { return String(n).padStart(w, '0'); }

/** Local time "2026-12-07 01:23:45". */
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// A cell never holds a tab or a line break, so one row stays one line.
function cell(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ');
}

export function formatRow(row) {
  const size = Number.isFinite(row.size) ? Math.max(0, Math.round(row.size)) : 0;
  return [cell(row.time || stamp()), cell(row.method), String(size), cell(row.path), cell(row.result)].join('\t');
}

/** Append rows ({ time?, method, size, path, result }). Returns the log file path. */
export async function appendLog(rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  const file = logFile();
  if (!list.length) return file;
  const text = list.map(formatRow).join('\n') + '\n';
  await fs.promises.appendFile(file, text, 'utf8');
  return file;
}

/** Read the log back as objects (missing file → []). */
export async function readLog(file = logFile()) {
  let text;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const c = line.replace(/\r$/, '').split('\t');
    out.push({ time: c[0], method: c[1], size: Number(c[2]), path: c[3], result: c[4] ?? '' });
  }
  return out;
}
