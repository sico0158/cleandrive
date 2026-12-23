// node --test test/winapp2.test.mjs
// The rule text below is made up in the same syntax as Winapp2.ini (the real file is CC-BY-SA and is not copied here).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { scratch, cleanup, put, touchOld } from './a-helpers.mjs';

const dir = await scratch('winapp2');
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };
process.env.LOCALAPPDATA = dir + '/Local';
process.env.APPDATA = dir + '/Roaming';
const { parseWinapp2, classify, safeTarget, matchWinapp2, expandTargets, loadWinapp2, defaultRegExists, expandVars,
  holdsDb, inDbFolder, namesShowDb } = await import('../lib/winapp2.mjs');
after(async () => { Object.assign(process.env, saved); await cleanup(dir); });

const INI = `; made-up rules for the test
[Zap Cache *]
LangSecRef=3021
Detect=HKCU\\Software\\Zap
Warning=Zap must be closed first.
FileKey1=%LocalAppData%\\Zap\\Cache|*.*|RECURSE
FileKey2=%LocalAppData%\\Zap\\Profiles\\*\\Code Cache|*|REMOVESELF
FileKey3=%LocalAppData%\\Zap\\Data|*.db
FileKey4=%LocalAppData%\\Zap\\Settings|*.*|RECURSE
ExcludeKey1=PATH|%LocalAppData%\\Zap\\Cache\\keep\\
ExcludeKey2=FILE|%LocalAppData%\\Zap\\Cache\\|index.dat
RegKey1=HKCU\\Software\\Zap\\Junk

[Zap History *]
Detect=HKCU\\Software\\Zap
FileKey1=%LocalAppData%\\Zap\\Cache|*.*

[Quux Logs *]
Section=Quux
DetectFile=%AppData%\\Quux\\quux.exe
FileKey1=%AppData%\\Quux\\logs|*.log

[Absent Cache *]
Detect=HKCU\\Software\\Absent
FileKey1=%LocalAppData%\\Zap\\Cache|*.*

[NoDetect Temp *]
FileKey1=%LocalAppData%\\NoDetect\\tmp|*.tmp

[Windows Thing Logs *]
LangSecRef=3025
FileKey1=%LocalAppData%\\Zap\\Cache|*.log

[Fake Chrome Cache *]
DetectFile=%LocalAppData%\\Google\\Chrome*
FileKey1=%LocalAppData%\\Google\\Chrome\\User Data\\*\\Cache|*|RECURSE
`;
const L = dir + '/Local', R = dir + '/Roaming';

test('parseWinapp2: sections, keys, flags; RegKey is dropped', () => {
  const es = parseWinapp2(INI);
  assert.equal(es.length, 7);
  const z = es[0];
  assert.equal(z.name, 'Zap Cache');
  assert.deepEqual(z.detects, ['HKCU\\Software\\Zap']);
  assert.equal(z.fileKeys.length, 4);
  assert.deepEqual(z.fileKeys[1], { path: '%LocalAppData%\\Zap\\Profiles\\*\\Code Cache', patterns: ['*'], recurse: true, removeSelf: true });
  assert.deepEqual(z.fileKeys[2].patterns, ['*.db']);
  assert.equal(z.excludeKeys.length, 2);
  assert.ok(!JSON.stringify(z).includes('Junk'));
});

test('classify: cache / log / temp kinds only, private data never', () => {
  for (const [n, want] of [['Zap Cache', 'cache'], ['Shader Caches', 'cache'], ['GPUCache', 'cache'], ['Quux Logs', 'log'], ['Crash Dumps', 'log'],
    ['Memory Dump', 'log'], ['Temporary Files', 'temp'], ['Zap Temp', 'temp'],
    ['Zap', null], ['Zap History', null], ['Cookies', null], ['Session Cache', null], ['Saved Passwords', null], ['Recent MRU', null],
    ['Login Cache', null], ['Logitech', null], ['Catalog', null], ['Chat Logs', null], ['Download Cache', null]]) {
    assert.equal(classify(n), want, n);
  }
});

test('safeTarget: database / certificate lines inside a "cache" rule are refused', () => {
  assert.equal(safeTarget('C:/a/App/Cache', ['*.*']), true);
  assert.equal(safeTarget('C:/a/App/CRLogs', ['*']), true);
  assert.equal(safeTarget('C:/a/App/logs', ['*.log']), true);
  assert.equal(safeTarget('C:/a/App/User Data', ['*-journal']), false);
  assert.equal(safeTarget('C:/a/App/Profile', ['cert9.db', '*.log']), false);
  assert.equal(safeTarget('C:/a/App/Catalog', ['*.*']), false);
  assert.equal(safeTarget('C:/a/App/Settings', ['*.*']), false);
  assert.equal(safeTarget('C:/a/App/State', ['*.chk']), false);
});

// Review finding (12-07): a "*.log" line pointed into an ESE database folder and its transaction logs
// (edb.log, edb000E6.log, edbtmp.log) came out as "safe to remove". Same shape rebuilt here with made-up names.
const DB_INI = `[Reel Logs *]
FileKey1=%LocalAppData%\\Reel\\LocalState\\Database\\anonymous|*.log
FileKey2=%LocalAppData%\\Reel\\LocalState|*.log|RECURSE
FileKey3=%LocalAppData%\\Reel\\webcache|*|RECURSE
FileKey4=%LocalAppData%\\Reel\\logs|*.log
`;
test('database folders: ESE and LevelDB log files are never targets', async () => {
  const B = dir + '/Local/Reel';
  for (const f of ['edb.log', 'edb000E6.log', 'edbtmp.log', 'edb.chk', 'store.edb']) await put(B + '/LocalState/Database/anonymous/' + f);
  await put(B + '/LocalState/app.log');
  await put(B + '/LocalState/ese-here/edb00001.log');           // ESE files without a "database" folder name
  await put(B + '/LocalState/ese-here/data.edb');
  await put(B + '/LocalState/plain/sub/trace.log');
  await put(B + '/webcache/Cache_Data/f_0001');
  for (const f of ['000008.log', 'CURRENT', 'LOCK', 'LOG', 'MANIFEST-000001']) await put(B + '/webcache/Default/Local Storage/leveldb/' + f);
  for (const f of ['LOG', 'LOCK']) await put(B + '/webcache/Default/AutofillStrikeDatabase/' + f);
  for (const f of ['Affiliation Database', 'Affiliation Database-journal']) await put(B + '/webcache/Default/' + f);   // database files by name
  for (const f of ['000003.log', 'MANIFEST-000002', 'CURRENT']) await put(B + '/webcache/Default/shared_proto_db/' + f);   // LevelDB by its files only
  await put(B + '/logs/run.log');

  const rows = await matchWinapp2(parseWinapp2(DB_INI), { regExists: async () => new Set() });
  const targets = rows.flatMap(r => r.targets);
  assert.ok(targets.length >= 3, 'the ordinary lines must survive');
  const web = rows.find(r => r.targets.some(t => t.dir.endsWith('/webcache')));
  assert.equal(web.targets.find(t => t.dir.endsWith('/webcache')).db, true);
  assert.equal(web.sure, false, 'a folder that holds databases must be shown as "check first"');
  assert.ok(targets.every(t => !inDbFolder(t.dir)), 'a database folder came out as a target: ' + targets.map(t => t.dir).join(', '));
  const files = [];
  for (const r of rows) files.push(...await expandTargets(r.targets, r.excludes));
  assert.deepEqual(files.map(f => f.slice(B.length)).sort(),
    ['/LocalState/app.log', '/LocalState/plain/sub/trace.log', '/logs/run.log', '/webcache/Cache_Data/f_0001'].sort());
  // asked for directly, a database folder still gives nothing
  assert.deepEqual(await expandTargets([{ dir: B + '/LocalState/Database/anonymous', patterns: ['*.log'], recurse: false, removeSelf: false }]), []);
  assert.deepEqual(await expandTargets([{ dir: B + '/LocalState/ese-here', patterns: ['*.*'], recurse: true, removeSelf: true }]), []);
  // named a database folder but holding only plain-looking files: the folder name alone must stop it
  assert.deepEqual(await expandTargets([{ dir: B + '/webcache/Default/AutofillStrikeDatabase', patterns: ['*'], recurse: true, removeSelf: false }]), []);

  assert.equal(await holdsDb(B + '/webcache'), true);            // must not be removed as one folder
  assert.equal(await holdsDb(B + '/LocalState/ese-here'), true);
  assert.equal(await holdsDb(B + '/webcache/Cache_Data'), false);
  assert.equal(await holdsDb(B + '/logs'), false);
  assert.equal(namesShowDb(['index', 'data_0', 'f_0001']), false);
  assert.equal(inDbFolder('C:/a/App/AutofillStrikeDatabase'), true);
  assert.equal(inDbFolder('C:/a/App/Code Cache/js'), false);
});

test('expandVars: known folders and the two Program Files', () => {
  assert.deepEqual(expandVars('%LocalAppData%\\Zap\\Cache'), [L + '/Zap/Cache']);
  assert.equal(expandVars('%ProgramFiles%\\Zap').length >= 1, true);
  assert.deepEqual(expandVars('%NoSuchVariableForTest%\\x'), []);
});

test('matchWinapp2 + expandTargets on a made-up profile', async () => {
  await put(L + '/Zap/Cache/a.bin');
  await put(L + '/Zap/Cache/sub/한글 파일.bin');
  await put(L + '/Zap/Cache/keep/precious.bin');
  await put(L + '/Zap/Cache/index.dat');
  await put(L + '/Zap/Profiles/p1/Code Cache/js/x');
  await put(L + '/Zap/Profiles/p2/Code Cache/y');
  await put(L + '/Zap/Data/user.db');
  await put(L + '/Zap/Settings/prefs.json');
  await put(dir + '/Outside/not-mine.bin');
  fs.symlinkSync(dir + '/Outside', L + '/Zap/Cache/link', 'junction');
  await put(R + '/Quux/quux.exe');
  await put(R + '/Quux/logs/run.log');
  await put(R + '/Quux/logs/notes.txt');
  await put(L + '/NoDetect/tmp/a.tmp');
  await put(L + '/Google/Chrome/User Data/Default/Cache/f_0001');
  await put(L + '/Google/Chrome/User Data/Profile 1/Cache/f_0002');

  const asked = [];
  const rows = await matchWinapp2(parseWinapp2(INI), {
    regExists: async keys => { asked.push(...keys); return new Set(['hkcu\\software\\zap']); },
  });
  assert.deepEqual(rows.map(r => r.name).sort(), ['Fake Chrome Cache', 'NoDetect Temp', 'Quux Logs', 'Zap Cache']);
  assert.ok(!asked.some(k => /Junk/.test(k)), 'RegKey must not be used');

  const zap = rows.find(r => r.name === 'Zap Cache');
  assert.equal(zap.category, 'cache');
  assert.equal(zap.warning, 'Zap must be closed first.');
  assert.equal(zap.detectHit, 'reg:HKCU\\Software\\Zap');
  assert.deepEqual(zap.targets.map(t => t.dir.slice(L.length)).sort(), ['/Zap/Cache', '/Zap/Profiles/p1/Code Cache', '/Zap/Profiles/p2/Code Cache']);
  assert.ok(zap.targets.every(t => !/Data$|Settings$/.test(t.dir)), 'unsafe lines must be dropped');
  assert.deepEqual(zap.paths.sort(), zap.targets.map(t => t.dir).sort());
  const files = (await expandTargets(zap.targets, zap.excludes)).map(f => f.slice(L.length)).sort();
  assert.deepEqual(files, ['/Zap/Cache/a.bin', '/Zap/Cache/sub/한글 파일.bin', '/Zap/Profiles/p1/Code Cache/js/x', '/Zap/Profiles/p2/Code Cache/y'].sort());
  const withDirs = await expandTargets(zap.targets, zap.excludes, { dirs: true });
  assert.ok(withDirs.dirs.includes(L + '/Zap/Profiles/p1/Code Cache') && !withDirs.dirs.includes(L + '/Zap/Cache'));

  const quux = rows.find(r => r.name === 'Quux Logs');
  assert.equal(quux.category, 'log');
  assert.deepEqual(quux.procs, ['quux.exe']);
  assert.deepEqual(await expandTargets(quux.targets, quux.excludes), [R + '/Quux/logs/run.log']);
  assert.equal(rows.find(r => r.name === 'NoDetect Temp').detectHit, 'always');

  const chrome = rows.find(r => r.name === 'Fake Chrome Cache');
  assert.deepEqual(chrome.tags, ['browser-cache']);
  assert.ok(chrome.procs.includes('chrome.exe'));
  assert.equal(chrome.targets.length, 2);
  assert.ok(fs.existsSync(dir + '/Outside/not-mine.bin') && fs.existsSync(L + '/Zap/Cache/keep/precious.bin'));
});

test('defaultRegExists: real registry, one hidden PowerShell run', async () => {
  const hit = await defaultRegExists(['HKCU\\Software\\Microsoft', 'HKCU\\Software\\NoSuchKey_drive_clean_test', 'HKLM\\Software\\Microsoft\\Windows']);
  assert.deepEqual([...hit].sort(), ['hkcu\\software\\microsoft', 'hklm\\software\\microsoft\\windows']);
});

test('loadWinapp2: fresh download, cached copy, failed download, nothing at all, slow server', async () => {
  let hits = 0, mode = 'ok';
  const server = http.createServer((req, res) => {
    hits++;
    if (mode === 'fail') { res.statusCode = 500; return res.end('no'); }
    if (mode === 'junk') return res.end('<html>not rules</html>');
    if (mode === 'slow') return void setTimeout(() => res.end(INI), 1500);
    res.end(INI);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port + '/Winapp2.ini';
  const home = dir + '/home';
  try {
    let r = await loadWinapp2({ home, url });
    assert.equal(r.source, 'fresh'); assert.equal(r.entries.length, 7); assert.match(r.date, /^\d{4}-\d\d-\d\d$/);
    assert.ok(fs.existsSync(home + '/winapp2.ini'));

    r = await loadWinapp2({ home, url });
    assert.equal(r.source, 'cached'); assert.equal(hits, 1, 'a young copy must not be downloaded again');

    await touchOld(home + '/winapp2.ini', 8);
    mode = 'fail';
    r = await loadWinapp2({ home, url });
    assert.equal(r.source, 'cached'); assert.equal(r.entries.length, 7); assert.equal(hits, 2);
    mode = 'junk';
    r = await loadWinapp2({ home, url });
    assert.equal(r.source, 'cached'); assert.equal(r.entries.length, 7, 'a junk answer must not replace the copy');
    mode = 'slow';
    const t0 = Date.now();
    r = await loadWinapp2({ home, url, timeoutMs: 200 });
    assert.equal(r.source, 'cached'); assert.ok(Date.now() - t0 < 1200, 'timeout not honoured');
    mode = 'ok';
    r = await loadWinapp2({ home, url, fetchIfOld: false });
    assert.equal(r.source, 'cached');
    r = await loadWinapp2({ home, url });
    assert.equal(r.source, 'fresh');

    const empty = dir + '/home-empty';
    mode = 'fail';
    r = await loadWinapp2({ home: empty, url });
    assert.deepEqual(r, { entries: [], source: 'none', date: null });
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});
