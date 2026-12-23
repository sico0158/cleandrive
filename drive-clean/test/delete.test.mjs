// node --test drive-clean/test/delete.test.mjs
// Everything deleted here is made by this file below temp/test-run/b-test/delete-run.
// No real cleanup command, no real browser DB, no UAC window, nothing sent to the Recycle Bin on purpose.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BT, setupEnv, endRun, freshDir, makeTree, makeItem, snap, exists, cleanupBin } from './b-helpers.mjs';

const env = setupEnv('delete');
const W = env.work;
const fsp = fs.promises;
// a real file in a kept place: the tool's own folder is always kept
const KEPT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../start.cmd').replace(/\\/g, '/');

const { resetProtect, isProtected } = await import('../lib/protect.mjs');
resetProtect();
const { preview, remove, survey, hasChanged, deleteTree, runCommand, realProtected } = await import('../lib/delete.mjs');
const { readLog } = await import('../lib/log.mjs');
const elevate = await import('../lib/elevate.mjs');
const recycle = await import('../lib/recycle.mjs');
const ELEVATED = await elevate.isElevated();
const EXLOCK = 0x10000000;      // libuv UV_FS_O_EXLOCK: open with no sharing (Node does not export the name)

before(async () => {
  await freshDir(env.home);
  await freshDir(W);
});
after(async () => {
  // if a bug ever sent one of these test files to the bin, take exactly those records out again
  await cleanupBin(recycle, W);
  await endRun(env);
});

test('the test root is open and the tool folder is not', () => {
  assert.equal(isProtected(W + '/x'), null, 'b-test must be deletable for these tests to mean anything');
  assert.ok(isProtected(KEPT_FILE));
  assert.ok(isProtected(BT), 'the test root itself stays protected');
});

test('ok row: folder with Korean and spaces in its path is deleted, freed = bytes removed', async () => {
  const dir = `${W}/한글 폴더 이름/캐시 data`;
  const bytes = await makeTree(dir, { 'a.bin': 1000, '하위 폴더/b 파일.bin': 2500, '하위 폴더/깊은/c.bin': 10, 'empty/.keep': 0 });
  const item = await makeItem('cache', dir);
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.freed, bytes);
  assert.equal(res.recycled, 0);
  assert.equal(await exists(dir), false);
  assert.equal(await exists(`${W}/한글 폴더 이름`), true, 'the folder above the row is not touched');
});

test('row whose paths mix files and folders (winapp2 shape)', async () => {
  const root = `${W}/mixed`;
  await makeTree(root, { 'logs/a.log': 300, 'logs/b.log': 200, 'one.tmp': 50, 'keep/stay.txt': 70 });
  const item = await makeItem('log', root, { paths: [`${root}/logs`, `${root}/one.tmp`, `${root}/not-there.tmp`], source: 'winapp2' });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.freed, 550);
  assert.equal(await exists(`${root}/logs`), false);
  assert.equal(await exists(`${root}/one.tmp`), false);
  assert.equal(await exists(`${root}/keep/stay.txt`), true);
});

test('check row: a file added after the scan → skipped "changed", nothing removed', async () => {
  const dir = `${W}/changed case`;
  await makeTree(dir, { 'old1.dat': 400, 'sub/old2.dat': 600 });
  const item = await makeItem('unused', dir, { verdict: 'check' });
  await makeTree(dir, { 'sub/새로 저장한 파일.txt': 'new work' });      // written after the scan
  for (const recycleCheck of [true, false]) {
    const res = await remove([item], { recycleCheck, elevate: false });
    assert.deepEqual(res.done, []);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, 'changed');
    assert.equal(res.freed + res.recycled, 0);
  }
  assert.equal((await snap(dir)).count, 3, 'all three files are still there');
});

test('check row: a file rewritten after the scan (same count, newer time) → "changed"', async () => {
  const dir = `${W}/rewritten case`;
  await makeTree(dir, { 'doc.txt': 'aaaa' });
  const item = await makeItem('unused', dir, { verdict: 'check' });
  const later = new Date(Date.now() + 60000);
  await fsp.writeFile(`${dir}/doc.txt`, 'bbbb');
  await fsp.utimes(`${dir}/doc.txt`, later, later);
  const res = await remove([item], { recycleCheck: false, elevate: false });
  assert.equal(res.skipped[0]?.reason, 'changed');
  assert.equal(await fsp.readFile(`${dir}/doc.txt`, 'utf8'), 'bbbb');
});

test('check row: a file swapped for a copy with an old date (same count, same bytes) → "changed"', async () => {
  const dir = `${W}/swapped case`;
  await makeTree(dir, { 'old.txt': 'aaaa' });
  const longAgo = new Date(Date.now() - 400 * 86400000);
  await fsp.utimes(`${dir}/old.txt`, longAgo, longAgo);
  const item = await makeItem('unused', dir, { verdict: 'check' });
  item.snapshot.newestMtimeMs = longAgo.getTime();          // what a scan long after creation would have seen
  await fsp.unlink(`${dir}/old.txt`);
  await fsp.writeFile(`${dir}/copied-in.txt`, 'zzzz');      // a copy keeps the old "modified" date …
  await fsp.utimes(`${dir}/copied-in.txt`, longAgo, longAgo);   // … but it was born just now
  const res = await remove([item], { recycleCheck: false, elevate: false });
  assert.equal(res.skipped[0]?.reason, 'changed');
  assert.equal(await exists(`${dir}/copied-in.txt`), true);
});

test('check row without a snapshot or sizes is not guessed at', async () => {
  const dir = `${W}/no snapshot`;
  await makeTree(dir, { 'a.dat': 10 });
  const item = await makeItem('unused', dir, { verdict: 'check', snapshot: null, size: undefined, count: undefined });
  const res = await remove([item], { recycleCheck: false, elevate: false });
  assert.equal(res.skipped[0]?.reason, 'changed');
  assert.equal(await exists(`${dir}/a.dat`), true);
});

test('unchanged check row with recycleCheck:false is deleted directly', async () => {
  const dir = `${W}/unchanged check`;
  const bytes = await makeTree(dir, { 'a.dat': 123, 'b/c.dat': 77 });
  const item = await makeItem('leftover', dir, { verdict: 'check' });
  const res = await remove([item], { recycleCheck: false, elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.freed, bytes);
  assert.equal(res.recycled, 0);
  assert.equal(await exists(dir), false);
});

test('junction inside a row: the linked original survives, the link itself is left, the row is marked "link"', async () => {
  const original = `${W}/정션 원본`;
  await makeTree(original, { 'precious.txt': 'do not lose me', 'deep/also.txt': 'me neither' });
  const dir = `${W}/has junction`;
  const bytes = await makeTree(dir, { 'a.bin': 500, 'sub/b.bin': 250 });
  fs.symlinkSync(original, `${dir}/sub/link-to-original`, 'junction');
  assert.ok(fs.lstatSync(`${dir}/sub/link-to-original`).isSymbolicLink());
  const item = await makeItem('cache', dir);
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.freed, bytes, 'only the row\'s own files are counted');
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'link', files: 1, partial: true }]);
  assert.equal(await fsp.readFile(`${original}/precious.txt`, 'utf8'), 'do not lose me');
  assert.equal(await fsp.readFile(`${original}/deep/also.txt`, 'utf8'), 'me neither');
  assert.ok(fs.lstatSync(`${dir}/sub/link-to-original`).isSymbolicLink(), 'the link is not removed');
  assert.equal(await exists(`${dir}/a.bin`), false);
  assert.equal(await exists(`${dir}/sub/b.bin`), false);
});

test('row that is a junction, or sits below one: skipped "link", original untouched', async () => {
  const original = `${W}/정션 원본2`;
  await makeTree(original, { 'inner/file.txt': 'still here', 'top.txt': 'x' });
  const link = `${W}/link-as-row`;
  fs.symlinkSync(original, link, 'junction');
  const asRow = await makeItem('cache', link, { snapshot: { size: 0, count: 0, newestMtimeMs: 0 } });
  const below = await makeItem('cache', `${link}/inner`, { snapshot: { size: 0, count: 0, newestMtimeMs: 0 } });
  const res = await remove([asRow, below], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => s.reason), ['link', 'link']);
  assert.equal(await fsp.readFile(`${original}/inner/file.txt`, 'utf8'), 'still here');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('locked file is counted and left, the rest of the row goes', async () => {
  const dir = `${W}/locked case`;
  await makeTree(dir, { 'free1.bin': 100, 'held/locked.bin': 900, 'held/free2.bin': 200 });
  const item = await makeItem('cache', dir);
  // open without sharing: nobody (this process included) can delete it while the handle is open
  const fd = fs.openSync(`${dir}/held/locked.bin`, fs.constants.O_RDWR | EXLOCK);
  let res;
  try { res = await remove([item], { elevate: false }); } finally { fs.closeSync(fd); }
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.freed, 300);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'locked', files: 1, partial: true }]);
  assert.equal(await exists(`${dir}/held/locked.bin`), true);
  assert.equal(await exists(`${dir}/free1.bin`), false);
  assert.equal(await exists(`${dir}/held/free2.bin`), false);
});

test('row with only a locked file: not in done, skipped "locked"', async () => {
  const dir = `${W}/all locked`;
  await makeTree(dir, { 'only.bin': 64 });
  const item = await makeItem('cache', dir);
  const fd = fs.openSync(`${dir}/only.bin`, fs.constants.O_RDWR | EXLOCK);
  let res;
  try { res = await remove([item], { elevate: false }); } finally { fs.closeSync(fd); }
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'locked', files: 1, partial: false }]);
  assert.equal(res.freed, 0);
});

test('read-only file is removed', async () => {
  const dir = `${W}/read only`;
  await makeTree(dir, { 'ro.bin': 321 });
  fs.chmodSync(`${dir}/ro.bin`, 0o444);
  const item = await makeItem('cache', dir);
  const res = await remove([item], { elevate: false });
  assert.equal(res.freed, 321);
  assert.equal(await exists(dir), false);
});

test('protected place: a real file of the tool as a row is skipped "protected" and stays byte-for-byte', async () => {
  const target = KEPT_FILE;
  // refuse to go on unless the guard really covers this file
  assert.ok(isProtected(target), 'the file must be protected before remove() is ever called on it');
  const beforeStat = fs.statSync(target);
  const beforeText = fs.readFileSync(target);
  const item = await makeItem('cache', target);
  const mixed = await makeItem('log', `${W}/mixed-protect`, { paths: [`${W}/mixed-protect/ok.txt`, target] });
  await makeTree(`${W}/mixed-protect`, { 'ok.txt': 5 });
  const res = await remove([item, mixed], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => s.reason), ['protected', 'protected']);
  assert.equal(res.freed, 0);
  assert.ok(fs.readFileSync(target).equals(beforeText));
  assert.equal(fs.statSync(target).mtimeMs, beforeStat.mtimeMs);
  assert.equal(await exists(`${W}/mixed-protect/ok.txt`), true, 'one protected path stops the whole row');
});

test('drive root, relative and empty paths never reach the delete code', async () => {
  const bad = [];
  for (const p of ['C:/', 'C:', '', 'temp/x', '//server/share']) {
    bad.push({ ...(await makeItem('cache', `${W}/bad`)), id: 'bad-' + bad.length, keyPath: p, paths: [p] });
  }
  const res = await remove(bad, { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => s.reason), bad.map(() => 'protected'));
});

test('running app: row is skipped "running" and preview lists it', async () => {
  const dir = `${W}/running case`;
  await makeTree(dir, { 'cache.bin': 700 });
  const item = await makeItem('cache', dir, { procs: ['NODE.EXE'] });      // this test runs in node.exe
  const idle = await makeItem('cache', `${W}/idle case`, { procs: ['no-such-app-zz.exe'] });
  const pv = await preview([item, idle]);
  assert.deepEqual(pv.running, [item.id]);
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.equal(res.skipped[0].reason, 'running');
  assert.equal(await exists(`${dir}/cache.bin`), true);
});

test('uninstall-only row: nothing is deleted, skipped "uninstall"', async () => {
  const dir = `${W}/installed app`;
  await makeTree(dir, { 'app.exe': 1500 });
  const item = await makeItem('unused', dir, { action: { type: 'uninstall-only' }, verdict: 'check', uninstall: { type: 'steam', appid: '1' } });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'uninstall', files: 0, partial: false }]);
  assert.equal(await exists(`${dir}/app.exe`), true);
  assert.equal((await preview([item])).count, 0);
});

test('admin row with elevate:false: skipped "admin", nothing removed, no prompt', { skip: ELEVATED && 'this run is elevated' }, async () => {
  const dir = `${W}/admin case`;
  await makeTree(dir, { 'sys.tmp': 80 });
  const item = await makeItem('temp', dir, { admin: true });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'admin', files: 0, partial: false }]);
  assert.equal(await exists(`${dir}/sys.tmp`), true);
  assert.equal((await preview([item])).adminCount, 1);
});

test('elevation is refused outright while DRIVE_CLEAN_NO_ELEVATE=1', async () => {
  assert.equal(process.env.DRIVE_CLEAN_NO_ELEVATE, '1');
  await assert.rejects(() => elevate.runElevated(env.home + '/admin/none.json'), /switched off/);
});

test('admin job file → helper → result file (run without rights: same checks, admin rows come back "admin")', { skip: ELEVATED && 'this run is elevated' }, async () => {
  const dir = `${W}/helper case`;
  const bytes = await makeTree(dir, { 'plain/한글.bin': 640, 'needs-admin/x.bin': 10 });
  const plain = await makeItem('cache', `${dir}/plain`);
  const admin = await makeItem('temp', `${dir}/needs-admin`, { admin: true });
  const guarded = await makeItem('cache', KEPT_FILE);
  assert.ok(isProtected(KEPT_FILE));
  const jobFile = await elevate.writeJob([plain, admin, guarded], { recycleCheck: true, overQuota: { [admin.id]: 'skip' } });
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  assert.equal(job.version, elevate.JOB_VERSION);
  assert.equal(job.home, env.home);
  assert.deepEqual(Object.keys(job).sort(), ['createdAt', 'home', 'items', 'opts', 'user', 'version']);
  assert.equal(job.user.USERPROFILE, process.env.USERPROFILE, 'the asking user\'s places travel with the job');
  const hash = elevate.jobHash(jobFile);
  assert.equal(hash, elevate.hashOf(fs.readFileSync(jobFile, 'utf8')));
  assert.deepEqual(job.opts, { recycleCheck: true, overQuota: { [admin.id]: 'skip' }, quotaOverride: null });
  assert.equal(job.items.length, 3);
  assert.ok(jobFile.startsWith(env.home + '/admin/'));

  const logBefore = (await readLog()).length;
  const run = spawnSync(process.execPath, [elevate.helperPath(), jobFile, hash], { windowsHide: true, encoding: 'utf8', env: process.env });
  assert.equal(run.status, 0, run.stderr);
  const back = await elevate.readResult(jobFile);
  assert.equal(back.version, elevate.JOB_VERSION);
  assert.equal(back.ok, true);
  assert.equal(back.elevated, false);
  assert.deepEqual(back.result.done, [plain.id]);
  assert.equal(back.result.freed, 640);
  assert.deepEqual(back.result.skipped.map(s => [s.id, s.reason]), [[admin.id, 'admin'], [guarded.id, 'protected']]);
  assert.equal(await exists(`${dir}/plain`), false);
  assert.equal(await exists(`${dir}/needs-admin/x.bin`), true);
  assert.equal((await readLog()).length, logBefore + 3, 'the helper writes one log line per row into the same log');
  assert.ok(bytes > 0);

  await elevate.cleanupJob(jobFile);
  assert.equal(await exists(jobFile), false);
  assert.equal(await exists(elevate.resultFileOf(jobFile)), false);
});

test('helper refuses a job file outside the state folder', async () => {
  const stray = `${W}/stray-job.json`;
  const text = JSON.stringify({ version: 1, home: env.home, opts: {}, items: [] });
  await fsp.writeFile(stray, text);
  // the hash is right, so it is the place that refuses
  const run = spawnSync(process.execPath, [elevate.helperPath(), stray, elevate.hashOf(text)], { windowsHide: true, encoding: 'utf8', env: process.env });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /not in the tool state folder/);
  assert.equal(await exists(stray.replace(/\.json$/, '.result.json')), false);
});

test('helper refuses a job file that was changed after it was written, and one without a hash', async () => {
  const dir = `${W}/changed job`;
  await makeTree(dir, { 'asked/a.bin': 10, 'slipped in/b.bin': 20 });
  const asked = await makeItem('cache', `${dir}/asked`);
  const extra = await makeItem('cache', `${dir}/slipped in`);
  const jobFile = await elevate.writeJob([asked], {});
  const hash = elevate.jobHash(jobFile);
  // another program adds a row before the permission prompt is answered
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  job.items.push(extra);
  await fsp.writeFile(jobFile, JSON.stringify(job));
  for (const args of [[jobFile, hash], [jobFile]]) {
    const run = spawnSync(process.execPath, [elevate.helperPath(), ...args], { windowsHide: true, encoding: 'utf8', env: process.env });
    assert.equal(run.status, 2, run.stderr);
  }
  assert.equal(await elevate.readResult(jobFile), null);
  assert.equal(await exists(`${dir}/asked/a.bin`), true);
  assert.equal(await exists(`${dir}/slipped in/b.bin`), true);
  await elevate.cleanupJob(jobFile);
  assert.equal(elevate.jobHash(jobFile), null);
});

test('a kept place written another way ("..") is judged by its real name and skipped', async () => {
  const dir = `${W}/real name`;
  await makeTree(dir, { 'x.bin': 5 });
  const spelled = `${dir}/../..`;                 // really the test root itself, which stays protected
  assert.ok(isProtected(BT));
  assert.ok(realProtected(spelled), 'must be caught before remove() is ever called with it');
  assert.equal(realProtected(`${dir}/x.bin`), null);
  assert.equal(realProtected(`${dir}/not there`), null);
  const item = await makeItem('cache', dir, { id: 'spelled', keyPath: spelled, paths: [spelled] });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [['spelled', 'protected']]);
  assert.equal(await exists(`${BT}/.drive-clean-test`), true);
  assert.equal(await exists(`${dir}/x.bin`), true);
});

test('command row: runs the command hidden, freed = size before − size after (exe and .cmd)', async () => {
  const script = `${W}/fake-clean.mjs`;
  await fsp.writeFile(script, [
    "import fs from 'node:fs';",
    'const dir = process.argv[2];',
    "if (!dir.replace(/\\\\/g, '/').includes('/test-run/b-test/')) process.exit(3);",
    'for (const n of await fs.promises.readdir(dir)) {',
    "  if (n.startsWith('keep')) continue;",
    "  await fs.promises.rm(dir + '/' + n, { recursive: true, force: true });",
    '}',
  ].join('\n'));
  const wrapper = `${W}/fake clean.cmd`;
  await fsp.writeFile(wrapper, '@echo off\r\n"%~1" "%~2" "%~3"\r\nexit /b %errorlevel%\r\n');

  for (const [label, cmd, pre] of [['exe', process.execPath, []], ['cmd', wrapper, [process.execPath]]]) {
    const dir = `${W}/command 캐시 ${label}`;
    await makeTree(dir, { 'x/a.bin': 4000, 'b.bin': 1000, 'keep.txt': 9 });
    const item = await makeItem('cache', dir, { action: { type: 'command', cmd, args: [...pre, script, dir] } });
    const res = await remove([item], { elevate: false });
    assert.deepEqual(res.done, [item.id], label);
    assert.equal(res.freed, 5000, label);
    assert.equal(await exists(`${dir}/keep.txt`), true, label);
    assert.equal(await exists(`${dir}/b.bin`), false, label);
  }

  // a command that fails and frees nothing is an error, not a success
  const dir = `${W}/command fail`;
  await makeTree(dir, { 'a.bin': 10 });
  const failing = await makeItem('cache', dir, { action: { type: 'command', cmd: process.execPath, args: [script, 'C:/not-a-test-folder'] } });
  const missing = await makeItem('cache', dir, { id: 'c-missing', action: { type: 'command', cmd: 'no-such-tool-zzz', args: [] } });
  const res = await remove([failing, missing], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => s.reason), ['error', 'error']);
  assert.equal(await exists(`${dir}/a.bin`), true);
  assert.deepEqual(await runCommand('no-such-tool-zzz'), { code: null, error: 'not-found' });
});

test('work folder that appeared after the scan (.git inside, or a kept folder name): left with everything in it, row is partial "protected"', async () => {
  const dir = `${W}/guard case`;
  await makeTree(dir, {
    'plain/x.bin': 100, 'top.bin': 50,
    'sub/repo/.git/config': '[core]', 'sub/repo/src/work.txt': 'my work', 'sub/side.bin': 25,
    'wt/.git': 'gitdir: elsewhere', 'wt/note.txt': 'worktree',
    'deep/CORPDATA/secret.txt': 'company',
  });
  for (const verdict of ['ok', 'check']) {
    const item = await makeItem('cache', dir, { verdict });
    const res = await remove([item], { recycleCheck: false, elevate: false });
    assert.deepEqual(res.skipped, [{ id: item.id, reason: 'protected', files: 3, partial: verdict === 'ok' }], verdict);
    assert.equal(await fsp.readFile(`${dir}/sub/repo/src/work.txt`, 'utf8'), 'my work');
    assert.equal(await exists(`${dir}/sub/repo/.git/config`), true);
    assert.equal(await fsp.readFile(`${dir}/wt/note.txt`, 'utf8'), 'worktree');
    assert.equal(await fsp.readFile(`${dir}/deep/CORPDATA/secret.txt`, 'utf8'), 'company');
    assert.equal(await exists(`${dir}/sub`), true, 'the folder above a kept folder stays too');
    assert.equal(await exists(`${dir}/plain`), false);
    assert.equal(await exists(`${dir}/top.bin`), false);
    assert.equal(await exists(`${dir}/sub/side.bin`), false);
    if (verdict === 'ok') { assert.deepEqual(res.done, [item.id]); assert.equal(res.freed, 175); }
  }
  // the row itself is such a folder: nothing at all is removed
  const repo = await makeItem('cache', `${dir}/sub/repo`);
  const res = await remove([repo], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped, [{ id: repo.id, reason: 'protected', files: 1, partial: false }]);
  assert.equal(await exists(`${dir}/sub/repo/src/work.txt`), true);
});

test('command row with fallback:"delete": tool not installed → the paths are deleted; tool present but failing → still an error', async () => {
  const dir = `${W}/fallback case`;
  const bytes = await makeTree(dir, { 'a/1.bin': 300, 'b.bin': 40 });
  const item = await makeItem('cache', dir, { action: { type: 'command', cmd: 'no-such-tool-zzz', args: ['cache', 'clean'], fallback: 'delete' } });
  const logBefore = (await readLog()).length;
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.freed, bytes);
  assert.equal(await exists(dir), false);
  const rows = (await readLog()).slice(logBefore);
  assert.deepEqual(rows.map(r => [r.method, r.size, r.result]), [['delete', bytes, 'ok command-missing']]);

  const dir2 = `${W}/fallback fail`;
  await makeTree(dir2, { 'keep.bin': 10 });
  const failScript = `${W}/always-fail.mjs`;
  await fsp.writeFile(failScript, 'process.exit(7);\n');
  const failing = await makeItem('cache', dir2, { action: { type: 'command', cmd: process.execPath, args: [failScript], fallback: 'delete' } });
  const res2 = await remove([failing], { elevate: false });
  assert.deepEqual(res2.done, []);
  assert.equal(res2.skipped[0].reason, 'error');
  assert.equal(await exists(`${dir2}/keep.bin`), true);

  // the fallback paths go through the kept-place check like any other path
  const guarded = await makeItem('cache', `${W}/fallback guarded`, {
    paths: [KEPT_FILE], action: { type: 'command', cmd: 'no-such-tool-zzz', args: [], fallback: 'delete' } });
  assert.ok(isProtected(KEPT_FILE));
  const res3 = await remove([guarded], { elevate: false });
  assert.deepEqual(res3.skipped.map(s => s.reason), ['protected']);
  assert.equal(await exists(KEPT_FILE), true);
});

test('vacuum row: a test sqlite file shrinks and still opens; a missing DB is not created', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = `${W}/브라우저 db`;
  await fsp.mkdir(dir, { recursive: true });
  const dbPath = `${dir}/History`;
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT)');
  const ins = db.prepare('INSERT INTO urls (url) VALUES (?)');
  db.exec('BEGIN');
  for (let n = 0; n < 4000; n++) ins.run('https://example.invalid/' + 'x'.repeat(200) + n);
  db.exec('COMMIT');
  db.exec('DELETE FROM urls WHERE id > 10');
  db.close();
  const before = fs.statSync(dbPath).size;
  const ghost = `${dir}/NoSuchDb`;
  const item = await makeItem('cache', dbPath, { action: { type: 'vacuum', dbs: [dbPath, ghost] }, source: 'browserdb', paths: [] });
  const res = await remove([item], { elevate: false });
  const after = fs.statSync(dbPath).size;
  assert.deepEqual(res.done, [item.id]);
  assert.ok(after < before, `db should shrink (${before} → ${after})`);
  assert.equal(res.freed, before - after);
  assert.equal(await exists(ghost), false);
  const again = new DatabaseSync(dbPath);
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM urls').get().n, 10);
  again.close();

  // a file that is not a database is reported, not damaged
  const notDb = `${dir}/plain.txt`;
  await fsp.writeFile(notDb, 'this is not sqlite, '.repeat(100));
  const bad = await makeItem('cache', notDb, { id: 'c-notdb', action: { type: 'vacuum', dbs: [notDb] }, paths: [] });
  const res2 = await remove([bad], { elevate: false });
  assert.deepEqual(res2.done, []);
  assert.equal(res2.skipped[0].reason, 'error');
  assert.equal(fs.readFileSync(notDb, 'utf8').length, 2000);
});

test('recycle-entries row pointing outside a Recycle Bin is refused', async () => {
  const dir = `${W}/not a bin`;
  await makeTree(dir, { '$RABC123.txt': 50, '$IABC123.txt': 20 });
  const item = await makeItem('recycle', dir, {
    paths: [], action: { type: 'recycle-entries', entries: [{ r: `${dir}/$RABC123.txt`, i: `${dir}/$IABC123.txt` }] },
  });
  const mismatch = await makeItem('recycle', 'C:/$RECYCLE.BIN', {
    id: 'r-mismatch', paths: [],
    action: { type: 'recycle-entries', entries: [{ r: 'C:/$RECYCLE.BIN/S-1-5-21-1-2-3-1001/$RAAAAAA.txt', i: 'C:/$RECYCLE.BIN/S-1-5-21-1-2-3-1001/$IBBBBBB.txt' }] },
  });
  const res = await remove([item, mismatch], { elevate: false });
  assert.deepEqual(res.done, []);
  assert.deepEqual(res.skipped.map(s => s.reason), ['error', 'error']);
  assert.equal(await exists(`${dir}/$RABC123.txt`), true);
});

test('log: one line per handled row, skipped rows carry their reason; progress events cover every row', async () => {
  const root = `${W}/log case`;
  await makeTree(root, { 'a/1.bin': 10, 'b/2.bin': 20, 'c/3.bin': 30, 'd/4.bin': 40 });
  const a = await makeItem('cache', `${root}/a`);
  const b = await makeItem('unused', `${root}/b`, { verdict: 'check' });
  await makeTree(`${root}/b`, { 'new.bin': 1 });
  const c = await makeItem('unused', `${root}/c`, { action: { type: 'uninstall-only' } });
  const d = await makeItem('cache', `${root}/d`, { procs: ['node.exe'] });
  const e = await makeItem('cache', KEPT_FILE);
  assert.ok(isProtected(e.keyPath));
  const events = [];
  const before = await readLog();
  const res = await remove([a, b, c, d, e], { elevate: false, onProgress: ev => events.push(ev) });
  const rows = (await readLog()).slice(before.length);
  assert.equal(res.logFile, env.home + '/log.tsv');
  assert.equal(rows.length, 5, 'rows written = rows handled');
  assert.deepEqual(rows.map(r => r.path), [a, b, c, d, e].map(i => i.keyPath));
  assert.deepEqual(rows.map(r => r.result), ['ok', 'skipped:changed', 'skipped:uninstall', 'skipped:running', 'skipped:protected']);
  assert.deepEqual(rows.map(r => r.method), ['delete', 'recycle', 'none', 'delete', 'delete']);
  assert.deepEqual(rows.map(r => r.size), [10, 0, 0, 0, 0]);
  assert.equal(rows.length, res.done.length + res.skipped.length);

  assert.deepEqual(events.filter(ev => ev.state === 'start').map(ev => ev.id), [a, b, c, d, e].map(i => i.id));
  assert.deepEqual(events.filter(ev => ev.state !== 'start').map(ev => [ev.id, ev.state, ev.freed]),
    [[a.id, 'done', 10], [b.id, 'skipped', 0], [c.id, 'skipped', 0], [d.id, 'skipped', 0], [e.id, 'skipped', 0]]);
  assert.ok(events.every(ev => ev.total === 5 && ev.index >= 0 && ev.index < 5));
  // a throwing listener does not stop the run
  const f = await makeItem('cache', `${root}/d`);
  const res2 = await remove([f], { elevate: false, onProgress: () => { throw new Error('ui went away'); } });
  assert.deepEqual(res2.done, [f.id]);
});

test('survey / hasChanged / deleteTree units', async () => {
  const dir = `${W}/units`;
  await makeTree(dir, { 'a.bin': 5, 's/b.bin': 6 });
  const sv = await survey(dir);
  assert.deepEqual([sv.exists, sv.isDir, sv.size, sv.count, sv.links], [true, true, 11, 2, 0]);
  assert.deepEqual(sv.units, [{ path: dir, size: 11, count: 2 }]);
  const none = await survey(`${dir}/nope`);
  assert.deepEqual([none.exists, none.size, none.units.length], [false, 0, 0]);
  const s = { size: 11, count: 2, newestMtimeMs: sv.newestMtimeMs };
  assert.equal(hasChanged(s, sv), false);
  assert.equal(hasChanged(s, { ...sv, count: 3 }), true);
  assert.equal(hasChanged(s, { ...sv, size: 12 }), true);
  assert.equal(hasChanged(s, { ...sv, newestMtimeMs: sv.newestMtimeMs + 1000 }), true);
  assert.equal(hasChanged(s, { ...sv, size: 5, count: 1 }), false, 'files that went away are not "new work"');
  assert.equal(hasChanged(null, sv), true);
  const acc = { freed: 0, files: 0, locked: 0, links: 0, errors: 0 };
  assert.equal(await deleteTree(dir, acc), true);
  assert.deepEqual(acc, { freed: 11, files: 2, locked: 0, links: 0, errors: 0 });
  assert.equal(await deleteTree(dir, acc), true, 'already gone is fine');
});
