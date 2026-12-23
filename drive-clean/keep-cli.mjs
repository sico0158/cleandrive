// keep-cli.mjs — "항상 두기" from outside the screen. Works while the tool is closed.
//   node drive-clean/keep-cli.mjs add "<folder>"     put a folder (and everything below it) on the keep list
//   node drive-clean/keep-cli.mjs menu on|off|status the Explorer folder menu "드라이브 정리: 항상 두기" (HKCU only)
// The Explorer menu runs the launcher with --keep "<folder>"; the launcher runs "add" here and shows the first
// line printed. Exit code: 0 done (added or already there), 2 not a drive folder, 6 missing, 7 not a folder,
// 3 keep.json unreadable or held by another writer, 8 any other failure, 4 menu could not be changed, 64 wrong use.
// (The .wsf launcher cannot read what is printed and picks its text from the exit code.)
import { addKeepFolder } from './lib/keep.mjs';
import { menuStatus, menuOn, menuOff } from './lib/shellmenu.mjs';

const WHY = { 'not-local': '드라이브 폴더 아님', missing: '폴더 없음', 'not-folder': '폴더 아님', unreadable: 'keep.json 읽기 실패', busy: 'keep.json 사용 중' };
const CODE = { 'not-local': 2, missing: 6, 'not-folder': 7, unreadable: 3, busy: 3 };
const STATE = { on: '켜짐', off: '꺼짐', other: '다른 위치' };

async function main(argv) {
  const [cmd, arg] = argv;
  if (cmd === 'add' && arg) {
    try {
      const r = await addKeepFolder(arg);
      console.log(r.added ? `제외 목록에 추가됨\n${r.key}` : `이미 제외 목록에 있음\n${r.key}`);
      return 0;
    } catch (e) {
      console.log(`제외 목록 추가 실패: ${WHY[e.code] || e.message}\n${arg}`);
      return CODE[e.code] || 8;
    }
  }
  if (cmd === 'menu' && ['on', 'off', 'status'].includes(arg)) {
    try {
      const s = arg === 'on' ? await menuOn() : arg === 'off' ? await menuOff() : await menuStatus();
      console.log(`탐색기 메뉴 ${STATE[s.state]}${s.command ? `\n${s.command}` : ''}`);
      return arg === 'on' && s.state !== 'on' ? 4 : 0;
    } catch (e) {
      console.log(`탐색기 메뉴 실패: ${e.message === 'no launcher' ? '실행 파일 없음' : e.message}`);
      return 4;
    }
  }
  console.log('node keep-cli.mjs add "<folder>" | menu on|off|status');
  return 64;
}

process.exitCode = await main(process.argv.slice(2));
