// node --test drive-clean/test/guard.test.mjs
// Checks made again right before deleting: the keep list, the twin of a duplicate, folders Windows Security guards.
// Everything touched here is made by this file below temp/test-run/b-test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupEnv, endRun, freshDir, makeTree, makeItem, exists } from './b-helpers.mjs';

const env = setupEnv('delete');
const W = env.work;

const { resetProtect } = await import('../lib/protect.mjs');
resetProtect();
const { remove } = await import('../lib/delete.mjs');
const { addKeep, removeKeep, loadKeep, isKept, keptInside, keepPaths } = await import('../lib/keep.mjs');
const { setCfaInfo } = await import('../lib/cfa.mjs');

before(async () => {
  await freshDir(env.home);
  await freshDir(W);
  setCfaInfo({ on: false, folders: [] });
});
after(async () => {
  setCfaInfo(null);
  await endRun(env);
});

test('keep list: a row that holds a kept place is hidden, and skipped if it still reaches remove()', async () => {
  const top = `${W}/adobe`;
  await makeTree(top, { 'source/raw/a.mp4': 900, 'other/b.bin': 100 });
  const parent = await makeItem('unused', top);
  const sibling = await makeItem('unused', `${top}/other`);
  assert.equal(isKept(parent, loadKeep()), false);

  addKeep({ key: `${top}/source`, label: 'source' });
  const keeps = loadKeep();
  assert.ok(keepPaths(keeps).includes(`${top}/source`));
  assert.equal(keptInside(parent, keeps), `${top}/source`);
  assert.equal(isKept(parent, keeps), true, 'the folder above a kept place');
  assert.equal(isKept(await makeItem('unused', `${top}/source/raw`), keeps), true, 'a folder below a kept place');
  assert.equal(isKept(sibling, keeps), false, 'a folder beside it stays in the list');

  const res = await remove([parent, sibling], { elevate: false, recycleCheck: false });
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [[parent.id, 'kept']]);
  assert.deepEqual(res.done, [sibling.id]);
  assert.equal(await exists(`${top}/source/raw/a.mp4`), true);
  assert.equal(await exists(`${top}/other`), false);
  removeKeep(`${top}/source`);
});

test('duplicate row: goes only while the file it copies is still there with the same size', async () => {
  const dir = `${W}/dup`;
  await makeTree(dir, { 'orig.bin': 500, 'copy1.bin': 500, 'copy2.bin': 500, 'copy3.bin': 500, 'short.bin': 20 });
  const gone = await makeItem('duplicate', `${dir}/copy1.bin`, { verdict: 'check', original: `${dir}/not there.bin` });
  const shrunk = await makeItem('duplicate', `${dir}/copy2.bin`, { verdict: 'check', original: `${dir}/short.bin` });
  const fine = await makeItem('duplicate', `${dir}/copy3.bin`, { verdict: 'check', original: `${dir}/orig.bin` });
  const res = await remove([gone, shrunk, fine], { elevate: false, recycleCheck: false });
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [[gone.id, 'changed'], [shrunk.id, 'changed']]);
  assert.deepEqual(res.done, [fine.id]);
  assert.equal(await exists(`${dir}/copy1.bin`), true);
  assert.equal(await exists(`${dir}/copy2.bin`), true);
  assert.equal(await exists(`${dir}/copy3.bin`), false);
  assert.equal(await exists(`${dir}/orig.bin`), true);
});

test('a folder Windows Security guards: the row is skipped before anything is opened', async () => {
  const docs = `${W}/Documents`;
  await makeTree(docs, { 'Game/Logs/a.log': 300 });
  await makeTree(`${W}/cache`, { 'b.bin': 40 });
  setCfaInfo({ on: true, folders: [docs] });
  const inDocs = await makeItem('log', `${docs}/Game/Logs`);
  const mixed = await makeItem('cache', `${W}/cache`, { paths: [`${W}/cache`, `${docs}/Game`] });
  const res = await remove([inDocs, mixed], { elevate: false });
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [[inDocs.id, 'guard'], [mixed.id, 'guard']]);
  assert.deepEqual(res.done, []);
  assert.equal(await exists(`${docs}/Game/Logs/a.log`), true);
  assert.equal(await exists(`${W}/cache/b.bin`), true);

  setCfaInfo({ on: false, folders: [docs] });
  const res2 = await remove([inDocs], { elevate: false });
  assert.deepEqual(res2.done, [inDocs.id]);
  assert.equal(await exists(`${docs}/Game/Logs/a.log`), false);
});
