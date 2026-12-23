// server.test.mjs — node --test test/server.test.mjs
// The server always runs with --no-window against test/fake-backend.mjs (which deletes nothing).
// /api/open and /api/uninstall put a window on the screen, so they are never called here; only the
// command builders behind them are checked.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkRequest, openCommand, uninstallCommand, splitCommandLine, startFailText, startShell, viewItem, findBrowser, browserArgs, CATEGORIES } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const FAKE = path.join(HERE, 'fake-backend.mjs');
const TMP = process.env.DRIVE_CLEAN_TEST_TMP || path.resolve(HERE, '../../temp/test-run/c-test');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const made = [];
let homeN = 0;

function newHome() {
  const dir = path.join(TMP, `t-${process.pid}-${++homeN}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}

function launch(home, env = {}) {
  const child = spawn(process.execPath, [SERVER, '--no-window'], {
    env: { ...process.env, DRIVE_CLEAN_HOME: home, DRIVE_CLEAN_BACKEND: FAKE, FAKE_DELAY: '5', FAKE_LOG: path.join(home, 'fake.log'), DRIVE_CLEAN_READONLY: '', DRIVE_CLEAN_IDLE_MS: '', ...env },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(r => child.once('exit', (code) => r(code)));
  const firstLine = new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', d => { buf += d; const n = buf.indexOf('\n'); if (n >= 0) resolve(JSON.parse(buf.slice(0, n))); });
    exited.then(code => reject(new Error(`server ended early (${code})`)));
    setTimeout(() => reject(new Error('no start line in 15s')), 15000).unref();
  });
  return { child, exited, firstLine };
}

async function start(env = {}, home = newHome()) {
  const { child, exited, firstLine } = launch(home, env);
  const info = await firstLine;
  const base = `http://127.0.0.1:${info.port}`;
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { 'x-dc-token': info.token, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
  const calls = () => (fs.existsSync(path.join(home, 'fake.log')) ? fs.readFileSync(path.join(home, 'fake.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { await api('POST', '/api/quit'); } catch { /* already gone */ }
    if (await Promise.race([exited.then(() => true), sleep(3000).then(() => false)])) return;
    child.kill();          // the PID this test started
    await exited;
  };
  return { child, exited, info, base, home, api, calls, stop };
}

/** Raw request so the Host header can be set (fetch does not allow it). */
function raw(port, { method = 'GET', p = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
}

/** Read the event stream until `until(event, data)` says stop. */
async function events(s, until, ms = 10000) {
  const ac = new AbortController();
  const res = await fetch(`${s.base}/api/events?t=${s.info.token}`, { signal: ac.signal });
  const seen = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut); buf = buf.slice(cut + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (!ev) continue;
        const item = { event: ev, data: data ? JSON.parse(data) : null };
        seen.push(item);
        if (await until(item, seen)) { ac.abort(); return seen; }
      }
    }
  } catch (e) { if (e.name !== 'AbortError') throw e; } finally { clearTimeout(timer); }
  return seen;
}

async function scanned(s, drives = ['C', 'D', 'E'], months = 12) {
  const seen = await events(s, async (ev, all) => {
    if (ev.event === 'state' && all.length === 1) { const r = await s.api('POST', '/api/scan', { drives, months }); assert.equal(r.status, 200); }
    return ev.event === 'done';
  });
  return seen;
}

after(async () => {
  for (const dir of made) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
});

// ------------------------------------------------------------------ pure parts

describe('request gate', () => {
  const ctx = { token: 'a'.repeat(48), port: 5000 };
  const req = (o) => ({ method: 'GET', url: '/', headers: { host: '127.0.0.1:5000' }, ...o });
  const good = { host: '127.0.0.1:5000', 'x-dc-token': ctx.token };

  test('page needs the token in the address', () => {
    assert.equal(checkRequest(req({ url: '/' }), ctx)?.status, 403);
    assert.equal(checkRequest(req({ url: '/?t=wrong' }), ctx)?.status, 403);
    assert.equal(checkRequest(req({ url: `/?t=${ctx.token}` }), ctx), null);
    assert.equal(checkRequest(req({ url: '/app.js' }), ctx), null);
    assert.equal(checkRequest(req({ url: '/../server.mjs' }), ctx)?.status, 404);
  });
  test('api needs the token header', () => {
    assert.equal(checkRequest(req({ url: '/api/items' }), ctx)?.error, 'token');
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, 'x-dc-token': 'b'.repeat(48) } }), ctx)?.error, 'token');
    assert.equal(checkRequest(req({ url: `/api/items?t=${ctx.token}` }), ctx)?.error, 'token', 'query token is for the event stream only');
    assert.equal(checkRequest(req({ url: '/api/items', headers: good }), ctx), null);
    assert.equal(checkRequest(req({ url: `/api/events?t=${ctx.token}` }), ctx), null);
    assert.equal(checkRequest(req({ method: 'POST', url: `/api/remove?t=${ctx.token}` }), ctx)?.error, 'token');
  });
  test('another site is refused even with the token', () => {
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, origin: 'https://evil.example' } }), ctx)?.error, 'origin');
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, origin: 'http://127.0.0.1:5001' } }), ctx)?.error, 'origin');
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, origin: 'http://127.0.0.1:5000' } }), ctx), null);
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, host: 'evil.example:5000' } }), ctx)?.error, 'host');
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, host: 'localhost:5000' } }), ctx)?.error, 'host');
    assert.equal(checkRequest(req({ url: '/api/items', headers: { ...good, 'sec-fetch-site': 'cross-site' } }), ctx)?.error, 'cross-site');
  });
});

describe('commands behind open and uninstall (built, never run)', () => {
  test('open selects the place, or opens the nearest folder left', () => {
    const there = new Set(['C:/Users/user/AppData/Local/uv/cache', 'D:/게임 모음', 'D:/']);
    const exists = (p) => there.has(p);
    assert.deepEqual(openCommand({ keyPath: 'C:/Users/user/AppData/Local/uv/cache' }, exists).args, ['/select,"C:\\Users\\user\\AppData\\Local\\uv\\cache"']);
    assert.deepEqual(openCommand({ keyPath: 'D:/게임 모음/옛 폴더/a.bin' }, exists).args, ['"D:\\게임 모음"']);
    assert.deepEqual(openCommand({ keyPath: 'D:/gone/deep' }, exists).args, ['"D:\\"']);
    assert.equal(openCommand({ keyPath: 'E:/gone' }, exists), null);
    assert.equal(openCommand({ keyPath: 'rule:browser-cache' }, exists), null);
    assert.equal(openCommand({ keyPath: 'C:/a" & calc & "' }, () => true), null);
    assert.equal(openCommand({ keyPath: 'C:/Users/user/AppData/Local/uv/cache' }, exists).file, 'explorer.exe');
  });
  test('uninstall splits the registry line into program and arguments, steam by app id', () => {
    const there = new Set(['C:/Program Files/App/uninst.exe', 'C:\\Battlestate Games\\Escape from Tarkov\\Uninstall.exe', 'C:\\Odd Dir\\x.exe']);
    const has = (p) => there.has(p);
    const reg = uninstallCommand({ uninstall: { type: 'registry', command: '"C:/Program Files/App/uninst.exe" /S', name: 'App' } }, has);
    assert.deepEqual([reg.shell, reg.file, reg.args, reg.cwd, reg.missing], [true, 'C:/Program Files/App/uninst.exe', '/S', 'C:/Program Files/App', false]);
    // unquoted with spaces (the Tarkov line): cmd /c read it as "C:\Battlestate" before
    const tk = uninstallCommand({ uninstall: { type: 'registry', command: 'C:\\Battlestate Games\\Escape from Tarkov\\Uninstall.exe' } }, has);
    assert.deepEqual([tk.file, tk.args, tk.cwd, tk.missing], ['C:\\Battlestate Games\\Escape from Tarkov\\Uninstall.exe', '', 'C:\\Battlestate Games\\Escape from Tarkov', false]);
    assert.deepEqual(splitCommandLine('C:\\Odd Dir\\x.exe /uninstall now', has), { file: 'C:\\Odd Dir\\x.exe', args: '/uninstall now', missing: false });
    assert.deepEqual(splitCommandLine('MsiExec.exe /X{B0FDA062-7581}', has), { file: 'MsiExec.exe', args: '/X{B0FDA062-7581}', missing: false });
    assert.deepEqual(splitCommandLine('C:\\Gone Dir\\un.exe /q', has), { file: 'C:\\Gone Dir\\un.exe', args: '/q', missing: true });
    assert.equal(splitCommandLine('"C:\\Gone\\un.exe"', has).missing, true);
    assert.equal(splitCommandLine('"', has), null);
    assert.equal(startFailText(1223), '관리자 확인 창에서 거절해 제거 프로그램을 안 켬');
    assert.equal(startFailText(2), '제거 프로그램 파일이 없음');
    assert.deepEqual(uninstallCommand({ uninstall: { type: 'steam', appid: '480' } }).args, ['url.dll,FileProtocolHandler', 'steam://uninstall/480']);
    assert.equal(uninstallCommand({ uninstall: { type: 'steam', appid: '12 & calc' } }), null);
    assert.equal(uninstallCommand({ uninstall: null }), null);
    assert.equal(uninstallCommand({ uninstall: { type: 'registry', command: '  ' } }), null);
  });
  test('starting an uninstaller: ok, or the reason in Korean (PowerShell stood in for, nothing starts)', async () => {
    let seen = null;
    const ps = (out) => async (script, opts) => { seen = opts; if (out instanceof Error) throw out; return out; };
    await startShell({ file: 'C:\\A B\\u.exe', args: '/x', cwd: 'C:\\A B' }, { runPs: ps('ok\r\n') });
    assert.deepEqual(seen.env, { DC_FILE: 'C:\\A B\\u.exe', DC_ARGS: '/x', DC_CWD: 'C:\\A B' });
    await assert.rejects(startShell({ file: 'u.exe' }, { runPs: ps('fail\t1223\tThe operation was canceled by the user.\r\n') }), /관리자 확인 창에서 거절/);
    await assert.rejects(startShell({ file: 'u.exe' }, { runPs: ps('fail\t0\tsomething odd\r\n') }), /제거 프로그램을 못 켬: something odd/);
    await assert.rejects(startShell({ file: 'u.exe' }, { runPs: ps(new Error('powershell exit 1: x')) }), /제거 프로그램을 못 켬: powershell exit 1/);
  });
  test('window: Edge first, Chrome second, own profile, app mode', () => {
    const env = { 'ProgramFiles(x86)': 'C:/PF86', ProgramFiles: 'C:/PF', LOCALAPPDATA: 'C:/LA' };
    const norm = (p) => p.replace(/\\/g, '/');
    assert.equal(norm(findBrowser(env, (p) => norm(p).endsWith('msedge.exe') || norm(p).endsWith('chrome.exe'))), 'C:/PF86/Microsoft/Edge/Application/msedge.exe');
    assert.equal(norm(findBrowser(env, (p) => norm(p) === 'C:/PF/Google/Chrome/Application/chrome.exe')), 'C:/PF/Google/Chrome/Application/chrome.exe');
    assert.equal(findBrowser(env, () => false), null);
    const args = browserArgs('http://127.0.0.1:1/?t=x', 'C:/home/edge-profile');
    assert.ok(args.includes('--app=http://127.0.0.1:1/?t=x'));
    assert.ok(args.includes('--user-data-dir=C:\\home\\edge-profile'));
    assert.ok(args.includes('--window-size=1180,780'));
    assert.ok(!args.some(a => a.startsWith('--headless')));
  });
  test('the page never receives what would be deleted', () => {
    const v = viewItem({ id: 'c-1', category: 'cache', name: 'n', drive: 'C', keyPath: 'C:/k', paths: ['C:/k/a'], size: 5, verdict: 'ok', action: { type: 'command', cmd: 'npm', args: [] }, uninstall: { type: 'registry', command: 'x' }, snapshot: {}, tags: ['t'], note: 'memo' });
    assert.deepEqual(Object.keys(v).sort(), ['actionType', 'admin', 'category', 'count', 'drive', 'guard', 'id', 'keyPath', 'lastUsed', 'name', 'note', 'running', 'selectable', 'size', 'tags', 'tangled', 'uninstall', 'verdict', 'why']);
    assert.equal(v.uninstall, 'registry');
    assert.equal(v.selectable, true);
    assert.equal(viewItem({ id: 'u-1', action: { type: 'uninstall-only' } }).selectable, false);
    assert.equal(viewItem({ id: 'x', verdict: 'weird' }).verdict, 'check', 'unknown verdict is never treated as safe');
  });
});

// ------------------------------------------------------------------ running server

describe('server with the fake backend', () => {
  let s;
  before(async () => { s = await start(); });
  after(async () => { await s.stop(); });

  test('start line, loopback only, lock file', () => {
    assert.equal(s.info.host, '127.0.0.1');
    assert.match(s.info.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{48}$/);
    assert.equal(s.info.pid, s.child.pid);
    const lock = JSON.parse(fs.readFileSync(path.join(s.home, 'server.lock'), 'utf8'));
    assert.equal(lock.pid, s.child.pid);
    assert.equal(lock.port, s.info.port);
    assert.ok(!JSON.stringify(lock).includes(s.info.token), 'token is not written to disk');
  });

  test('gate on the real socket', async () => {
    assert.equal((await fetch(s.base + '/')).status, 403);
    const page = await fetch(s.info.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(await page.text(), /<title>드라이브 정리<\/title>/);
    assert.equal((await fetch(s.base + '/app.js')).status, 200);
    assert.equal((await fetch(s.base + '/style.css')).status, 200);
    assert.equal((await fetch(s.base + '/api/drives')).status, 403);
    assert.equal((await s.api('GET', '/api/drives', null, { 'x-dc-token': 'nope' })).status, 403);
    assert.equal((await s.api('GET', '/api/drives', null, { origin: 'https://evil.example' })).status, 403);
    assert.equal(await raw(s.info.port, { p: '/api/drives', headers: { host: `evil.example:${s.info.port}`, 'x-dc-token': s.info.token } }), 403);
    assert.equal(await raw(s.info.port, { p: '/api/drives', headers: { host: `127.0.0.1:${s.info.port}`, 'x-dc-token': s.info.token } }), 200);
    assert.equal((await s.api('GET', '/api/nothing')).status, 404);
  });

  test('drives: fixed checked, removable unchecked, last checks remembered', async () => {
    let d = (await s.api('GET', '/api/drives')).body;
    assert.deepEqual(d.drives.map(x => [x.letter, x.checked]), [['C', true], ['D', true], ['E', true], ['F', false]]);
    assert.equal(d.recycleCheck, true);
    assert.equal(d.elevated, false);
    await s.api('POST', '/api/settings', { drives: { F: true, D: false, 'bad key': true }, recycleCheck: false });
    d = (await s.api('GET', '/api/drives')).body;
    assert.deepEqual(d.drives.map(x => [x.letter, x.checked]), [['C', true], ['D', false], ['E', true], ['F', true]]);
    assert.equal(d.recycleCheck, false);
    const saved = JSON.parse(fs.readFileSync(path.join(s.home, 'settings.json'), 'utf8'));
    assert.deepEqual(saved, { drives: { F: true, D: false }, recycleCheck: false });
    await s.api('POST', '/api/settings', { drives: { F: false, D: true }, recycleCheck: true });
  });

  test('scan: progress for every category, walk detail, items, done', async () => {
    const seen = await scanned(s);
    assert.equal(seen[0].event, 'state');
    assert.equal(seen[0].data.state, 'idle');
    const progress = seen.filter(e => e.event === 'progress').map(e => e.data);
    for (const c of CATEGORIES) {
      assert.ok(progress.some(p => p.progress[c].state === 'running'), `${c} running`);
      assert.equal(progress.at(-1).progress[c].state, 'done', `${c} done`);
    }
    assert.ok(progress.some(p => p.walk === 'D 41만 개'));
    assert.ok(seen.some(e => e.event === 'items' && e.data.items.length > 0));
    const done = seen.at(-1).data;
    assert.equal(done.state, 'done');
    assert.equal(done.walk, null);
    assert.equal(done.items.length, 29);
    assert.deepEqual(done.items.map(i => i.size), done.items.map(i => i.size).sort((a, b) => b - a), 'largest first');
    assert.deepEqual([...new Set(done.items.map(i => i.category))].sort(), [...CATEGORIES].sort());
    assert.ok(done.items.every(i => !('paths' in i) && !('action' in i) && !('snapshot' in i)));
    assert.equal(done.items.find(i => i.name === 'Discord 캐시').running, true);
    assert.equal(done.items.find(i => i.name.startsWith('Unity')).selectable, false);
    assert.deepEqual(s.calls().find(c => c.call === 'createScan'), { call: 'createScan', drives: ['C', 'D', 'E'], months: 12 });
    const again = (await s.api('GET', '/api/items')).body;
    assert.equal(again.items.length, 29);
  });

  test('months re-counts without a new scan', async () => {
    const scans = s.calls().filter(c => c.call === 'createScan').length;
    const six = (await s.api('POST', '/api/months', { months: 6 })).body;
    assert.equal(six.months, 6);
    assert.equal(six.items.filter(i => i.category === 'unused').length, 4);
    const two = (await s.api('POST', '/api/months', { months: 24 })).body;
    assert.equal(two.items.filter(i => i.category === 'unused').length, 1);
    const fifteen = (await s.api('POST', '/api/months', { months: 15 })).body;
    assert.equal(fifteen.months, 15);
    assert.equal(fifteen.items.filter(i => i.category === 'unused').length, 2, 'own value: 18 and 26 months old stay, 8 and 14 go');
    assert.equal((await s.api('POST', '/api/months', { months: 9 })).body.items.filter(i => i.category === 'unused').length, 3);
    for (const bad of [0, 121, 7.5, -3, null]) {
      const r = await s.api('POST', '/api/months', { months: bad });
      assert.equal(r.status, 200); assert.equal(r.body.refused, 'period', `months ${bad}`);
    }
    for (const bad of ['0d', '3651d', '121', '121m', 'abc', '1.5d', '45x', '', '45d5', '45 d 5'])
      assert.equal((await s.api('POST', '/api/months', { period: bad })).body.refused, 'period', `period ${bad}`);
    assert.equal((await s.api('POST', '/api/months', { period: '45', unit: '__proto__' })).body.period, '45m', 'an odd unit means months');
    await s.api('POST', '/api/months', { months: 9 });
    assert.equal((await s.api('GET', '/api/items')).body.period, '9m', 'a refused value changes nothing');
    // days: 45 days is about 1.5 months, every unused row (8, 14, 18, 26 months) stays; 500 days is about 16.4 months
    const days = (await s.api('POST', '/api/months', { period: '45d' })).body;
    assert.equal(days.period, '45d');
    assert.equal(days.items.filter(i => i.category === 'unused').length, 4);
    assert.equal((await s.api('POST', '/api/months', { period: '500일' })).body.items.filter(i => i.category === 'unused').length, 2);
    assert.equal((await s.api('POST', '/api/months', { period: '500', unit: 'd' })).body.period, '500d', 'a bare number takes the unit sent with it');
    assert.equal((await s.api('POST', '/api/months', { period: ' 3 개월 ' })).body.period, '3m');
    assert.ok(Math.abs(s.calls().filter(c => c.call === 'setMonths').find(c => c.months < 2).months - 45 / 30.44) < 1e-9, 'the finders get days as months');
    await s.api('POST', '/api/months', { months: 12 });
    assert.equal(s.calls().filter(c => c.call === 'createScan').length, scans);
  });

  test('keep: the row leaves the list, the place joins the keep list, and can be freed again', async () => {
    const items = (await s.api('GET', '/api/items')).body.items;
    const target = items.find(i => i.name === 'Overwolf 캐시');
    const out = await s.api('POST', '/api/keep', { id: target.id });
    assert.equal(out.status, 200);
    assert.ok(!out.body.items.some(i => i.id === target.id));
    assert.deepEqual(out.body.keep.at(-1), { key: target.keyPath, label: 'Overwolf 캐시' });
    assert.equal((await s.api('GET', '/api/keep')).body.keep.length, 8);
    assert.ok(s.calls().some(c => c.call === 'drop' && c.ids.includes(target.id)));
    assert.equal((await s.api('POST', '/api/keep', { id: 'no-such' })).status, 404);
    const freed = await s.api('DELETE', '/api/keep', { key: target.keyPath });
    assert.equal(freed.body.keep.length, 7);
    assert.equal((await s.api('DELETE', '/api/keep', {})).status, 400);
  });

  test('keep by path: a folder typed in hides the rows at or below it; bad paths answer why', async () => {
    const items = (await s.api('GET', '/api/items')).body.items;
    const target = items.find(i => i.category === 'unused');
    const folder = target.keyPath.replace(/\/[^/]+$/, '');            // the folder above the row
    const out = await s.api('POST', '/api/keep', { path: folder.replace(/\//g, '\\') + '\\' });
    assert.equal(out.status, 200);
    assert.equal(out.body.added, true);
    assert.equal(out.body.key, folder, 'back slashes and the trailing one are normalised');
    assert.ok(out.body.keep.some(k => k.key === folder));
    assert.ok(!out.body.items.some(i => i.id === target.id), 'the row below the folder left the list');
    assert.ok(!(await s.api('GET', '/api/items')).body.items.some(i => i.id === target.id));
    assert.equal((await s.api('POST', '/api/keep', { path: folder })).body.added, false, 'a second time: already there');
    assert.deepEqual(await s.api('POST', '/api/keep', { path: 'fake/rel' }).then(r => [r.status, r.body.refused, r.body.keep.length]), [200, 'not-local', 8]);
    assert.deepEqual(await s.api('POST', '/api/keep', { path: 'D:/missing/here' }).then(r => [r.status, r.body.refused]), [200, 'missing']);
    await s.api('DELETE', '/api/keep', { key: folder });
    assert.ok((await s.api('GET', '/api/items')).body.items.some(i => i.id === target.id), 'freed again: the row is back');
    assert.equal((await s.api('GET', '/api/keep')).body.keep.length, 7);
  });

  test('folder picker and Explorer menu go through the backend', async () => {
    assert.deepEqual((await s.api('POST', '/api/keep/pick')).body, { path: null });
    assert.ok(s.calls().some(c => c.call === 'pickFolder'));
    assert.equal((await s.api('GET', '/api/shell-menu')).body.state, 'off');
    assert.equal((await s.api('POST', '/api/shell-menu')).body.state, 'on');
    assert.equal((await s.api('GET', '/api/shell-menu')).body.state, 'on');
    assert.equal((await s.api('DELETE', '/api/shell-menu')).body.state, 'off');
    assert.deepEqual(s.calls().filter(c => c.call === 'menuOn' || c.call === 'menuOff').map(c => c.call), ['menuOn', 'menuOff']);
  });

  test('preview: counts, apps that are open, rows the recycle bin cannot take', async () => {
    const items = (await s.api('GET', '/api/items')).body.items;
    const id = (name) => items.find(i => i.name === name).id;
    const ids = [id('Discord 캐시'), id('폴더 안 1년 넘은 파일 46개'), id('게임 에뮬레이터 남은 부품'), id('카드 게임 남은 폴더'), id('NVIDIA 앱 로그 539개'), id('Unity 6000.6.7f1 에디터'), 'no-such'];
    const pre = (await s.api('POST', '/api/preview', { ids, recycleCheck: true })).body;
    assert.equal(pre.count, 4);
    assert.equal(pre.checkCount, 3);
    assert.equal(pre.adminCount, 1);
    assert.deepEqual(pre.running, [id('Discord 캐시')]);
    assert.deepEqual(pre.noRecycle.map(n => n.reason).sort(), ['not-supported', 'over-quota']);
    assert.ok(!pre.ids.includes(id('Unity 6000.6.7f1 에디터')), 'a program row is never part of a delete');
    assert.ok(!pre.ids.includes('no-such'));
    const direct = (await s.api('POST', '/api/preview', { ids, recycleCheck: false })).body;
    assert.deepEqual(direct.noRecycle, []);
  });

  test('remove: passes the choices on, drops finished rows, reports the rest', async () => {
    const items = (await s.api('GET', '/api/items')).body.items;
    const id = (name) => items.find(i => i.name === name).id;
    const over = id('폴더 안 1년 넘은 파일 46개'), usb = id('게임 에뮬레이터 남은 부품');
    const ids = [id('npm 패키지 캐시'), id('NVIDIA 셰이더 캐시'), id('슈팅 게임 남은 폴더'), id('카드 게임 남은 폴더'), over, usb, id('Discord 캐시'), id('Sample Playtest')];
    assert.equal((await s.api('POST', '/api/remove', { ids: [] })).status, 400);
    assert.equal((await s.api('POST', '/api/remove', { ids: [id('Sample Playtest')] })).status, 400, 'program rows alone are nothing to delete');
    const out = await s.api('POST', '/api/remove', { ids, recycleCheck: true, overQuota: { [over]: 'delete', [usb]: 'skip', other: 'format-c' } });
    assert.equal(out.status, 200);
    const call = s.calls().filter(c => c.call === 'remove').at(-1);
    assert.deepEqual(call.overQuota, { [over]: 'delete', [usb]: 'skip' });
    assert.equal(call.recycleCheck, true);
    assert.ok(!call.ids.includes(id('Sample Playtest')));
    assert.equal(call.ids.length, 7);
    const r = out.body;
    assert.deepEqual(r.done.sort(), [id('npm 패키지 캐시'), id('카드 게임 남은 폴더'), over].sort());
    assert.deepEqual(r.skipped.map(x => x.reason).sort(), ['changed', 'locked', 'running']);
    assert.ok(r.freed > 0 && r.recycled > 0);
    assert.deepEqual(r.unverified.map(u => [u.id, u.files]), [[id('카드 게임 남은 폴더'), 3]], 'files that left no Recycle Bin record are passed on');
    assert.ok(r.unverified[0].size > 0);
    assert.equal(r.logFile, 'C:/fake/drive-clean/log.tsv');
    // free space before and after, only for the drives the asked rows are on, in letter order
    assert.deepEqual(r.space.map(x => x.letter), ['C', 'D', 'E']);
    const gb = 1024 ** 3, gain = Object.fromEntries(r.space.map(x => [x.letter, x.after - x.before]));
    assert.equal(r.space[0].before, 86 * gb);
    assert.equal(gain.C, Math.round(6.9 * gb) + Math.round(Math.round(12.8 * gb) * 0.9), 'deleted outright: npm cache and the part of the locked row that went');
    assert.equal(gain.D, Math.round(41.6 * gb), 'the over-quota row was deleted outright; the row sent to the Recycle Bin gives nothing back yet');
    assert.equal(gain.E, 0, 'a row that was skipped frees nothing');
    assert.equal(gain.C + gain.D + gain.E, r.freed, 'the free space that came back is the amount reported as freed');
    const asked = s.calls().filter(c => c.call === 'freeSpace').slice(-2);
    assert.deepEqual(asked.map(c => c.letters), [['C', 'D', 'E'], ['C', 'D', 'E']]);
    const drives = (await s.api('GET', '/api/drives')).body.drives;
    assert.equal(drives.find(d => d.letter === 'C').free, r.space[0].after, 'the drive list shows the new free space');
    const left = (await s.api('GET', '/api/items')).body.items;
    assert.equal(left.length, items.length - 3);
    for (const gone of r.done) assert.ok(!left.some(i => i.id === gone));
    assert.ok(left.some(i => i.id === usb), 'a skipped row stays');
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, 'settings.json'), 'utf8')).recycleCheck, true);
  });

  test('remove: free space comes per drive in letter order, whatever order the rows were asked in', async () => {
    const items = (await s.api('GET', '/api/items')).body.items;
    const id = (name) => items.find(i => i.name === name).id;
    const out = await s.api('POST', '/api/remove', { ids: [id('타르코프 실행 로그 301개'), id('휴지통 428개'), id('pip 패키지 캐시')] });   // E, D, C
    assert.equal(out.status, 200);
    const gb = 1024 ** 3;
    assert.deepEqual(out.body.space.map(x => [x.letter, x.after - x.before]), [['C', Math.round(2.8 * gb)], ['D', Math.round(8.1 * gb)], ['E', Math.round(1.8 * gb)]]);
  });

  test('while the scan runs: rows of a finished category can be removed, rows of the others wait', async () => {
    const s = await start({ FAKE_DELAY: '1200' });
    try {
      const look = async () => (await s.api('GET', '/api/items')).body;
      const until = async (ok, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(10)) { const snap = await look(); if (ok(snap)) return snap; } assert.fail('never came'); };
      assert.equal((await s.api('POST', '/api/scan', { drives: ['C', 'D', 'E'], months: 12 })).status, 200);

      // cache rows are listed, the cache finder has not said it is through
      let snap = await until(x => x.items.some(i => i.category === 'cache'));
      assert.equal(snap.state, 'scanning');
      assert.notEqual(snap.progress.cache.state, 'done');
      const id = (name) => snap.items.find(i => i.name === name).id;
      const early = await s.api('POST', '/api/remove', { ids: [id('npm 패키지 캐시')] });
      assert.deepEqual([early.status, early.body.error], [409, 'scan not finished']);
      assert.equal(s.calls().filter(c => c.call === 'remove').length, 0);

      // cache is through, installer rows are listed but not through: of the two asked only the cache row goes
      snap = await until(x => x.progress.cache.state === 'done' && x.items.some(i => i.category === 'installer'));
      assert.equal(snap.state, 'scanning');
      assert.notEqual(snap.progress.installer.state, 'done');
      const cacheRow = id('npm 패키지 캐시'), waiting = snap.items.find(i => i.category === 'installer' && i.selectable).id;
      const mid = await s.api('POST', '/api/remove', { ids: [waiting, cacheRow] });
      assert.equal(mid.status, 200);
      assert.deepEqual(mid.body.done, [cacheRow]);
      assert.deepEqual(s.calls().filter(c => c.call === 'remove').at(-1).ids, [cacheRow], 'the backend never saw the row that was not ready');
      const after = await look();
      assert.equal(after.state, 'scanning', 'the scan went on');
      // the category the row left is counted again at once, and it is still through
      const gone = snap.items.find(i => i.id === cacheRow);
      assert.deepEqual([after.progress.cache.state, after.progress.cache.count, after.progress.cache.size],
        ['done', snap.progress.cache.count - 1, snap.progress.cache.size - gone.size]);

      // the scan ends: the removed row stays away, the row that waited is still there and can go now
      snap = await until(x => x.state === 'done', 15000);
      assert.equal(snap.stopped, false);
      assert.ok(!snap.items.some(i => i.id === cacheRow));
      assert.ok(snap.items.some(i => i.id === waiting));
      assert.ok(snap.items.some(i => i.category === 'duplicate'), 'later finders still ran');
      assert.equal((await s.api('POST', '/api/remove', { ids: [waiting] })).status, 200);
    } finally { await s.stop(); }
  });

  test('stop: the scan ends where it is, what was found stays and can be removed, a new scan starts clean', async () => {
    const s = await start({ FAKE_DELAY: '300' });
    try {
      const look = async () => (await s.api('GET', '/api/items')).body;
      const until = async (ok, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(10)) { const snap = await look(); if (ok(snap)) return snap; } assert.fail('never came'); };
      assert.deepEqual([(await s.api('POST', '/api/stop')).status, (await s.api('POST', '/api/stop')).body.error], [409, 'not scanning'], 'nothing to stop before a scan');
      assert.equal((await s.api('POST', '/api/scan', { drives: ['C', 'D', 'E'], months: 12 })).status, 200);
      await until(x => x.progress.log?.state === 'done');

      const stopped = await s.api('POST', '/api/stop');
      assert.equal(stopped.status, 200);
      assert.deepEqual([stopped.body.state, stopped.body.stopped, stopped.body.walk], ['done', true, null]);
      assert.deepEqual([stopped.body.progress.cache.state, stopped.body.progress.unused.state, stopped.body.progress.duplicate.state], ['done', 'stopped', 'stopped']);
      assert.equal(stopped.body.progress.temp.state, 'stopped', 'the finder that was at work when the stop came');
      assert.ok(stopped.body.items.some(i => i.category === 'cache') && stopped.body.items.some(i => i.category === 'log'));
      assert.ok(!stopped.body.items.some(i => ['unused', 'duplicate'].includes(i.category)));
      assert.equal(s.calls().filter(c => c.call === 'cancel').length, 1);
      assert.equal((await s.api('POST', '/api/stop')).status, 409, 'already stopped');

      // long after the stop nothing has moved: no late rows, no late "done" that would wipe the stop
      await sleep(1500);
      const later = await look();
      assert.deepEqual([later.state, later.stopped, later.progress.unused.state], ['done', true, 'stopped']);
      assert.equal(later.progress.temp.state, 'stopped', 'the cut-short finder said "over" after the stop: that is not "through"');
      assert.deepEqual(later.items.map(i => i.id), stopped.body.items.map(i => i.id));
      assert.equal((await s.api('POST', '/api/months', { months: 6 })).status, 409, 'nothing to re-count: the unused finder never ran');

      const row = later.items.find(i => i.name === 'pip 패키지 캐시');
      const out = await s.api('POST', '/api/remove', { ids: [row.id] });
      assert.equal(out.status, 200);
      assert.deepEqual(out.body.done, [row.id]);

      assert.equal((await s.api('POST', '/api/scan', { drives: ['C', 'D', 'E'], months: 12 })).status, 200);
      const again = await until(x => x.state === 'done' && x.seq > later.seq, 15000);
      assert.equal(again.stopped, false);
      assert.ok(again.items.some(i => i.category === 'unused') && again.items.some(i => i.category === 'duplicate'));
      assert.ok(Object.values(again.progress).every(p => p.state === 'done'));
    } finally { await s.stop(); }
  });

  test('second start for the same home folder leaves at once', async () => {
    const two = launch(s.home);
    const line = await two.firstLine;
    assert.deepEqual(line, { already: true, pid: s.child.pid, port: s.info.port });
    assert.equal(await two.exited, 0);
    assert.equal((await fetch(s.base + '/api/ping')).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, 'server.lock'), 'utf8')).pid, s.child.pid);
  });

  test('quit ends the process and removes the lock', async () => {
    await s.api('POST', '/api/quit');
    assert.equal(await Promise.race([s.exited, sleep(4000).then(() => 'still running')]), 0);
    assert.equal(fs.existsSync(path.join(s.home, 'server.lock')), false);
  });
});

describe('other starts', () => {
  test('read-only server refuses to delete', async () => {
    const s = await start({ DRIVE_CLEAN_READONLY: '1' });
    try {
      await scanned(s, ['C']);
      const items = (await s.api('GET', '/api/items')).body.items;
      const out = await s.api('POST', '/api/remove', { ids: [items[0].id] });
      assert.equal(out.status, 403);
      assert.equal(s.calls().filter(c => c.call === 'remove').length, 0);
    } finally { await s.stop(); }
  });

  test('remove still answers when the free space cannot be read: the drives are just left out', async () => {
    const s = await start({ FAKE_FREE_FAIL: '1' });
    try {
      await scanned(s, ['C']);
      const items = (await s.api('GET', '/api/items')).body.items;
      const target = items.find(i => i.name === 'pip 패키지 캐시');
      const out = await s.api('POST', '/api/remove', { ids: [target.id] });
      assert.equal(out.status, 200);
      assert.deepEqual(out.body.done, [target.id]);
      assert.equal(out.body.freed, target.size);
      assert.deepEqual(out.body.space, []);
      assert.equal(s.calls().filter(c => c.call === 'freeSpace').length, 2, 'asked before and after all the same');
      assert.equal((await s.api('POST', '/api/remove', { ids: [items.find(i => i.name === 'Overwolf 캐시').id] })).status, 200, 'the delete lock was let go');
    } finally { await s.stop(); }
  });

  test('the server leaves after the page is gone (idle rule), not before a page ever came', async () => {
    const s = await start({ DRIVE_CLEAN_IDLE_MS: '300' });
    try {
      await sleep(700);
      assert.equal(s.child.exitCode, null, 'no page yet: keeps waiting');
      await events(s, () => true);                     // connect, read the first event, disconnect
      assert.equal(await Promise.race([s.exited, sleep(4000).then(() => 'still running')]), 0);
      assert.equal(fs.existsSync(path.join(s.home, 'server.lock')), false);
    } finally { await s.stop(); }
  });

  test('a delete in flight is finished and answered before the server leaves', async () => {
    const s = await start({ FAKE_DELAY: '150' });
    try {
      await scanned(s);
      const items = (await s.api('GET', '/api/items')).body.items;
      const ids = items.filter(i => i.verdict === 'ok' && !i.running && i.selectable).slice(0, 4).map(i => i.id);
      assert.equal(ids.length, 4);
      const removing = s.api('POST', '/api/remove', { ids });        // 4 rows x 150ms
      await sleep(100);
      assert.equal((await s.api('POST', '/api/quit')).status, 200);  // the window was closed mid-delete
      await sleep(300);
      assert.equal(s.child.exitCode, null, 'still running while the delete runs');
      assert.equal(fs.existsSync(path.join(s.home, 'server.lock')), true);
      const out = await removing;
      assert.equal(out.status, 200);
      assert.ok(out.body.done.length >= 1);
      assert.equal(out.body.done.length + out.body.skipped.length, 4, 'every row was handled');
      assert.equal(await Promise.race([s.exited, sleep(4000).then(() => 'still running')]), 0);
      assert.equal(fs.existsSync(path.join(s.home, 'server.lock')), false);
    } finally { await s.stop(); }
  });

  test('the page going away mid-delete does not end the server until the delete is done', async () => {
    const s = await start({ FAKE_DELAY: '150', DRIVE_CLEAN_IDLE_MS: '100' });
    try {
      let removing;
      await events(s, async (ev, all) => {
        if (ev.event === 'state' && all.length === 1) await s.api('POST', '/api/scan', { drives: ['C', 'D', 'E'], months: 12 });
        if (ev.event !== 'done') return false;
        const ids = ev.data.items.filter(i => i.verdict === 'ok' && !i.running && i.selectable).slice(0, 4).map(i => i.id);
        removing = s.api('POST', '/api/remove', { ids });
        await sleep(60);
        return true;                                                 // the page disconnects here, delete still running
      });
      await sleep(350);                                              // idle time (100ms) has passed
      assert.equal(s.child.exitCode, null, 'idle rule waits for the delete');
      const out = await removing;
      assert.equal(out.status, 200);
      assert.equal(await Promise.race([s.exited, sleep(4000).then(() => 'still running')]), 0, 'and ends once it is done');
    } finally { await s.stop(); }
  });

  test('the period is kept per PC: a new start shows it, a scan without one uses it, a broken value falls back to 12', async () => {
    const home = newHome();
    let a = await start({}, home);
    try {
      assert.equal((await a.api('GET', '/api/drives')).body.months, 12, 'nothing saved yet: default');
      await scanned(a, ['C'], 12);
      assert.equal((await a.api('POST', '/api/months', { period: '45d' })).status, 200);
    } finally { await a.stop(); }
    const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
    assert.equal(saved().period, '45d');
    a = await start({}, home);
    try {
      assert.equal((await a.api('GET', '/api/drives')).body.period, '45d', 'the saved value comes back after a restart');
      assert.equal((await a.api('POST', '/api/scan', { drives: ['C'] })).body.period, '45d', 'a scan without a period uses the saved one');
      assert.equal((await a.api('POST', '/api/scan', { drives: ['C'], months: 30 })).body.period, '30m');
      await a.api('POST', '/api/settings', { period: '40m', recycleCheck: true });
    } finally { await a.stop(); }
    assert.equal(saved().period, '30m', 'a scan with a period saves it, the settings route does not');
    // the older whole-month form still reads, and is written as a period from then on
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ drives: {}, recycleCheck: true, months: 15 }));
    a = await start({}, home);
    try {
      assert.equal((await a.api('GET', '/api/drives')).body.period, '15m');
      await a.api('POST', '/api/settings', { recycleCheck: true });
    } finally { await a.stop(); }
    assert.deepEqual(saved(), { drives: {}, recycleCheck: true, period: '15m' });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ ...saved(), period: 'x' }));
    a = await start({}, home);
    try { assert.equal((await a.api('GET', '/api/drives')).body.period, '12m'); } finally { await a.stop(); }
  });

  test('a lock file left by a dead process does not block the start', async () => {
    const home = newHome();
    fs.writeFileSync(path.join(home, 'server.lock'), JSON.stringify({ pid: 999999, port: 1 }));
    const s = await start({}, home);
    try {
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'server.lock'), 'utf8')).pid, s.child.pid);
    } finally { await s.stop(); }
  });

  test('a missing backend still gives a page and says why', async () => {
    const s = await start({ DRIVE_CLEAN_BACKEND: path.join(HERE, 'no-such-backend.mjs') });
    try {
      assert.equal((await fetch(s.info.url)).status, 200);
      const d = await s.api('GET', '/api/drives');
      assert.equal(d.status, 500);
      assert.match(d.body.error, /no-such-backend/);
    } finally { await s.stop(); }
  });
});
