// End-to-end run 2 (test folder only): recycle-bin limit question in the confirm dialog + 항상 두기.
// The bin limit is replaced by 2MB (E2E_CASE=quota), so two 1.5MB rows do not fit: one is answered 바로 지움, one is left at 건너뜀.
//   node drive-clean/test/e2e2.mjs     (test folders and screenshots go to temp/test-run)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, '/');
const REPO = path.resolve(HERE, '../..').replace(/\\/g, '/');
const TOOL = REPO + '/drive-clean';
const WORK = REPO + '/temp/test-run';
const BASE = WORK + '/e2e';
const ROOT = BASE + '/root';
const HOME = BASE + '/home';
const SHOTS = WORK + '/shots';

function put(p, bytes) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes, 7)); }
const gitState = () => spawnSync('git', ['-C', REPO, 'status', '--porcelain', '--', '.'], { encoding: 'utf8', windowsHide: true }).stdout;

if (!BASE.endsWith('/temp/test-run/e2e')) throw new Error('unexpected base ' + BASE);
fs.rmSync(BASE, { recursive: true, force: true });
fs.mkdirSync(ROOT, { recursive: true });
fs.writeFileSync(ROOT + '/.drive-clean-test', 'e2e');
put(ROOT + '/Big1/a.bin', 1500000);
put(ROOT + '/Big2/b.bin', 1500000);
put(ROOT + '/Small/c.bin', 200000);
put(ROOT + '/KeepMe/d.bin', 300000);
const gitBefore = gitState();

const env = {
  ...process.env, DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_NO_ELEVATE: '1', DRIVE_CLEAN_HOME: HOME, DRIVE_CLEAN_TEST_ROOT: ROOT,
  DRIVE_CLEAN_BACKEND: HERE + '/e2e-backend.mjs', E2E_CASE: 'quota',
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
console.log('server up pid', server.pid);

let code = 1;
try {
  const steps = [
    '--wait-state', 'ready', '--wait-for', '.r[data-cat=leftover]',
    '--hover', '.r[data-cat=leftover]', '--shot', SHOTS + '/q01-hover.png',
    '--click', '.r[data-cat=leftover] [data-act=keep]', '--shot', SHOTS + '/q02-kept.png',
    '--click', '#all', '--click', '#remove', '--wait-state', 'confirm', '--shot', SHOTS + '/q03-confirm.png',
    '--click', '.pick [data-v=delete]', '--shot', SHOTS + '/q04-choice.png',
    '--click', '#dlgOk', '--wait-state', 'result', '--shot', SHOTS + '/q05-result.png',
  ];
  const cap = spawnSync(process.execPath, [TOOL + '/test/capture.mjs', info.url, ...steps], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
  console.log(cap.stdout.trim()); if (cap.stderr.trim()) console.log('capture stderr:', cap.stderr.trim());

  const has = p => fs.existsSync(ROOT + p);
  process.env.DRIVE_CLEAN_HOME = HOME; process.env.DRIVE_CLEAN_TEST_ROOT = ROOT;
  const recycle = await import('../lib/recycle.mjs');
  const rinfo = await recycle.recycleInfo([ROOT[0]]);
  const binDir = rinfo.drives[ROOT[0].toUpperCase()]?.binDir;
  const mine = (await recycle.listBin(binDir)).filter(r => r.original.replace(/\\/g, '/').toLowerCase().startsWith(ROOT.toLowerCase() + '/'));
  const origs = mine.map(r => r.original.replace(/\\/g, '/').slice(ROOT.length));
  for (const r of mine) { fs.rmSync(r.r, { recursive: true, force: true }); fs.rmSync(r.i, { force: true }); }
  console.log('recycle records of this test removed:', mine.length, origs.join(' '));

  const keep = JSON.parse(fs.readFileSync(HOME + '/keep.json', 'utf8')).items;
  const log = fs.existsSync(HOME + '/log.tsv') ? fs.readFileSync(HOME + '/log.tsv', 'utf8').trim().split(/\r?\n/) : [];
  console.log('--- log.tsv'); for (const l of log) console.log('  ' + l.replace(ROOT, '<root>'));
  const body = log.filter(l => l.includes(ROOT));

  const checks = [
    ['화면 순서 끝까지 감(캡처 종료 코드 0)', cap.status === 0],
    ['한도 넘는 줄에서 바로 지움을 고른 것: 사라졌고 휴지통에도 없음', !has('/Big1') && !origs.includes('/Big1')],
    ['한도 넘는 줄에서 답을 안 바꾼 것(건너뜀): 그대로 남음', has('/Big2/b.bin') && fs.statSync(ROOT + '/Big2/b.bin').size === 1500000],
    ['한도 안에 드는 줄: 휴지통으로 감', !has('/Small') && origs.includes('/Small')],
    ['휴지통에는 이 시험 것 하나뿐', mine.length === 1],
    ['항상 두기 한 줄: 파일 그대로', has('/KeepMe/d.bin')],
    ['항상 두기 한 자리가 PC별 상태 폴더의 두는 목록에 적힘', keep.some(k => k.key.toLowerCase() === (ROOT + '/KeepMe').toLowerCase())],
    ['항상 두기·제거 뒤 저장소 변경 상태가 전과 같음', gitState() === gitBefore],
    ['기록: 3줄(바로 지움 1, 건너뜀 1, 휴지통 1)', body.length === 3],
    ['기록: 건너뛴 줄은 skipped:over-quota', body.some(l => l.includes('/Big2') && l.includes('over-quota'))],
  ];
  let bad = 0;
  for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) bad++; }
  console.log(bad ? `E2E2 FAIL ${bad}/${checks.length}` : `E2E2 PASS ${checks.length}/${checks.length}`);
  code = bad ? 1 : 0;
} finally {
  try { process.kill(server.pid); } catch { /* already gone */ }
}
process.exit(code);
