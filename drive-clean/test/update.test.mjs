// update.test.mjs — node --test drive-clean/test/update.test.mjs
// Updating the program itself: looking, downloading, checking, replacing, going back. Releases are made from this working copy
// (update-fixture.mjs) under temp/test-run, the release address is a small server on this PC. No window opens, the real
// state folder and the internet are not touched. The exe and a node.exe of its own come in update-exe-check.mjs.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { compareVersions, isVersion, readRelease, statusOf, swapText, thisPackage } from '../lib/update.mjs';
import { allowedUrl, bypassed, download, maskProxy, normProxy, pickWinServer, proxyHasLogin, request, resolveProxy } from '../lib/update-net.mjs';
import { checkZipNames, extractZip, hashOfText, readZipIndex } from '../lib/update-zip.mjs';
import { checkTree, readJson, recordOf, recover, runSwap, safeRel, sha256Of, tidyBackups, writeJson } from '../swap.mjs';
import { closeAll, list, listen, makePackage, rawZip, releaseServer, shaMap, writeList, zipPackage } from './update-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-backend.mjs');
const T = path.resolve(HERE, '../../temp/test-run', `update-${process.pid}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, what, ms = 30000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = await fn(); if (v) return v; await sleep(60); } throw new Error(`waited ${ms} ms for ${what}`); };
const code = (c) => (e) => { assert.equal(e.code ?? e.error, c, `${e.code ?? e.error}: ${e.message}`); return true; };
let n = 0;
const dir = (name = 'd') => { const d = path.join(T, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
// a version whose self test fails: everywhere, or only once it is in its real place
const FAIL = (when) => (d) => {
  const f = path.join(d, 'drive-clean', 'server.mjs');
  fs.writeFileSync(f, `if (process.argv[2] === '--selftest' && ${when}) { console.log('broken'); process.exit(3); }\n${fs.readFileSync(f, 'utf8')}`);
};
const IN_PLACE = '!/[\\\\/](staged|stage-[^\\\\/]*)[\\\\/]/.test(process.argv[1])';

let REL;       // 1.1.0: one file more, one file less than 1.0.0
before(() => {
  fs.mkdirSync(T, { recursive: true });
  const d = path.join(T, 'rel-1.1.0');
  makePackage(d, '1.1.0', { extra: { 'drive-clean/lib/새 파일.mjs': '// 1.1.0\n', 'README.md': '1.1.0\n' } });
  REL = { dir: d, ...zipPackage(d, path.join(T, 'zips'), '1.1.0') };
});
const apps = [];
after(async () => {
  for (const a of apps) await a.close().catch(() => {});       // a test that failed left them open: the process would never end
  closeAll();
  await fs.promises.rm(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
});
const v100 = (d = path.join(dir('설치 폴더'), '드라이브 정리')) => makePackage(d, '1.0.0', { extra: { 'drive-clean/lib/old-only/gone.mjs': '// 1.0.0\n' } });

// ---------------------------------------------------------------- parts

describe('versions and releases', () => {
  test('X.Y.Z only, compared as numbers', () => {
    for (const v of ['1.0.0', '0.0.1', '10.20.30']) assert.ok(isVersion(v), v);
    for (const v of ['1.0', 'v1.0.0', '1.0.0-beta', '01.0.0', '1.0.0.0', '', null, '1.0.0/..']) assert.ok(!isVersion(v), String(v));
    assert.ok(compareVersions('1.10.0', '1.9.9') > 0 && compareVersions('1.0.0', '1.0.0') === 0 && compareVersions('1.9.9', '2.0.0') < 0);
  });
  test('a release counts only when it is out, has a version tag, the zip and its hash file', () => {
    const asset = (x) => ({ name: x, size: 5, browser_download_url: `https://github.com/${x}` });
    const good = { tag_name: 'v1.2.3', draft: false, prerelease: false, assets: [asset('cleandrive-1.2.3-win-x64.zip'), asset('cleandrive-1.2.3-win-x64.zip.sha256')] };
    assert.equal(readRelease(good).version, '1.2.3');
    for (const bad of [{ ...good, draft: true }, { ...good, prerelease: true }, { ...good, tag_name: '1.2.3' }, { ...good, tag_name: 'v1.2.3-rc1' }, { ...good, tag_name: 'v1.2.4' }, { ...good, assets: good.assets.slice(0, 1) }, { ...good, assets: null }, null, {}]) assert.equal(readRelease(bad), null);
  });
  test('what kept a request from working', () => {
    for (const [c, s] of [['ENOTFOUND', 'offline'], ['ECONNREFUSED', 'offline'], ['ERR_PROXY_TUNNEL', 'offline'], ['ETIMEDOUT', 'timeout'], ['SELF_SIGNED_CERT_IN_CHAIN', 'cert'], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'cert'], ['CERT_HAS_EXPIRED', 'cert'], ['EHOST', 'badresponse']]) assert.equal(statusOf({ code: c }), s, c);
    assert.equal(swapText({ ok: false, reason: 'selftest', rolledBack: true, from: '1.0.0' }), '새 버전 자가 점검 실패 · 1.0.0 버전으로 복구됨');
    assert.equal(swapText({ ok: true }), '');
  });
});

describe('proxy', () => {
  test('forms that are taken, forms that are not, name and password covered', () => {
    assert.equal(normProxy('proxy.corp:8080'), 'http://proxy.corp:8080');
    assert.equal(normProxy(' https://p:1/ '), 'https://p:1');
    for (const bad of ['', 'ftp://p:1', 'http://p:1/path', 'p:1?x', 'http://']) assert.equal(normProxy(bad), '', bad);
    assert.ok(proxyHasLogin('http://me:pw@p:1') && proxyHasLogin('me@p:1') && !proxyHasLogin('p:1'));
    assert.equal(maskProxy('fail at http://me:pw@p:1 x'), 'fail at http://***@p:1 x');
  });
  test('setting, then HTTPS_PROXY (NO_PROXY), then the Windows options (exceptions)', async () => {
    const win = async () => ({ server: 'http=a:1;https=w:2', override: '*.corp;<local>' });
    const go = (o) => resolveProxy({ host: 'api.github.com', readWin: win, env: {}, ...o });
    assert.deepEqual(await go({ setting: 's:1', env: { HTTPS_PROXY: 'e:1' } }), { url: 'http://s:1', from: 'setting' });
    assert.deepEqual(await go({ env: { HTTPS_PROXY: 'http://me:pw@e:1' } }), { url: 'http://me:pw@e:1', from: 'env' });
    assert.deepEqual(await go({ env: { https_proxy: 'e:1', NO_PROXY: 'x.com, .github.com' } }), { url: '', from: '' });
    assert.deepEqual(await go({}), { url: 'http://w:2', from: 'windows' });
    assert.deepEqual(await go({ host: 'git.corp' }), { url: '', from: '' });
    assert.deepEqual(await go({ readWin: async () => { throw new Error('no'); } }), { url: '', from: '' });
    assert.equal(pickWinServer('p:3128'), 'http://p:3128');
    assert.equal(pickWinServer('ftp=x:1'), '');
    assert.ok(bypassed('localbox', '<local>') && bypassed('a.b.c', '*') && !bypassed('api.github.com', 'hub.com'));
  });
  test('requests really go through the proxy (plain and CONNECT)', async () => {
    const seen = [];
    const target = http.createServer((q, s) => s.end('hello'));
    const port = await listen(target);
    const proxy = http.createServer((q, s) => { seen.push(q.url); http.get(q.url, r => r.pipe(s)); });
    proxy.on('connect', (q, sock) => { seen.push(`CONNECT ${q.url}`); sock.end('HTTP/1.1 502 no\r\n\r\n'); });
    const pport = await listen(proxy);
    const env = { DRIVE_CLEAN_UPDATE_HOSTS: `127.0.0.1:${port}` };
    const r = await request(`http://127.0.0.1:${port}/x`, { proxy: `http://127.0.0.1:${pport}`, env });
    assert.equal(r.body.toString(), 'hello');
    await assert.rejects(request('https://api.github.com/x', { proxy: `http://127.0.0.1:${pport}`, env: {} }), (e) => statusOf(e) === 'offline');
    assert.deepEqual(seen, [`http://127.0.0.1:${port}/x`, 'CONNECT api.github.com:443']);
    target.close(); proxy.close(); proxy.closeAllConnections();
  });
});

describe('requests', () => {
  test('GitHub over https only; test hosts must be named', async () => {
    for (const u of ['https://api.github.com/x', 'https://github.com/x', 'https://objects.githubusercontent.com/x', 'https://release-assets.githubusercontent.com/x']) assert.ok(allowedUrl(u, {}), u);
    for (const u of ['http://api.github.com/x', 'https://evil.example/x', 'https://api.github.com.evil.example/', 'https://api.github.com:444/', 'file:///c:/x', 'x']) assert.ok(!allowedUrl(u, {}), u);
    await assert.rejects(request('https://evil.example/', { env: {} }), code('EHOST'));
  });
  test('redirects are checked again, answers have a size and a time limit, a download is hashed and can be stopped', async () => {
    const body = Buffer.alloc(300000, 7);
    const s = http.createServer((q, r) => {
      if (q.url === '/away') { r.writeHead(302, { location: 'http://evil.example/' }); return r.end(); }
      if (q.url === '/plain') { r.writeHead(302, { location: 'http://api.github.com/x' }); return r.end(); }
      if (q.url === '/loop') { r.writeHead(302, { location: '/loop' }); return r.end(); }
      if (q.url === '/silent') return;
      if (q.url === '/stall') { r.writeHead(200, { 'content-length': 500 }); return r.write('x'); }
      if (q.url === '/short') { r.writeHead(200, { 'content-length': 500 }); r.write('x'); return setTimeout(() => q.socket.destroy(), 50); }
      if (q.url === '/404') { r.statusCode = 404; return r.end(); }
      if (q.url === '/drip') { r.writeHead(200); const t = setInterval(() => r.write(Buffer.alloc(1000)), 20); return r.on('close', () => clearInterval(t)); }
      r.end(body);
    });
    const port = await listen(s), at = (p) => `http://127.0.0.1:${port}${p}`, env = { DRIVE_CLEAN_UPDATE_HOSTS: `127.0.0.1:${port}` };
    for (const p of ['/away', '/plain']) await assert.rejects(request(at(p), { env }), code('EHOST'), p);
    await assert.rejects(request(at('/loop'), { env }), code('EREDIRECT'));
    await assert.rejects(request(at('/silent'), { env, timeoutMs: 300 }), code('ETIMEDOUT'));
    await assert.rejects(request(at('/drip'), { env, timeoutMs: 300 }), code('ETIMEDOUT'));
    await assert.rejects(request(at('/big'), { env, maxBytes: 1000 }), code('ETOOBIG'));
    const f = path.join(dir(), 'x.bin');
    let steps = 0;
    const d = await download(at('/big'), f, { env, maxBytes: 1e6, onProgress: () => { steps++; } });
    assert.ok(steps > 0 && d.size === body.length && d.sha256 === sha256Of(f));
    for (const [p, o, c] of [['/big', { maxBytes: 1000 }, 'ETOOBIG'], ['/drip', { maxBytes: 5000 }, 'ETOOBIG'], ['/stall', { idleMs: 300 }, 'ETIMEDOUT'], ['/404', {}, 'EHTTP']]) await assert.rejects(download(at(p), f + c, { env, maxBytes: 1e6, ...o }), code(c), p);
    await assert.rejects(download(at('/short'), f + 'short', { env, maxBytes: 1e6 }), (e) => statusOf(e) === 'offline');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    await assert.rejects(download(at('/drip'), f + 'stop', { env, maxBytes: 1e9, signal: ac.signal }), code('EABORT'));
    assert.deepEqual(list(path.dirname(f)), ['x.bin'], 'nothing half is left');
    s.closeAllConnections(); s.close();
  });
});

describe('zip', () => {
  const put = (entries) => { const f = path.join(dir(), 'x.zip'); fs.writeFileSync(f, rawZip(entries)); return f; };
  test('names that leave the folder, links, doubles, empty and huge zips are refused before unpacking', async () => {
    for (const name of ['../x', 'a/../../x', '/x', 'C:/x', 'a\\b', 'a:b', 'con', 'a/nul.txt', 'x.', 'a//b', 'b ']) {
      const f = put([{ name: 'ok.txt' }, { name, data: 'x' }]);
      assert.ok(!safeRel(name), name);
      assert.throws(() => checkZipNames(readZipIndex(f)), code('EZIPNAME'), name);
      const out = path.join(dir(), 'out');
      await assert.rejects(async () => extractZip(f, out), code('EZIPNAME'));
      assert.ok(!fs.existsSync(out));
    }
    assert.throws(() => checkZipNames(readZipIndex(put([{ name: 'l', mode: 0o120777 }]))), code('EZIPNAME'));
    assert.throws(() => checkZipNames(readZipIndex(put([{ name: 'A.txt' }, { name: 'a.txt' }]))), code('EZIPNAME'));
    assert.throws(() => checkZipNames(readZipIndex(put([]))), code('EZIP'));
    assert.throws(() => checkZipNames(readZipIndex(put([{ name: 'a', size: 3e9 }]))), code('EZIP'));
    const junk = path.join(dir(), 'junk.zip');
    fs.writeFileSync(junk, Buffer.alloc(5000, 1));
    assert.throws(() => readZipIndex(junk), code('EZIP'));
  });
  test('Korean names and spaces survive', async () => {
    const out = path.join(dir('한글 폴더'), 'out');
    await extractZip(REL.zip, out);
    assert.deepEqual(shaMap(out), shaMap(REL.dir));
  });
  test('hash files: first word, 64 hex digits', () => {
    const h = 'AB'.repeat(32);
    assert.equal(hashOfText(`${h}  x.zip\n`), h.toLowerCase());
    assert.equal(hashOfText(`\uFEFF${h}`), h.toLowerCase());
    for (const bad of ['', 'x', h.slice(1), `${h}0`, `file ${h}`]) assert.equal(hashOfText(bad), '');
  });
});

// ---------------------------------------------------------------- replacing the folder (swap.mjs by itself)

describe('swap', () => {
  const setup = (rel = REL.dir, version = '1.1.0') => {
    const pkg = v100(), data = dir('data');
    fs.writeFileSync(path.join(pkg, '내 메모.txt'), 'mine');
    fs.writeFileSync(path.join(pkg, 'drive-clean', 'my.txt'), 'mine too');
    const staged = path.join(data, 'updates', 'staged', version);
    fs.cpSync(rel, staged, { recursive: true });
    const pend = (o = {}) => writeJson(path.join(data, 'updates', 'pending.json'), { action: 'apply', version, from: '1.0.0', pkgDir: pkg, stagedDir: staged, at: Date.now(), ...o });
    pend();
    return { pkg, data, staged, pend, was: shaMap(pkg), now: () => shaMap(pkg, ['.update-prev']), U: (f) => path.join(data, 'updates', f) };
  };
  const MINE = ['내 메모.txt', 'drive-clean/my.txt'];

  test('new files in, old-only files out, other files stay, the version before is kept; then back again and forth', async () => {
    const x = setup();
    const r = await runSwap(x);
    assert.deepEqual([r.code, r.result.ok, r.result.reason], [0, true, ''], JSON.stringify(r.result));
    const want = { ...shaMap(REL.dir), ...Object.fromEntries(MINE.map(p => [p, x.was[p]])) };
    assert.deepEqual(x.now(), want);
    assert.ok(!fs.existsSync(path.join(x.pkg, 'drive-clean/lib/old-only')), 'the folder that got empty is gone');
    assert.deepEqual(shaMap(path.join(x.pkg, '.update-prev')), Object.fromEntries(Object.entries(x.was).filter(([p]) => !MINE.includes(p))));
    assert.deepEqual(fs.readdirSync(path.join(x.data, 'updates')).sort(), ['last-swap.json', 'staged', 'swap.log']);
    assert.deepEqual(fs.readdirSync(x.U('staged')), []);
    // back to 1.0.0: byte for byte what it was
    x.pend({ action: 'rollback', version: '1.0.0', from: '1.1.0', stagedDir: '' });
    const b = await runSwap(x);
    assert.deepEqual([b.code, b.result.ok], [0, true], JSON.stringify(b.result));
    assert.deepEqual(x.now(), x.was);
    assert.equal(readJson(path.join(x.pkg, '.update-prev', 'version.json')).version, '1.1.0');
    assert.deepEqual(fs.readdirSync(x.pkg).filter(p => p.startsWith('.update')), ['.update-prev']);
    x.pend({ action: 'rollback', version: '1.1.0', from: '1.0.0', stagedDir: '' });
    assert.equal((await runSwap(x)).result.ok, true);
    assert.deepEqual(x.now(), want);
  });

  test('refused before anything is touched: damaged files, wrong version, a user file in the way, a folder without its list, another folder', async () => {
    for (const [name, spoil, reason, detail] of [
      ['changed file', (x) => fs.appendFileSync(path.join(x.staged, 'README.md'), 'x'), 'staged', 'README.md'],
      ['missing file', (x) => fs.unlinkSync(path.join(x.staged, 'drive-clean/swap.mjs')), 'staged', 'drive-clean/swap.mjs'],
      ['other version', (x) => x.pend({ version: '1.2.0', stagedDir: x.staged }), 'staged', 'version'],
      ['folder outside updates/staged', (x) => x.pend({ stagedDir: REL.dir }), 'staged', 'not in the staged folder'],
      ['a user file where a new file goes', (x) => fs.writeFileSync(path.join(x.pkg, 'drive-clean/lib/새 파일.mjs'), 'mine'), 'conflict', 'drive-clean/lib/새 파일.mjs'],
      ['no files.json', (x) => fs.unlinkSync(path.join(x.pkg, 'files.json')), 'package', 'files.json'],
      ['unfinished swap', (x) => writeJson(x.U('swap.json'), { pkgDir: x.pkg }), 'unfinished', ''],
    ]) {
      const x = setup();
      spoil(x);
      const was = shaMap(x.pkg);
      const r = await runSwap(x);
      assert.deepEqual([r.code, r.result.ok, r.result.reason, r.result.detail], [1, false, reason, detail], name);
      assert.deepEqual(shaMap(x.pkg), was, name);
      assert.equal(readJson(x.U('last-swap.json')).acked, false);
    }
    const x = setup();
    x.pend({ pkgDir: T });
    assert.deepEqual(await runSwap(x), { code: 0, result: null });
  });

  test('a swap that fails half way or whose self test fails in place: every file is back', async () => {
    const x = setup();
    const r = await runSwap({ ...x, fault: 'copy' });
    assert.deepEqual([r.code, r.result.reason, r.result.rolledBack], [1, 'copy', true]);
    assert.deepEqual(shaMap(x.pkg, ['.update-prev']), x.was);
    assert.ok(!fs.existsSync(x.U('swap.json')) && fs.existsSync(x.staged), 'it can be tried again');
    const bad = makePackage(dir('bad'), '1.1.0', { edit: FAIL(IN_PLACE) });
    const y = setup(bad);
    const q = await runSwap(y);
    assert.deepEqual([q.code, q.result.reason, q.result.rolledBack], [1, 'selftest', true]);
    assert.match(q.result.detail, /exit 3: broken/);
    assert.deepEqual(y.now(), y.was);
    assert.ok(!fs.existsSync(y.staged), 'a version that does not run here is not offered again');
  });

  test('the window does not close in time: nothing happens', async () => {
    const x = setup();
    const r = await runSwap({ ...x, waitPid: process.pid, waitMs: 400 });
    assert.deepEqual([r.code, r.result.reason], [3, 'running']);
    assert.deepEqual(shaMap(x.pkg), x.was);
  });

  const cli = (x, args, env = {}) => new Promise((resolve) => {
    let out = '';
    const c = spawn(process.execPath, [path.join(HERE, '..', 'swap.mjs'), '--data', x.data, '--pkg', x.pkg, ...args], { env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    c.stdout.on('data', d => { out += d; });
    c.on('close', (exit) => resolve({ exit, out: out.trim() }));
  });

  test('the PC stops in the middle: undone at the next start', async () => {
    const x = setup();
    assert.equal((await cli(x, [], { DRIVE_CLEAN_SWAP_FAULT: 'die' })).exit, 99);
    assert.notDeepEqual(x.now(), x.was, 'half new, half old');
    const r = await cli(x, ['--recover']);
    assert.deepEqual([r.exit, JSON.parse(r.out).state], [0, 'recovered']);
    assert.deepEqual(x.now(), x.was);
    const last = readJson(x.U('last-swap.json'));
    assert.deepEqual([last.ok, last.rolledBack, last.reason, last.from, last.acked], [false, true, 'interrupted', '1.0.0', false]);
    assert.ok(!fs.existsSync(x.U('swap.json')) && !fs.existsSync(x.U('pending.json')));
    assert.deepEqual(JSON.parse((await cli(x, ['--recover'])).out), { state: 'none' });
    // the same update goes through afterwards
    x.pend();
    assert.equal((await runSwap(x)).result.ok, true);
  });

  test('the PC stops while the copy for going back is made: nothing was replaced, the older copy stays', async () => {
    const x = setup();
    assert.equal((await runSwap(x)).result.ok, true);                         // 1.0.0 is in .update-prev now
    const next = makePackage(path.join(x.data, 'updates', 'staged', '1.2.0'), '1.2.0');
    x.pend({ version: '1.2.0', from: '1.1.0', stagedDir: next });
    const was = shaMap(x.pkg);
    assert.equal((await cli(x, [], { DRIVE_CLEAN_SWAP_FAULT: 'die-backup' })).exit, 99);
    assert.equal(JSON.parse((await cli(x, ['--recover'])).out).state, 'none');
    assert.equal(readJson(x.U('last-swap.json')).reason, 'interrupted');
    x.pend({ version: '1.2.0', from: '1.1.0', stagedDir: next });
    assert.equal((await runSwap(x)).result.ok, true);
    assert.equal(readJson(path.join(x.pkg, '.update-prev/version.json')).version, '1.1.0');
    assert.deepEqual(shaMap(path.join(x.pkg, '.update-prev')), Object.fromEntries(Object.entries(was).filter(([p]) => !p.startsWith('.update') && !MINE.includes(p))));
  });

  test('undo: damaged backup is counted, another folder is left alone, a folder that is gone is forgotten', async () => {
    const x = setup();
    await cli(x, [], { DRIVE_CLEAN_SWAP_FAULT: 'die' });
    const f = path.join(x.pkg, '.update-prev', 'drive-clean', 'server.mjs'), keep = fs.readFileSync(f);
    fs.unlinkSync(f);
    assert.equal((await cli(x, ['--recover'])).exit, 7);
    assert.equal((await cli(x, ['--recover'])).exit, 8);
    fs.writeFileSync(f, keep);
    assert.deepEqual(await recover({ data: x.data, pkg: T }), { state: 'other-gone', pkgDir: x.pkg });    // the folder has no exe: taken as gone
    const y = setup();
    await cli(y, [], { DRIVE_CLEAN_SWAP_FAULT: 'die' });
    fs.writeFileSync(path.join(y.pkg, '드라이브 정리.exe'), 'x');
    assert.deepEqual(await recover({ data: y.data, pkg: T }), { state: 'other', pkgDir: y.pkg });
    assert.ok(fs.existsSync(y.U('swap.json')));
    // the owner unpacks a zip over it after two failures: the record goes
    for (const f of [y.U('swap.json'), recordOf(y.pkg)]) writeJson(f, { ...readJson(f), tries: 2 });
    fs.cpSync(REL.dir, y.pkg, { recursive: true });
    assert.equal(checkTree(y.pkg), '');
    assert.deepEqual(await recover(y), { state: 'cleared' });
    assert.ok(!fs.existsSync(y.U('swap.json')) && !fs.existsSync(recordOf(y.pkg)));
  });

  const cut = async (x = setup()) => { assert.equal((await cli(x, [], { DRIVE_CLEAN_SWAP_FAULT: 'die' })).exit, 99); assert.notDeepEqual(x.now(), x.was); return x; };

  test('cut off, then the folder is moved or renamed: undone where it is now, also after the old record was dropped', async () => {
    for (const first of [false, true]) {
      const x = await cut(), to = `${x.pkg} 옮김`;
      fs.renameSync(x.pkg, to);
      if (first) assert.deepEqual(await recover({ data: x.data, pkg: T }), { state: 'other-gone', pkgDir: x.pkg });
      const r = await cli({ data: x.data, pkg: to }, ['--recover']);
      assert.deepEqual([r.exit, JSON.parse(r.out)], [0, { state: 'recovered', from: '1.0.0', to: '1.1.0' }]);
      assert.deepEqual(shaMap(to, ['.update-prev']), x.was);
      assert.ok(!fs.existsSync(x.U('swap.json')) && !fs.existsSync(recordOf(to)));
      assert.equal((await recover({ data: x.data, pkg: to })).state, 'none');
    }
    // the record of the state folder is about yet another folder: that one stays
    const a = await cut(), b = await cut();
    fs.writeFileSync(path.join(b.pkg, '드라이브 정리.exe'), 'x');
    fs.copyFileSync(b.U('swap.json'), a.U('swap.json'));
    assert.equal((await recover(a)).state, 'recovered');
    assert.deepEqual([a.now(), readJson(a.U('swap.json')).pkgDir], [a.was, b.pkg]);
  });

  test('cut off, the drive of the folder is not connected now: the record stays', async () => {
    const x = await cut();
    const letter = [...'ZYXWVUTSRQPONMLKJIHG'].find(c => !fs.existsSync(`${c}:/`));
    writeJson(x.U('swap.json'), { ...readJson(x.U('swap.json')), pkgDir: `${letter}:\\Tools\\cleandrive` });
    assert.equal((await recover({ data: x.data, pkg: T })).state, 'other');
    assert.ok(fs.existsSync(x.U('swap.json')));
  });

  test('cut off, a record is damaged: the other one is used, or the copies themselves', async () => {
    for (const spoil of [['swap.json'], ['own'], ['swap.json', 'own']]) for (const text of ['', '{"state":"swap', 'null', '[]']) {
      const x = await cut();
      for (const f of spoil) fs.writeFileSync(f === 'own' ? recordOf(x.pkg) : x.U(f), text);
      const r = await recover(x);
      assert.deepEqual([r.state, r.from], ['recovered', '1.0.0'], `${spoil} ${text}`);
      // files only 1.1.0 has cannot be told apart when both are damaged after its list came in; the program is whole again
      const now = x.now();
      for (const [p, h] of Object.entries(x.was)) assert.equal(now[p], h, p);
      assert.equal(checkTree(x.pkg), '');
      assert.ok(!fs.existsSync(x.U('swap.json')) && !fs.existsSync(recordOf(x.pkg)));
    }
  });

  test('cut off, both records and the list of the copies are damaged, or a copy is missing: said, nothing is removed', async () => {
    for (const spoil of [(p) => fs.writeFileSync(path.join(p, 'files.json'), Buffer.alloc(300)), (p) => fs.unlinkSync(path.join(p, 'files.json')), (p) => fs.unlinkSync(path.join(p, 'README.md'))]) {
      const x = await cut();
      for (const f of [x.U('swap.json'), recordOf(x.pkg)]) fs.writeFileSync(f, Buffer.alloc(200));
      const prev = path.join(x.pkg, '.update-prev'), keep = shaMap(prev);
      fs.cpSync(prev, `${x.pkg}-copy`, { recursive: true });
      spoil(prev);
      const half = x.now();
      assert.deepEqual(await recover(x), { state: 'failed', tries: 1 });
      assert.deepEqual(await recover(x), { state: 'failed', tries: 2 });
      assert.deepEqual(x.now(), half);
      // the list or the file can be read again: undone after all
      for (const p of Object.keys(keep)) if (p !== 'swap.json') fs.copyFileSync(path.join(`${x.pkg}-copy`, p), path.join(prev, p));
      assert.equal((await recover(x)).state, 'recovered');
      for (const [p, h] of Object.entries(x.was)) assert.equal(x.now()[p], h, p);
    }
  });

  test('the record of another folder does not block this one; that folder is still undone from its own record', async () => {
    const a = await cut(), b = setup();
    fs.copyFileSync(a.U('swap.json'), b.U('swap.json'));
    assert.equal((await runSwap(b)).result.ok, true);
    assert.ok(!fs.existsSync(b.U('swap.json')));
    assert.equal((await recover({ data: b.data, pkg: a.pkg })).state, 'recovered');
    assert.deepEqual(a.now(), a.was);
  });

  test('cut off with an older version kept: that one is kept again; a copy that is still needed is never dropped', async () => {
    const x = setup();
    assert.equal((await runSwap(x)).result.ok, true);
    const was = shaMap(x.pkg);                                                  // 1.1.0 with 1.0.0 in .update-prev
    const next = makePackage(path.join(x.data, 'updates', 'staged', '1.2.0'), '1.2.0');
    x.pend({ version: '1.2.0', from: '1.1.0', stagedDir: next });
    assert.equal((await cli(x, [], { DRIVE_CLEAN_SWAP_FAULT: 'die' })).exit, 99);
    tidyBackups(x.pkg);
    assert.deepEqual(fs.readdirSync(x.pkg).filter(p => p.startsWith('.update')), ['.update-prev', '.update-prev-old'], 'not undone yet: nothing is tidied');
    assert.equal((await recover(x)).state, 'recovered');
    assert.deepEqual(shaMap(x.pkg), was);
    // no record, the same version twice, a file of the folder damaged
    fs.renameSync(path.join(x.pkg, '.update-prev'), path.join(x.pkg, '.update-prev-old'));
    fs.cpSync(REL.dir, path.join(x.pkg, '.update-prev'), { recursive: true });
    fs.appendFileSync(path.join(x.pkg, 'README.md'), 'x');
    tidyBackups(x.pkg);
    assert.equal(readJson(path.join(x.pkg, '.update-prev/version.json')).version, '1.1.0');
    fs.copyFileSync(path.join(REL.dir, 'README.md'), path.join(x.pkg, 'README.md'));
    // the PC stops while the second copy is removed, at every file of it
    const real = fs.unlinkSync, total = list(path.join(x.pkg, '.update-prev')).length;
    for (let k = 0; k < total; k++) {
      let n = 0;
      fs.unlinkSync = (p) => { if (n++ === 1) throw Object.assign(new Error('cut'), { code: 'ECUT' }); return real(p); };
      try { tidyBackups(x.pkg); } catch { /* cut */ } finally { fs.unlinkSync = real; }
      assert.equal(readJson(path.join(x.pkg, '.update-prev/version.json')).version, '1.0.0', String(k));
    }
    tidyBackups(x.pkg);
    assert.equal(readJson(path.join(x.pkg, '.update-prev/version.json')).version, '1.0.0');
  });

  test('cut off, another window is open: nothing is touched', async () => {
    const x = await cut(), half = shaMap(x.pkg);
    const pong = http.createServer((q, r) => r.end(JSON.stringify({ app: 'drive-clean', pid: process.pid })));
    writeJson(path.join(x.data, 'server.lock'), { pid: process.pid, port: await listen(pong) });
    const r = await cli(x, ['--recover']);
    assert.deepEqual([r.exit, JSON.parse(r.out).state], [6, 'busy']);
    assert.deepEqual(shaMap(x.pkg), half);
    pong.closeAllConnections(); pong.close();
    fs.unlinkSync(path.join(x.data, 'server.lock'));
    assert.equal((await recover(x)).state, 'recovered');
  });

  test('files that are held for a moment (virus scanner): tried again; every file is on the disk before it takes its place', async () => {
    const real = { copyFileSync: fs.copyFileSync, renameSync: fs.renameSync, openSync: fs.openSync, fsyncSync: fs.fsyncSync };
    const x = setup(), times = {}, synced = new Set(), open = new Map();
    let unsynced = '';
    // the first two tries on every file fail
    const held = (name, key) => { const k = `${name} ${key}`; times[k] = (times[k] || 0) + 1; if (times[k] <= 2) throw Object.assign(new Error('held'), { code: name === 'renameSync' ? 'EPERM' : 'EBUSY' }); };
    const some = (p) => /server\.mjs|version\.json|swap\.json/.test(String(p));
    fs.copyFileSync = (a, b, ...o) => { if (some(b)) held('copyFileSync', b); return real.copyFileSync(a, b, ...o); };
    fs.openSync = (p, f, ...o) => { if (some(p) && f === 'r+') held('openSync', p); const fd = real.openSync(p, f, ...o); open.set(fd, String(p)); return fd; };
    fs.fsyncSync = (fd) => { real.fsyncSync(fd); synced.add(open.get(fd)); };
    fs.renameSync = (a, b) => { if (some(a)) held('renameSync', a); if (/\.(update-new|tmp)$/.test(String(a)) && !synced.has(String(a))) unsynced ||= String(a); return real.renameSync(a, b); };
    let r;
    try { r = await runSwap(x); } finally { Object.assign(fs, real); }
    assert.deepEqual([r.result.ok, r.result.reason, unsynced], [true, '', ''], JSON.stringify(r.result));
    assert.ok(Object.values(times).some(n => n > 2));
    assert.equal(checkTree(x.pkg), '');
  });
});

// ---------------------------------------------------------------- the actions of the window

/** A server in this process over a package folder; the helper is not started, what it would get is kept in launched. */
async function inProcess({ pkg = v100(), rel, env = {}, backend, settings, readonly, pick, home = dir('home'), launch } = {}) {
  if (settings) writeJson(path.join(home, 'settings.json'), settings);
  const launched = [], sent = [];
  const app = await startServer({
    backend: backend || await import('../test/fake-backend.mjs'), home, readonly,
    update: { pkg: thisPackage(pkg), env: { HTTPS_PROXY: '', ...(rel?.env || {}), ...env }, pick, launch: launch || (async (...a) => { launched.push(a); }), changed: (s) => sent.push(s) },
  });
  apps.push(app);
  let quits = 0;
  app.onQuit(() => { quits++; });
  const api = async (m, p, body) => {
    const r = await fetch(`http://127.0.0.1:${app.port}${p}`, { method: m, headers: { 'x-dc-token': app.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { app, api, home, pkg, launched, sent, quits: () => quits, close: () => app.close(), snap: async () => (await api('GET', '/api/update')).body,
    phase: (p) => until(async () => { const s = (await api('GET', '/api/update')).body; return s.phase === p ? s : null; }, `phase ${p}`) };
}


describe('looking for a newer version', () => {
  test('what each answer becomes; nothing personal is sent', async () => {
    const rel = await releaseServer({ version: '1.1.0', zip: REL.zip, sum: REL.sum });
    const s = await inProcess({ rel });
    let u = await s.snap();
    assert.deepEqual([u.current, u.phase, u.status, u.supported, u.banner, u.auto, u.proxy, u.repo], ['1.0.0', 'idle', '', true, false, true, '', 'example/cleandrive']);
    for (const [mode, status, message, has] of [['none', 'notfound', '릴리스 없음', false], ['limit', 'ratelimit', '요청 한도 초과', false], ['html', 'badresponse', '응답 오류', false], ['draft', 'none', '설치 가능한 릴리스 없음', false], ['nosum', 'none', '설치 가능한 릴리스 없음', false], ['ok', 'ok', '', true]]) {
      rel.mode = mode;
      u = (await s.api('POST', '/api/update/check', {})).body;
      assert.deepEqual([u.status, u.message, u.hasNew, u.banner], [status, message, has, has], mode);
    }
    assert.deepEqual([u.latest, u.phase, u.size], ['1.1.0', 'available', fs.statSync(REL.zip).size]);
    for (const h of rel.heads) assert.deepEqual(Object.keys(h).sort(), ['accept', 'connection', 'host', 'user-agent']);
    assert.ok(rel.heads.every(h => h['user-agent'] === 'cleandrive-updater'));
    // the same or an older version is not new
    rel.version = '1.0.0';
    u = (await s.api('POST', '/api/update/check', {})).body;
    assert.deepEqual([u.hasNew, u.phase, u.banner], [false, 'idle', false]);
    await s.close(); await rel.close();
  });

  test('no answer: over after five seconds; nobody there: at once; the window never waits for it', async () => {
    const rel = await releaseServer({ version: '1.1.0', mode: 'silent' });
    const s = await inProcess({ rel });
    let t = Date.now();
    s.app.updater.boot();
    assert.ok(Date.now() - t < 200, 'boot does not wait');
    const u = await until(async () => { const x = await s.snap(); return x.status && !x.checking ? x : null; }, 'the end of the look');
    assert.ok(Date.now() - t < 12000);       // 5 s, and a busy PC
    assert.deepEqual([u.status, u.message, u.banner, u.phase], ['timeout', '응답 없음', false, 'idle']);
    await rel.close();
    t = Date.now();
    const v = (await s.api('POST', '/api/update/check', {})).body;
    assert.ok(v.status === 'offline' && v.message === '인터넷 연결 없음' && Date.now() - t < 3000);
    await s.close();
  });

  test('at the start: once in six hours after a good look, again after a failed one, never when switched off', async () => {
    const rel = await releaseServer({ version: '1.1.0' });
    const home = dir('home'), pkg = v100();
    // n looks expected: wait for them (a busy PC is slow), then a moment more so that one too many would show
    const start = async (settings, n = 1) => { const s = await inProcess({ rel, home, pkg, settings }); rel.asked.length = 0; s.app.updater.boot(); if (n) await until(async () => rel.asked.length >= n && !(await s.snap()).checking, 'the look'); await sleep(400); await s.close(); return rel.asked.length; };
    assert.equal(await start({ update: { auto: false, proxy: '' } }, 0), 0, 'off');
    assert.equal(await start({ update: { auto: true, proxy: '' } }), 1, 'first');
    assert.equal(await start(undefined, 0), 0, 'a good look counts');
    const f = path.join(home, 'updates', 'state.json');
    writeJson(f, { ...readJson(f), status: 'offline' });
    assert.equal(await start(), 1, 'a failed one does not');
    writeJson(f, { ...readJson(f), checkedAt: Date.now() - 6.1 * 3600e3 });
    assert.equal(await start(), 1, 'six hours later');
    writeJson(f, { ...readJson(f), checkedAt: Date.now() + 9e9 });
    assert.equal(await start(), 1, 'a time in the future (clock was wrong) does not switch it off');
    await rel.close();
  });

  test('나중에: three days for this version, a newer one shows at once', async () => {
    const rel = await releaseServer({ version: '1.1.0', zip: REL.zip, sum: REL.sum });
    const s = await inProcess({ rel });
    await s.api('POST', '/api/update/check', {});
    let u = (await s.api('POST', '/api/update/later')).body;
    assert.deepEqual([u.banner, u.phase, u.hasNew], [false, 'available', true]);
    const f = path.join(s.home, 'updates', 'state.json');
    const st = readJson(f);
    assert.ok(Math.abs(st.snoozeUntil - Date.now() - 3 * 86400e3) < 5000 && st.snoozeVer === '1.1.0');
    rel.version = '1.2.0';
    u = (await s.api('POST', '/api/update/check', {})).body;
    assert.deepEqual([u.banner, u.latest], [true, '1.2.0']);
    await s.close(); await rel.close();
  });

  test('settings: kept next to the others; a wrong proxy or one with a password is refused; a proxy can be tried before saving', async () => {
    const rel = await releaseServer({ version: '1.1.0' });
    const seen = [];
    const proxy = http.createServer((q, r) => { seen.push(q.url); http.get(q.url, x => { r.writeHead(x.statusCode); x.pipe(r); }); });
    const pport = await listen(proxy);
    const s = await inProcess({ rel, settings: { drives: { D: false }, recycleCheck: false, period: '45d' } });
    const file = path.join(s.home, 'settings.json');
    for (const [p, error] of [['ftp://x', 'proxy'], ['http://me:pw@p:1', 'proxy-login'], [5, 'proxy']]) {
      const r = await s.api('POST', '/api/update/settings', { proxy: p });
      assert.deepEqual([r.status, r.body.error], [400, error]);
      assert.ok(r.body.message);
      assert.equal((await s.api('POST', '/api/update/check', { proxy: p })).status, 400);
    }
    assert.ok(!('update' in readJson(file)), 'nothing was written');
    await s.api('POST', '/api/update/check', { proxy: `127.0.0.1:${pport}` });
    assert.equal(seen.length, 1);
    assert.equal((await s.snap()).proxy, '', 'tried, not saved');
    const u = (await s.api('POST', '/api/update/settings', { auto: false, proxy: ' p.corp:8080 ' })).body;
    assert.deepEqual([u.auto, u.proxy], [false, 'p.corp:8080']);
    await s.api('POST', '/api/settings', { drives: { E: true }, update: { proxy: 'evil:1' } });
    assert.deepEqual(readJson(file), { drives: { D: false, E: true }, recycleCheck: false, period: '45d', update: { auto: false, proxy: 'p.corp:8080' } });
    await s.close(); await rel.close(); proxy.close(); proxy.closeAllConnections();
  });
});

describe('download and check', () => {
  test('download → checked → ready → handed to the helper; the server ends itself', async () => {
    const rel = await releaseServer({ version: '1.1.0', zip: REL.zip, sum: REL.sum, mode: 'slow' });
    const s = await inProcess({ rel });
    assert.deepEqual([(await s.api('POST', '/api/update/download')).status, (await s.api('POST', '/api/update/apply')).body.error], [409, 'not-ready']);
    await s.api('POST', '/api/update/check', {});
    let u = (await s.api('POST', '/api/update/download')).body;
    assert.equal(u.phase, 'downloading');
    assert.equal((await s.api('POST', '/api/update/download')).status, 409);
    u = await until(async () => { const x = await s.snap(); return x.got > 0 ? x : null; }, 'progress');
    assert.ok(u.got < u.total && u.total === fs.statSync(REL.zip).size);
    u = (await s.api('POST', '/api/update/cancel')).body;
    u = await s.phase('available');
    assert.deepEqual([u.got, u.banner], [0, true]);
    await until(() => !fs.existsSync(path.join(s.home, 'updates', 'dl')), 'the download folder to go');
    rel.mode = 'ok';
    await s.api('POST', '/api/update/download');
    u = await s.phase('ready');
    assert.deepEqual([u.staged, u.banner, u.busy], ['1.1.0', true, '']);
    assert.ok(s.sent.some(x => x.phase === 'verifying'));
    assert.deepEqual(shaMap(path.join(s.home, 'updates', 'staged', '1.1.0')), shaMap(REL.dir));
    assert.deepEqual(fs.readdirSync(path.join(s.home, 'updates')).sort(), ['staged', 'state.json']);
    const r = await s.api('POST', '/api/update/apply');
    assert.deepEqual([r.status, r.body.phase], [200, 'applying']);
    for (const p of ['/api/scan', '/api/remove', '/api/uninstall']) { const b = await s.api('POST', p, { drives: [], ids: [], id: 'x' }); assert.deepEqual([b.status, b.body.error], [409, 'updating'], p); }
    assert.equal((await s.api('POST', '/api/update/apply')).status, 409);
    const [exe, args] = s.launched[0], helper = path.join(s.home, 'updates', 'helper');
    assert.deepEqual([s.launched.length, exe, args.slice(1)], [1, path.join(helper, 'node.exe'), ['--data', s.home, '--pkg', s.pkg, '--wait-pid', String(process.pid), '--relaunch']]);
    assert.equal(sha256Of(path.join(helper, 'swap.mjs')), sha256Of(path.join(s.pkg, 'drive-clean', 'swap.mjs')), 'the helper is the checked-in-place one, not the new one');
    const p = readJson(path.join(s.home, 'updates', 'pending.json'));
    assert.deepEqual([p.action, p.version, p.from, p.pkgDir], ['apply', '1.1.0', '1.0.0', s.pkg]);
    await until(() => s.quits() === 1, 'the server to ask for its end', 2000);
    await s.close(); await rel.close();
  });

  test('ready survives a restart; versions that are not newer are cleared away', async () => {
    const home = dir('home'), pkg = v100(), staged = path.join(home, 'updates', 'staged');
    fs.cpSync(REL.dir, path.join(staged, '1.1.0'), { recursive: true });
    fs.mkdirSync(path.join(staged, '0.9.0')); fs.mkdirSync(path.join(staged, 'junk')); fs.mkdirSync(path.join(home, 'updates', 'stage-1-2', 'x'), { recursive: true });
    const s = await inProcess({ home, pkg, settings: { update: { auto: false, proxy: '' } } });
    s.app.updater.boot();
    const u = await s.snap();
    assert.deepEqual([u.phase, u.staged, u.banner], ['ready', '1.1.0', true]);
    assert.deepEqual([fs.readdirSync(staged), fs.existsSync(path.join(home, 'updates', 'stage-1-2'))], [['1.1.0'], false]);
    await s.close();
    const now = await inProcess({ home, pkg: makePackage(dir('p'), '1.1.0'), settings: { update: { auto: false, proxy: '' } } });
    now.app.updater.boot();
    assert.deepEqual([(await now.snap()).phase, fs.readdirSync(staged)], ['idle', []]);
    await now.close();
  });

  test('changed or broken downloads never get to "ready", the program folder is not touched', async () => {
    const zips = path.join(T, 'zips-bad');
    const make = (name, edit) => { const d = makePackage(dir(name), '1.1.0'); edit(d); return zipPackage(d, path.join(zips, name), '1.1.0'); };
    const other = makePackage(dir('other'), '1.3.0');
    const cases = {
      'SHA-256 불일치': { zip: REL.zip, sum: make('sum', () => {}).sum },
      '패키지 내용 오류': make('changed file', (d) => fs.appendFileSync(path.join(d, 'drive-clean/server.mjs'), '\n// changed')),
      '패키지 내용 오류 ': make('extra file', (d) => fs.writeFileSync(path.join(d, 'drive-clean/lib/extra.mjs'), '')),
      '패키지 내용 오류  ': make('missing file', (d) => fs.unlinkSync(path.join(d, 'LICENSE'))),
      '패키지 내용 오류   ': make('other program', (d) => writeJson(path.join(d, 'version.json'), { name: 'other', package: 'other', version: '1.1.0', platform: 'win-x64' })),
      '버전 불일치': zipPackage(other, path.join(zips, 'v'), '1.1.0'),
      '새 버전 자가 점검 실패': make('selftest', (d) => { FAIL('true')(d); writeList(d); }),
    };
    const pkg = v100(), was = shaMap(pkg);
    await Promise.all(Object.entries(cases).map(async ([message, z]) => {
      const rel = await releaseServer({ version: '1.1.0', ...z });
      const s = await inProcess({ rel, pkg });
      await s.api('POST', '/api/update/check', {});
      await s.api('POST', '/api/update/download');
      const u = await s.phase('error');
      assert.deepEqual([u.message, u.staged, u.banner], [message.trim(), '', false]);
      await until(() => !fs.existsSync(path.join(s.home, 'updates', 'dl')), 'dl to go');
      assert.deepEqual(fs.readdirSync(path.join(s.home, 'updates')).filter(x => x !== 'state.json'), []);
      assert.equal((await s.api('POST', '/api/update/apply')).status, 409);
      const again = (await s.api('POST', '/api/update/later')).body;
      assert.deepEqual([again.phase, again.banner], ['available', false]);
      await s.close(); await rel.close();
    }));
    assert.deepEqual(shaMap(pkg), was);
  });

  test('an update file: hash file needed and right, then the same checks; closing the picker changes nothing', async () => {
    const d = dir('usb');
    const s = await inProcess({ pick: async () => '' });
    const go = (p) => s.api('POST', '/api/update/file', p === undefined ? {} : { path: p });
    assert.deepEqual([(await go()).body.canceled, (await s.snap()).phase], [true, 'idle']);
    const zip = path.join(d, '새 버전.zip');
    fs.copyFileSync(REL.zip, zip);
    let r = await go(zip);
    assert.deepEqual([r.status, r.body.error, r.body.message], [400, 'nohash', '.sha256 파일 없음']);
    for (const text of ['', 'zz', `${'0'.repeat(64)}  x.zip`]) { fs.writeFileSync(`${zip}.sha256`, text); r = await go(zip); assert.deepEqual([r.status, r.body.error], [400, 'hash']); }
    for (const p of [path.join(d, 'none.zip'), 'rel.zip', d, `${zip}.sha256`, 5]) { r = await go(p); assert.deepEqual([r.status, r.body.error], [400, 'file'], String(p)); }
    fs.copyFileSync(REL.sum, `${zip}.sha256`);
    r = await go(zip);
    assert.deepEqual([r.status, r.body.phase], [200, 'verifying']);
    assert.equal((await s.phase('ready')).staged, '1.1.0');
    assert.ok(fs.existsSync(zip), 'the file itself stays');
    // the version in use already
    const same = zipPackage(s.pkg, d, '1.0.0');
    await go(same.zip);
    assert.equal((await s.phase('error')).message, '현재와 같은 버전');
    // the one that is ready is not lost by a file that is not taken
    assert.equal((await s.snap()).staged, '1.1.0');
    assert.equal(checkTree(path.join(s.home, 'updates', 'staged', '1.1.0')), '');
    // two at the same moment: one is taken
    const two = await Promise.all([go(zip), go(zip)]);
    assert.deepEqual(two.map(x => x.status).sort(), [200, 409]);
    assert.equal((await s.phase('ready')).staged, '1.1.0');
    await s.close();
  });

  test('the checked folder is held for a moment when it is put in place: tried again; held for good: said, nothing half is left', async () => {
    const s = await inProcess(), d = dir('usb'), zip = path.join(d, 'a.zip'), real = fs.renameSync;
    fs.copyFileSync(REL.zip, zip); fs.copyFileSync(REL.sum, `${zip}.sha256`);
    let left = 2;
    fs.renameSync = (a, b) => { if (String(b).startsWith(path.join(s.home, 'updates', 'staged')) && left-- > 0) throw Object.assign(new Error('held'), { code: 'EPERM' }); return real(a, b); };
    try {
      await s.api('POST', '/api/update/file', { path: zip });
      assert.equal((await s.phase('ready')).staged, '1.1.0');
      left = 1e9;
      await s.api('POST', '/api/update/file', { path: zip });
      const u = await s.phase('error');
      assert.deepEqual([u.staged, u.banner], ['', false]);
      assert.equal((await s.api('POST', '/api/update/apply')).status, 409);
      await until(() => !fs.readdirSync(path.join(s.home, 'updates')).some(n => /^(stage-|dl)/.test(n)), 'the half folder to go');
    } finally { fs.renameSync = real; }
    await s.close();
  });

  test('left-overs in the program folder are tidied at the start; a read-only node.exe makes a helper that can be told apart', async () => {
    const pkg = makePackage(dir('p'), '1.0.0', { edit: (d) => { fs.mkdirSync(path.join(d, 'runtime')); fs.writeFileSync(path.join(d, 'runtime', 'node.exe'), 'node'); } });
    makePackage(path.join(pkg, '.update-prev-old'), '0.9.0');
    fs.mkdirSync(path.join(pkg, '.update-prev-new'));
    fs.writeFileSync(path.join(pkg, 'drive-clean', 'server.mjs.update-old'), '');
    fs.chmodSync(path.join(pkg, 'runtime', 'node.exe'), 0o444);
    const s = await inProcess({ pkg, settings: { update: { auto: false, proxy: '' } } });
    s.app.updater.boot();
    assert.deepEqual([fs.readdirSync(pkg).filter(p => p.startsWith('.update')), fs.existsSync(path.join(pkg, 'drive-clean', 'server.mjs.update-old')), (await s.snap()).prevVersion], [['.update-prev'], false, '0.9.0']);
    assert.equal((await s.api('POST', '/api/update/rollback')).status, 200);
    fs.closeSync(fs.openSync(s.launched[0][0], 'r+'));
    fs.chmodSync(path.join(pkg, 'runtime', 'node.exe'), 0o666);
    await s.close();
  });
});

describe('not while something runs', () => {
  test('searching, deleting, an uninstaller starting: 409 with the reason; download waits for a delete only', async () => {
    let endScan, endRemove;
    const items = [{ id: 'a', category: 'cache', name: 'a', drive: 'C', keyPath: 'C:/fake/a', size: 1, verdict: 'ok', action: { type: 'delete' } },
      { id: 'u', category: 'unused', name: 'u', drive: 'C', keyPath: 'C:/fake/u', size: 1, verdict: 'check', action: { type: 'uninstall-only' },
        uninstall: { type: 'registry', command: `"${path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'rundll32.exe')}"` } }];   // starts, shows nothing, ends
    const backend = { createScan: () => ({ items: () => items, drop: () => {}, cancel: () => {}, done: new Promise(r => { endScan = r; }) }),
      remove: () => new Promise(r => { endRemove = () => r({ freed: 1, done: ['a'] }); }), freeSpace: async () => ({}) };
    const rel = await releaseServer({ version: '1.2.0' });
    const home = dir('home');
    fs.cpSync(REL.dir, path.join(home, 'updates', 'staged', '1.1.0'), { recursive: true });
    const pkg = v100();
    fs.cpSync(REL.dir, path.join(pkg, '.update-prev'), { recursive: true });
    const s = await inProcess({ rel, home, pkg, backend, settings: { update: { auto: false, proxy: '' } } });
    s.app.updater.boot();
    const blocked = async (why) => {
      assert.equal((await s.snap()).busy, why);
      for (const p of ['apply', 'rollback']) { const r = await s.api('POST', `/api/update/${p}`); assert.deepEqual([r.status, r.body.error, r.body.message], [409, 'busy', why], p); }
      assert.equal(s.sent.at(-1).busy, why, 'the window is told');
    };
    assert.equal((await s.snap()).phase, 'ready');
    await s.api('POST', '/api/scan', { drives: ['C'] });
    await blocked('검사 중');
    assert.equal((await s.api('POST', '/api/update/check', {})).status, 200, 'looking is fine meanwhile');
    endScan(); await sleep(50);
    assert.equal((await s.snap()).busy, '');
    const removing = s.api('POST', '/api/remove', { ids: ['a'] });
    await until(() => endRemove, 'the delete to start');
    await blocked('삭제 진행 중');
    const d = await s.api('POST', '/api/update/download');
    assert.deepEqual([d.status, d.body.error], [409, 'busy']);
    endRemove(); await removing;
    const un = s.api('POST', '/api/uninstall', { id: 'u' });
    await until(async () => (await s.snap()).busy, 'the uninstaller');
    await blocked('제거 프로그램 실행 중');
    assert.deepEqual((await un).body, { started: true });
    assert.equal((await s.snap()).busy, '');
    assert.equal(s.launched.length, 0);
    assert.equal((await s.api('POST', '/api/update/apply')).status, 200, 'free again');
    await s.close(); await rel.close();
  });

  test('a folder that cannot be written, a helper that does not start, read-only mode, a copy that is not a release', async () => {
    const home = dir('home');
    fs.cpSync(REL.dir, path.join(home, 'updates', 'staged', '1.1.0'), { recursive: true });
    const off = { update: { auto: false, proxy: '' } };
    const s = await inProcess({ home, settings: off, launch: async () => { throw Object.assign(new Error('spawn'), { code: 'ENOENT' }); } });
    s.app.updater.boot();
    let r = await s.api('POST', '/api/update/apply');
    assert.deepEqual([r.status, r.body.error, (await s.snap()).phase, fs.existsSync(path.join(home, 'updates', 'pending.json'))], [500, 'start', 'ready', false]);
    assert.equal(s.quits(), 0);
    const real = s.pkg;
    fs.renameSync(real, `${real}-moved`);          // no such folder: the probe file cannot be made
    r = await s.api('POST', '/api/update/apply');
    assert.deepEqual([r.status, r.body.error, r.body.message], [409, 'readonly-dir', '프로그램 폴더에 쓰기 권한 없음']);
    assert.equal((await s.api('GET', '/api/ready')).body.items.find(i => i.key === 'writable').ok, false);
    fs.renameSync(`${real}-moved`, real);
    await s.close();

    const ro = await inProcess({ readonly: true });
    for (const p of ['download', 'file', 'apply', 'rollback']) assert.equal((await ro.api('POST', `/api/update/${p}`)).status, 403, p);
    await ro.close();

    const src = dir('source');
    const dev = await inProcess({ pkg: src });
    assert.deepEqual([(await dev.snap()).supported, (await dev.snap()).current], [false, '']);
    for (const p of ['file', 'rollback']) assert.deepEqual((await dev.api('POST', `/api/update/${p}`)).body.error, 'unsupported');
    dev.app.updater.boot();
    await dev.close();
  });

  test('going back: only to a kept version; the version left is not offered again for three days', async () => {
    const pkg = v100();
    const s = await inProcess({ pkg });
    assert.deepEqual([(await s.snap()).prevVersion, (await s.api('POST', '/api/update/rollback')).body.error], ['', 'no-previous']);
    makePackage(path.join(pkg, '.update-prev'), '0.9.0');
    assert.equal((await s.snap()).prevVersion, '0.9.0');
    const r = await s.api('POST', '/api/update/rollback');
    assert.deepEqual([r.status, r.body.phase, readJson(path.join(s.home, 'updates', 'pending.json')).action], [200, 'applying', 'rollback']);
    assert.equal(readJson(path.join(s.home, 'updates', 'state.json')).snoozeVer, '1.0.0');
    await s.close();
  });

  test('the result of a swap is shown until it is closed; a swap that is not undone blocks the next one', async () => {
    const s = await inProcess();
    const U = (f) => path.join(s.home, 'updates', f);
    writeJson(U('last-swap.json'), { ok: false, action: 'apply', from: '1.0.0', to: '1.1.0', rolledBack: true, reason: 'conflict', detail: 'a.txt', acked: false });
    assert.equal((await s.snap()).result.message, '같은 이름의 파일이 이미 있음: a.txt · 1.0.0 버전으로 복구됨');
    assert.equal((await s.api('POST', '/api/update/ack')).body.result, null);
    writeJson(U('swap.json'), { pkgDir: s.pkg, from: '1.0.0', to: '1.1.0' });
    assert.deepEqual([(await s.snap()).result.open, (await s.api('POST', '/api/update/file', { path: REL.zip })).body.error], [true, 'unfinished']);
    assert.equal((await s.api('POST', '/api/update/ack')).body.result.open, true, 'its own one stays until it is undone');
    // one of another folder: shown, blocks nothing, gone once it is closed
    writeJson(U('swap.json'), { pkgDir: 'Q:/x/p', from: '1.0.0', to: '1.1.0' });
    assert.equal((await s.snap()).result.message, '다른 폴더의 업데이트가 중단됨: Q:/x/p');
    assert.equal((await s.api('POST', '/api/update/file', { path: REL.zip })).status, 200);
    await s.phase('ready');
    assert.equal((await s.api('POST', '/api/update/ack')).body.result, null);
    assert.ok(!fs.existsSync(U('swap.json')));
    await s.close();
  });
});

// ---------------------------------------------------------------- everything together: real processes, real helper

describe('start to end', () => {
  const start = (pkg, home, env = {}) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(pkg, 'drive-clean', 'server.mjs')], { cwd: pkg, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, DRIVE_CLEAN_HOME: home, DRIVE_CLEAN_BACKEND: FAKE, DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_IDLE_MS: '0', HTTPS_PROXY: '', ...env } });
    let b = '';
    c.stdout.on('data', d => { b += d; if (b.includes('\n')) resolve({ child: c, ...JSON.parse(b.split('\n')[0]) }); });
    c.stdout.once('close', () => reject(new Error(`ended: ${b}`)));      // not at its exit: it may have handed over to a new process
  });
  const call = async (s, m, p, body) => (await fetch(`http://127.0.0.1:${s.port}${p}`, { method: m, headers: { 'x-dc-token': s.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const nextServer = (home, not) => until(async () => {
    const l = readJson(path.join(home, 'server.lock'));
    if (!l || l.pid === not) return null;
    try { return (await (await fetch(`http://127.0.0.1:${l.port}/api/ping`)).json()).pid === l.pid ? l : null; } catch { return null; }
  }, 'the program to start again', 45000);
  const end = async (pid) => { process.kill(pid); await until(() => !alive(pid), 'the end'); };

  test('look, download, apply, new version runs, owner files and settings untouched, then back', async () => {
    const rel = await releaseServer({ version: '1.1.0', zip: REL.zip, sum: REL.sum });
    const pkg = v100(), home = dir('사용자 자료');
    writeJson(path.join(home, 'settings.json'), { drives: { D: false }, recycleCheck: false, period: '45d', update: { auto: true, proxy: '' } });
    writeJson(path.join(home, 'keep.json'), [{ key: 'D:/Games', label: '게임' }]);
    fs.writeFileSync(path.join(home, 'log.tsv'), 'a\tb\n');
    const mine = () => ['settings.json', 'keep.json', 'log.tsv'].map(f => fs.readFileSync(path.join(home, f), 'utf8'));
    const was = shaMap(pkg), own = mine();
    const s = await start(pkg, home, rel.env);
    const at = (p) => until(async () => { const u = await call(s, 'GET', '/api/update'); return u.phase === p ? u : null; }, p);
    await at('available');                                    // the look at the start found it
    await call(s, 'POST', '/api/update/download');
    await at('ready');
    assert.equal((await call(s, 'POST', '/api/update/apply')).phase, 'applying');
    const b = await nextServer(home, s.pid);
    assert.ok(!alive(s.pid));
    assert.deepEqual(shaMap(pkg, ['.update-prev']), shaMap(REL.dir));
    const last = readJson(path.join(home, 'updates', 'last-swap.json'));
    assert.deepEqual([last.ok, last.from, last.to, last.acked], [true, '1.0.0', '1.1.0', false]);
    assert.deepEqual(mine(), own);
    await until(() => !fs.existsSync(path.join(home, 'updates', 'helper')), 'the helper folder to go', 15000);
    await end(b.pid);
    // back: a server that can be asked, then the same way
    const c = await start(pkg, home, rel.env);
    const u = await call(c, 'GET', '/api/update');
    assert.deepEqual([u.current, u.prevVersion, u.result.ok, u.result.to], ['1.1.0', '1.0.0', true, '1.1.0']);
    await call(c, 'POST', '/api/update/ack');
    assert.equal((await call(c, 'POST', '/api/update/rollback')).phase, 'applying');
    const d = await nextServer(home, c.pid);
    assert.deepEqual(shaMap(pkg, ['.update-prev']), was);
    assert.deepEqual(mine(), own);
    await end(d.pid);
    const e = await start(pkg, home, rel.env);
    const v = await call(e, 'GET', '/api/update');
    assert.deepEqual([v.current, v.hasNew, v.banner, v.result.action], ['1.0.0', true, false, 'rollback'], 'the version just left is not pushed again');
    await end(e.pid);
    await rel.close();
  });

  test('cut off in the middle, then server.mjs is started (the .wsf way): undone and started again', async () => {
    const pkg = v100(), home = dir('data'), was = shaMap(pkg);
    const staged = path.join(home, 'updates', 'staged', '1.1.0');
    fs.cpSync(REL.dir, staged, { recursive: true });
    writeJson(path.join(home, 'updates', 'pending.json'), { action: 'apply', version: '1.1.0', from: '1.0.0', pkgDir: pkg, stagedDir: staged });
    const died = await new Promise(r => spawn(process.execPath, [path.join(HERE, '..', 'swap.mjs'), '--data', home, '--pkg', pkg], { env: { ...process.env, DRIVE_CLEAN_SWAP_FAULT: 'die' }, windowsHide: true, stdio: 'ignore' }).on('close', r));
    assert.equal(died, 99);
    const s = await start(pkg, home, { DRIVE_CLEAN_UPDATE_NO_BOOT: '1' });
    assert.notEqual(s.pid, s.child.pid, 'a new process on the files that were put back');
    assert.deepEqual(shaMap(pkg, ['.update-prev']), was);
    const u = await call(s, 'GET', '/api/update');
    assert.deepEqual([u.current, u.result.message, u.phase], ['1.0.0', '업데이트가 중단됨 · 1.0.0 버전으로 복구됨', 'ready']);
    await end(s.pid);
  });

  test('--selftest: whole copy yes, broken copies no, nothing left behind', async () => {
    const run = (pkg) => new Promise(r => { let o = ''; const h = path.join(dir('st'), 'x'); const c = spawn(process.execPath, [path.join(pkg, 'drive-clean', 'server.mjs'), '--selftest', h], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); c.stdout.on('data', d => { o += d; }); c.stderr.on('data', d => { o += d; }); c.on('close', (k) => r([k, o.trim()])); });
    const pkg = v100(), was = shaMap(pkg);
    assert.deepEqual(await run(pkg), [0, 'SELFTEST OK 1.0.0']);
    assert.deepEqual(shaMap(pkg), was);
    fs.unlinkSync(path.join(pkg, 'drive-clean', 'ui', 'app.js'));
    assert.equal((await run(pkg))[0], 1);
    const q = v100();
    fs.unlinkSync(path.join(q, 'drive-clean', 'lib', 'scan.mjs'));
    assert.notEqual((await run(q))[0], 0);
    const v = v100();
    fs.unlinkSync(path.join(v, 'version.json'));
    assert.equal((await run(v))[0], 1);
  });
});

