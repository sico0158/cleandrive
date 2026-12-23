// node --test drive-clean/test/recycle.test.mjs
// These tests really send files to the user's Recycle Bin — only files this test made below
// temp/test-run/b-test/recycle-run — and at the end remove exactly those $R/$I pairs again.
// Nothing else in the bin is read for anything but its record header, and nothing else is removed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BT, setupEnv, endRun, freshDir, makeTree, makeItem, exists, cleanupBin } from './b-helpers.mjs';

const env = setupEnv('recycle');
const W = env.work;
const fsp = fs.promises;
const L = BT[0].toUpperCase();

const { resetProtect, isProtected } = await import('../lib/protect.mjs');
resetProtect();
const recycle = await import('../lib/recycle.mjs');
const { recycleInfo, remainingOf, sendToRecycle, listBin, parseIFile, defaultMaxBytes, driveState, MAX_SHELL_PATH } = recycle;
const { preview, remove } = await import('../lib/delete.mjs');
const { readLog } = await import('../lib/log.mjs');

const MB = 1024 * 1024;
const lower = s => s.toLowerCase();

/** Bin records whose original path is below a folder. */
async function recordsBelow(dir) {
  const info = await recycleInfo([L]);
  return (await listBin(info.drives[L].binDir)).filter(r => lower(r.original).startsWith(lower(dir) + '/') || lower(r.original) === lower(dir));
}
/** Names of every $R / $I in the bin that do not belong to this test (to prove they are left alone). */
async function foreignNames() {
  const info = await recycleInfo([L]);
  const dir = info.drives[L].binDir;
  const mine = new Set();
  for (const r of await listBin(dir)) {
    if (lower(r.original).startsWith(lower(BT) + '/')) { mine.add(lower(r.i)); mine.add(lower(r.r)); }
  }
  let names = [];
  try { names = await fsp.readdir(dir); } catch { names = []; }
  return names.map(n => `${dir}/${n}`).filter(p => !mine.has(lower(p))).sort();
}

let foreignBefore = null;

before(async () => {
  await freshDir(env.home);
  await freshDir(W);
  await cleanupBin(recycle, W);                   // leftovers of earlier runs whose process is gone
  foreignBefore = await foreignNames();
});
after(async () => {
  const removed = await cleanupBin(recycle, W);
  const left = await recordsBelow(W);
  const foreignAfter = new Set(await foreignNames());
  const lost = foreignBefore.filter(p => !foreignAfter.has(p));
  console.log(`# bin cleanup: removed ${removed} test pair(s), ${left.length} left, other bin entries before/after: ${foreignBefore.length}/${foreignAfter.size}`);
  await endRun(env);
  assert.equal(left.length, 0);
  assert.deepEqual(lost, [], 'entries that are not ours must still be there');
});

test('$I record parser (version 2 and version 1)', () => {
  const name = 'C:\\Users\\user\\한글 폴더\\a.txt';
  const v2 = Buffer.alloc(28 + (name.length + 1) * 2);
  v2.writeBigInt64LE(2n, 0); v2.writeBigInt64LE(12345n, 8);
  v2.writeBigInt64LE(BigInt(Date.UTC(2026, 11, 7) + 11644473600000) * 10000n, 16);
  v2.writeInt32LE(name.length + 1, 24); v2.write(name, 28, 'utf16le');
  assert.deepEqual(parseIFile(v2), { version: 2, size: 12345, deletedMs: Date.UTC(2026, 11, 7), original: 'C:/Users/user/한글 폴더/a.txt' });
  const v1 = Buffer.alloc(24 + 520);
  v1.writeBigInt64LE(1n, 0); v1.writeBigInt64LE(7n, 8); v1.writeBigInt64LE(116444736000000000n, 16);
  v1.write('D:\\old\\b.bin', 24, 'utf16le');
  assert.deepEqual(parseIFile(v1), { version: 1, size: 7, deletedMs: 0, original: 'D:/old/b.bin' });
  assert.equal(parseIFile(Buffer.alloc(10)), null);
  assert.equal(parseIFile(Buffer.alloc(40)), null);          // version 0
});

test('default limit when the registry has none: 10% of the first 40GB + 5% of the rest', () => {
  const GB = 1024 * MB;
  assert.equal(defaultMaxBytes(20 * GB), 2 * GB);
  assert.equal(defaultMaxBytes(100 * GB), 4 * GB + 3 * GB);
  assert.equal(defaultMaxBytes(0), 0);
});

test('limits of this PC are read (registry MaxCapacity, SHQueryRecycleBin) and quotaOverride replaces them', async () => {
  const info = await recycleInfo([L, '1', '']);
  assert.match(info.sid, /^S-1-5-21-/);
  assert.deepEqual(Object.keys(info.drives), [L]);
  const d = info.drives[L];
  assert.equal(d.supported, true);
  assert.ok(d.maxBytes > 100 * MB, 'limit should be a real number of bytes: ' + d.maxBytes);
  assert.ok(Number.isFinite(d.usedBytes) && d.usedBytes >= 0);
  assert.match(d.binDir, new RegExp('^' + L + ':/\\$RECYCLE\\.BIN/S-1-5-21-'));
  assert.equal(remainingOf(info, L), Math.max(0, d.maxBytes - d.usedBytes));

  const o = await recycleInfo([L], { quotaOverride: { [L]: { maxBytes: 5000, usedBytes: 4000 } } });
  assert.equal(remainingOf(o, L), 1000);
  const off = await recycleInfo([L], { quotaOverride: { '*': { supported: false } } });
  assert.equal(off.drives[L].supported, false);
  assert.equal(remainingOf(off, L), 0);
  const none = await recycleInfo(['Q']);            // no such drive here
  if (none.drives.Q.type === -1) assert.equal(none.drives.Q.supported, false);
});

test('check row goes to the Recycle Bin: original gone, new $I points at it, $R holds the data, used bytes grow', async () => {
  const dir = `${W}/휴지통 갈 폴더 (check)`;
  const bytes = await makeTree(dir, { 'big.bin': 300 * 1024, '하위/작은 파일.txt': 'recycled text' });
  const item = await makeItem('unused', dir, { verdict: 'check' });
  const usedBefore = (await recycleInfo([L])).drives[L].usedBytes;
  const pv = await preview([item]);
  assert.deepEqual(pv.noRecycle, []);
  assert.deepEqual([pv.count, pv.checkCount, pv.size], [1, 1, bytes]);

  const logBefore = (await readLog()).length;
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, []);
  assert.deepEqual(res.unverified, []);
  assert.equal(res.recycled, bytes);
  assert.equal(res.freed, 0, 'recycled bytes are not freed bytes');
  assert.equal(await exists(dir), false);

  const recs = await recordsBelow(dir);
  assert.equal(recs.length, 1);
  assert.equal(lower(recs[0].original), lower(dir));
  assert.equal(recs[0].size, bytes);
  assert.equal(recs[0].rExists, true);
  assert.equal(await fsp.readFile(`${recs[0].r}/하위/작은 파일.txt`, 'utf8'), 'recycled text');
  assert.equal((await fsp.stat(`${recs[0].r}/big.bin`)).size, 300 * 1024);
  console.log(`# recycled "${dir.slice(BT.length)}" → ${recs[0].i.split('/').pop()} / ${recs[0].r.split('/').pop()} (record size ${recs[0].size})`);

  const usedAfter = (await recycleInfo([L])).drives[L].usedBytes;
  assert.ok(usedAfter >= usedBefore + bytes, `SHQueryRecycleBin should grow by the bytes sent (${usedBefore} → ${usedAfter})`);

  const rows = (await readLog()).slice(logBefore);
  assert.deepEqual(rows.map(r => [r.method, r.size, r.path, r.result]), [['recycle', bytes, dir, 'ok']]);
});

test('single file check row (duplicate shape) goes to the bin too', async () => {
  const file = `${W}/사본 파일 copy.bin`;
  await makeTree(W, { '사본 파일 copy.bin': 2048 });
  const item = await makeItem('duplicate', file, { verdict: 'check' });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.recycled, 2048);
  const recs = await recordsBelow(file);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].rExists, true);
});

test('row bigger than the bin limit: preview asks, "skip" and no answer keep it, "delete" removes it without the bin', async () => {
  const mk = async name => {
    const dir = `${W}/${name}`;
    await makeTree(dir, { 'a.bin': 3000, 's/b.bin': 2000 });
    return makeItem('leftover', dir, { verdict: 'check' });
  };
  const quotaOverride = { [L]: { maxBytes: 1000, usedBytes: 0 } };
  const a = await mk('over quota skip'), b = await mk('over quota none'), c = await mk('over quota delete');
  const pv = await preview([a, b, c], { quotaOverride });
  assert.deepEqual(pv.noRecycle, [a, b, c].map(i => ({ id: i.id, size: 5000, reason: 'over-quota' })));
  assert.deepEqual((await preview([a, b, c], { quotaOverride, recycleCheck: false })).noRecycle, [], 'no bin, no question');

  const binBefore = (await recordsBelow(W)).length;
  const logBefore = (await readLog()).length;
  const res = await remove([a, b, c], { quotaOverride, overQuota: { [a.id]: 'skip', [c.id]: 'delete' }, elevate: false });
  assert.deepEqual(res.done, [c.id]);
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [[a.id, 'over-quota'], [b.id, 'over-quota']]);
  assert.equal(res.freed, 5000);
  assert.equal(res.recycled, 0);
  assert.equal(await exists(a.keyPath + '/a.bin'), true);
  assert.equal(await exists(b.keyPath + '/s/b.bin'), true);
  assert.equal(await exists(c.keyPath), false);
  assert.equal((await recordsBelow(W)).length, binBefore, 'nothing new in the bin');
  const rows = (await readLog()).slice(logBefore);
  assert.deepEqual(rows.map(r => [r.method, r.result]), [['recycle', 'skipped:over-quota'], ['recycle', 'skipped:over-quota'], ['delete', 'ok']]);
});

test('rows share the room that is left: the first fits, the second is over', async () => {
  const mk = async name => {
    const dir = `${W}/${name}`;
    await makeTree(dir, { 'a.bin': 600 });
    return makeItem('unused', dir, { verdict: 'check' });
  };
  const a = await mk('room first'), b = await mk('room second');
  const quotaOverride = { [L]: { maxBytes: MB + 1000, usedBytes: 0 } };      // 1MB is kept clear
  const pv = await preview([a, b], { quotaOverride });
  assert.deepEqual(pv.noRecycle, [{ id: b.id, size: 600, reason: 'over-quota' }]);
  const res = await remove([a, b], { quotaOverride, overQuota: { [b.id]: 'skip' }, elevate: false });
  assert.deepEqual(res.done, [a.id]);
  assert.deepEqual(res.skipped.map(s => [s.id, s.reason]), [[b.id, 'over-quota']]);
  assert.equal(res.recycled, 600);
  assert.equal(await exists(b.keyPath + '/a.bin'), true);
  assert.equal((await recordsBelow(a.keyPath)).length, 1);
});

test('drive without a usable bin, or a path the shell cannot take: "not-supported"', async () => {
  const dir = `${W}/no bin here`;
  await makeTree(dir, { 'a.bin': 100 });
  const item = await makeItem('unused', dir, { verdict: 'check' });
  const quotaOverride = { [L]: { supported: false } };
  assert.deepEqual((await preview([item], { quotaOverride })).noRecycle, [{ id: item.id, size: 100, reason: 'not-supported' }]);
  const res = await remove([item], { quotaOverride, elevate: false });
  assert.deepEqual(res.skipped.map(s => s.reason), ['not-supported']);
  assert.equal(await exists(`${dir}/a.bin`), true);

  const deep = `${W}/long`;
  let p = deep;
  while (p.length <= MAX_SHELL_PATH + 10) p += '/' + 'd'.repeat(40);
  await makeTree(p, { 'f.bin': 10 });
  const longItem = await makeItem('unused', deep, { verdict: 'check' });
  assert.deepEqual((await preview([longItem])).noRecycle, [{ id: longItem.id, size: 10, reason: 'not-supported' }]);
  const res2 = await remove([longItem], { elevate: false });
  assert.deepEqual(res2.skipped.map(s => s.reason), ['not-supported']);
  assert.equal(await exists(`${p}/f.bin`), true);
  const res3 = await remove([longItem], { overQuota: { [longItem.id]: 'delete' }, elevate: false });
  assert.deepEqual(res3.done, [longItem.id]);
  assert.equal(await exists(deep), false);
});

test('junction inside a check row: everything else goes to the bin, the link and its original stay', async () => {
  const original = `${W}/정션 원본 (bin)`;
  await makeTree(original, { 'precious.txt': 'keep me' });
  const dir = `${W}/check with junction`;
  await makeTree(dir, { 'a.bin': 700, 'sub/b.bin': 300, 'sub/inner/c.bin': 50, 'clean/d.bin': 20 });
  fs.symlinkSync(original, `${dir}/sub/link`, 'junction');
  const item = await makeItem('unused', dir, { verdict: 'check' });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.recycled, 1070);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'link', files: 1, partial: true }]);
  assert.equal(await fsp.readFile(`${original}/precious.txt`, 'utf8'), 'keep me');
  assert.ok(fs.lstatSync(`${dir}/sub/link`).isSymbolicLink());
  assert.equal(await exists(`${dir}/a.bin`), false);
  assert.equal(await exists(`${dir}/sub/b.bin`), false);
  assert.equal(await exists(`${dir}/sub/inner`), false);
  assert.equal(await exists(`${dir}/clean`), false);
  const recs = await recordsBelow(dir);
  assert.deepEqual(recs.map(r => lower(r.original)).sort(), ['a.bin', 'clean', 'sub/b.bin', 'sub/inner'].map(x => lower(`${dir}/${x}`)).sort());
  for (const r of recs) assert.equal(fs.lstatSync(r.r).isSymbolicLink(), false);
});

test('bin row holding a recycled junction: that entry is left, the other entry goes, the original is intact', async () => {
  const original = `${W}/정션 원본 (bin row)`;
  await makeTree(original, { 'precious.txt': 'still mine' });
  const link = `${W}/버린 정션`;
  fs.symlinkSync(original, link, 'junction');
  await makeTree(W, { '버린 파일.bin': 777 });
  const info = await recycleInfo([L]);
  const [j, f] = await sendToRecycle([link, `${W}/버린 파일.bin`], { info });
  assert.equal(j.verified, true, JSON.stringify(j));
  assert.equal(f.verified, true, JSON.stringify(f));
  assert.equal(await fsp.readFile(`${original}/precious.txt`, 'utf8'), 'still mine', 'recycling a junction moves the link, not the data');
  assert.ok(fs.lstatSync(j.r).isSymbolicLink(), 'the bin entry is the junction itself');
  const item = await makeItem('recycle', `${L}:/$RECYCLE.BIN`, {
    paths: [], action: { type: 'recycle-entries', entries: [{ r: j.r, i: j.i }, { r: f.r, i: f.i }] },
  });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'link', files: 1, partial: true }]);
  assert.ok(res.freed >= 777);
  assert.equal(await exists(f.r), false);
  assert.equal(await exists(f.i), false);
  assert.ok(fs.lstatSync(j.r).isSymbolicLink(), 'the junction entry is still in the bin');
  assert.equal(await exists(j.i), true);
  assert.equal(await fsp.readFile(`${original}/precious.txt`, 'utf8'), 'still mine');
});

test('bin row holding a recycled work folder (.git): that entry stays, the other entries still go (one used to stop the row)', async () => {
  await makeTree(W, { '버린 저장소/.git/config': '[core]', '버린 저장소/work.txt': 'old work', '버린 것 둘.bin': 555 });
  const info = await recycleInfo([L]);
  const [repo, f] = await sendToRecycle([`${W}/버린 저장소`, `${W}/버린 것 둘.bin`], { info });
  assert.equal(repo.verified, true, JSON.stringify(repo));
  assert.equal(f.verified, true, JSON.stringify(f));
  assert.ok(isProtected(repo.r), 'a recycled folder holding .git is a kept place');
  const item = await makeItem('recycle', `${L}:/$RECYCLE.BIN`, {
    paths: [], action: { type: 'recycle-entries', entries: [{ r: repo.r, i: repo.i }, { r: f.r, i: f.i }] },
  });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'protected', files: 1, partial: true }]);
  assert.ok(res.freed >= 555);
  assert.equal(await exists(f.r), false);
  assert.equal(await exists(f.i), false);
  assert.equal(await fsp.readFile(`${repo.r}/work.txt`, 'utf8'), 'old work', 'the work folder entry is still in the bin');
  assert.equal(await exists(repo.i), true);
  // a row with nothing but that entry: skipped as a whole, nothing touched
  const only = await makeItem('recycle', `${L}:/$RECYCLE.BIN`, { id: 'r-only-repo', paths: [], action: { type: 'recycle-entries', entries: [{ r: repo.r, i: repo.i }] } });
  const res2 = await remove([only], { elevate: false });
  assert.deepEqual(res2.done, []);
  assert.deepEqual(res2.skipped, [{ id: only.id, reason: 'protected', files: 1, partial: false }]);
  assert.equal(await exists(repo.i), true);
});

test('work folder (.git) inside a check row: it stays where it is, the rest goes to the bin', async () => {
  const dir = `${W}/check with repo`;
  await makeTree(dir, { 'a.bin': 400, 'sub/b.bin': 60, 'sub/repo/.git/config': '[core]', 'sub/repo/work.txt': 'my work' });
  const item = await makeItem('unused', dir, { verdict: 'check' });
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.recycled, 460);
  assert.deepEqual(res.skipped, [{ id: item.id, reason: 'protected', files: 1, partial: true }]);
  assert.equal(await fsp.readFile(`${dir}/sub/repo/work.txt`, 'utf8'), 'my work');
  assert.equal(await exists(`${dir}/sub/repo/.git/config`), true);
  assert.equal(await exists(`${dir}/a.bin`), false);
  assert.deepEqual((await recordsBelow(dir)).map(r => lower(r.original)).sort(), [lower(`${dir}/a.bin`), lower(`${dir}/sub/b.bin`)]);
});

test('check row with 3000 file paths (winapp2 shape): all of them reach the bin in one send', async () => {
  const dir = `${W}/many files`;
  const files = {};
  for (let n = 0; n < 3000; n++) files[`d${n % 30}/로그 file ${n}.log`] = 64;
  await makeTree(dir, files);
  const paths = Object.keys(files).map(rel => `${dir}/${rel}`);
  const item = await makeItem('log', dir, { verdict: 'check', paths, source: 'winapp2' });
  const t0 = Date.now();
  const pv = await preview([item]);
  const t1 = Date.now();
  const res = await remove([item], { elevate: false });
  const t2 = Date.now();
  console.log(`# 3000 paths: preview ${t1 - t0}ms, remove (send + confirm) ${t2 - t1}ms`);
  assert.deepEqual(pv.noRecycle, []);
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, []);
  assert.deepEqual(res.unverified, []);
  assert.equal(res.recycled, 3000 * 64);
  assert.equal((await recordsBelow(dir)).length, 3000);
  for (const p of [paths[0], paths[1499], paths[2999]]) assert.equal(await exists(p), false);
});

test('policy keys: "do not use the Recycle Bin" switches the drive off, the size policy lowers the limit', () => {
  const GBs = 1024 * MB;
  const d = { type: 3, capacity: 500 * GBs, maxMB: 20000, nuke: 0, used: 1000, hr: 0 };
  assert.deepEqual([driveState(d, null).supported, driveState(d, { off: false, pct: null }).maxBytes], [true, 20000 * MB]);
  const off = driveState(d, { off: true, pct: null });
  assert.deepEqual([off.supported, off.why], [false, 'policy-off']);
  assert.equal(remainingOf({ drives: { C: off } }, 'C'), 0);
  assert.equal(driveState(d, { off: false, pct: 1 }).maxBytes, 5 * GBs, '1% of 500GB is under the 20000MB of the registry');
  assert.equal(driveState(d, { off: false, pct: 50 }).maxBytes, 20000 * MB, 'the smaller limit wins');
  assert.deepEqual([driveState({ ...d, nuke: 1 }, null).why, driveState({ ...d, type: 4 }, null).why], ['bin-off', 'network']);
});

test('this PC: the policy keys are read without error', async () => {
  const info = await recycleInfo([L]);
  assert.equal(typeof info.drives[L].supported, 'boolean');
  console.log(`# ${L}: supported=${info.drives[L].supported} why=${info.drives[L].why} max=${info.drives[L].maxBytes}`);
});

test('a file that left the disk without a bin record stops the send: the rest stays, nothing is called recycled', async () => {
  const dir = `${W}/lost on the way`;
  await makeTree(dir, { 'a.bin': 300, 'b.bin': 200, 'c.bin': 100, 'd.bin': 50 });
  const paths = ['a.bin', 'b.bin', 'c.bin', 'd.bin'].map(n => `${dir}/${n}`);
  const item = await makeItem('log', dir, { verdict: 'check', paths });
  // the check looks into another user's (empty) bin folder: to this run the first file is gone with no record,
  // exactly what a policy-forced permanent delete looks like. (The file is in the real bin; cleanup removes it.)
  const logBefore = (await readLog()).length;
  const res = await remove([item], { elevate: false, quotaOverride: { sid: 'S-1-5-21-0-0-0-99999' } });
  assert.equal(res.recycled, 0, 'nothing may be reported as recycled');
  assert.equal(res.freed, 300, 'the lost bytes are counted as deleted');
  assert.deepEqual(res.unverified, [{ id: item.id, files: 1, size: 300 }]);
  assert.deepEqual(res.skipped.map(s => [s.reason, s.files, s.partial]), [['unverified', 1, true], ['error', 3, true]]);
  assert.deepEqual(await Promise.all(paths.map(exists)), [false, true, true, true], 'only the first path was risked');
  const line = (await readLog()).slice(logBefore).at(-1);
  assert.match(line.result, /^partial unverified=1 error=3 lost-bytes=300 recycle-stopped=3$/);
  assert.equal((await recordsBelow(dir)).length, 1);
});

test('a locked file in the middle of a group: it stays and is counted, the files around it still reach the bin', async () => {
  const dir = `${W}/locked in group`;
  const files = {};
  for (let n = 0; n < 7; n++) files[`f${n}.bin`] = 100;
  await makeTree(dir, files);
  const paths = Object.keys(files).map(rel => `${dir}/${rel}`);
  const item = await makeItem('log', dir, { verdict: 'check', paths });
  const fd = fs.openSync(paths[3], fs.constants.O_RDWR | 0x10000000);      // no sharing: cannot be moved
  let res;
  try { res = await remove([item], { elevate: false }); } finally { fs.closeSync(fd); }
  assert.deepEqual(res.done, [item.id]);
  assert.equal(res.recycled, 600);
  assert.equal(res.skipped.length, 1);
  assert.ok(['locked', 'error'].includes(res.skipped[0].reason), res.skipped[0].reason);
  assert.deepEqual([res.skipped[0].files, res.skipped[0].partial], [1, true]);
  console.log(`# locked file in a group came back as "${res.skipped[0].reason}"`);
  assert.equal(await exists(paths[3]), true);
  assert.equal((await recordsBelow(dir)).length, 6);
  for (const n of [0, 2, 4, 6]) assert.equal(await exists(paths[n]), false);
});

test('same run: a check row is sent AND a bin row is removed — the old entry goes, the one just sent stays', async () => {
  // an "old" bin entry, as a scan would have found it
  const oldFile = `${W}/예전에 버린 파일.bin`;
  await makeTree(W, { '예전에 버린 파일.bin': 4096 });
  const info = await recycleInfo([L]);
  const [sent] = await sendToRecycle([oldFile], { info });
  assert.equal(sent.verified, true, JSON.stringify(sent));
  assert.equal(isProtected(sent.r), null);
  const binItem = await makeItem('recycle', `${L}:/$RECYCLE.BIN`, {
    paths: [], size: 4096, count: 1, action: { type: 'recycle-entries', entries: [{ r: sent.r, i: sent.i }] },
  });
  // a fresh check row to send in the same run
  const dir = `${W}/방금 보낼 폴더`;
  await makeTree(dir, { 'now.bin': 1234 });
  const checkItem = await makeItem('unused', dir, { verdict: 'check' });

  for (const order of [[binItem, checkItem]]) {
    const res = await remove(order, { elevate: false });
    assert.deepEqual(res.done.sort(), [binItem.id, checkItem.id].sort());
    assert.deepEqual(res.skipped, []);
    assert.equal(res.recycled, 1234);
    assert.ok(res.freed >= 4096, 'the old entry\'s bytes are freed: ' + res.freed);
  }
  assert.equal(await exists(sent.r), false);
  assert.equal(await exists(sent.i), false);
  const fresh = await recordsBelow(dir);
  assert.equal(fresh.length, 1, 'what this run sent is still in the bin');
  assert.equal(fresh[0].rExists, true);
  assert.equal((await fsp.stat(`${fresh[0].r}/now.bin`)).size, 1234);

  // a bin row naming an entry that is not a pair, or that is already gone, does no harm
  const gone = await makeItem('recycle', `${L}:/$RECYCLE.BIN`, { id: 'r-gone', paths: [], action: { type: 'recycle-entries', entries: [{ r: sent.r, i: sent.i }] } });
  const res2 = await remove([gone], { elevate: false });
  assert.deepEqual(res2.done, ['r-gone']);
  assert.equal(res2.freed, 0);
  assert.equal((await recordsBelow(dir)).length, 1);
});

test('sendToRecycle: a missing path is reported, and a record that cannot be found is "unverified", never "ok"', async () => {
  const info = await recycleInfo([L]);
  const [miss] = await sendToRecycle([`${W}/never existed.bin`], { info });
  assert.deepEqual([miss.verified, miss.gone, miss.error], [false, true, 'missing']);

  // look in the wrong user's bin folder on purpose: the file does go to the (real) bin, but the check cannot see it
  const file = `${W}/확인 안 되는 파일.bin`;
  await makeTree(W, { '확인 안 되는 파일.bin': 512 });
  const blind = { ...info, sid: 'S-1-5-21-0-0-0-99999' };
  const [r] = await sendToRecycle([file], { info: blind });
  assert.deepEqual([r.verified, r.gone, r.error], [false, true, 'unverified']);
  assert.equal((await recordsBelow(file)).length, 1, 'it is in the real bin (cleanup removes it)');
});

test('ownBin: index files with nothing behind them go with a big bin, get a row of their own in a small one; fresh, big or odd ones are not taken for one', async () => {
  const { ownBin, STRAY_MAX } = await import('../lib/recyclescan.mjs');
  const THROWN = Date.parse('2026-10-20T00:00:00Z');
  const index = (size, original, thrown = THROWN) => {
    const name = Buffer.from(original + '\0', 'utf16le');
    const b = Buffer.alloc(28 + name.length);
    b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(size), 8);
    b.writeBigInt64LE(BigInt(thrown + 11644473600000) * 10000n, 16);
    b.writeInt32LE(original.length + 1, 24); name.copy(b, 28);
    return b;
  };
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  const age = (p) => fs.utimesSync(p, old, old);
  const bytes = (...files) => files.reduce((a, p) => a + fs.statSync(p).size, 0);

  // a bin worth a row: its stray index files ride on that row
  const dir = `${W}/own bin`;
  await makeTree(dir, { '$RPAIR1.bin': 300, '$ROTHER.txt': 10, 'desktop.ini': 20, '$IDIR99/x.txt': 5, '$IBIG77.bin': STRAY_MAX + 1 });
  fs.writeFileSync(`${dir}/$IPAIR1.bin`, index(3 * MB, 'D:/games/old.bin'));
  fs.writeFileSync(`${dir}/$ILONE1.txt`, index(5000, 'D:/games/a.txt'));
  fs.writeFileSync(`${dir}/$ILONE2`, index(7000, 'D:/games/b'));
  fs.writeFileSync(`${dir}/$IFRESH.txt`, index(100, 'D:/games/now.txt'));
  for (const n of ['$IPAIR1.bin', '$ILONE1.txt', '$ILONE2', '$IBIG77.bin', '$IDIR99']) age(`${dir}/${n}`);

  const rows = await ownBin(dir, 'D', { elevated: true });
  assert.deepEqual(rows.map(r => r.name), ['D 드라이브 휴지통'], 'one row: the pair and the strays together');
  const row = rows[0];
  assert.deepEqual(row.action.strays.map(p => p.slice(dir.length + 1)).sort(), ['$ILONE1.txt', '$ILONE2']);
  assert.deepEqual(row.action.entries, [{ r: `${dir}/$RPAIR1.bin`, i: `${dir}/$IPAIR1.bin` }]);
  assert.equal(row.count, 3);
  assert.equal(row.size, 3 * MB + bytes(`${dir}/$ILONE1.txt`, `${dir}/$ILONE2`));
  assert.equal(row.note, '1개 · 기록만 남은 항목 2개');
  for (const p of row.action.strays) assert.ok(row.paths.includes(p));

  // the same bin seen by a scan that began before the pair was thrown away: the pair is not "in the bin" for that scan,
  // so there is no bin row, and the strays get a row of their own
  const later = await ownBin(dir, 'D', { elevated: true, since: THROWN - 1000 });
  assert.deepEqual(later.map(r => [r.name, r.action.entries.length, r.action.strays.length]), [['D 드라이브 휴지통 잔여 기록', 0, 2]]);
  const sooner = await ownBin(dir, 'D', { elevated: true, since: THROWN + 1000 });
  assert.deepEqual(sooner.map(r => [r.name, r.action.entries.length]), [['D 드라이브 휴지통', 1]], 'thrown away before the scan began: listed');

  // a bin under 1 MB with strays: the row is the strays alone, the small real entry is not on it
  const small = `${W}/own bin small`;
  await makeTree(small, { '$RSMALL.txt': 10, 'desktop.ini': 20 });
  fs.writeFileSync(`${small}/$ISMALL.txt`, index(300 * 1024, 'E:/x/s.txt')); age(`${small}/$ISMALL.txt`);
  fs.writeFileSync(`${small}/$ILONE9.txt`, index(5000, 'E:/x/a.txt')); age(`${small}/$ILONE9.txt`);
  const [only, ...more] = await ownBin(small, 'E', { elevated: true });
  assert.equal(more.length, 0);
  assert.deepEqual([only.name, only.note, only.count, only.admin, only.verdict], ['E 드라이브 휴지통 잔여 기록', '기록만 남은 항목 1개', 1, false, 'ok']);
  assert.deepEqual(only.action, { type: 'recycle-entries', entries: [], strays: [`${small}/$ILONE9.txt`] });
  assert.deepEqual(only.paths, [`${small}/$ILONE9.txt`]);
  assert.equal(only.size, bytes(`${small}/$ILONE9.txt`));

  // nothing but index files left (what an emptied bin can look like): the same kind of row
  const bare = `${W}/own bin bare`;
  await makeTree(bare, { 'desktop.ini': 20 });
  fs.writeFileSync(`${bare}/$ILONE9.txt`, index(5000, 'E:/x/a.txt')); age(`${bare}/$ILONE9.txt`);
  assert.deepEqual((await ownBin(bare, 'E', { elevated: true })).map(r => [r.name, r.action.entries.length, r.action.strays.length]), [['E 드라이브 휴지통 잔여 기록', 0, 1]]);

  // a bin with nothing stray and under 1 MB shows no row, as before; a big one without strays reads as before
  const quiet = `${W}/own bin quiet`;
  await makeTree(quiet, { '$RSMALL.txt': 10 });
  fs.writeFileSync(`${quiet}/$ISMALL.txt`, index(10, 'E:/x/s.txt')); age(`${quiet}/$ISMALL.txt`);
  assert.deepEqual(await ownBin(quiet, 'E', { elevated: true }), []);
  fs.writeFileSync(`${quiet}/$ISMALL.txt`, index(2 * MB, 'E:/x/s.txt'));
  const [plain] = await ownBin(quiet, 'E', { elevated: true });
  assert.deepEqual([plain.name, plain.note, plain.size, plain.action.strays], ['E 드라이브 휴지통', '1개', 2 * MB, []]);
});

test('bin row with stray index files: the one with nothing behind it goes, a whole entry named as stray stays', async () => {
  const dir = `${W}/stray case`;
  await makeTree(dir, { 'gone.bin': 2048, 'whole.bin': 1024 });
  const info = await recycleInfo([L]);
  const [a, b] = await sendToRecycle([`${dir}/gone.bin`, `${dir}/whole.bin`], { info });
  assert.equal(a.verified && b.verified, true, JSON.stringify([a, b]));
  await fsp.rm(a.r);                                   // our own test file: now a.i is an index with nothing behind it

  const item = await makeItem('recycle', info.drives[L].binDir, {
    paths: [], size: 0, count: 2, action: { type: 'recycle-entries', entries: [], strays: [a.i, b.i] },
  });
  const pv = await preview([item]);
  assert.ok(pv, 'preview takes the row');
  const res = await remove([item], { elevate: false });
  assert.deepEqual(res.done, [item.id]);
  assert.deepEqual(res.skipped, []);
  assert.equal(await exists(a.i), false, 'the stray index is gone');
  assert.equal(await exists(b.i), true, 'an index whose $R is there is not a stray');
  assert.equal(await exists(b.r), true);
  const lines = (await readLog()).filter(l => l.method === 'recycle-entries');
  assert.equal(lines.at(-1).result, 'ok');

  // names that are not index files of a bin folder: the whole row is refused
  const bad = [`${dir}/$IABC.txt`, b.r, `${L}:/$RECYCLE.BIN/$IABC.txt`, `${info.drives[L].binDir}/sub/$IABC.txt`, 42];
  for (const [n, s] of bad.entries()) {
    const it = await makeItem('recycle', info.drives[L].binDir, { id: 'r-bad' + n, paths: [], action: { type: 'recycle-entries', entries: [], strays: [s] } });
    const r = await remove([it], { elevate: false });
    assert.deepEqual([r.done, r.skipped.map(x => x.reason)], [[], ['error']], String(s));
  }
  assert.equal(await exists(b.r), true);
  assert.equal(await exists(b.i), true);
});
