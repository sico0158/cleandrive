// node --test drive-clean/test/unpacked.test.mjs   (copies under temp/test-run only, no window)
// A release as it lies on a disk: the folder it was unpacked into is a kept place, and the two spare ways in
// (드라이브 정리.wsf, start.cmd) start it on the node.exe that came with it, also after an update that was cut off.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJson, writeJson } from '../swap.mjs';
import { makePackage, shaMap } from './update-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T = path.resolve(HERE, '../../temp/test-run', `unpacked-${process.pid}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const started = new Set();
fs.mkdirSync(T, { recursive: true });
const NODE = path.join(T, 'node.exe');
fs.copyFileSync(process.execPath, NODE);

async function end(pid) { try { process.kill(pid); } catch { /* it ended */ } for (let i = 0; i < 100 && alive(pid); i++) await sleep(100); assert.ok(!alive(pid)); started.delete(pid); }
after(async () => {
  for (const p of started) await end(p).catch(() => {});
  for (let i = 0; i < 15; i++) { try { fs.rmSync(T, { recursive: true, force: true }); return; } catch { await sleep(300); } }
});

/** Kept places as the copy in pkg sees them. */
function roots(pkg, env = {}) {
  const js = `const p = await import(${JSON.stringify(pathToFileURL(path.join(pkg, 'drive-clean/lib/protect.mjs')).href)}); console.log(JSON.stringify([p.protectedRoots().filter(r => r.why === '이 도구').map(r => r.path), ...process.argv.slice(1).map(x => p.isProtected(x))]))`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', js, path.join(pkg, 'runtime'), path.join(pkg, '.update-prev', 'x'), pkg], { encoding: 'utf8', windowsHide: true, env: { ...process.env, DRIVE_CLEAN_HOME: path.join(T, 'home-p'), ...env } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const slash = (p) => p.split(path.sep).join('/');

test('kept place: the whole unpacked folder', () => {
  const pkg = makePackage(path.join(T, 'p1'), '1.0.0');
  const [list, runtime, prev, self] = roots(pkg);
  assert.deepEqual(list, [`${slash(pkg)}/drive-clean`, slash(pkg)]);
  assert.deepEqual([runtime, prev, self], ['이 도구', '이 도구', '이 도구 포함']);
});

test('kept place: unpacked right into a wide folder, only what belongs to the program', () => {
  const pkg = makePackage(path.join(T, 'p2'), '1.0.0');
  fs.writeFileSync(path.join(pkg, '큰 파일.iso'), 'x');
  const [list, runtime, prev, self] = roots(pkg, { TEMP: pkg });      // %TEMP% is one of the wide folders
  assert.ok(!list.includes(slash(pkg)) && !list.some(x => x.endsWith('.iso')), 'the rest of that folder is still looked at');
  for (const n of ['드라이브 정리.exe', '드라이브 정리.wsf', 'version.json', 'files.json', 'runtime', '.update-prev', 'README.md', 'drive-clean']) assert.ok(list.includes(`${slash(pkg)}/${n}`), n);
  assert.deepEqual([runtime, prev, self], ['이 도구', '이 도구', '너무 넓은 폴더']);
});

test('kept place: a Downloads folder that was moved elsewhere counts as wide as well', () => {
  const pkg = makePackage(path.join(T, 'p4'), '1.0.0');
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(pkg, `받은 파일 ${i}.zip`), 'x');
  const [list, runtime, prev] = roots(pkg);
  assert.ok(!list.includes(slash(pkg)) && list.includes(`${slash(pkg)}/runtime`) && !list.some(x => x.endsWith('.zip')));
  assert.deepEqual([runtime, prev], ['이 도구', '이 도구']);
});

test('kept place: a source checkout (no version.json, no exe) keeps the drive-clean folder as before', () => {
  const pkg = makePackage(path.join(T, 'p3'), '1.0.0');
  for (const f of ['version.json', 'files.json', '드라이브 정리.exe']) fs.rmSync(path.join(pkg, f), { force: true });
  assert.deepEqual(roots(pkg)[0], [`${slash(pkg)}/drive-clean`]);
});

const env = (home) => ({ ...process.env, DRIVE_CLEAN_HOME: home, DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_IDLE_MS: '0', DRIVE_CLEAN_UPDATE_NO_BOOT: '1', DRIVE_CLEAN_BACKEND: path.join(HERE, 'fake-backend.mjs') });
async function server(home) {
  for (const t0 = Date.now(); Date.now() - t0 < 40000; await sleep(150)) {
    const l = readJson(path.join(home, 'server.lock'));
    if (!l) continue;
    started.add(l.pid);
    try { if ((await (await fetch(`http://127.0.0.1:${l.port}/api/ping`)).json()).pid === l.pid) return l; } catch { /* not up yet */ }
  }
  throw new Error('no server');
}
function program(pid) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-Process -Id ${pid}).Path`], { encoding: 'utf8', windowsHide: true });
  return path.resolve(r.stdout.trim()).toLowerCase();
}
const run = (exe, args, o) => new Promise((r, no) => { const c = spawn(exe, args, { windowsHide: true, stdio: 'ignore', ...o }); c.once('exit', r); c.once('error', no); });
const WSCRIPT = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'wscript.exe');
const WAYS = {
  // //B: no message box, whatever happens
  wsf: (pkg, home) => run(WSCRIPT, ['//B', '//Nologo', path.join(pkg, '드라이브 정리.wsf')], { cwd: pkg, env: env(home) }),
  cmd: (pkg, home) => run(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${path.join(pkg, 'drive-clean', 'start.cmd')}""`], { cwd: pkg, env: env(home), windowsVerbatimArguments: true }),
};
for (const [name, way] of Object.entries(WAYS)) {
  test(`${name}: starts the server on the node.exe of the folder`, async () => {
    const pkg = makePackage(path.join(T, `${name} 폴더`), '1.0.0', { node: NODE }), home = path.join(T, `home-${name}`);
    await way(pkg, home);
    const s = await server(home);
    assert.equal(program(s.pid), path.join(pkg, 'runtime', 'node.exe').toLowerCase());
    await end(s.pid);
  });
}

test('wsf: an update that was cut off is undone first', async () => {
  const pkg = makePackage(path.join(T, 'cut 폴더'), '1.0.0', { node: NODE }), home = path.join(T, 'home-cut'), was = shaMap(pkg);
  const staged = path.join(home, 'updates', 'staged', '1.1.0');
  makePackage(staged, '1.1.0', { node: NODE });
  writeJson(path.join(home, 'updates', 'pending.json'), { action: 'apply', version: '1.1.0', from: '1.0.0', pkgDir: pkg, stagedDir: staged });
  const died = spawnSync(process.execPath, [path.join(HERE, '..', 'swap.mjs'), '--data', home, '--pkg', pkg], { env: { ...process.env, DRIVE_CLEAN_SWAP_FAULT: 'die' }, windowsHide: true });
  assert.equal(died.status, 99);
  assert.notDeepEqual(shaMap(pkg, ['.update-prev']), was);
  await WAYS.wsf(pkg, home);
  const s = await server(home);
  assert.deepEqual(shaMap(pkg, ['.update-prev']), was);
  assert.equal(program(s.pid), path.join(pkg, 'runtime', 'node.exe').toLowerCase());
  assert.equal(readJson(path.join(home, 'updates', 'last-swap.json')).rolledBack, true);
  await end(s.pid);
});
