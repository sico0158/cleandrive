// fake-backend.mjs — stands in for lib/backend.mjs while the screen and server are built and tested.
// Same exports and shapes as the build contract. Touches no file outside FAKE_LOG; remove() deletes nothing.
//
//   FAKE_DELAY     ms per scan step (default 30). Captures use a few hundred to catch the scanning screen.
//   FAKE_LOG       file that gets one JSON line per call (tests read it to see what the server passed on)
//   FAKE_ELEVATED  "1" = isElevated() answers true
//   FAKE_FREE_FAIL "1" = freeSpace() throws (a drive that cannot be asked)
//   FAKE_PICK      folder the folder picker answers (unset: closed without a choice)
//   FAKE_MENU      Explorer menu state at start: "on" | "off" (default) | "other"; FAKE_MENU_FAIL "1" = menuOn() throws
import fs from 'node:fs';

const GB = 1024 ** 3;
const DELAY = Number(process.env.FAKE_DELAY || 30);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const record = (call, data) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ call, ...data }) + '\n'); };

let keep = [
  { key: 'D:/Downloads', label: '다운로드 폴더' },
  { key: 'D:/Videos/Captures', label: '게임 녹화 폴더' },
  { key: 'D:/Videos/Edit/raw', label: '영상 편집용 녹화 원본' },
  { key: 'kind:installed-games', label: '설치된 게임' },
  { key: 'rule:browser-cache', label: 'Chrome·Edge 캐시' },
  { key: 'rule:thumbcache', label: '탐색기 미리 보기 캐시' },
  { key: 'rule:game-maps', label: '게임 맵 폴더와 런처 캐시' },
];

let n = 0;
function item(category, name, drive, gb, lastUsed, extra = {}) {
  const id = `${category[0]}-${String(++n).padStart(4, '0')}fake`;
  const keyPath = extra.keyPath || `${drive}:/fake/${category}/${n}`;
  const size = Math.round(gb * GB);
  return {
    id, category, name, drive, keyPath, paths: [keyPath], size, count: extra.count || 100 + n, lastUsed,
    verdict: extra.verdict || (['leftover', 'unused', 'duplicate'].includes(category) ? 'check' : 'ok'),
    admin: !!extra.admin, procs: extra.procs || [], running: false,
    action: extra.action || { type: 'delete' }, uninstall: extra.uninstall || null,
    source: 'rules', tags: extra.tags || [], keepKey: extra.keepKey || keyPath, note: extra.note || '',
    snapshot: { size, newestMtimeMs: 0, count: 100 + n },
    fake: extra.fake || {},
  };
}

// Sample names and sizes.
function catalogue() {
  n = 0;
  return [
    item('cache', '파이썬 패키지 캐시 (uv)', 'C', 29.0, '2026-11-29', { action: { type: 'command', cmd: 'uv', args: ['cache', 'clean'] }, procs: ['uv.exe'] }),
    item('cache', 'NVIDIA 셰이더 캐시', 'C', 12.8, '2026-12-06', { fake: { skip: 'locked', files: 12 } }),
    item('cache', 'npm 패키지 캐시', 'C', 6.9, '2026-12-05', { action: { type: 'command', cmd: 'npm', args: ['cache', 'clean', '--force'] } }),
    item('cache', '리그 오브 레전드 웹 캐시', 'E', 3.5, '2026-12-01', { procs: ['LeagueClient.exe'] }),
    item('cache', 'pip 패키지 캐시', 'C', 2.8, '2026-10-30'),
    item('cache', 'Overwolf 캐시', 'C', 1.1, '2026-09-14'),
    item('cache', 'VS Code 확장 캐시', 'C', 1.0, '2026-12-04'),
    item('cache', 'Discord 캐시', 'C', 0.3, '2026-12-06', { procs: ['Discord.exe'], fake: { running: true } }),
    item('cache', 'Edge 방문 기록 압축', 'C', 0.2, '2026-12-06', { action: { type: 'vacuum', dbs: ['C:/fake/History'] }, procs: ['msedge.exe'], note: 'DB 2개' }),
    item('installer', 'Ubisoft 런처 옛 패치 9개', 'C', 5.1, '2026-12-05'),
    item('installer', 'Notion 업데이트 파일 25개', 'C', 3.8, '2026-11-12'),
    item('installer', 'NVIDIA 드라이버 617.42 설치 파일', 'C', 3.7, '2026-10-02'),
    item('log', 'NVIDIA 앱 로그 539개', 'C', 3.5, '2026-12-06', { admin: true }),
    item('log', '타르코프 실행 로그 301개', 'E', 1.8, '2026-11-20'),
    item('log', '충돌 덤프', 'C', 0.5, '2026-11-02'),
    item('log', 'STOVE 로그', 'C', 0.5, '2026-08-19'),
    item('temp', '임시 파일', 'C', 0.8, '2026-12-05'),
    item('temp', 'Windows 임시 파일', 'C', 0.3, '2026-12-04', { admin: true }),
    item('leftover', '카드 게임 남은 폴더', 'D', 19.2, '2024-04-17', { fake: { unverified: 3 } }),
    item('leftover', '슈팅 게임 남은 폴더', 'E', 1.8, '2025-08-03', { fake: { skip: 'changed' } }),
    item('leftover', '게임 에뮬레이터 남은 부품', 'D', 1.4, '2023-12-11', { fake: { noRecycle: 'not-supported' } }),
    item('leftover', 'Autodesk Fusion 남은 폴더', 'C', 1.1, '2025-01-22'),
    item('recycle', '휴지통 안 옛 게임 폴더 3개', 'D', 34.0, '2024-11-21', { admin: true, note: '목록 없는 찌꺼기', action: { type: 'recycle-entries', entries: [] } }),
    item('recycle', '휴지통 428개', 'D', 8.1, '2026-11-30', { action: { type: 'recycle-entries', entries: [] } }),
    item('unused', '폴더 안 1년 넘은 파일 46개', 'D', 41.6, '2025-09-28', { fake: { ageMonths: 14, noRecycle: 'over-quota' } }),
    item('unused', 'Unity 6000.6.7f1 에디터', 'D', 14.0, '2025-06-02', { fake: { ageMonths: 18 }, note: '설치된 프로그램', action: { type: 'uninstall-only' }, uninstall: { type: 'registry', command: '"D:/fake/Unity/Uninstall.exe"', name: 'Unity 6000.6.7f1' } }),
    item('unused', 'Sample Playtest', 'E', 9.4, '2024-10-05', { fake: { ageMonths: 26 }, note: 'Steam 게임', action: { type: 'uninstall-only' }, uninstall: { type: 'steam', appid: '480' } }),
    item('unused', '폴더 안 6개월 넘은 파일 14개', 'D', 14.4, '2026-03-15', { fake: { ageMonths: 8 } }),
    item('duplicate', 'ubuntu-24.04-desktop.iso 사본', 'D', 5.7, '2025-02-08', { note: '같은 파일: C:/Users/example/Downloads/배포판 모음/리눅스/ubuntu-24.04-desktop.iso' }),
    item('duplicate', '게임 설치 압축 사본', 'D', 3.3, '2023-06-19'),
  ];
}

const STEPS = [
  ['cache'], ['installer'], ['log'], ['temp'], ['recycle'], ['leftover'],
  ['walk', 'C 12만 개'], ['walk', 'C 79만 개'], ['walk', 'D 41만 개'], ['walk', 'E 34만 개'],
  ['unused'], ['duplicate'],
];

// Bytes a remove() gave back per drive: free space grows by what was deleted outright, not by what went to the Recycle Bin.
const gained = {};
const FREE = { C: 86 * GB, D: 715 * GB, E: 342 * GB, F: 51 * GB };

export async function listDrives() {
  const free = (l) => FREE[l] + (gained[l] || 0);
  return [
    { letter: 'C', label: '시스템 SSD', kind: 'SSD', removable: false, size: 464 * GB, free: free('C'), system: { pagefile: 29 * GB, hiberfil: 12.4 * GB, swapfile: 0 } },
    { letter: 'D', label: 'HDD', kind: 'HDD', removable: false, size: 1863 * GB, free: free('D'), system: {} },
    { letter: 'E', label: '게임 SSD', kind: 'SSD', removable: false, size: 932 * GB, free: free('E'), system: {} },
    { letter: 'F', label: '', kind: 'USB', removable: true, size: 58 * GB, free: free('F'), system: {} },
  ];
}

export async function freeSpace(letters) {
  record('freeSpace', { letters });
  if (process.env.FAKE_FREE_FAIL === '1') throw new Error('free space not readable');
  const out = {};
  for (const l of letters || []) if (FREE[l] !== undefined) out[l] = FREE[l] + (gained[l] || 0);
  return out;
}

export function createScan({ drives = [], months = 12, onProgress = () => {}, onItems = () => {} }) {
  record('createScan', { drives, months });
  const all = catalogue().filter(it => drives.includes(it.drive));
  const found = new Set();
  const dropped = new Set();
  let m = months;
  let cancelled = false;
  let current = null;             // the category being searched
  const through = new Set();      // categories whose finder is through
  const tell = (category) => {
    const now = visible().filter(it => it.category === category);
    onProgress({ category, state: 'done', count: now.length, size: now.reduce((s, it) => s + it.size, 0) });
  };

  const kept = (it) => keep.some(k => k.key === it.keepKey || (folderKeys.has(k.key) && under(it.keyPath, k.key)));
  const visible = () => all.filter(it => found.has(it.id) && !dropped.has(it.id) && !kept(it)
    && (it.category !== 'unused' || (it.fake.ageMonths || 0) >= m));

  const done = (async () => {
    for (const [category, detail] of STEPS) {
      if (cancelled) break;
      if (category === 'walk') { onProgress({ category, state: 'running', count: 0, size: 0, detail }); await sleep(DELAY); continue; }
      current = category;
      onProgress({ category, state: 'running', count: 0, size: 0 });
      await sleep(DELAY / 2);
      if (cancelled) break;
      const fresh = all.filter(it => it.category === category);
      for (const it of fresh) { found.add(it.id); it.running = !!it.fake.running; }
      if (fresh.length) onItems(fresh.filter(it => visible().includes(it)));
      await sleep(DELAY / 2);          // the rows are on the list, their finder is not through yet
      if (cancelled) break;
      through.add(category);
      tell(category);
    }
    if (!cancelled) onProgress({ category: 'walk', state: 'done', count: 0, size: 0, detail: '' });
    // a stopped real scan: the finder that was cut short still reports that it is over, and so does the list
    else if (current && !through.has(current)) { await sleep(20); tell(current); onItems([]); }
    return visible();
  })();

  return {
    done,
    items: visible,
    setMonths(next) { record('setMonths', { months: next }); m = next; return visible(); },
    drop(ids) { record('drop', { ids }); for (const id of ids) dropped.add(id); if (!cancelled) for (const c of through) tell(c); },
    cancel() { record('cancel', {}); cancelled = true; },
  };
}

export async function refreshRunning(items) {
  for (const it of items) it.running = !!it.fake?.running;
  return items;
}

export async function preview(items, opts = {}) {
  record('preview', { ids: items.map(it => it.id), opts });
  const recycleCheck = opts.recycleCheck !== false;
  const live = items.filter(it => !it.running);
  return {
    count: live.length,
    size: live.reduce((s, it) => s + it.size, 0),
    checkCount: live.filter(it => it.verdict === 'check').length,
    adminCount: live.filter(it => it.admin).length,
    noRecycle: recycleCheck ? live.filter(it => it.verdict === 'check' && it.fake.noRecycle).map(it => ({ id: it.id, size: it.size, reason: it.fake.noRecycle })) : [],
    running: items.filter(it => it.running).map(it => it.id),
  };
}

export async function remove(items, opts = {}) {
  record('remove', { ids: items.map(it => it.id), recycleCheck: opts.recycleCheck, overQuota: opts.overQuota || {} });
  const recycleCheck = opts.recycleCheck !== false;
  const out = { freed: 0, recycled: 0, done: [], skipped: [], unverified: [], logFile: 'C:/fake/drive-clean/log.tsv' };
  let i = 0;
  const free = (it, bytes) => { out.freed += bytes; gained[it.drive] = (gained[it.drive] || 0) + bytes; };
  for (const it of items) {
    opts.onProgress?.({ id: it.id, index: ++i, total: items.length });
    await sleep(Math.min(DELAY, 700));       // a slow scan does not make a delete of many rows slow
    if (it.running) { out.skipped.push({ id: it.id, reason: 'running', files: 0 }); continue; }
    if (it.fake.skip === 'changed' && it.verdict === 'check') { out.skipped.push({ id: it.id, reason: 'changed', files: 0 }); continue; }
    if (it.fake.skip === 'locked') { free(it, Math.round(it.size * 0.9)); out.skipped.push({ id: it.id, reason: 'locked', files: it.fake.files }); continue; }
    if (it.verdict === 'check' && recycleCheck) {
      if (it.fake.noRecycle) {
        if (opts.overQuota?.[it.id] !== 'delete') continue;       // the user chose to skip it
        free(it, it.size); out.done.push(it.id); continue;
      }
      // sent to the Recycle Bin, but some files left no record there (gone for good)
      if (it.fake.unverified) out.unverified.push({ id: it.id, files: it.fake.unverified, size: Math.round(it.size * 0.1) });
      out.recycled += it.size; out.done.push(it.id); continue;
    }
    free(it, it.size); out.done.push(it.id);
  }
  return out;
}

export async function loadKeep() { return keep.map(k => ({ ...k })); }
export async function addKeep({ key, label }) { record('addKeep', { key, label }); if (!keep.some(k => k.key === key)) keep.push({ key, label }); }
export async function removeKeep(key) { record('removeKeep', { key }); keep = keep.filter(k => k.key !== key); }
// folders added by path (addKeepFolder): rows at or below them are hidden, like lib/keep.mjs does for walk rows
const folderKeys = new Set();
const under = (p, dir) => { const a = String(p).toLowerCase(), b = dir.toLowerCase(); return a === b || a.startsWith(b + '/'); };
export async function addKeepFolder(p) {
  const s = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const fail = (code) => Object.assign(new Error(code), { code });
  if (!/^[A-Za-z]:\/./.test(s)) throw fail('not-local');
  if (/missing/i.test(s)) throw fail('missing');
  const k = s[0].toUpperCase() + s.slice(1);
  record('addKeepFolder', { key: k });
  const had = keep.some(x => x.key.toLowerCase() === k.toLowerCase());
  if (!had) { keep.push({ key: k, label: k.slice(k.lastIndexOf('/') + 1) }); folderKeys.add(k); }
  return { added: !had, key: k, label: k.slice(k.lastIndexOf('/') + 1) };
}
export async function pickFolder() { record('pickFolder', {}); await sleep(DELAY); return process.env.FAKE_PICK || null; }
let menu = process.env.FAKE_MENU || 'off';
export async function menuStatus() { return { state: menu }; }
export async function menuOn() { record('menuOn', {}); if (process.env.FAKE_MENU_FAIL === '1') throw new Error('no launcher'); menu = 'on'; return { state: menu }; }
export async function menuOff() { record('menuOff', {}); menu = 'off'; return { state: menu }; }
export async function isElevated() { return process.env.FAKE_ELEVATED === '1'; }
