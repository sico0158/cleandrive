// node --test drive-clean/test/pcconf.test.mjs   (made-up folders under temp/test-run/a-test only)
// The hand-set values of a PC: rules/pc.json that ships with the tool, joined with pc.json in the state folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { scratch, cleanup, put } from './a-helpers.mjs';

const dir = await scratch('pcconf');
after(() => cleanup(dir));

const { pcConf } = await import('../lib/pcconf.mjs');
const { resetProtect, isProtected, protectedNames, protectedRoots } = await import('../lib/protect.mjs');
const { norm, key, expandEnv, toolDir } = await import('../lib/paths.mjs');
const { loadKeep } = await import('../lib/keep.mjs');
const { walkDrive } = await import('../lib/walk.mjs');

const HOME_CONF = dir + '/home/pc.json';
const write = obj => { fs.writeFileSync(HOME_CONF, JSON.stringify(obj)); resetProtect(); };

test('shipped defaults: nothing of one PC in them, the list of kept places starts with the Downloads folder', () => {
  const shipped = JSON.parse(fs.readFileSync(toolDir() + '/rules/pc.json', 'utf8'));
  assert.deepEqual(Object.keys(shipped).sort(), ['*', '_about']);
  assert.deepEqual(shipped['*'].protect, []);
  assert.deepEqual(shipped['*'].protectNames, []);
  assert.deepEqual(shipped['*'].keepSeed.map(k => k.key), ['%USERPROFILE%/Downloads']);
});

test('state folder pc.json is joined with the shipped file: "*" and this PC apply, another PC does not', () => {
  write({
    '*': { protect: [dir + '/Always'], protectNames: ['CorpData', 'bad/name', 7], keepSeed: [{ key: dir + '/Seeded', label: '씨앗' }] },
    [os.hostname().toUpperCase()]: { protect: [dir + '/MinePC'], protectNames: ['minename'] },
    'SOME-OTHER-PC': { protect: [dir + '/Other'], protectNames: ['othername'], keepSeed: [{ key: dir + '/OtherSeed' }] },
    _about: 'text entries are skipped',
  });
  const c = pcConf();
  assert.deepEqual(c.protect, [dir + '/Always', dir + '/MinePC']);
  assert.deepEqual(c.protectNames, ['corpdata', 'minename'], 'lower case, one folder name each, this PC only');
  assert.deepEqual(c.keepSeed.map(k => k.key), ['%USERPROFILE%/Downloads', dir + '/Seeded']);
  assert.deepEqual([...protectedNames()].sort(), ['corpdata', 'minename']);
  const roots = protectedRoots().map(r => key(r.path));
  assert.ok(roots.includes(key(dir + '/Always')) && roots.includes(key(dir + '/MinePC')));
  assert.ok(!roots.includes(key(dir + '/Other')));
});

test('kept folder name: protected wherever it is, also inside the test root; a broken pc.json adds nothing', async () => {
  write({ '*': { protectNames: ['corpdata'] } });
  await put(dir + '/w/CorpData/a.bin');
  await put(dir + '/w/plain/b.bin');
  assert.equal(isProtected(dir + '/w/CorpData/a.bin'), '보호 폴더 이름');
  assert.equal(isProtected(dir + '/w/corpdata'), '보호 폴더 이름');
  assert.equal(isProtected(dir + '/w/plain/b.bin'), null);
  fs.writeFileSync(HOME_CONF, '{ not json');
  resetProtect();
  assert.deepEqual(pcConf().protectNames, []);
  assert.equal(isProtected(dir + '/w/CorpData/a.bin'), null);
  assert.deepEqual(pcConf().keepSeed.map(k => k.key), ['%USERPROFILE%/Downloads'], 'the shipped file still counts');
});

test('the tool folder is a kept place of its own', () => {
  assert.equal(isProtected(toolDir() + '/server.mjs'), '이 도구');
  assert.equal(isProtected(toolDir()), '이 도구');
});

test('the drive walk does not enter a folder with a kept name and marks the folder above it', async () => {
  write({ '*': { protectNames: ['corpdata'] } });
  const root = dir + '/walk';
  await put(root + '/top/CorpData/in.bin', 'x'.repeat(300));
  await put(root + '/top/plain/out.bin', 'x'.repeat(200));
  const kept = await walkDrive(root);
  assert.equal(kept.stats.files, 1, 'only the file outside the kept name is read');
  assert.equal(kept.tree.s, 200);
  assert.equal(kept.tree.p, 1, 'the root carries the protected mark');
  write({ '*': { protectNames: [] } });
  const open = await walkDrive(root);
  assert.equal(open.stats.files, 2);
  assert.equal(open.tree.s, 500);
});

test('first start: the list of kept places is made from the seed, paths expanded, no double entries', async () => {
  write({ '*': { keepSeed: [{ key: 'kind:installed-game', label: '게임' }, { key: '%USERPROFILE%/downloads', label: '겹침' }] } });
  await fs.promises.rm(dir + '/home/keep.json', { force: true });   // the walk above already made one
  const items = loadKeep();
  assert.deepEqual(items.map(i => i.key), [norm(expandEnv('%USERPROFILE%/Downloads')), 'kind:installed-game']);
  assert.equal(items[0].label, '다운로드 폴더');
  assert.equal(fs.existsSync(dir + '/home/keep.json'), true);
});
