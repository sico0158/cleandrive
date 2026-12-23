// node --test drive-clean/test/acl.test.mjs
// Rows this account can see but may not delete ("tangled"): how a scan marks them, and how deleting sets the
// owner / permission of the row's own files — one path at a time, never outside the row, never through a link.
// Everything touched here is made by this file below temp/test-run/b-test; the permissions it
// takes away are on those folders only, and they are put back at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { setupEnv, endRun, freshDir, makeTree, makeItem, exists } from './b-helpers.mjs';

const fsp = fs.promises;
const env = setupEnv('delete');
const W = env.work;

const { resetProtect } = await import('../lib/protect.mjs');
resetProtect();
const { remove } = await import('../lib/delete.mjs');
const { setCfaInfo } = await import('../lib/cfa.mjs');
const { cannotDelete, markTangled, systemPlace, deadSids, setDeadJudge, newFix, fixAccess } = await import('../lib/acl.mjs');
const { foreignBins, mySid } = await import('../lib/recyclescan.mjs');
const { sysTool, norm } = await import('../lib/paths.mjs');

const sid = await mySid();
const win = p => p.split('/').join(String.fromCharCode(92));

function icacls(args) {
  return new Promise((resolve, reject) => {
    execFile(sysTool('icacls.exe'), args, { windowsHide: true }, (err, out) => (err ? reject(new Error(String(out || err.message))) : resolve(String(out))));
  });
}
/** Leave this account only "read" on a folder and on everything in it (the account stays the owner). */
async function lock(dir) {
  await icacls([win(dir), '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(RX)`, '/Q']);
}
/** Leave this account not even "list" on a folder: it can be seen from outside but not opened. */
async function lockDark(dir) {
  await icacls([win(dir), '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(RC)`, '/Q']);
}
async function unlockAll() {
  if (await exists(W)) await icacls([win(W), '/reset', '/T', '/C', '/Q']).catch(() => {});
}

before(async () => {
  await freshDir(env.home);
  await unlockAll();
  await freshDir(W);
  setCfaInfo({ on: false, folders: [] });
});
after(async () => {
  setCfaInfo(null);
  setDeadJudge(null);
  await unlockAll();
  await endRun(env);
});

test('cannotDelete: reads permissions only and names the folders this account may not delete from', async () => {
  await makeTree(`${W}/open`, { 'a.bin': 10, 'in/b.bin': 10 });
  await makeTree(`${W}/shut`, { 'a.bin': 10, 'in/b.bin': 10 });
  await makeTree(`${W}/deep`, { 'top.bin': 10, 'in/b.bin': 10 });
  await makeTree(`${W}/dark`, { 'a.bin': 10 });
  await lock(`${W}/shut`);
  await lock(`${W}/deep/in`);
  await lockDark(`${W}/dark`);
  await assert.rejects(fsp.unlink(`${W}/shut/a.bin`), /EPERM|EACCES/, 'the lock really refuses a delete');
  await assert.rejects(fsp.readdir(`${W}/dark`), /EPERM|EACCES/, 'the dark folder really cannot be opened');
  const bad = await cannotDelete([`${W}/open`, `${W}/shut`, `${W}/deep`, `${W}/not there`, `${W}/open/a.bin`, `${W}/shut/a.bin`, `${W}/dark`]);
  assert.deepEqual([...bad].sort(), [`${W}/dark`, `${W}/deep`, `${W}/shut`, `${W}/shut/a.bin`].sort());
  assert.equal(await exists(`${W}/shut/a.bin`), true);
  assert.equal(await exists(`${W}/shut/in/b.bin`), true);
});

test('markTangled: delete and bin rows only; a system place gets "admin" without the mark', async () => {
  const pf = norm(process.env.ProgramFiles || 'C:/Program Files');
  const rows = [
    await makeItem('unused', `${W}/t1`),
    await makeItem('unused', `${W}/t2`),
    await makeItem('cache', `${pf}/Some App/cache`),
    await makeItem('recycle', `${W}/bin`, { paths: [`${W}/bin/$R1`, `${W}/bin/$I1`], action: { type: 'recycle-entries', entries: [{ r: `${W}/bin/$R1`, i: `${W}/bin/$I1` }] } }),
    await makeItem('cache', `${W}/t1`, { action: { type: 'command', cmd: 'x.exe' } }),
    await makeItem('leftover', `${W}/t1`, { action: { type: 'uninstall-only' } }),
  ];
  const asked = [];
  const judge = async paths => { asked.push(...paths); return new Set([`${W}/t1`, `${pf}/Some App/cache`, `${W}/bin/$R1`]); };
  await markTangled(rows, { judge, elevated: false });
  assert.deepEqual(asked, [`${W}/t1`, `${W}/t2`, `${pf}/Some App/cache`, `${W}/bin/$R1`], 'the $I file and non-delete rows are not asked about');
  assert.deepEqual(rows.map(r => [r.tangled, r.admin]), [[true, true], [false, false], [false, true], [true, true], [false, false], [false, false]]);

  const again = [await makeItem('unused', `${W}/t1`)];
  await markTangled(again, { judge, elevated: true });
  assert.deepEqual([again[0].tangled, again[0].admin], [true, false], 'an elevated scan keeps the mark and needs no helper');

  const broken = [await makeItem('unused', `${W}/t1`)];
  await markTangled(broken, { judge: async () => { throw new Error('no powershell'); }, elevated: false });
  assert.deepEqual([broken[0].tangled, broken[0].admin], [false, false], 'no answer: the row stays as it was');

  assert.equal(systemPlace(`${pf}/x`), true);
  assert.equal(systemPlace(norm(process.env.ProgramData || 'C:/ProgramData') + '/x'), true);
  assert.equal(systemPlace('C:/Users/example/Desktop/x'), true);
  assert.equal(systemPlace(`${W}/x`), false);
});

test('a scan of real rows marks the locked folder (PowerShell, read only)', async () => {
  await makeTree(`${W}/real-shut`, { 'a.bin': 10 });
  await makeTree(`${W}/real-open`, { 'a.bin': 10 });
  await lock(`${W}/real-shut`);
  const rows = [await makeItem('unused', `${W}/real-shut`), await makeItem('unused', `${W}/real-open`)];
  await markTangled(rows, { elevated: false });
  assert.deepEqual(rows.map(r => [r.tangled, r.admin]), [[true, true], [false, false]]);
});

test('remove: a tangled row waits for the administrator; with the fix on, only its own files change', async () => {
  const row = `${W}/gundam`;
  const beside = `${W}/beside`;
  const far = `${W}/far`;
  await makeTree(row, { 'a.bin': 100, 'b.bin': 100, 'in/c.bin': 100, 'in/deeper/d.bin': 100, 'in/dark/e.bin': 100 });
  await makeTree(beside, { 'keep.bin': 50 });
  await makeTree(far, { 'keep.bin': 50 });
  await fsp.symlink(far, `${row}/in/link`, 'junction');
  await lock(row);
  await lock(`${row}/in/deeper`);          // a folder inside whose own permission is cut off again
  await lockDark(`${row}/in/dark`);        // and one that cannot even be opened
  await lock(beside);
  await lock(far);

  const item = await makeItem('unused', row);
  item.tangled = true;

  // 1. an ordinary process: the row is sent to the helper (a UAC window never opens in a test, so: "admin")
  const asAdminRow = { ...item, admin: true };
  const r1 = await remove([asAdminRow], { elevate: false });
  assert.deepEqual(r1.skipped.map(s => s.reason), ['admin']);
  assert.equal(await exists(`${row}/a.bin`), true);

  // 2. the mark alone does not switch the fix on outside an elevated process: the files stay, nothing is changed
  const r2 = await remove([item], { elevate: false });
  assert.deepEqual(r2.done, []);
  assert.ok(r2.skipped.some(s => s.reason === 'locked'));
  assert.equal(await exists(`${row}/a.bin`), true);
  assert.ok((await cannotDelete([row])).has(row), 'permissions of the row are as before');

  // 3. a row without the mark is never fixed, also when the fix is on
  const plain = { ...item, tangled: false };
  const r3 = await remove([plain], { elevate: false, fixAccess: true });
  assert.deepEqual(r3.done, []);
  assert.equal(await exists(`${row}/in/deeper/d.bin`), true);

  // 4. the fix: everything of the row goes, the link stays, and what the link points at is untouched
  const r4 = await remove([item], { elevate: false, fixAccess: true });
  assert.deepEqual(r4.done, [item.id]);
  assert.deepEqual(r4.skipped.map(s => [s.reason, s.files, s.partial]), [['link', 1, true]]);
  assert.equal(r4.freed, 500);
  assert.equal(await exists(`${row}/a.bin`), false);
  assert.equal(await exists(`${row}/in/deeper`), false);
  assert.equal(await exists(`${row}/in/dark`), false);
  assert.equal(await exists(`${row}/in/link`), true, 'the link itself is left');
  assert.equal(await exists(`${far}/keep.bin`), true);
  assert.equal(await exists(`${beside}/keep.bin`), true);
  const still = await cannotDelete([far, beside]);
  assert.deepEqual([...still].sort(), [beside, far].sort(), 'folders outside the row keep their permissions');
  await assert.rejects(fsp.unlink(`${far}/keep.bin`), /EPERM|EACCES/);
  await assert.rejects(fsp.unlink(`${beside}/keep.bin`), /EPERM|EACCES/);
});

test('remove: a tangled "check" row is never sent to the Recycle Bin', async () => {
  const { preview } = await import('../lib/delete.mjs');
  const row = `${W}/old-game`;
  await makeTree(row, { 'a.bin': 100, 'in/b.bin': 100 });
  const fine = `${W}/old-plain`;
  await makeTree(fine, { 'a.bin': 100 });
  await lock(row);
  const item = await makeItem('unused', row, { verdict: 'check' });
  item.tangled = true;
  const plain = await makeItem('unused', fine, { verdict: 'check' });

  // the bin is switched off for this test: whatever the code under test decides, nothing can land in the real Recycle Bin
  const quota = { '*': { supported: false } };
  const pre = await preview([item, plain], { quotaOverride: quota });
  assert.deepEqual(pre.noRecycle.map(n => [n.id, n.reason, n.size]), [[item.id, 'tangled', 200], [plain.id, 'not-supported', 100]]);

  // no choice made (or "skip"): the row stays where it is
  const r1 = await remove([item], { elevate: false, fixAccess: true, quotaOverride: quota });
  assert.deepEqual(r1.skipped.map(s => s.reason), ['tangled']);
  assert.equal(r1.recycled, 0);
  assert.equal(await exists(`${row}/a.bin`), true);
  const r2 = await remove([item], { elevate: false, fixAccess: true, quotaOverride: quota, overQuota: { [item.id]: 'skip' } });
  assert.deepEqual(r2.skipped.map(s => s.reason), ['tangled']);

  // "delete now": fixed and deleted for good, nothing lands in the bin
  const r3 = await remove([item], { elevate: false, fixAccess: true, quotaOverride: quota, overQuota: { [item.id]: 'delete' } });
  assert.deepEqual(r3.done, [item.id]);
  assert.deepEqual([r3.freed, r3.recycled], [200, 0]);
  assert.equal(await exists(row), false);

  // a row that changed since the scan is still caught first
  const row2 = `${W}/old-game2`;
  await makeTree(row2, { 'a.bin': 100 });
  const item2 = await makeItem('unused', row2, { verdict: 'check' });
  item2.tangled = true;
  await makeTree(row2, { 'new.bin': 300 });
  await lock(row2);
  const r4 = await remove([item2], { elevate: false, fixAccess: true, quotaOverride: quota, overQuota: { [item2.id]: 'delete' } });
  assert.deepEqual(r4.skipped.map(s => s.reason), ['changed']);
  assert.equal(await exists(`${row2}/new.bin`), true);
});

test('fixAccess: refuses a path outside the row, a link, and a path with ".."', async () => {
  const row = `${W}/fx`;
  const out = `${W}/fx-out`;
  await makeTree(row, { 'a.bin': 10 });
  await makeTree(out, { 'b.bin': 10 });
  await fsp.symlink(out, `${row}/link`, 'junction');
  await lock(out);
  const fix = newFix(row);
  assert.equal(await fixAccess(out, fix), false);
  assert.equal(await fixAccess(`${out}/b.bin`, fix), false);
  assert.equal(await fixAccess(W, fix), false, 'the folder above the row');
  assert.equal(await fixAccess(`${row}/../fx-out`, fix), false);
  assert.equal(await fixAccess(`${row}/link`, fix), false);
  assert.equal(await fixAccess(`${row}/link/b.bin`, fix), false, 'a path that runs through a link');
  assert.equal(await fixAccess(`${row}/not there`, fix), false);
  assert.equal(await fixAccess(row, null), false);
  assert.equal(fix.count, 0);
  await assert.rejects(fsp.unlink(`${out}/b.bin`), /EPERM|EACCES/, 'the folder behind the link is as locked as before');
  // a second name of a file that lives outside the row: its owner and permission are the outside file's too
  await makeTree(`${W}/fx-twin`, { 'real.bin': 10 });
  await fsp.link(`${W}/fx-twin/real.bin`, `${row}/twin.bin`);
  assert.equal(await fixAccess(`${row}/twin.bin`, fix), false);
  assert.equal(fix.count, 0);
  assert.equal(await fixAccess(`${row}/a.bin`, fix), true);
  assert.equal(fix.count, 1);

  // the row's own path is a link: nothing below it is ours
  const viaLink = newFix(`${row}/link`);
  assert.equal(await fixAccess(`${row}/link`, viaLink), false);
  assert.equal(await fixAccess(`${row}/link/b.bin`, viaLink), false);
  await assert.rejects(fsp.unlink(`${out}/b.bin`), /EPERM|EACCES/);
});

test('foreignBins: only the bin of an account that is gone becomes a row, and that row can be removed', async () => {
  const bin = `${W}/$RECYCLE.BIN`;
  const me = 'S-1-5-21-1-2-3-1001';
  const gone = 'S-1-5-21-9-9-9-1005';
  const alive = 'S-1-5-21-8-8-8-1002';
  await makeTree(`${bin}/${me}`, { '$RAAA.bin': 2 * 1024 * 1024 });
  await makeTree(`${bin}/${gone}`, { '$RBBB/old.bin': 2 * 1024 * 1024, 'desktop.ini': 'x' });
  await makeTree(`${bin}/${alive}`, { '$RCCC.bin': 2 * 1024 * 1024 });
  await makeTree(`${bin}/S-1-5-18`, { '$RDDD.bin': 2 * 1024 * 1024 });
  await makeTree(`${bin}/S-1-5-21-7-7-7-1003`, { 'desktop.ini': 'x' });
  const dead = async names => new Set(names.filter(n => n === gone || n === 'S-1-5-21-7-7-7-1003'));
  const rows = await foreignBins(bin, 'X', me, { dead, elevated: false });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.keyPath, `${bin}/${gone}`);
  assert.deepEqual([row.category, row.verdict, row.admin, row.tangled], ['recycle', 'check', true, true]);
  assert.deepEqual(row.action, { type: 'foreign-bin', bin: `${bin}/${gone}` });
  assert.equal((await foreignBins(bin, 'X', me, { dead: async () => new Set(), elevated: false })).length, 0, 'nobody is gone: no row');
  assert.equal((await foreignBins(bin, 'X', null, { dead })).length, 0, 'own account unknown: no row');

  await lockDark(`${bin}/${gone}`);        // as it is for an ordinary account: the bin cannot be opened
  const free = { ...row, admin: false };

  // asked again right before deleting: the account exists after all -> a kept place, nothing is touched
  setDeadJudge(async () => new Set());
  const kept = await remove([free], { elevate: false, fixAccess: true });
  assert.deepEqual(kept.skipped.map(s => s.reason), ['protected']);
  assert.equal(kept.freed, 0);
  assert.equal(await exists(`${bin}/${gone}`), true);      // what is inside cannot be seen from here: the sizes below show it stayed

  setDeadJudge(dead);
  // the same action aimed at something that is not a recycle bin of an account, or at a live account's bin
  const notBin = { ...free, id: 'r-x1', action: { type: 'foreign-bin', bin: `${bin}/${gone}/$RBBB` } };
  const plainDir = { ...free, id: 'r-x2', action: { type: 'foreign-bin', bin: `${W}/open` } };
  const liveBin = { ...free, id: 'r-x3', action: { type: 'foreign-bin', bin: `${bin}/${alive}` } };
  const system = { ...free, id: 'r-x4', action: { type: 'foreign-bin', bin: `${bin}/S-1-5-18` } };
  const refused = await remove([notBin, plainDir, liveBin, system], { elevate: false, fixAccess: true });
  assert.deepEqual(refused.skipped.map(s => [s.id, s.reason]), [['r-x1', 'error'], ['r-x2', 'error'], ['r-x3', 'protected'], ['r-x4', 'error']]);
  assert.equal(await exists(`${bin}/${gone}`), true);      // what is inside cannot be seen from here: the sizes below show it stayed
  assert.equal(await exists(`${bin}/${alive}/$RCCC.bin`), true);

  // not elevated and the fix off: stays (an ordinary process is sent to the helper before it gets here)
  const waits = await remove([row], { elevate: false });
  assert.deepEqual(waits.skipped.map(s => s.reason), ['admin']);

  const res = await remove([free], { elevate: false, fixAccess: true });
  assert.deepEqual(res.done, [row.id]);
  assert.equal(res.freed, 2 * 1024 * 1024 + 1, 'every file of that bin was still there until now');
  assert.equal(await exists(`${bin}/${gone}`), false);
  assert.equal(await exists(`${bin}/${alive}/$RCCC.bin`), true);
  assert.equal(await exists(`${bin}/${me}/$RAAA.bin`), true);
  assert.equal(await exists(`${bin}/S-1-5-18/$RDDD.bin`), true);
});

test('deadSids: this account and SYSTEM are never "gone"; an id nobody has is', async () => {
  const made = 'S-1-5-21-1-2-3-1009';
  setDeadJudge(null);        // ask Windows itself
  const dead = await deadSids([sid, 'S-1-5-18', made, 'not-a-sid']);
  assert.deepEqual([...dead], [made]);
});
