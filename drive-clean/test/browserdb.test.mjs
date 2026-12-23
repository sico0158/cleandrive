// node --test test/browserdb.test.mjs   (made-up browser profiles under temp/test-run/a-test only)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { scratch, cleanup, put } from './a-helpers.mjs';
import { findBrowserDbs, readSqliteHeader } from '../lib/browserdb.mjs';

const dir = await scratch('browserdb');
after(() => cleanup(dir));
const L = dir + '/Local', R = dir + '/Roaming';

/** A database with `rows` rows of 1 KB, then most of them deleted so free pages appear. Returns PRAGMA numbers. */
function makeDb(file, rows, del = true) {
  fs.mkdirSync(file.replace(/\/[^/]+$/, ''), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE urls(id INTEGER PRIMARY KEY, body TEXT)');
  const ins = db.prepare('INSERT INTO urls(body) VALUES (?)');
  db.exec('BEGIN');
  for (let i = 0; i < rows; i++) ins.run('x'.repeat(1024));
  db.exec('COMMIT');
  if (del) db.exec('DELETE FROM urls WHERE id % 10 <> 0');
  const free = db.prepare('PRAGMA freelist_count').get().freelist_count;
  const page = db.prepare('PRAGMA page_size').get().page_size;
  db.close();
  return { free, page };
}

test('findBrowserDbs: sizes and free part match what SQLite itself reports', async () => {
  const hist = L + '/Google/Chrome/User Data/Default/History';
  const a = makeDb(hist, 3000);
  const kor = L + '/Microsoft/Edge/User Data/프로필 1/Favicons';
  const b = makeDb(kor, 2500);
  const full = L + '/Google/Chrome/User Data/Profile 1/Web Data';
  const c = makeDb(full, 2000, false);
  makeDb(L + '/Google/Chrome/User Data/Default/Top Sites', 50);                 // under 1 MB: dropped
  await put(L + '/Google/Chrome/User Data/Default/Shortcuts', Buffer.alloc(2 * 1024 * 1024, 7));   // big but not SQLite: dropped
  makeDb(L + '/Google/Chrome/User Data/Default/Cookies', 3000);                 // not a history database: never listed
  const ff = R + '/Mozilla/Firefox/Profiles/abc.default/places.sqlite';
  makeDb(ff, 2000);
  assert.ok(a.free > 0 && b.free > 0 && c.free === 0, 'fixture should have free pages');

  const before = fs.statSync(hist);
  const r = await findBrowserDbs({ localAppData: L, appData: R });
  const after = fs.statSync(hist);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.deepEqual(fs.readdirSync(L + '/Google/Chrome/User Data/Default').sort(), ['Cookies', 'History', 'Shortcuts', 'Top Sites']);

  assert.deepEqual(r.map(x => x.browser + '|' + x.profile + '|' + x.db.split('/').pop()).sort(),
    ['Chrome|Default|History', 'Chrome|Profile 1|Web Data', 'Edge|프로필 1|Favicons', 'Firefox|abc.default|places.sqlite']);
  const h = r.find(x => x.db === hist);
  assert.equal(h.size, before.size);
  assert.equal(h.freeBytes, a.free * a.page);
  assert.deepEqual(h.procs, ['chrome.exe']);
  const k = r.find(x => x.db === kor);
  assert.equal(k.freeBytes, b.free * b.page);
  assert.deepEqual(k.procs, ['msedge.exe']);
  assert.equal(r.find(x => x.db === full).freeBytes, 0);
  assert.deepEqual(r.find(x => x.db === ff).procs, ['firefox.exe']);
});

test('readSqliteHeader: null for other files and missing files', async () => {
  await put(dir + '/plain.txt', 'hello');
  assert.equal(await readSqliteHeader(dir + '/plain.txt'), null);
  assert.equal(await readSqliteHeader(dir + '/nope'), null);
});

test('findBrowserDbs: no browser folders at all gives an empty list', async () => {
  assert.deepEqual(await findBrowserDbs({ localAppData: dir + '/none', appData: dir + '/none2' }), []);
});
