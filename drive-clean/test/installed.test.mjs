// node --test test/installed.test.mjs   (reads this PC's registry / Steam files, changes nothing, opens no window)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scratch, cleanup, put } from './a-helpers.mjs';
import { exeFromCommand, parseVdf, loadSteam, loadInstalled, runPs } from '../lib/installed.mjs';

const dir = await scratch('installed');
after(() => cleanup(dir));

test('exeFromCommand: quoted, arguments, service prefixes, non-paths', () => {
  assert.equal(exeFromCommand('"C:\\Program Files\\Foo Bar\\foo.exe" --flag "x y"'), 'C:/Program Files/Foo Bar/foo.exe');
  assert.equal(exeFromCommand('C:\\Program Files\\Foo Bar\\foo.exe -k netsvcs'), 'C:/Program Files/Foo Bar/foo.exe');
  assert.equal(exeFromCommand('\\??\\D:\\Drv\\thing.sys'), 'D:/Drv/thing.sys');
  assert.equal(exeFromCommand('d:\\한글 폴더\\앱.exe'), 'D:/한글 폴더/앱.exe');
  assert.equal(exeFromCommand('C:\\Tools\\a.exe,0'), 'C:/Tools/a.exe');
  assert.equal(exeFromCommand('rundll32.exe shell32.dll,Control_RunDLL'), null);
  assert.equal(exeFromCommand(''), null);
});

test('parseVdf: nesting and escaped backslashes', () => {
  const o = parseVdf('"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"D:\\\\Steam Lib"\n\t\t"apps"\n\t\t{\n\t\t\t"10"\t"123"\n\t\t}\n\t}\n}\n');
  assert.equal(o.libraryfolders['0'].path, 'D:\\Steam Lib');
  assert.equal(o.libraryfolders['0'].apps['10'], '123');
});

test('loadSteam: libraries from the vdf, games from manifests, Hangul name, missing folder, never played', async () => {
  const steam = dir + '/Steam', lib2 = dir + '/둘째 라이브러리';
  const esc = p => p.replace(/\//g, '\\\\');
  await put(steam + '/steamapps/libraryfolders.vdf',
    `"libraryfolders"\n{\n "0"\n {\n  "path"  "${esc(steam)}"\n }\n "1"\n {\n  "path"  "${esc(lib2)}"\n }\n "2"\n {\n  "path"  "${esc(dir + '/gone')}"\n }\n}\n`);
  await put(steam + '/steamapps/appmanifest_11.acf', '"AppState"\n{\n "appid" "11"\n "name" "First Game"\n "installdir" "FirstGame"\n "LastPlayed" "1700000000"\n "SizeOnDisk" "2048"\n}\n');
  await put(steam + '/steamapps/common/FirstGame/game.exe');
  await put(lib2 + '/steamapps/appmanifest_22.acf', '"AppState"\n{\n "appid" "22"\n "name" "한글 게임"\n "installdir" "Hangul Game"\n "LastPlayed" "0"\n "SizeOnDisk" "5"\n}\n');
  const r = await loadSteam(steam, [dir + '/not-a-library']);
  assert.deepEqual(r.libraries.sort(), [steam, lib2].sort());
  const a = r.apps.find(x => x.appid === '11'), b = r.apps.find(x => x.appid === '22');
  assert.deepEqual({ name: a.name, dir: a.dir, lastPlayedMs: a.lastPlayedMs, sizeOnDisk: a.sizeOnDisk, exists: a.exists },
    { name: 'First Game', dir: steam + '/steamapps/common/FirstGame', lastPlayedMs: 1700000000000, sizeOnDisk: 2048, exists: true });
  assert.equal(b.name, '한글 게임');
  assert.equal(b.lastPlayedMs, null);
  assert.equal(b.exists, false);
});

test('runPs: Hangul comes back intact from Windows PowerShell 5.1', async () => {
  const out = await runPs("[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n([string][char]0xD504)+([string][char]0xB85C)+([string][char]0xADF8)+([string][char]0xB7A8)");
  assert.equal(out.trim(), '프로그램');
});

test('loadInstalled on this PC: shape, under 15 s, clean text, normalised paths', async () => {
  const r = await loadInstalled();
  assert.ok(r.tookMs < 15000, 'took ' + r.tookMs + ' ms');
  assert.ok(r.programs.length > 10, 'programs ' + r.programs.length);
  assert.ok(r.appx.length > 10, 'appx ' + r.appx.length);
  assert.ok(r.exeDirs.length > 10, 'exeDirs ' + r.exeDirs.length);
  for (const p of r.programs) {
    assert.equal(typeof p.name, 'string');
    assert.ok(!/\uFFFD/.test(p.name + p.publisher), 'broken text: ' + p.name);
    assert.ok(p.installLocation === null || /^[A-Z]:\/[^\\]*$/.test(p.installLocation) || /^[A-Z]:\/$/.test(p.installLocation), 'not normalised: ' + p.installLocation);
    for (const k of ['publisher', 'uninstallString', 'quietUninstallString', 'key']) assert.equal(typeof p[k], 'string');
    assert.equal(typeof p.sizeKB, 'number');
  }
  for (const d of r.exeDirs) {
    assert.ok(!d.includes('\\') && !/^c:\/windows(\/|$)/i.test(d), 'bad exeDir ' + d);
    assert.ok(fs.existsSync(d), 'exeDir missing ' + d);
  }
  assert.ok(Array.isArray(r.steam.libraries) && Array.isArray(r.steam.apps));
  for (const g of r.steam.apps) assert.ok(typeof g.appid === 'string' && typeof g.exists === 'boolean' && !g.dir.includes('\\'));
});
