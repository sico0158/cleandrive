// keepmenu.test.mjs — node --test test/keepmenu.test.mjs
// "항상 두기" by folder (lib/keep.mjs folderKey / addKeepFolder, keep-cli.mjs) and the Explorer menu (lib/shellmenu.mjs).
// State goes to a test home under temp/test-run; the menu is written to a test key HKCU:\Software\DriveCleanTest\<pid>
// that is removed at the end. Directory\shell itself is never touched here.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.resolve(HERE, '../../temp/test-run/keepmenu-' + process.pid);
const HOME = path.join(TMP, 'home');
const TEST_KEY_ROOT = `HKCU:\\Software\\DriveCleanTest\\${process.pid}`;
const CLI = path.join(HERE, '..', 'keep-cli.mjs');
fs.mkdirSync(HOME, { recursive: true });
process.env.DRIVE_CLEAN_HOME = HOME;
process.env.DRIVE_CLEAN_MENU_KEY = TEST_KEY_ROOT + '\\DriveCleanKeep';

const { folderKey, addKeepFolder, loadKeep } = await import('../lib/keep.mjs');
const { menuKey, menuTarget, menuStatus, menuOn, menuOff, MENU_LABEL } = await import('../lib/shellmenu.mjs');
const { runPowerShell } = await import('../lib/recycle.mjs');

const keepFile = path.join(HOME, 'keep.json');
const fwd = (p) => p.replace(/\\/g, '/');
const regDefault = (k) => runPowerShell(`[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
if (Test-Path -LiteralPath $env:K) { [Console]::Out.Write((Get-Item -LiteralPath $env:K).GetValue('')) }`, { env: { K: k } });

after(async () => {
  await runPowerShell(`if (Test-Path -LiteralPath $env:K) { Remove-Item -LiteralPath $env:K -Recurse -Force }
$p = Split-Path $env:K; if ((Test-Path -LiteralPath $p) -and -not (Get-ChildItem -LiteralPath $p)) { Remove-Item -LiteralPath $p -Force }`, { env: { K: TEST_KEY_ROOT } });
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('keep by folder', () => {
  const dir = path.join(TMP, '게임 폴더');
  const file = path.join(TMP, 'a.txt');
  before(() => { fs.mkdirSync(path.join(dir, 'sub'), { recursive: true }); fs.writeFileSync(file, 'x'); });

  test('folderKey: a real folder gives its normalised path and name; anything else says why', () => {
    assert.deepEqual(folderKey(dir + '\\'), { key: fwd(dir), label: '게임 폴더' });
    assert.equal(folderKey(fwd(dir).toLowerCase().replace(/^[a-z]/, c => c)).key[0], fwd(dir)[0], 'drive letter upper-cased');
    assert.equal(folderKey(dir + '\\sub\\..\\.\\sub').key, fwd(dir) + '/sub', '. and .. are resolved the way scan paths are written');
    assert.equal(folderKey(`"${dir}"`).key, fwd(dir), 'quotes around a pasted path');
    for (const [p, code] of [[file, 'not-folder'], [path.join(TMP, 'nope'), 'missing'], ['rel/dir', 'not-local'], ['\\\\server\\share', 'not-local'], ['', 'not-local']]) {
      assert.throws(() => folderKey(p), (e) => e.code === code, `${p} → ${code}`);
    }
  });

  test('addKeepFolder keeps every entry already there and adds the folder once', async () => {
    const before = [{ key: 'D:/Games', label: '게임' }, { key: 'rule:thumbcache', label: '미리 보기' }];
    fs.writeFileSync(keepFile, JSON.stringify({ version: 1, items: before }, null, 2));
    const r = await addKeepFolder(dir);
    assert.deepEqual(r, { added: true, key: fwd(dir), label: '게임 폴더' });
    const items = loadKeep();
    assert.deepEqual(items.slice(0, 2), before, 'earlier entries unchanged and in order');
    assert.equal(items.length, 3);
    assert.equal((await addKeepFolder(dir.toUpperCase())).added, false, 'same folder in other letters: already there');
    assert.equal(loadKeep().length, 3);
  });

  test('a keep.json that cannot be read is left alone, not started again from the seed', async () => {
    fs.writeFileSync(keepFile, '{"version":1,"items":[{"key":"D:/Ga');
    await assert.rejects(addKeepFolder(dir), (e) => e.code === 'unreadable');
    assert.equal(fs.readFileSync(keepFile, 'utf8'), '{"version":1,"items":[{"key":"D:/Ga');
    // a plain read (scan, delete) gets the seed for that call but does not write it over the file
    assert.ok(Array.isArray(loadKeep()));
    assert.equal(fs.readFileSync(keepFile, 'utf8'), '{"version":1,"items":[{"key":"D:/Ga');
  });

  test('several keep-cli at once (Explorer with many folders picked) while the list is read: every folder goes in, nothing is lost', async () => {
    const before = [{ key: 'D:/Games', label: '게임' }, { key: 'rule:thumbcache', label: '미리 보기' }];
    fs.writeFileSync(keepFile, JSON.stringify({ version: 1, items: before }, null, 2));
    const dirs = Array.from({ length: 8 }, (_, i) => path.join(TMP, `many ${i}`));
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    const runs = dirs.map(d => new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, 'add', d], { env: { ...process.env }, windowsHide: true, stdio: 'ignore' });
      c.on('exit', resolve);
    }));
    let reads = 0, bad = 0, done = false;
    const all = Promise.all(runs).then(codes => { done = true; return codes; });
    while (!done) {                                            // a reader in the middle of it all, like the scan
      const k = loadKeep();
      reads++;
      if (!k.some(i => i.key === 'D:/Games')) bad++;
      await new Promise(r => setTimeout(r, 5));
    }
    assert.deepEqual(await all, dirs.map(() => 0));
    assert.equal(bad, 0, `a read saw the list without its first entry (${bad} of ${reads})`);
    const items = loadKeep();
    assert.deepEqual(items.slice(0, 2), before);
    assert.deepEqual(items.slice(2).map(i => i.key).sort(), dirs.map(fwd).sort());
    assert.ok(!fs.existsSync(path.join(HOME, 'keep.lock')), 'lock gone');
    assert.deepEqual(fs.readdirSync(HOME).filter(n => n.endsWith('.tmp')), [], 'no side files left');
  });

  test('a lock left by a dead process is taken over after 10 s, a fresh one waits', async () => {
    const lock = path.join(HOME, 'keep.lock');
    fs.writeFileSync(lock, '');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const d = path.join(TMP, 'after stale lock');
    fs.mkdirSync(d, { recursive: true });
    assert.equal((await addKeepFolder(d)).added, true);
    assert.ok(!fs.existsSync(lock));
  });

  test('keep-cli add: works with no screen running; prints the line the launcher shows', () => {
    fs.writeFileSync(keepFile, JSON.stringify({ version: 1, items: [{ key: 'D:/Games', label: '게임' }] }));
    const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { env: { ...process.env }, encoding: 'utf8', windowsHide: true });
    const ok = run('add', path.join(dir, 'sub'));
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout.trim(), `제외 목록에 추가됨\n${fwd(path.join(dir, 'sub'))}`);
    assert.equal(run('add', path.join(dir, 'sub')).stdout.split('\n')[0], '이미 제외 목록에 있음');
    const bad = run('add', file);
    assert.equal(bad.status, 7);
    assert.equal(run('add', path.join(TMP, 'nope')).status, 6);
    assert.equal(run('add', 'rel/dir').status, 2);
    assert.match(bad.stdout, /^제외 목록 추가 실패: 폴더 아님/);
    assert.equal(run('nothing').status, 64);
    assert.deepEqual(loadKeep().map(k => k.key), ['D:/Games', fwd(path.join(dir, 'sub'))]);
  });
});

describe('Explorer menu (test key)', () => {
  const root = path.join(TMP, 'tool');
  const wsf = path.join(root, '드라이브 정리.wsf');
  before(() => { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(wsf, '<package/>'); });

  test('only keys below HKCU:\\Software\\ are accepted', () => {
    const was = process.env.DRIVE_CLEAN_MENU_KEY;
    try {
      for (const k of ['HKLM:\\Software\\Classes\\Directory\\shell\\X', 'HKCU:\\Environment', 'HKCU:\\Software\\a"b']) {
        process.env.DRIVE_CLEAN_MENU_KEY = k;
        assert.throws(() => menuKey(), undefined, k);
      }
    } finally { process.env.DRIVE_CLEAN_MENU_KEY = was; }
    assert.equal(menuKey(), TEST_KEY_ROOT + '\\DriveCleanKeep');
  });

  test('what the menu runs: the exe that started the server, else the .wsf through wscript, else nothing', () => {
    const exe = path.join(root, '다른 이름.exe');
    fs.writeFileSync(exe, '');
    assert.deepEqual(menuTarget({ root, launcher: exe }), { kind: 'exe', file: exe, command: `"${exe}" --keep "%1"`, icon: `"${exe}",0` });
    fs.rmSync(exe);
    const w = menuTarget({ root, launcher: exe });          // the exe is gone: the spare launcher
    assert.equal(w.kind, 'wsf');
    assert.match(w.command, /^"[^"]+\\System32\\wscript\.exe" "[^"]+드라이브 정리\.wsf" \/\/job:Keep "%1"$/);
    assert.equal(menuTarget({ root: path.join(TMP, 'empty'), launcher: '' }), null);
  });

  test('on → off: label and command are written under the key, then the key is gone', async () => {
    assert.equal((await menuStatus({ root, launcher: '' })).state, 'off');
    const on = await menuOn({ root, launcher: '' });
    assert.equal(on.state, 'on');
    assert.equal(await regDefault(menuKey()), MENU_LABEL);
    assert.equal(await regDefault(menuKey() + '\\command'), menuTarget({ root, launcher: '' }).command);
    // another copy of the tool sees the menu as pointing elsewhere
    const other = path.join(TMP, 'tool2');
    fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, '드라이브 정리.wsf'), '');
    assert.equal((await menuStatus({ root: other, launcher: '' })).state, 'other');
    // the target file removed: no longer "on" here either
    fs.renameSync(wsf, wsf + '.x');
    assert.equal((await menuStatus({ root, launcher: '' })).state, 'other');
    fs.renameSync(wsf + '.x', wsf);
    // on again from the other copy points the menu there
    assert.equal((await menuOn({ root: other, launcher: '' })).state, 'on');
    assert.equal((await menuOff({ root, launcher: '' })).state, 'off');
    assert.equal(await regDefault(menuKey()), '');
    assert.equal((await menuOff({ root, launcher: '' })).state, 'off', 'off twice is fine');
  });

  test('menuOn without anything to run fails and writes nothing', async () => {
    await assert.rejects(menuOn({ root: path.join(TMP, 'empty'), launcher: '' }), /no launcher/);
    assert.equal((await menuStatus({ root, launcher: '' })).state, 'off');
  });
});
