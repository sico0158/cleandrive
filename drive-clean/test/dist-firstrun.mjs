// dist-firstrun.mjs — node drive-clean/test/dist-firstrun.mjs <unpacked release> <empty state folder>
// First start of a release on a PC that has nothing: the exe picks the node.exe that came with it, the server answers.
// No window: the exe prints its messages (DRIVE_CLEAN_SETUP_TEST=1), the server opens no browser (DRIVE_CLEAN_NO_WINDOW=1).
// The last line is "FIRSTRUN OK <version>"; the server started here is ended by its PID, nothing stays behind.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const [pkg, home] = process.argv.slice(2).map(p => p && path.resolve(p));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const limit = (ms, v) => new Promise(r => setTimeout(() => r(v), ms).unref());
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const lockFile = home && path.join(home, 'server.lock');
const readLock = () => { try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { return null; } };
let pid = 0;

async function main() {
  if (!pkg || !home) throw new Error('usage: dist-firstrun.mjs <unpacked release> <empty state folder>');
  const { version } = JSON.parse(fs.readFileSync(path.join(pkg, 'version.json'), 'utf8'));
  fs.mkdirSync(home, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DRIVE_CLEAN_|NODE_)/i.test(k)));
  const child = spawn(path.join(pkg, '드라이브 정리.exe'), [], { cwd: pkg, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, DRIVE_CLEAN_SETUP_TEST: '1', DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_UPDATE_NO_BOOT: '1', DRIVE_CLEAN_IDLE_MS: '0', DRIVE_CLEAN_HOME: home } });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const code = await Promise.race([new Promise((r, no) => { child.once('exit', r); child.once('error', no); }), limit(30000, 'no end in 30s')]);
  if (code === 'no end in 30s') child.kill();
  if (code !== 0) throw new Error(`exe: ${code}\n${out}`);
  const want = `[node] ${path.join(pkg, 'runtime', 'node.exe')}`;
  if (out.trim().toLowerCase() !== want.toLowerCase()) throw new Error(`exe said "${out.trim()}", not "${want}"`);

  let pong = null;
  for (const t0 = Date.now(); Date.now() - t0 < 30000 && !pong; await sleep(150)) {
    const lock = readLock();
    if (!lock) continue;
    pid = lock.pid;
    try { pong = await (await fetch(`http://127.0.0.1:${lock.port}/api/ping`, { signal: AbortSignal.timeout(1500) })).json(); } catch { /* not up yet */ }
  }
  if (!pong || pong.app !== 'drive-clean' || pong.pid !== pid) throw new Error('server does not answer');
  return version;
}

async function end() {
  if (!pid) pid = readLock()?.pid || 0;
  if (!pid) return;
  try { process.kill(pid); } catch { /* gone */ }
  for (const t0 = Date.now(); alive(pid) && Date.now() - t0 < 10000;) await sleep(100);
  if (alive(pid)) throw new Error(`process ${pid} is still there`);
}

try {
  const version = await main();
  await end();
  console.log(`FIRSTRUN OK ${version}`);
} catch (e) {
  console.error(`FIRSTRUN FAIL ${e?.message || e}`);
  await end().catch(() => {});
  process.exitCode = 1;
}
