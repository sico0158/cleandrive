// update-exe-check.mjs — node drive-clean/test/update-exe-check.mjs [--window]
// An update the way a release does it: the real exe, a node.exe of its own in runtime/, the real helper. 1.0.0 → 1.1.0 → back,
// then an update that is cut off in the middle and undone by the exe. Release address: a small server on this PC.
//   without --window  the exe prints its messages, no browser is opened
//   --window          the exe and the app window as a user sees them. ONLY inside a separate desktop (a program that starts
//                     others on a hidden window station); it refuses to run when it is not told so by UPDATE_CHECK_HIDDEN=1
// Folders are made under temp/test-run and removed at the end. Processes are ended by the PIDs seen here.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from '../launcher/build.mjs';
import { readJson, writeJson } from '../swap.mjs';
import { EXE, makePackage, releaseServer, shaMap, zipPackage } from './update-fixture.mjs';

const WINDOW = process.argv.includes('--window');
if (WINDOW && process.env.UPDATE_CHECK_HIDDEN !== '1') { console.error('--window only on a hidden desktop (UPDATE_CHECK_HIDDEN=1)'); process.exit(2); }
const HERE = path.dirname(fileURLToPath(import.meta.url));
const T = path.resolve(HERE, '../../temp/test-run', `update-exe-${process.pid}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const until = async (fn, what, ms = 60000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = await fn(); if (v) return v; await sleep(100); } throw new Error(`waited ${ms / 1000}s for ${what}`); };
let pass = 0; const failed = [], pids = new Set();
const ok = (c, name, extra) => { if (c) { pass++; console.log(`  ok   ${name}`); } else { failed.push(name); console.log(`  FAIL ${name}${extra ? `\n       ${extra}` : ''}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const HOME = path.join(T, '사용자 자료'), PKG = path.join(T, '설치 폴더', '드라이브 정리 1.0.0');
let rel;
const env = () => ({ ...process.env, DRIVE_CLEAN_HOME: HOME, DRIVE_CLEAN_BACKEND: path.join(HERE, 'fake-backend.mjs'), FAKE_DELAY: '10', HTTPS_PROXY: '', ...(rel ? rel.env : {}),
  ...(WINDOW ? { DRIVE_CLEAN_SETUP_TEST: '', DRIVE_CLEAN_NO_WINDOW: '', DRIVE_CLEAN_IDLE_MS: '' } : { DRIVE_CLEAN_SETUP_TEST: '1', DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_IDLE_MS: '0' }) });

/** PIDs, programs and command lines of what runs with this test's folder on its command line. */
function mine() {
  const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ? { $_.CommandLine -and $_.CommandLine.Contains($env:T_DIR) -and $_.ProcessId -ne $PID -and $_.ProcessId -ne [int]$env:T_ME } | % { "$($_.ProcessId)\`t$($_.ExecutablePath)\`t$($_.CommandLine)" }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, env: { ...process.env, T_DIR: path.basename(T), T_ME: String(process.pid) } });
  return r.stdout.split(/\r?\n/).filter(Boolean).map(l => { const [pid, exe, cmd] = l.split('\t'); return { pid: Number(pid), exe: exe || '', cmd: cmd || '' }; });
}

/** Start the exe (as a double click does) and wait for the server it brings up. With a window, the address is on the browser's command line. */
async function open() {
  const c = spawn(path.join(PKG, EXE), [], { cwd: PKG, env: env(), windowsHide: !WINDOW, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', d => { out += d; });
  const code = await new Promise(r => c.once('exit', r));
  return { code, out: out.trim(), ...(await running(0)) };
}
async function running(not) {
  const lock = await until(async () => {
    const l = readJson(path.join(HOME, 'server.lock'));
    if (!l || l.pid === not) return null;
    try { return (await (await fetch(`http://127.0.0.1:${l.port}/api/ping`)).json()).pid === l.pid ? l : null; } catch { return null; }
  }, 'the server');
  pids.add(lock.pid);
  return lock;
}
/** A server whose token is known: from the browser's command line, or (no window) started here on the folder's own node.exe. */
async function known() {
  if (WINDOW) {
    const s = await open();
    const token = await until(() => mine().map(p => /--app=http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+)/.exec(p.cmd)).find(m => m && Number(m[1]) === s.port)?.[2], 'the app window');
    return { ...s, token };
  }
  const c = spawn(path.join(PKG, 'runtime', 'node.exe'), [path.join(PKG, 'drive-clean', 'server.mjs')], { cwd: PKG, env: env(), windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise((r, no) => { let b = ''; c.stdout.on('data', d => { b += d; if (b.includes('\n')) r(b.split('\n')[0]); }); c.once('exit', () => no(new Error(`server ended: ${b}`))); });
  pids.add(c.pid);
  return JSON.parse(line);
}
const call = async (s, m, p) => (await fetch(`http://127.0.0.1:${s.port}${p}`, { method: m, headers: { 'x-dc-token': s.token, 'content-type': 'application/json' }, body: m === 'POST' ? '{}' : undefined })).json();
const phase = (s, p) => until(async () => { const u = await call(s, 'GET', '/api/update'); if (u.phase === 'error') throw new Error(u.message); return u.phase === p ? u : null; }, `phase ${p}`);
async function close(s) {
  if (s.token) { try { await call(s, 'POST', '/api/quit'); } catch { /* it ended */ } } else { try { process.kill(s.pid); } catch { /* it ended */ } }
  await until(() => !alive(s.pid), 'the server to end', 15000);
}
const exeVersion = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:T_EXE).VersionInfo.FileVersion'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, T_EXE: path.join(PKG, EXE) } }).stdout.trim();

try {
  console.log(`releases${WINDOW ? ' (with windows)' : ''}`);
  fs.mkdirSync(T, { recursive: true });
  const node = path.join(T, 'node.exe');            // one copy, linked into each release
  fs.copyFileSync(process.execPath, node);
  makePackage(PKG, '1.0.0', { node, exe: build({ version: '1.0.0', out: path.join(T, 'exe-1.0.0') }), extra: { 'drive-clean/lib/old.mjs': '// 1.0.0\n' } });
  const next = makePackage(path.join(T, 'rel-1.1.0'), '1.1.0', { node, exe: build({ version: '1.1.0', out: path.join(T, 'exe-1.1.0') }), extra: { 'drive-clean/lib/새 파일.mjs': '// 1.1.0\n' } });
  const z = zipPackage(next, path.join(T, 'zips'), '1.1.0');
  rel = await releaseServer({ version: '1.1.0', ...z });
  fs.writeFileSync(path.join(PKG, '메모.txt'), 'mine');
  for (const f of [EXE, '드라이브 정리.wsf']) { try { fs.writeFileSync(`${path.join(next, f)}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n'); } catch { /* no streams on this disk */ } }
  const first = { drives: { D: false }, recycleCheck: false, period: '45d', update: { auto: true, proxy: '' } };
  writeJson(path.join(HOME, 'settings.json'), first);
  writeJson(path.join(HOME, 'keep.json'), [{ key: 'D:/Games', label: '게임' }]);
  fs.writeFileSync(path.join(HOME, 'log.tsv'), 'x\ty\n');
  // with a window the page looks at the drives and the server writes settings.json again: the values are compared
  const own = () => ['settings.json', 'keep.json', 'log.tsv'].map(f => { const s = fs.readFileSync(path.join(HOME, f), 'utf8'); return WINDOW && f === 'settings.json' ? JSON.stringify(Object.keys(first).map(k => JSON.parse(s)[k])) : s; });
  const was = shaMap(PKG), kept = own(), want = { ...shaMap(next), '메모.txt': was['메모.txt'] };
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  const inPlace = (o) => same(sorted(shaMap(PKG, ['.update-prev'])), sorted(o));

  console.log('update');
  const a = await known();
  await phase(a, 'available');
  await call(a, 'POST', '/api/update/download');
  await phase(a, 'ready');
  ok((await call(a, 'POST', '/api/update/apply')).phase === 'applying', 'apply is taken');
  const b = await running(a.pid);
  ok(!alive(a.pid) && inPlace(want), 'every file is 1.1.0, the file of the owner stays');
  ok(exeVersion() === '1.1.0.0', 'the exe is the new one', exeVersion());
  const p = mine().find(x => x.pid === b.pid);
  ok(p && path.resolve(p.exe).toLowerCase() === path.join(PKG, 'runtime', 'node.exe').toLowerCase(), 'the exe started it again, on the node.exe of the folder', JSON.stringify(p));
  ok(same(own(), kept), 'settings, keep list and log are the same', `${kept.join()} / ${own().join()}`);
  ok(!fs.existsSync(`${path.join(PKG, EXE)}:Zone.Identifier`), 'no "from the internet" mark on the new exe');
  if (WINDOW) ok(!!(await until(() => mine().find(x => x.cmd.includes(`127.0.0.1:${b.port}/`)), 'the new window').catch(() => null)), 'a window of the new version is open');
  await until(() => !fs.existsSync(path.join(HOME, 'updates', 'helper')), 'the helper folder to go', 30000);
  ok(same(fs.readdirSync(path.join(HOME, 'updates')).sort(), ['last-swap.json', 'staged', 'state.json', 'swap.log']), 'nothing else is left of the update', fs.readdirSync(path.join(HOME, 'updates')).join());
  await close(b);

  console.log('back');
  const c = await known();
  const u = await call(c, 'GET', '/api/update');
  ok(u.current === '1.1.0' && u.prevVersion === '1.0.0' && !u.hasNew, 'runs as 1.1.0, 1.0.0 can be gone back to', JSON.stringify(u));
  await call(c, 'POST', '/api/update/rollback');
  const d = await running(c.pid);
  ok(inPlace(was) && exeVersion() === '1.0.0.0' && same(own(), kept), 'every file is 1.0.0 again, settings the same');
  await close(d);

  console.log('cut off');
  const staged = path.join(HOME, 'updates', 'staged', '1.1.0');
  fs.cpSync(next, staged, { recursive: true });
  writeJson(path.join(HOME, 'updates', 'pending.json'), { action: 'apply', version: '1.1.0', from: '1.0.0', pkgDir: PKG, stagedDir: staged });
  const cut = spawnSync(process.execPath, [path.join(HERE, '..', 'swap.mjs'), '--data', HOME, '--pkg', PKG], { env: { ...process.env, DRIVE_CLEAN_SWAP_FAULT: 'die' }, windowsHide: true });
  ok(cut.status === 99 && !inPlace(was), 'half of the files are replaced', JSON.stringify([cut.status, readJson(path.join(HOME, 'updates', 'last-swap.json'))]));
  const e = await open();
  ok(e.code === 0 && inPlace(was), 'the exe puts every file back and starts', e.out);
  ok(readJson(path.join(HOME, 'updates', 'last-swap.json')).rolledBack === true && !fs.existsSync(path.join(HOME, 'updates', 'swap.json')), 'the result is noted');
  await close(e);
} catch (e) { ok(false, `run: ${e.stack}`); const l = path.join(HOME, 'updates', 'swap.log'); if (fs.existsSync(l)) console.log(fs.readFileSync(l, 'utf8')); }

await rel?.close();
await sleep(500);
let left = mine();
for (const t0 = Date.now(); left.length && Date.now() - t0 < 8000;) { await sleep(300); left = mine(); }
ok(left.length === 0, 'no process of this test is left', left.map(x => `${x.pid} ${x.cmd.slice(0, 160)}`).join('\n       '));
for (const x of left) { try { process.kill(x.pid); } catch { /* it ended */ } }
for (let i = 0; i < 15; i++) { try { await fs.promises.rm(T, { recursive: true, force: true }); break; } catch { await sleep(400); } }
console.log(`\n${pass} passed, ${failed.length} failed${failed.length ? `: ${failed.map(f => f.split('\n')[0]).join(' / ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
