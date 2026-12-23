// End-to-end run on a test folder only: real server + real delete code + the real page in headless Edge.
// The page clicks 전체 선택 → 제거 → 제거(확인) → 확인, then this script checks the disk, the recycle bin and the log.
//   node drive-clean/test/e2e.mjs      (test folders and screenshots go to temp/test-run)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');
const TOOL = path.resolve(HERE, '..').replace(/\\/g, '/');
const WORK = path.resolve(HERE, '../../temp/test-run').split(path.sep).join('/');
const BASE = WORK + '/e2e';
const ROOT = BASE + '/root';
const HOME = BASE + '/home';
const SHOTS = WORK + '/shots';

function put(p, bytes) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes, 7)); }
function old(p, days) { const t = new Date(Date.now() - days * 86400000); fs.utimesSync(p, t, t); }

// only this script's own folder is ever cleared
if (!BASE.endsWith('/temp/test-run/e2e')) throw new Error('unexpected base ' + BASE);
fs.rmSync(BASE, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
fs.writeFileSync(ROOT + '/.drive-clean-test', 'e2e');
put(ROOT + '/AppCache/a.bin', 300000); put(ROOT + '/AppCache/b.bin', 200000); put(ROOT + '/AppCache/sub/c.bin', 100000);
put(ROOT + '/OldFolder/x.dat', 400000); put(ROOT + '/OldFolder/한글 폴더/y (1).dat', 150000);
put(ROOT + '/Changing/z.dat', 250000);
put(ROOT + '/WithLink/gone.bin', 120000);
put(ROOT + '/Outside/precious.txt', 5000);
fs.symlinkSync(ROOT + '/Outside', ROOT + '/WithLink/link', 'junction');
put(ROOT + '/RunningCache/r.bin', 90000);
put(ROOT + '/copy.bin', 400000);
put(ROOT + '/Program/app.exe', 80000);
put(ROOT + '/Tmp/old1.tmp', 60000); put(ROOT + '/Tmp/olddir/old2.tmp', 40000);
for (const p of ['/OldFolder/x.dat', '/OldFolder/한글 폴더/y (1).dat', '/Changing/z.dat', '/copy.bin', '/Tmp/old1.tmp', '/Tmp/olddir/old2.tmp']) old(ROOT + p, 500);

const env = {
  ...process.env, DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_NO_ELEVATE: '1', DRIVE_CLEAN_HOME: HOME, DRIVE_CLEAN_TEST_ROOT: ROOT,
  DRIVE_CLEAN_BACKEND: HERE + '/e2e-backend.mjs',
};
delete env.DRIVE_CLEAN_READONLY;
const server = spawn(process.execPath, [TOOL + '/server.mjs', '--no-window'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let errText = '';
server.stderr.on('data', d => { errText += d; });
const info = await new Promise((resolve, reject) => {
  let buf = '';
  server.stdout.on('data', d => { buf += d; const n = buf.indexOf('\n'); if (n >= 0) resolve(JSON.parse(buf.slice(0, n))); });
  server.once('exit', c => reject(new Error('server ended ' + c + ' ' + errText)));
  setTimeout(() => reject(new Error('server did not start ' + errText)), 15000);
});
console.log('server', info.url ? 'up' : JSON.stringify(info), 'pid', server.pid);

let code = 1;
try {
  const steps = [
    '--wait-state', 'ready', '--shot', SHOTS + '/e01-list.png',
    '--click', '#all', '--shot', SHOTS + '/e02-all.png',
    '--click', '#remove', '--wait-state', 'confirm', '--shot', SHOTS + '/e03-confirm.png',
    '--click', '#dlgOk', '--wait-state', 'result', '--wait-for', `#resSpace dd[data-letter="${ROOT[0].toUpperCase()}"]`, '--shot', SHOTS + '/e04-result.png',
    '--click', '#dlgOk', '--wait-state', 'ready', '--shot', SHOTS + '/e05-after.png',
  ];
  fs.mkdirSync(SHOTS, { recursive: true });
  const cap = spawnSync(process.execPath, [TOOL + '/test/capture.mjs', info.url, ...steps], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
  console.log(cap.stdout.trim()); if (cap.stderr.trim()) console.log('capture stderr:', cap.stderr.trim());
  console.log('capture exit', cap.status);

  const has = p => fs.existsSync(ROOT + p);
  const checks = [
    ['지워도 됨 줄: 폴더 속이 비고 폴더는 남음', has('/AppCache') && fs.readdirSync(ROOT + '/AppCache').length === 0],
    ['확인 필요 폴더: 원래 자리에서 사라짐', !has('/OldFolder')],
    ['검사 뒤 바뀐 줄: 그대로 남음', has('/Changing/z.dat') && has('/Changing/new-after-scan.txt')],
    ['연결 폴더 든 줄: 일반 파일은 지워짐', !has('/WithLink/gone.bin')],
    ['연결 폴더 든 줄: 연결과 원본은 남음', has('/WithLink/link') && has('/Outside/precious.txt') && fs.statSync(ROOT + '/Outside/precious.txt').size === 5000],
    ['켜진 앱 줄: 그대로 남음', has('/RunningCache/r.bin')],
    ['겹친 사본 파일: 원래 자리에서 사라짐', !has('/copy.bin')],
    ['설치된 프로그램 줄: 폴더 그대로', has('/Program/app.exe')],
    ['임시 파일 줄: 속이 비고 폴더는 남음', has('/Tmp') && fs.readdirSync(ROOT + '/Tmp').length === 0],
    ['표식 파일 그대로', has('/.drive-clean-test')],
  ];

  // recycle bin: the two "check" rows must be there with their original paths; then only those records are removed
  process.env.DRIVE_CLEAN_HOME = HOME; process.env.DRIVE_CLEAN_TEST_ROOT = ROOT;
  const recycle = await import('../lib/recycle.mjs');
  const rinfo = await recycle.recycleInfo([ROOT[0]]);
  const binDir = rinfo.drives[ROOT[0].toUpperCase()]?.binDir;
  const mine = (await recycle.listBin(binDir)).filter(r => r.original.replace(/\\/g, '/').toLowerCase().startsWith(ROOT.toLowerCase() + '/'));
  const origs = mine.map(r => r.original.replace(/\\/g, '/').slice(ROOT.length));
  checks.push(['휴지통에 확인 필요 두 줄이 원래 경로로 들어감', origs.includes('/OldFolder') && origs.includes('/copy.bin') && mine.length === 2]);
  const inBin = mine.find(r => /OldFolder$/.test(r.original.replace(/\\/g, '/')));
  checks.push(['휴지통 속 내용 그대로(한글·괄호 이름 파일)', !!inBin && fs.existsSync(inBin.r + '/한글 폴더/y (1).dat') && fs.statSync(inBin.r + '/한글 폴더/y (1).dat').size === 150000]);
  for (const r of mine) { fs.rmSync(r.r, { recursive: true, force: true }); fs.rmSync(r.i, { force: true }); }
  console.log('recycle records of this test removed:', mine.length, origs.join(' '));

  const log = fs.existsSync(HOME + '/log.tsv') ? fs.readFileSync(HOME + '/log.tsv', 'utf8').trim().split(/\r?\n/) : [];
  console.log('--- log.tsv');
  for (const l of log) console.log('  ' + l.replace(ROOT, '<root>'));
  const body = log.filter(l => l.includes(ROOT));
  checks.push(['기록: 처리한 줄마다 한 줄(6줄: 지움 3, 휴지통 2, 건너뜀 1)', body.length === 6]);
  checks.push(['기록: 검사 뒤 바뀐 줄은 skipped:changed', body.some(l => l.includes('/Changing') && l.includes('skipped:changed'))]);
  checks.push(['기록: 연결 폴더 든 줄은 partial link', body.some(l => l.includes('/WithLink') && /partial.*link=1/.test(l))]);
  checks.push(['화면 순서 끝까지 감(캡처 종료 코드 0)', cap.status === 0]);

  let bad = 0;
  for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) bad++; }
  console.log(bad ? `E2E FAIL ${bad}/${checks.length}` : `E2E PASS ${checks.length}/${checks.length}`);
  code = bad ? 1 : 0;
} finally {
  try { process.kill(server.pid); } catch { /* already gone */ }
}
process.exit(code);
