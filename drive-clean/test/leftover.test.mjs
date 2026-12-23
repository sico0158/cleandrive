// node --test test/leftover.test.mjs   (works on a made-up tree under temp/test-run/a-test only)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scratch, cleanup, put, ageTree } from './a-helpers.mjs';
import { findLeftovers, matchName, buildIndex } from '../lib/leftover.mjs';

const dir = await scratch('leftover');
after(() => cleanup(dir));

const L = dir + '/Local', PF = dir + '/PF', LIB = dir + '/SteamLib', COMMON = LIB + '/steamapps/common';
const installed = {
  programs: [
    { name: 'Foo Editor', publisher: 'Foo Inc.', installLocation: PF + '/Foo Editor', key: 'HKLM\\Foo' },
    { name: 'Bar Suite 2', publisher: 'BigPub Ltd', installLocation: null, key: 'HKLM\\Bar' },
    { name: 'Stale Steam Entry', publisher: 'X', installLocation: COMMON + '/Dead Game', key: 'HKLM\\Steam App 99' },
  ],
  appx: [{ name: 'Vendor.StoreApp', family: 'Vendor.StoreApp_abc', installLocation: null }],
  steam: { libraries: [LIB], apps: [{ appid: '1', name: 'Live Game', dir: COMMON + '/LiveGame', exists: true }] },
  exeDirs: [dir + '/Elsewhere/Portable Tool', L + '/HasExe/app'],
  exePaths: [dir + '/Elsewhere/Portable Tool/ptool.exe', 'D:/x/Code.exe'],
  shortcutNames: ['Shorty App'],
};

const OLD = ['OldGame', '한글 남은 폴더', 'Foo Editor', 'Code', 'ptool', 'Portable Tool', 'StoreApp', 'Shorty App', 'Microsoft',
  'Packages', 'Temp', 'BigPub/Bar Suite', 'BigPub/Orphan Thing', 'BigPub/Common', 'CorpData', 'NPKI/KICA', 'ProjName',
  'HasExe/app', 'HasExe/Lonely Part', 'Programs/Gone User App', 'Programs/Foo Editor', 'UnknownPub/CorpData'];

test('findLeftovers: only folders with no trace of an installed program', async () => {
  for (const n of OLD) await put(L + '/' + n + '/data.bin');
  await put(dir + '/Outside/secret.txt');
  fs.symlinkSync(dir + '/Outside', L + '/LinkedOut', 'junction');
  await put(PF + '/Foo Editor/foo.exe');
  await put(PF + '/Gone Program/readme.txt');
  await put(COMMON + '/LiveGame/ProjName/x.pak');
  await put(COMMON + '/Dead Game/big.pak');
  await put(COMMON + '/CorpData/company.pak');
  await put(COMMON + '/Steam Controller Configs/a.vdf');
  await ageTree(dir, 400);
  await put(L + '/FreshUnknown/just-written.bin');          // written now: in use
  await put(L + '/BigPub/Busy Orphan/just-written.bin');

  const r = await findLeftovers(installed, { roots: [{ root: 'appdata-local', dir: L }, { root: 'program-files', dir: PF }] });
  const got = r.map(x => x.root + ' ' + x.path.slice(dir.length) + (x.weak ? ' weak' : '')).sort();
  assert.deepEqual(got, [
    'appdata-local /Local/BigPub/Orphan Thing weak',
    'appdata-local /Local/HasExe/Lonely Part weak',
    'appdata-local /Local/OldGame',
    'appdata-local /Local/Programs/Gone User App',
    'appdata-local /Local/한글 남은 폴더',
    'program-files /PF/Gone Program',
    'steam-common /SteamLib/steamapps/common/Dead Game',
  ].sort());
  for (const x of r) {
    assert.ok(x.why && typeof x.why === 'string');
    assert.ok(!/corpdata|npki/i.test(x.path), 'company / certificate folder listed: ' + x.path);
    assert.ok(!x.path.includes('\\'));
  }
  assert.ok(fs.existsSync(dir + '/Outside/secret.txt'));
});

test('matchName: every kind of trace counts, common words do not', () => {
  const idx = buildIndex(installed);
  assert.ok(matchName(idx, 'FooEditor'));
  assert.ok(matchName(idx, 'code'));
  assert.ok(matchName(idx, 'Live Game'));
  assert.ok(matchName(idx, 'bar-suite'));
  assert.equal(matchName(idx, 'Game Launcher Tools'), null);
  assert.equal(matchName(idx, 'Totally Different'), null);
});

test('findLeftovers: an empty install list never throws and still skips system folders', async () => {
  const r = await findLeftovers({ programs: [], appx: [], steam: { libraries: [], apps: [] }, exeDirs: [] },
    { roots: [{ root: 'appdata-local', dir: L }] });
  assert.ok(r.every(x => !/\/(Microsoft|Packages|Temp|CorpData|NPKI)(\/|$)/.test(x.path)));
});
