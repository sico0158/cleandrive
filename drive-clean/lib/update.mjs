// update.mjs — finds a newer release, downloads and checks it, and hands it to swap.mjs. Nothing is downloaded or replaced
// unless the user pressed a button; the only thing that happens by itself is the look for a newer version at the start.
//
// State folder: <home>/updates
//   state.json      { checkedAt, status, latest, assets, snoozeVer, snoozeUntil }
//   dl/             download in progress (emptied at the start)       stage-<n>/  unpacked, being checked
//   staged/<v>/     checked and self-tested, waits for "다시 시작"      helper/     node.exe and swap.mjs while a swap runs
//   pending.json, swap.json, last-swap.json, swap.log                  see swap.mjs (a copy of swap.json lies in .update-prev)
//
// Phases: idle, available, downloading, verifying, ready, applying, error
// Tests: DRIVE_CLEAN_UPDATE_API (address in place of https://api.github.com), DRIVE_CLEAN_UPDATE_HOSTS (see update-net.mjs),
//   DRIVE_CLEAN_UPDATE_NO_BOOT=1 (no look at the start)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { toolDir } from './paths.mjs';
import { runPowerShell } from './recycle.mjs';
import { normProxy, proxyHasLogin, maskProxy, resolveProxy, request, download } from './update-net.mjs';
import { hashOfText, extractZip } from './update-zip.mjs';
import { EXE_NAME, PREV, checkTree, helperBusy, isDir, isFile, mkerr, nodeOf, readJson, recordOf, retry, rmTree, samePath, selfTest, sha256Of, sweep, tidyBackups, unfinished as notUndone, writeJson } from '../swap.mjs';

export const NAME = 'cleandrive', PLATFORM = 'win-x64';
const CHECK_EVERY = 6 * 3600 * 1000, SNOOZE = 3 * 24 * 3600 * 1000, CHECK_MS = 5000, MAX_ZIP = 200 * 1024 ** 2;
const MOVING = ['downloading', 'verifying', 'applying'];

// ---------------------------------------------------------------- versions

const VER = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const isVersion = (v) => typeof v === 'string' && VER.test(v);
export function compareVersions(a, b) {
  const x = VER.exec(a).slice(1).map(Number), y = VER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** A GitHub release that can be installed → { version, zip, sum, size }, or null (draft, prerelease, other tag, files missing). */
export function readRelease(j) {
  if (!j || j.draft || j.prerelease || typeof j.tag_name !== 'string' || !j.tag_name.startsWith('v')) return null;
  const version = j.tag_name.slice(1);
  if (!isVersion(version)) return null;
  const zipName = `${NAME}-${version}-${PLATFORM}.zip`;
  const get = (n) => (Array.isArray(j.assets) ? j.assets : []).find(a => a && a.name === n && typeof a.browser_download_url === 'string');
  const zip = get(zipName), sum = get(`${zipName}.sha256`);
  if (!zip || !sum) return null;
  return { version, zip: zip.browser_download_url, sum: sum.browser_download_url, size: Number(zip.size) || 0 };
}

// ---------------------------------------------------------------- words

const NET_TEXT = { offline: '인터넷 연결 없음', timeout: '응답 없음', ratelimit: '요청 한도 초과', notfound: '릴리스 없음', cert: '인증서 오류', badresponse: '응답 오류', none: '설치 가능한 릴리스 없음' };
const ERR_TEXT = { EHOST: '허용되지 않은 다운로드 주소', EREDIRECT: '허용되지 않은 다운로드 주소', ETOOBIG: '파일 크기 초과', EHASH: 'SHA-256 불일치', ENOHASH: '.sha256 파일 없음',
  EZIP: '압축 파일 오류', EZIPNAME: '압축 파일 오류', ETAR: '압축 해제 실패', EPACKAGE: '패키지 내용 오류', ESAME: '현재와 같은 버전', EVERSION: '버전 불일치', ESELFTEST: '새 버전 자가 점검 실패', ENOSPC: '디스크 공간 부족' };
const SWAP_TEXT = { running: '실행 중인 창이 닫히지 않음', unfinished: '중단된 업데이트가 남아 있음', staged: '업데이트 파일 손상', package: '프로그램 폴더의 파일 목록 없음', conflict: '같은 이름의 파일이 이미 있음',
  backup: '이전 버전 백업 실패', copy: '파일 교체 실패', selftest: '새 버전 자가 점검 실패', interrupted: '업데이트가 중단됨', restore: '이전 버전 복구 실패 · 다시 설치 필요', error: '파일 교체 실패' };

/** What kept a request from working, as a status. */
export function statusOf(e) {
  const c = String(e?.code || '');
  if (c === 'ETIMEDOUT' || c === 'ESOCKETTIMEDOUT') return 'timeout';
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL/.test(c)) return 'cert';
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ECONNABORTED', 'EPIPE', 'ENET', 'ERR_PROXY_TUNNEL'].includes(c)) return 'offline';
  return 'badresponse';
}
const errorText = (e) => {
  if (ERR_TEXT[e?.code]) return ERR_TEXT[e.code];
  if (e?.code === 'EHTTP') return e.status === 404 ? '다운로드 파일 없음' : `다운로드 실패 (HTTP ${e.status})`;
  const s = statusOf(e);
  return s === 'badresponse' ? '업데이트 파일 처리 실패' : NET_TEXT[s];
};
export function swapText(r) {
  if (!r || r.ok) return '';
  const why = SWAP_TEXT[r.reason] || '파일 교체 실패';
  return why + (r.reason === 'conflict' && r.detail ? `: ${r.detail}` : '') + (r.rolledBack ? ` · ${r.from} 버전으로 복구됨` : '');
}

// The Windows file picker, on top of other windows. → the chosen file or '' when closed.
const PICK_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.FormBorderStyle = 'None'; $owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Filter = 'Zip (*.zip)|*.zip'; $d.Title = $env:DC_TITLE; $d.CheckFileExists = $true
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }
$owner.Close()
`;
const pickZip = async () => (await runPowerShell(PICK_PS, { env: { DC_TITLE: '업데이트 파일 선택' }, timeoutMs: 10 * 60 * 1000 })).trim();

// ---------------------------------------------------------------- this copy of the program

/** { root, version, repo, packaged } — packaged: unpacked from a release (version.json and files.json next to drive-clean/). */
export function thisPackage(root = path.dirname(toolDir())) {
  const v = readJson(path.join(root, 'version.json'));
  const packaged = v?.name === NAME && isVersion(v.version) && isFile(path.join(root, 'files.json')) && isFile(path.join(root, 'drive-clean', 'server.mjs'));
  return { root, version: packaged ? v.version : '', repo: packaged && /^[\w.-]+\/[\w.-]+$/.test(v.repo || '') ? v.repo : '', packaged };
}

function canWrite(dir) {
  const probe = path.join(dir, `.update-probe-${process.pid}`);
  try { fs.writeFileSync(probe, ''); fs.unlinkSync(probe); return true; } catch { return false; }
}

// ---------------------------------------------------------------- the updater

/**
 * home: state folder · busy(): why the program cannot be replaced right now, or '' · removing(): a delete is running
 * settings(): { auto, proxy } · saveSettings({ auto, proxy }) · changed(snapshot): told on every change · quit(): end the server
 * Every action gives the snapshot back or throws an error with { status, error, message } for the page.
 */
export function createUpdater({ home, busy, removing, settings, saveSettings, changed = () => {}, quit, log = () => {}, env = process.env, pkg = thisPackage(), pick = pickZip, launch = startHelper }) {
  const U = path.join(home, 'updates'), at = (...n) => path.join(U, ...n);
  const api = env.DRIVE_CLEAN_UPDATE_API || 'https://api.github.com';
  const u = { phase: 'idle', checking: false, error: '', staged: '', target: '', got: 0, total: 0, abort: null };
  let state = readJson(at('state.json'), {}) || {};

  const refuse = (status, error, message) => { throw Object.assign(new Error(error), { status, error, text: message }); };
  const saveState = (patch) => { state = { ...state, ...patch }; try { writeJson(at('state.json'), state); } catch (e) { log(`update state: ${e.message}`); } };
  const release = () => (state.release && isVersion(state.release.version) ? state.release : null);
  const hasNew = () => pkg.packaged && !!release() && compareVersions(release().version, pkg.version) > 0;
  const result = () => {
    // a swap that was cut off and is not undone: said until it is
    const m = fs.existsSync(recordOf(pkg.root)) ? { ...readJson(recordOf(pkg.root)), pkgDir: pkg.root } : readJson(at('swap.json'));
    if (m) return { ok: false, action: m.action, from: m.from, to: m.to, rolledBack: false, open: true, message: samePath(m.pkgDir, pkg.root) ? SWAP_TEXT.restore : `다른 폴더의 업데이트가 중단됨: ${m.pkgDir}` };
    const r = readJson(at('last-swap.json'));
    return r && !r.acked ? { ok: !!r.ok, action: r.action, from: r.from, to: r.to, rolledBack: !!r.rolledBack, message: swapText(r) } : null;
  };
  const prevVersion = () => {
    const d = path.join(pkg.root, PREV), v = readJson(path.join(d, 'version.json'));
    return pkg.packaged && v?.name === NAME && isVersion(v.version) && v.version !== pkg.version && isFile(path.join(d, 'files.json')) ? v.version : '';
  };
  const unfinished = () => notUndone(home, pkg.root);

  let count = 0;
  function snapshot() {
    const rel = release(), fresh = hasNew();
    const about = u.phase === 'ready' ? u.staged : fresh ? rel.version : '';
    const snoozed = !!about && state.snoozeVer === about && Date.now() < (state.snoozeUntil || 0);
    const phase = u.phase === 'idle' && fresh ? 'available' : u.phase;
    return {
      n: ++count,              // an answer and an event can overtake each other: the page keeps the later one
      current: pkg.version, latest: rel?.version || '', hasNew: fresh, size: rel?.size || 0,
      phase, checking: u.checking, status: state.status || '', message: phase === 'error' ? u.error : NET_TEXT[state.status] || '', netMessage: NET_TEXT[state.status] || '', checkedAt: state.checkedAt || 0,
      auto: settings().auto, proxy: settings().proxy, repo: pkg.repo, supported: pkg.packaged,
      banner: (phase === 'available' || phase === 'ready') && !snoozed, staged: u.staged, target: u.target, got: u.got, total: u.total,
      busy: busy(), prevVersion: prevVersion(), result: result(),
    };
  }
  let toldAt = 0;
  const tell = (often = false) => { if (often && Date.now() - toldAt < 200) return; toldAt = Date.now(); changed(snapshot()); };
  const set = (patch) => { Object.assign(u, patch); tell(); };

  async function proxyFor(url, setting = settings().proxy) {
    const p = await resolveProxy({ setting, env, host: new URL(url).hostname });
    return p.url;
  }

  // ---- look for a newer release

  let looking = null;
  function check({ proxy } = {}) {
    if (proxy !== undefined) checkProxy(proxy);
    if (!pkg.packaged || !pkg.repo) return Promise.resolve(snapshot());
    if (looking) return looking;
    looking = (async () => {
      set({ checking: true });
      const seen = { checkedAt: Date.now() };
      try {
        const url = `${api}/repos/${pkg.repo}/releases/latest`;
        const via = await proxyFor(url, proxy ?? settings().proxy);
        const r = await request(url, { headers: { Accept: 'application/vnd.github+json' }, proxy: via, timeoutMs: CHECK_MS, env });
        if (r.status === 404) Object.assign(seen, { status: 'notfound' });
        else if (r.status === 429 || (r.status === 403 && r.headers['x-ratelimit-remaining'] === '0')) seen.status = 'ratelimit';
        else if (r.status !== 200) seen.status = 'badresponse';
        else {
          let j = null;
          try { j = JSON.parse(r.body.toString('utf8')); } catch { /* not JSON */ }
          if (!j || typeof j !== 'object') seen.status = 'badresponse';
          else { const rel = readRelease(j); seen.status = rel ? 'ok' : 'none'; seen.release = rel; }
        }
      } catch (e) {
        seen.status = statusOf(e);
        log(`update check: ${maskProxy(e?.code || e?.message || e)}`);
      }
      saveState(seen);
      looking = null;
      set({ checking: false });
      return snapshot();
    })();
    return looking;
  }

  // ---- download and check

  let copying = false;      // an update file is being taken over
  const idle = () => { if (copying || MOVING.includes(u.phase)) refuse(409, 'working', '업데이트 진행 중'); };
  const need = () => { if (!pkg.packaged) refuse(409, 'unsupported', '소스 실행 · 업데이트 미지원'); if (unfinished()) refuse(409, 'unfinished', SWAP_TEXT.unfinished); };
  const failed = (e) => {
    if (e?.code === 'EABORT') { set({ phase: u.staged ? 'ready' : 'idle', abort: null, got: 0, total: 0, target: '' }); return; }
    log(`update: ${maskProxy(e?.stack || e)}`);
    set({ phase: 'error', error: errorText(e), abort: null, got: 0, total: 0 });
  };
  // a new try was started: the note about the last failure is not shown over it any more
  const seen = () => { const r = readJson(at('last-swap.json')); if (r && !r.acked) try { writeJson(at('last-swap.json'), { ...r, acked: true }); } catch (e) { log(`last-swap: ${e.message}`); } };
  const emptyDl = () => { try { rmTree(at('dl')); } catch { /* emptied at the next start */ } };

  function startDownload() {
    idle(); need();
    if (removing()) refuse(409, 'busy', '삭제 진행 중');
    const rel = release();
    if (!hasNew()) refuse(409, 'no-update', '새 버전 없음');
    seen();
    if (u.staged === rel.version) { set({ phase: 'ready' }); return snapshot(); }
    const abort = new AbortController();
    set({ phase: 'downloading', error: '', target: rel.version, got: 0, total: rel.size, abort });
    (async () => {
      try {
        const zip = at('dl', `${NAME}-${rel.version}-${PLATFORM}.zip`);
        const sum = await request(rel.sum, { proxy: await proxyFor(rel.sum), timeoutMs: 30000, maxBytes: 4096, signal: abort.signal, env });
        if (sum.status !== 200) throw Object.assign(mkerr('EHTTP'), { status: sum.status });
        const want = hashOfText(sum.body.toString('utf8'));
        if (!want) throw mkerr('EHASH', 'hash file not readable');
        const d = await download(rel.zip, zip, { proxy: await proxyFor(rel.zip), maxBytes: MAX_ZIP, signal: abort.signal, env, onProgress: (got, total) => { u.got = got; if (total) u.total = total; tell(true); } });
        if (d.sha256 !== want) throw mkerr('EHASH', `${d.sha256} is not ${want}`);
        await verify(zip, rel.version);
      } catch (e) { failed(e); } finally { emptyDl(); }
    })();
    return snapshot();
  }

  /** The hash is right: unpack, compare every file with the list, let the new version test itself, then keep it as staged. */
  async function verify(zip, wanted) {
    set({ phase: 'verifying', abort: null });
    const stage = at(`stage-${process.pid}-${Date.now()}`);
    try {
      await extractZip(zip, stage);
      const v = readJson(path.join(stage, 'version.json'));
      if (v?.name !== NAME || v.package !== NAME || v.platform !== PLATFORM || !isVersion(v.version)) throw mkerr('EPACKAGE', 'version.json');
      if (wanted && v.version !== wanted) throw mkerr('EVERSION', `${v.version} is not ${wanted}`);
      if (v.version === pkg.version) throw mkerr('ESAME');
      u.target = v.version;
      const bad = checkTree(stage, { strict: true });
      // what starts and updates this copy has to be in the new one too
      const part = ['drive-clean/server.mjs', 'drive-clean/swap.mjs', EXE_NAME, 'runtime/node.exe'].find((p, i) => !isFile(path.join(stage, p)) && (i < 2 || isFile(path.join(pkg.root, p))));
      if (bad || part) throw mkerr('EPACKAGE', bad || part);
      const t = await selfTest(stage, v.version, at(`selftest-${process.pid}`));
      if (!t.ok) throw mkerr('ESELFTEST', t.detail);
      const bad2 = checkTree(stage, { strict: true });          // the self test must not have left anything in the folder
      if (bad2) throw mkerr('EPACKAGE', bad2);
      // the one that waited so far stays until the new one is in place; a scanner may still hold a file of it for a moment
      const to = at('staged', v.version);
      if (u.staged === v.version) u.staged = '';
      rmTree(to);
      fs.mkdirSync(at('staged'), { recursive: true });
      retry(() => fs.renameSync(stage, to), 8);
      u.staged = v.version;
      for (const n of fs.readdirSync(at('staged'))) if (n !== v.version) { try { rmTree(at('staged', n)); } catch { /* removed at the next start */ } }
      if (state.snoozeVer === v.version) saveState({ snoozeUntil: 0 });
      set({ phase: 'ready', staged: v.version, error: '', got: 0, total: 0 });
    } finally { try { rmTree(stage); } catch { /* removed at the next start */ } }
  }

  /** An update file from another PC: the zip and, in the same folder, <zip>.sha256. */
  async function fromFile({ path: file } = {}) {
    idle(); need();
    if (file === undefined) {
      file = await pick();
      if (!file) return { ...snapshot(), ok: true, canceled: true };
      idle();
    }
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.zip$/i.test(file) || !isFile(file)) refuse(400, 'file', '파일 없음');
    if (fs.statSync(file).size > MAX_ZIP) refuse(400, 'file', ERR_TEXT.ETOOBIG);
    let want = '';
    try { want = fs.statSync(`${file}.sha256`).size <= 4096 ? hashOfText(fs.readFileSync(`${file}.sha256`, 'utf8')) : ''; } catch { refuse(400, 'nohash', ERR_TEXT.ENOHASH); }
    // a copy of our own: what was hashed is what gets unpacked
    const zip = at('dl', 'file.zip');
    copying = true;
    try {
      fs.mkdirSync(at('dl'), { recursive: true });
      await fs.promises.copyFile(file, zip);
      if (!want || sha256Of(zip) !== want) { emptyDl(); refuse(400, 'hash', ERR_TEXT.EHASH); }
      seen();
      set({ phase: 'verifying', error: '', target: '' });
    } finally { copying = false; }
    verify(zip, '').catch(failed).finally(emptyDl);
    return snapshot();
  }

  // ---- hand over to swap.mjs

  async function handOver(action, version, stagedDir) {
    if (!canWrite(pkg.root)) refuse(409, 'readonly-dir', '프로그램 폴더에 쓰기 권한 없음');
    if (helperBusy(home)) refuse(409, 'working', '업데이트 진행 중');
    const was = u.phase;
    set({ phase: 'applying', target: version });
    try {
      const helper = at('helper');
      rmTree(helper);
      fs.mkdirSync(helper, { recursive: true });
      await fs.promises.copyFile(nodeOf(stagedDir || pkg.root), path.join(helper, 'node.exe'));
      await fs.promises.copyFile(path.join(pkg.root, 'drive-clean', 'swap.mjs'), path.join(helper, 'swap.mjs'));
      for (const n of ['node.exe', 'swap.mjs']) fs.chmodSync(path.join(helper, n), 0o666);       // read-only would look like a helper at work
      writeJson(at('pending.json'), { action, version, from: pkg.version, pkgDir: pkg.root, stagedDir: stagedDir || '', node: process.execPath, at: Date.now() });
      await launch(path.join(helper, 'node.exe'), [path.join(helper, 'swap.mjs'), '--data', home, '--pkg', pkg.root, '--wait-pid', String(process.pid), '--relaunch'], helper);
    } catch (e) {
      log(`update start: ${e?.stack || e}`);
      try { fs.unlinkSync(at('pending.json')); } catch { /* not written */ }
      set({ phase: was });
      refuse(500, 'start', errorText(e));
    }
    setTimeout(quit, 150);
    return snapshot();
  }

  const free = () => { const why = busy(); if (why) refuse(409, 'busy', why); };

  async function apply() {
    if (u.phase !== 'ready') refuse(409, 'not-ready', '준비된 업데이트 없음');
    idle();
    need(); free();
    return handOver('apply', u.staged, at('staged', u.staged));
  }

  async function rollback() {
    idle(); need(); free();
    const v = prevVersion();
    if (!v) refuse(409, 'no-previous', '이전 버전 없음');
    saveState({ snoozeVer: pkg.version, snoozeUntil: Date.now() + SNOOZE });     // the version just left is not offered again at once
    return handOver('rollback', v, '');
  }

  // ---- small ones

  function checkProxy(p) {
    if (typeof p !== 'string' || p.length > 200 || (p.trim() && !normProxy(p))) refuse(400, 'proxy', '프록시 형식 오류');
    if (p.trim() && proxyHasLogin(p)) refuse(400, 'proxy-login', '계정이 포함된 프록시 주소는 저장 불가');
  }

  function saveUpdateSettings(b) {
    const next = { ...settings() };
    if (typeof b?.auto === 'boolean') next.auto = b.auto;
    if (b?.proxy !== undefined) { checkProxy(b.proxy); next.proxy = b.proxy.trim(); }
    saveSettings(next);
    tell();
    return snapshot();
  }

  function later() {
    idle();
    const about = u.phase === 'ready' ? u.staged : hasNew() ? release().version : '';
    if (about) saveState({ snoozeVer: about, snoozeUntil: Date.now() + SNOOZE });
    set({ phase: u.phase === 'ready' || u.staged ? 'ready' : 'idle', error: '' });
    return snapshot();
  }

  function ack() {
    seen();
    // about another folder: read, so it goes. That folder is still undone at its next start, from the record next to its copies
    if (fs.existsSync(at('swap.json')) && !unfinished()) { try { fs.unlinkSync(at('swap.json')); } catch (e) { log(`swap.json: ${e.message}`); } }
    tell();
    return snapshot();
  }

  function readiness() {
    const own = samePath(process.execPath, path.join(pkg.root, 'runtime', 'node.exe'));
    const net = !pkg.packaged || !state.status ? null : ['ok', 'none', 'notfound', 'ratelimit'].includes(state.status);     // GitHub answered
    const write = canWrite(pkg.root);
    return { items: [
      { key: 'network', ok: net, text: net === null ? '확인 안 함' : net ? '연결됨' : NET_TEXT[state.status] },
      { key: 'writable', ok: write, text: write ? '쓰기 가능' : '쓰기 권한 없음' },
      { key: 'runtime', ok: true, text: `Node.js ${process.versions.node} · ${own ? '동봉' : '시스템'}` },
    ] };
  }

  /** Once per start, after this process has the state folder for itself. Never waits for the network. */
  function boot() {
    if (!pkg.packaged) return;
    const clean = (dir, keep) => { let names = []; try { names = fs.readdirSync(U); } catch { return; } for (const n of names) if (dir.test(n) && n !== keep) { try { rmTree(at(n)); } catch { /* next start */ } } };
    clean(/^(dl|stage-.*|selftest-.*)$/);
    if (!unfinished()) { try { tidyBackups(pkg.root); sweep(pkg.root); } catch (e) { log(`update clean-up: ${e.message}`); } }
    // the helper ends a moment after it started this program
    setTimeout(() => { if (!MOVING.includes(u.phase) && !helperBusy(home)) clean(/^helper$/); }, 5000).unref();
    let names = [];
    try { names = fs.readdirSync(at('staged')); } catch { /* nothing staged */ }
    for (const n of names) {
      if (!u.staged && isVersion(n) && n !== pkg.version && isDir(at('staged', n)) && readJson(at('staged', n, 'version.json'))?.version === n && compareVersions(n, pkg.version) > 0) Object.assign(u, { staged: n, phase: 'ready' });
      else { try { rmTree(at('staged', n)); } catch { /* next start */ } }
    }
    if (env.DRIVE_CLEAN_UPDATE_NO_BOOT === '1' || !settings().auto) return;
    // a failed look is repeated at the next start, a good one counts for six hours
    const age = Date.now() - (state.checkedAt || 0);
    if (['ok', 'none', 'ratelimit'].includes(state.status) && age >= 0 && age < CHECK_EVERY) return;
    check().catch(e => log(`update check: ${e.message}`));
  }

  return {
    snapshot, check, download: startDownload, cancel: () => { u.abort?.abort(); return snapshot(); }, later, ack, settings: saveUpdateSettings,
    file: fromFile, apply, rollback, readiness, boot, tell,
    applying: () => u.phase === 'applying',
    stop: () => u.abort?.abort(),
  };
}

/** The helper runs on its own, without a window, and outlives this process. Resolves when it has started. */
export function startHelper(exe, args, cwd) {
  return new Promise((resolve, reject) => {
    const c = spawn(exe, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    c.once('error', reject);
    c.once('spawn', () => { c.unref(); resolve(); });
  });
}
