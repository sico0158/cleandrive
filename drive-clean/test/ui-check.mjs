// ui-check.mjs — the real page in headless Edge on the fake backend: list order, the values under a drive,
// the kind and reason under a name, and the free space on the result screen. No window appears and nothing is deleted.
//   node drive-clean/test/ui-check.mjs      (exit code 0 when every check passed; one screenshot goes to temp/test-run/shots)
//   node drive-clean/test/ui-check.mjs --shard 1/7   every 7th run only, so seven processes can share the work (own state folders)
// Each check is a selector that must match at that point; capture.mjs waits for it and gives up after the timeout.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.resolve(HERE, '../../temp/test-run/shots');
fs.mkdirSync(SHOTS, { recursive: true });
const first = (cat) => `#rows .r:first-child[data-cat="${cat}"]`;
const last = (cat) => `#rows .r:last-child[data-cat="${cat}"]`;
const sortBtn = (key) => `#lh .sort[data-sort="${key}"]`;
const el = (sel) => `document.querySelector(${JSON.stringify(sel)})`;          // page expressions for --wait-js
const css = (sel) => `getComputedStyle(${el(sel)})`;

// The fake list: biggest row is 오래 안 씀 41.6GB, smallest is a 캐시 row 0.2GB,
// oldest date is a 겹친 사본 row (2023-06-19), newest date (2026-12-06) is shared and its biggest row is 캐시.
const CHECKS = [
  ['처음: 크기 큰 것부터', [first('unused'), last('cache'), `${sortBtn('size')}[aria-pressed="true"][data-dir="desc"]`, `${sortBtn('date')}[aria-pressed="false"]:not([data-dir])`]],
  ['드라이브 밑 값: C에만 두 줄, D와 E 사이엔 없음', ['#drives .drv[data-letter="C"] + .sysl[data-of="C"] + .sysl[data-of="C"] + .drv[data-letter="D"]', '#drives .drv[data-letter="D"] + .drv[data-letter="E"]']],
  // name line holds the name only; kind · reason on the second text line; the path on the third
  ['까닭 값: 이름 줄엔 이름만, 캐시 줄 둘째 줄에 있고 남은 폴더 줄엔 없음', ['#rows:not(:has(.nml > :not(.nm)))', '#rows .r[data-cat="cache"] .nmt > .nml + .l2 > .w:only-child', '#rows .r[data-cat="leftover"] .nmt > .nml + .pth', '#rows .r[data-cat="recycle"] .l2 > .k + .dot + .w']],
  ['까닭 값: 오래 안 씀은 종류 · 기간, 종류 없으면 기간만, 경로는 셋째 줄', ['#rows .r.uo[data-cat="unused"] .l2 > .k + .dot + .w', '#rows .r[data-cat="unused"]:not(.uo) .l2 > .w:only-child', '#rows .r[data-cat="unused"] .nmt > .nml + .l2 + .pth:last-child']],
  ['마지막 사용 누름: 오래된 것부터', [first('duplicate'), `${sortBtn('date')}[aria-pressed="true"][data-dir="asc"]`, `${sortBtn('size')}[aria-pressed="false"]:not([data-dir])`], sortBtn('date')],
  ['마지막 사용 다시 누름: 새 것부터, 같은 날짜는 큰 것부터', [first('cache'), last('duplicate'), `${sortBtn('date')}[data-dir="desc"]`], sortBtn('date')],
  ['크기 누름: 큰 것부터로 돌아옴', [first('unused'), last('cache'), `${sortBtn('size')}[data-dir="desc"]`], sortBtn('size')],
  ['크기 다시 누름: 작은 것부터', [first('cache'), last('unused'), `${sortBtn('size')}[data-dir="asc"]`], sortBtn('size')],
  ['갈래를 바꿔도 순서 유지', ['#rows .r:first-child[data-cat="recycle"] + .r[data-cat="recycle"]:last-child', `${sortBtn('size')}[data-dir="asc"]`], '#cats .cat[data-cat="recycle"]'],
  // 체크한 것만: works with the category and the sort; a category with nothing ticked shows the empty line
  ['선택 항목만 켬: 체크된 줄만, 분류·정렬 그대로', ['#onlyChecked[aria-pressed="true"]', '#rows .r:first-child[data-cat="recycle"]', '#rows:not(:has(.r input:not(:checked)))', `${sortBtn('size')}[data-dir="asc"]`], '#onlyChecked'],
  ['선택 항목만 켬: 체크 없는 분류는 빈 목록 안내', ['#onlyChecked[aria-pressed="true"][data-n="0"]', '#rows > .empty:only-child'], '#cats .cat[data-cat="leftover"]'],
  ['선택 항목만 켬: 전체 분류에서도 체크 안 된 줄은 빠짐', ['#rows .r[data-cat="cache"]', '#rows:not(:has(.r input:not(:checked)))', '#rows:not(:has(.r[data-cat="leftover"]))'], '#cats .cat[data-cat="all"]'],
  // a row unticked while the view is on stays, unticked, until the view is turned off (or another category is picked)
  ['선택 항목만 켬: 체크를 풀어도 그 줄은 남음', ['#onlyChecked[aria-pressed="true"]', '#rows .r:first-child input:not(:checked)', '#rows .r input:checked'], '#rows .r:first-child input'],
  ['선택 항목만 켬: 목록을 다시 그려도(정렬) 푼 줄은 남음', ['#rows .r input:not(:checked)', `${sortBtn('size')}[data-dir="desc"]`], sortBtn('size')],
  ['선택 항목만 켬: 정렬을 되돌려도 푼 줄은 남음', ['#rows .r input:not(:checked)', `${sortBtn('size')}[data-dir="asc"]`], sortBtn('size')],
  ['선택 항목만 끔: 다시 다 보임', ['#onlyChecked[aria-pressed="false"]', '#rows .r[data-cat="leftover"]'], '#onlyChecked'],
  ['선택 항목만 다시 켬: 체크를 푼 줄은 빠짐', ['#onlyChecked[aria-pressed="true"]', '#rows .r[data-cat="cache"]', '#rows:not(:has(.r input:not(:checked)))'], '#onlyChecked'],
  ['선택 항목만 다시 끔', ['#onlyChecked[aria-pressed="false"]', '#rows .r[data-cat="leftover"]'], '#onlyChecked'],
  ['제외 목록에선 머리 칸 단추가 숨음', [`${sortBtn('size')}[hidden]`, `${sortBtn('date')}[hidden]`, '#onlyChecked[hidden]'], '#keepBtn'],
];
const RESULT = ['#resSpace dd[data-letter="C"] .gain', '#resSpace dd[data-letter="D"] .gain', '#resSpace dd[data-letter="E"] .gain', '#resSpace dd:not([data-gain="0"])', '#resFreed'];

const steps = ['--timeout', '8000', '--wait-state', 'ready'];
const names = [];
const asked = [];        // [selector, check name] in the order they run
const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
for (const [name, selectors, click] of CHECKS) {
  if (click) steps.push('--click', click);
  for (const s of selectors) want(name, s);
}
// date order, then the window gets narrow and the date column goes: the list is back in size order; wide again it stays so
const NARROW = '좁은 창: 날짜 칸이 사라지면 크기 큰 것부터로 돌아옴';
steps.push('--click', '#keepBtn', '--click', '#cats .cat[data-cat="all"]', '--click', sortBtn('size'), '--click', sortBtn('date'));
want(NARROW, first('duplicate'));
const KEPT = '항상 두기 목록을 다녀와도 날짜순 유지';
steps.push('--click', '#keepBtn'); want(KEPT, `${sortBtn('date')}[hidden]`);
steps.push('--click', '#keepBtn'); want(KEPT, `${sortBtn('date')}[aria-pressed="true"][data-dir="asc"]:not([hidden])`); want(KEPT, first('duplicate'));
steps.push('--resize', '820x600');
want(NARROW, `${sortBtn('size')}[aria-pressed="true"][data-dir="desc"]`); want(NARROW, first('unused'));
steps.push('--resize', '1180x780');
want(NARROW, `${sortBtn('date')}[aria-pressed="false"]:not([data-dir])`); want(NARROW, first('unused'));
// 제거 on a program row whose uninstaller is not on this PC (the fake Unity line, D:/fake/Unity/Uninstall.exe): nothing starts,
// the toast says why. (The Steam row is never clicked: it would open Steam.)
const UNINST = '프로그램 줄 제거: 제거 프로그램이 없으면 까닭 알림이 뜸';
steps.push('--click', '#rows .r.uo[title="D:/fake/unused/26"] button[data-act="uninstall"]');
want(UNINST, '#toast[data-open][data-kind="bad"]');
want(UNINST, '#rows .r.uo[title="D:/fake/unused/26"] button[data-act="uninstall"]:not(:disabled)');
// back to the whole list, remove what is checked, look at the result screen, close it: the drive list shows the new free space
const DEL_MODE = '지우는 곳: 처음은 휴지통으로, 확인 창에 휴지통으로 건수';
want(DEL_MODE, '#delMode [data-recycle="1"][aria-pressed="true"] + [data-recycle="0"][aria-pressed="false"]');
steps.push('--click', '#remove', '--wait-state', 'confirm');
want(DEL_MODE, '#dialog dd[data-k="recycle"]');
steps.push('--click', '#dlgOk', '--wait-state', 'result');
for (const s of RESULT) want('결과 창: 드라이브마다 남은 공간 전후와 늘어난 양', s);
steps.push('--shot', path.join(SHOTS, 'ui-check-result.png'), '--click', '#dlgOk', '--wait-state', 'ready');

const runs = [{ steps, names, asked, delay: null }];

// A slow scan (each finder takes 1.2s): the button opens as soon as the first finder is through, and removing works while the rest runs.
// The fake scan order is 캐시 → 설치 파일 → 로그 → 임시 → 휴지통 → 남은 폴더 → (walk) → 오래 안 씀 → 겹친 사본.
const busy = (cat, v) => `#cats .cat[data-cat="${cat}"][data-busy="${v}"]`;
const scanningBadge = '#scanBadge[data-kind="scanning"]:not([hidden])';
const box = (cat, state) => `#rows .r[data-cat="${cat}"] input[type="checkbox"]${state}`;
{
  const steps = ['--timeout', '15000', '--wait-state', 'scanning'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const EARLY = '검사 중: 줄이 떠도 그 갈래가 끝나기 전엔 제거 단추가 잠김';
  want(EARLY, '#rows .r[data-cat="cache"]'); want(EARLY, busy('cache', 'true')); want(EARLY, '#remove:disabled'); want(EARLY, '#stop:not([hidden])');
  const LOCK = '검사 중: 아직 찾는 갈래의 줄은 체크가 잠김';
  want(LOCK, box('cache', ':disabled:not(:checked)')); want(LOCK, '#all:disabled');
  // a row that cannot be checked yet says so: not-allowed over the row, the box at 45%; the buttons inside the row still work
  const ROWOFF = '검사 중: 잠긴 줄은 금지 커서, 체크 칸은 흐림, 줄 안 단추는 그대로';
  want(ROWOFF, '#rows .r.lock[data-cat="cache"] input:disabled[aria-disabled="true"]'); want(ROWOFF, '#all:disabled[aria-disabled="true"]'); want(ROWOFF, '#remove:disabled[aria-disabled="true"]');
  wantJs(ROWOFF, `${css('#rows .r.lock')}.cursor === 'not-allowed' && ${css('#rows .r.lock input')}.cursor === 'not-allowed' && ${css('#rows .r.lock input')}.opacity === '0.45' && ${css('#rows .r.lock button[data-act="open"]')}.cursor === 'pointer'`);
  wantJs(ROWOFF, `${css('#all')}.opacity === '0.45' && ${css('#lh .check')}.cursor === 'not-allowed' && ${css('#remove')}.opacity === '0.45' && ${css('#remove')}.cursor === 'not-allowed'`);
  // the finder is through: its rows open in the same breath (the next rows come 0.6s later, the limit is shorter than that)
  const OPEN = '검사 중: 끝난 갈래가 생기면 그 줄 체크가 풀리고 제거 단추가 켜짐';
  want(OPEN, busy('cache', 'false'));
  steps.push('--timeout', '350');
  want(OPEN, box('cache', ':checked:not(:disabled)')); want(OPEN, '#remove:not(:disabled)'); want(OPEN, '#all:not(:disabled)');
  want(OPEN, '#rows .r[data-cat="cache"]:not(.lock):not(.off) input:not([aria-disabled])'); want(OPEN, '#remove:not([aria-disabled])'); want(OPEN, '#months[aria-disabled="true"]');
  steps.push('--timeout', '15000');
  want(OPEN, scanningBadge);
  want(LOCK, box('installer', ':disabled:not(:checked)'));
  // what cannot be used while the scan runs looks off: 45%, the not-allowed cursor, no change under the mouse; disabled and aria-disabled agree
  const OFF = '검사 중: 미사용 기간 묶음이 비활성 모양(흐림·금지 커서·올려도 그대로), 값 12는 보임';
  want(OFF, '#months[aria-disabled="true"][title]'); want(OFF, '#months:not(:has(button:not(:disabled), input:not(:disabled)))');
  want(OFF, '#months:not(:has(:disabled:not([aria-disabled="true"])))'); want(OFF, '#months button[data-m="12"][aria-pressed="true"]:disabled');
  wantJs(OFF, `${el('#monthsIn')}.value === '12'`);
  wantJs(OFF, `[...document.querySelectorAll('#months button[data-m], #monthsBox')].every(e => getComputedStyle(e).opacity === '0.45' && getComputedStyle(e).cursor === 'not-allowed')`);
  wantJs(OFF, `['#monthsIn', '#monthsUnit', '#monthsDown', '#monthsUp'].every(s => getComputedStyle(document.querySelector(s)).cursor === 'not-allowed' && getComputedStyle(document.querySelector(s)).opacity === '1')`);
  steps.push('--hover', '#months button[data-m="6"]');
  wantJs(OFF, `${el('#months button[data-m="6"]')}.matches(':hover') && ${css('#months button[data-m="6"]')}.color === ${css('#months button[data-m="24"]')}.color`);
  steps.push('--hover', '#monthsUp');
  wantJs(OFF, `${el('#monthsUp')}.matches(':hover') && ${css('#monthsUp')}.backgroundColor === ${css('#monthsDown')}.backgroundColor`);
  steps.push('--click', '#monthsUp', '--click', '#months button[data-m="6"]');
  wantJs(OFF, `${el('#monthsIn')}.value === '12'`); want(OFF, '#months button[data-m="12"][aria-pressed="true"]');
  const LIVE = '검사 중: 검사 중지·다시 검사·분류·정렬은 활성';
  want(LIVE, '#stop:not(:disabled):not([aria-disabled]):not([hidden])'); want(LIVE, '#rescan:not(:disabled):not([aria-disabled])');
  want(LIVE, '#cats .cat:not(:disabled)'); want(LIVE, `${sortBtn('size')}:not(:disabled)`);
  wantJs(LIVE, `${css('#stop')}.cursor === 'pointer' && ${css('#stop')}.opacity === '1' && ${css('#rescan')}.cursor === 'pointer' && ${css('#rescan')}.opacity === '1'`);
  steps.push('--shot', path.join(SHOTS, 'ui-check-scan-off.png'));
  const GO = '검사 중 제거: 확인 창과 결과 창이 뜨고 검사는 계속됨';
  steps.push('--click', '#remove', '--wait-state', 'confirm');
  want(GO, scanningBadge);
  steps.push('--click', '#dlgOk', '--wait-state', 'result');
  want(GO, '#resFreed'); want(GO, busy('duplicate', 'true'));
  steps.push('--shot', path.join(SHOTS, 'ui-check-scan-remove.png'), '--click', '#dlgOk', '--wait-state', 'scanning');
  const END = '검사 끝: 멈춤 단추가 사라지고 나머지 갈래 줄이 다 나옴';
  steps.push('--wait-state', 'ready');
  want(END, '#stop[hidden]'); want(END, '#scanBadge[hidden]'); want(END, '#rows .r[data-cat="duplicate"]'); want(END, '#months button:not(:disabled)');
  want(END, box('installer', ':checked:not(:disabled)')); want(END, box('duplicate', ':not(:disabled)'));
  const ON = '검사 끝: 미사용 기간 묶음이 다시 활성(흐림·금지 커서·title 없음)';
  want(ON, '#months:not([aria-disabled]):not([title])'); want(ON, '#months:not(:has(button[data-m]:disabled, input:disabled, .unit:disabled, [aria-disabled]))');
  wantJs(ON, `[...document.querySelectorAll('#months button[data-m], #monthsBox, #monthsUnit, #monthsDown, #monthsUp')].every(e => getComputedStyle(e).opacity === '1' && getComputedStyle(e).cursor !== 'not-allowed')`);
  wantJs(ON, `${css('#monthsIn')}.cursor === 'text'`); want(ON, '#rows:not(:has(.r.lock[data-cat="cache"]))');
  steps.push('--hover', '#months button[data-m="6"]');
  wantJs(ON, `${css('#months button[data-m="6"]')}.color !== ${css('#months button[data-m="24"]')}.color`);
  steps.push('--shot', path.join(SHOTS, 'ui-check-scan-on.png'));
  runs.push({ steps, names, asked, delay: '1800' });
}
{
  const steps = ['--timeout', '15000', '--wait-state', 'scanning'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const STOP = '검사 멈춤: 찾은 줄은 남고 멈춤 표시가 뜸';
  want(STOP, busy('installer', 'false'));
  steps.push('--click', '#stop', '--wait-state', 'ready');
  want(STOP, '#scanBadge[data-kind="stopped"]:not([hidden])'); want(STOP, '#scanBadge .spin[hidden]'); want(STOP, '#stop[hidden]');
  want(STOP, '#rows .r[data-cat="cache"]'); want(STOP, busy('unused', 'false')); want(STOP, '#months button:disabled');
  want(STOP, box('cache', ':not(:disabled)'));
  // a stopped scan has no full list to count again: the period stays off until 다시 검사, everything else is back
  const STOP_OFF = '검사 중지 뒤: 미사용 기간은 계속 비활성 모양, 다시 검사는 활성';
  want(STOP_OFF, '#months[aria-disabled="true"][title]'); want(STOP_OFF, '#months:not(:has(button:not(:disabled), input:not(:disabled)))'); want(STOP_OFF, '#rescan:not(:disabled):not([aria-disabled])');
  wantJs(STOP_OFF, `[...document.querySelectorAll('#months button[data-m], #monthsBox')].every(e => getComputedStyle(e).opacity === '0.45' && getComputedStyle(e).cursor === 'not-allowed')`);
  want(STOP_OFF, '#rows:not(:has(.r.lock[data-cat="cache"]))');
  const AFTER = '멈춘 뒤 제거: 찾은 것을 지울 수 있음';
  want(AFTER, '#remove:not(:disabled)');
  steps.push('--click', '#remove', '--wait-state', 'confirm', '--click', '#dlgOk', '--wait-state', 'result');
  want(AFTER, '#resFreed');
  steps.push('--shot', path.join(SHOTS, 'ui-check-stop.png'), '--click', '#dlgOk', '--wait-state', 'ready');
  const AGAIN = '멈춘 뒤 다시 검사: 멈춤 표시가 사라지고 끝까지 감';
  steps.push('--click', '#rescan', '--wait-state', 'scanning');
  want(AGAIN, scanningBadge);
  steps.push('--wait-state', 'ready');
  want(AGAIN, '#scanBadge[hidden]'); want(AGAIN, '#rows .r[data-cat="duplicate"]'); want(AGAIN, '#months:not([aria-disabled]):not(:has(:disabled))');
  runs.push({ steps, names, asked, delay: '600' });
}

// 안 쓴 기간: own value from the box, a refused value, a preset again; the next start of the same PC shows the saved value
const MONTHS_HOME = 'months';
const unusedRows = (n) => {
  const chain = Array.from({ length: n }, () => '.r[data-cat="unused"]').join(' ~ ');
  return `#rows:has(${chain}):not(:has(${chain} ~ .r[data-cat="unused"]))`;
};
{
  const steps = ['--timeout', '15000', '--wait-state', 'ready'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const BASE = '안 쓴 기간 처음: 1년 눌림, 칸은 눌림 아님';
  want(BASE, '#months button[data-m="12"][aria-pressed="true"]'); want(BASE, '#monthsBox:not(.on)'); want(BASE, '#monthsIn:not(:disabled)'); want(BASE, unusedRows(3));
  const OWN = '직접 넣기 15: 칸이 눌림, 버튼은 다 풀림, 18·26개월 줄만 남음';
  steps.push('--click', '#monthsIn', '--type', '15', '--key', 'Enter');
  want(OWN, '#monthsBox.on'); want(OWN, '#months:not(:has(button[aria-pressed="true"]))'); want(OWN, unusedRows(2));
  steps.push('--shot', path.join(SHOTS, 'ui-check-months.png'));
  const BAD = '틀린 값 0: 받지 않고 15 그대로';
  steps.push('--click', '#monthsIn', '--type', '0', '--key', 'Enter');
  want(BAD, '#monthsBox.on'); want(BAD, unusedRows(2)); wantJs(BAD, `${el('#monthsIn')}.value === '15'`);
  const PRESET = '6개월 누름: 버튼 눌림, 칸 풀림, 줄 4개';
  steps.push('--click', '#months button[data-m="6"]');
  want(PRESET, '#months button[data-m="6"][aria-pressed="true"]'); want(PRESET, '#monthsBox:not(.on)'); want(PRESET, unusedRows(4));
  const ESC = 'Esc: 넣던 20은 버리고 6개월 그대로';
  steps.push('--click', '#monthsIn', '--type', '20', '--key', 'Escape');
  want(ESC, '#months button[data-m="6"][aria-pressed="true"]'); want(ESC, '#monthsBox:not(.on)'); want(ESC, unusedRows(4));
  const RESCAN = '넣고 Enter 없이 다시 검사: 넣은 16으로 검사하고 칸이 눌림';
  steps.push('--click', '#monthsIn', '--type', '16', '--click', '#rescan', '--wait-state', 'scanning', '--wait-state', 'ready');
  want(RESCAN, '#monthsBox.on'); want(RESCAN, '#months:not(:has(button[aria-pressed="true"]))'); want(RESCAN, unusedRows(2));
  steps.push('--click', '#months button[data-m="6"]');
  want(RESCAN, '#months button[data-m="6"][aria-pressed="true"]');
  // days: fake ages are 8, 14, 18, 26 months. 45 days keeps all four, 500 days (16.4 months) keeps 18 and 26
  const DAYS = '45d: 일 단위, 칸 눌림, 줄 4개';
  steps.push('--click', '#monthsIn', '--type', '45d', '--key', 'Enter');
  want(DAYS, '#monthsBox.on[data-unit="d"]'); want(DAYS, '#months:not(:has(button[aria-pressed="true"]))'); want(DAYS, unusedRows(4));
  const BARE = '일 단위에서 숫자만 500: 500일로 받음, 줄 2개';
  steps.push('--click', '#monthsIn', '--type', '500', '--key', 'Enter');
  want(BARE, '#monthsBox.on[data-unit="d"]'); want(BARE, unusedRows(2));
  steps.push('--shot', path.join(SHOTS, 'ui-check-days.png'));
  const FLIP_BAD = '단위 누름 500일→500개월: 범위 밖이라 안 받고 단위 글자도 일로 돌아옴';
  steps.push('--click', '#monthsUnit');
  want(FLIP_BAD, '#monthsUnit[data-unit="d"]'); want(FLIP_BAD, '#monthsBox.on[data-unit="d"]'); want(FLIP_BAD, unusedRows(2));
  const FLIP_TYPING = '200을 넣던 중 단위 누름(200개월은 범위 밖): 단위 글자 일로 돌아옴';
  steps.push('--click', '#monthsIn', '--type', '200', '--click', '#monthsUnit');
  want(FLIP_TYPING, '#monthsUnit[data-unit="d"]');
  steps.push('--key', 'Enter');
  want(FLIP_TYPING, '#monthsBox.on[data-unit="d"]'); want(FLIP_TYPING, unusedRows(4));
  const FLIP = '15일에서 단위 누름: 15개월로 바뀌고 줄 2개';
  steps.push('--click', '#monthsIn', '--type', '15', '--key', 'Enter');
  want(FLIP, '#monthsBox.on[data-unit="d"]'); want(FLIP, unusedRows(4));
  steps.push('--click', '#monthsUnit');
  want(FLIP, '#monthsBox.on[data-unit="m"]'); want(FLIP, unusedRows(2));
  const DAYS_RESCAN = '30d 넣고 Enter 없이 다시 검사: 30일로 검사';
  steps.push('--click', '#monthsIn', '--type', '30d', '--click', '#rescan', '--wait-state', 'scanning', '--wait-state', 'ready');
  want(DAYS_RESCAN, '#monthsBox.on[data-unit="d"]'); want(DAYS_RESCAN, '#monthsUnit[data-unit="d"]'); want(DAYS_RESCAN, unusedRows(4));
  const KOR = '45일 글자로: 일 단위로 받음';
  steps.push('--click', '#monthsIn', '--type', '45일', '--key', 'Enter');
  want(KOR, '#monthsBox.on[data-unit="d"]'); want(KOR, unusedRows(4));
  const DIRECT = '바로 지우기 누름: 그 칸만 눌림, 확인 창에 휴지통으로 줄 없음';
  steps.push('--click', '#delMode [data-recycle="0"]');
  want(DIRECT, '#delMode [data-recycle="1"][aria-pressed="false"] + [data-recycle="0"][aria-pressed="true"]');
  steps.push('--click', '#remove', '--wait-state', 'confirm');
  want(DIRECT, '#dialog .kv:not(:has(dd[data-k="recycle"]))');
  steps.push('--click', '#dlgCancel', '--wait-state', 'ready');
  const NARROW = '좁은 창: 칸이 그대로 보임';
  steps.push('--resize', '820x600');
  want(NARROW, '#monthsBox.on[data-unit="d"]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-months-narrow.png'), '--resize', '1180x780');
  runs.push({ steps, names, asked, delay: '300', home: MONTHS_HOME });
}
{
  const steps = ['--timeout', '8000', '--wait-state', 'ready'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const KEPT = '다시 켜기: 앞에서 넣은 45일, 바로 지우기가 남아 있음';
  want(KEPT, '#delMode [data-recycle="0"][aria-pressed="true"]');
  want(KEPT, '#monthsBox.on[data-unit="d"]'); want(KEPT, '#months:not(:has(button[aria-pressed="true"]))'); want(KEPT, unusedRows(4));
  steps.push('--shot', path.join(SHOTS, 'ui-check-months-kept.png'));
  runs.push({ steps, names, asked, delay: null, home: MONTHS_HOME });
}

// 미사용 기간 칸: the number in use is always in the box; − + and ↑ ↓ move it by one and the list follows after a short pause.
// Fake ages are 8, 14, 18, 26 months. The fake backend writes every call it gets to a file: read after the run (what was really sent).
{
  const steps = ['--timeout', '15000', '--wait-state', 'ready'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const val = (v) => `${el('#monthsIn')}.value === '${v}'`;
  const none = '#months:not(:has(button[aria-pressed="true"]))';
  const SHOWN = '칸: 처음부터 지금 값 12와 단위 개월이 보이고 1년 버튼도 눌림';
  wantJs(SHOWN, val(12)); want(SHOWN, '#monthsUnit[data-unit="m"]'); want(SHOWN, '#months button[data-m="12"][aria-pressed="true"]'); want(SHOWN, '#monthsBox:not(.on)');
  want(SHOWN, '#monthsDown:not(:disabled)[tabindex="-1"][aria-label]'); want(SHOWN, '#monthsUp:not(:disabled)[tabindex="-1"][aria-label]');
  const attr = (name) => `${el('#monthsIn')}.getAttribute('${name}')`;
  wantJs(SHOWN, `${attr('role')} === 'spinbutton' && ${attr('aria-valuenow')} === '12' && ${attr('aria-valuemin')} === '1' && ${attr('aria-valuemax')} === '120' && ${attr('aria-valuetext')} === '12개월'`);
  steps.push('--shot', path.join(SHOTS, 'ui-check-box.png'));
  // the unit on a preset only starts an edit: 1년 must not become 12일 by one click (the call log is read after the run)
  const PFLIP = '1년에서 단위 누름: 단위 글자만 일로 바뀌고 1년 그대로, Esc로 개월로 돌아옴';
  steps.push('--click', '#monthsUnit');
  want(PFLIP, '#monthsUnit[data-unit="d"]'); wantJs(PFLIP, `document.activeElement === ${el('#monthsIn')} && ${val(12)} && ${attr('aria-valuetext')} === '12일'`);
  want(PFLIP, '#months[data-period="12m"] button[data-m="12"][aria-pressed="true"]');
  steps.push('--key', 'Escape');
  want(PFLIP, '#monthsUnit[data-unit="m"]'); want(PFLIP, '#months[data-period="12m"] button[data-m="12"][aria-pressed="true"]'); want(PFLIP, unusedRows(3));
  const SYNC = '6개월 누름: 칸 값도 6';
  steps.push('--click', '#months button[data-m="6"]');
  want(SYNC, '#months button[data-m="6"][aria-pressed="true"]'); wantJs(SYNC, val(6)); want(SYNC, unusedRows(4));
  const PFLIP_ENTER = '6개월에서 단위 누르고 Enter: 6일로 적용, 6개월을 누르면 개월로 돌아옴';
  steps.push('--click', '#monthsUnit', '--key', 'Enter');
  want(PFLIP_ENTER, '#months[data-period="6d"]'); want(PFLIP_ENTER, '#monthsBox.on[data-unit="d"]'); want(PFLIP_ENTER, none);
  steps.push('--click', '#months button[data-m="6"]');
  want(PFLIP_ENTER, '#months[data-period="6m"] button[data-m="6"][aria-pressed="true"]'); want(PFLIP_ENTER, '#monthsUnit[data-unit="m"]'); wantJs(PFLIP_ENTER, val(6));
  const UP = '+ 누름: 칸이 바로 7, 잠깐 뒤 적용돼 칸이 눌리고 버튼은 풀림';
  steps.push('--click', '#monthsUp');
  wantJs(UP, val(7)); want(UP, '#monthsBox.on[data-unit="m"]'); want(UP, none); want(UP, unusedRows(4));
  wantJs(UP, `document.activeElement !== ${el('#monthsIn')}`);
  const RUN = '+ 세 번 이어 누름: 10, 줄 3개';
  steps.push('--click', '#monthsUp', '--click', '#monthsUp', '--click', '#monthsUp');
  wantJs(RUN, val(10)); want(RUN, unusedRows(3));
  const DOWN = '− 누름: 9';
  steps.push('--click', '#monthsDown');
  wantJs(DOWN, val(9)); want(DOWN, unusedRows(3));
  const KEYS = '↑ ↓ 키: 칸 안에서 1씩 바뀌고 잠깐 뒤 적용, 포커스는 칸에 남음';
  steps.push('--click', '#monthsIn');
  wantJs(KEYS, `${el('#monthsIn')}.selectionStart === 0 && ${el('#monthsIn')}.selectionEnd === 1`);      // a click selects the number: typing replaces it
  steps.push('--key', 'ArrowDown');
  wantJs(KEYS, val(8)); want(KEYS, unusedRows(4));
  steps.push('--key', 'ArrowUp', '--key', 'ArrowUp');
  wantJs(KEYS, val(10)); want(KEYS, unusedRows(3)); wantJs(KEYS, `document.activeElement === ${el('#monthsIn')}`);
  steps.push('--click', '#monthsUp');      // + with the focus in the box: the focus stays there (no blur, so nothing is sent before the step)
  wantJs(KEYS, `${val(11)} && document.activeElement === ${el('#monthsIn')}`); want(KEYS, '#months[data-period="11m"]');
  const TYPED = '12 넣고 Enter: 1년 버튼이 눌리고 칸은 풀림, 값 12는 그대로 보임';
  steps.push('--type', '12', '--key', 'Enter');
  want(TYPED, '#months button[data-m="12"][aria-pressed="true"]'); want(TYPED, '#monthsBox:not(.on)'); wantJs(TYPED, val(12));
  const LOW = '범위 끝 1: −가 비활성 모양, 눌러도 ↓를 눌러도 1 그대로';
  steps.push('--click', '#monthsIn', '--type', '1', '--key', 'Enter');
  want(LOW, '#monthsBox.on'); want(LOW, '#monthsDown:disabled[aria-disabled="true"]'); want(LOW, '#monthsUp:not(:disabled):not([aria-disabled])');
  wantJs(LOW, `${css('#monthsDown')}.opacity === '0.45' && ${css('#monthsDown')}.cursor === 'not-allowed' && ${css('#monthsUp')}.opacity === '1'`);
  steps.push('--click', '#monthsDown', '--click', '#monthsIn', '--key', 'ArrowDown');
  wantJs(LOW, val(1)); want(LOW, '#monthsDown:disabled');
  const HIGH = '범위 끝 120: +가 비활성 모양, ↑를 눌러도 120 그대로';
  steps.push('--type', '120', '--key', 'Enter');
  want(HIGH, '#monthsUp:disabled[aria-disabled="true"]'); want(HIGH, '#monthsDown:not(:disabled)'); want(HIGH, '#rows:not(:has(.r[data-cat="unused"]))');
  steps.push('--click', '#monthsIn', '--key', 'ArrowUp');
  wantJs(HIGH, val(120));
  const DAYS = '45d 뒤 +: 46, 단위는 일 그대로';
  steps.push('--type', '45d', '--key', 'Enter');
  want(DAYS, '#monthsBox.on[data-unit="d"]'); wantJs(DAYS, val(45));
  steps.push('--click', '#monthsUp');
  wantJs(DAYS, val(46)); want(DAYS, '#monthsBox.on[data-unit="d"]'); want(DAYS, '#months[data-period="46d"]'); want(DAYS, unusedRows(4));
  // a number typed right after a step: the step's pause must not send the half-typed value
  const TYPE_AFTER = '↑ 누르고 바로 300을 침: Enter 전에는 안 보내고 46일 그대로, Esc로 46';
  steps.push('--click', '#monthsIn', '--key', 'ArrowUp', '--type', '300');
  wantJs(TYPE_AFTER, `(window.__typed ??= performance.now(), performance.now() - window.__typed > 900)`);
  wantJs(TYPE_AFTER, val(300)); want(TYPE_AFTER, '#months[data-period="46d"]');
  steps.push('--key', 'Escape');
  wantJs(TYPE_AFTER, val(46)); want(TYPE_AFTER, '#months[data-period="46d"]');
  const WIDE = '3650일: 네 자리 값이 칸 안에 다 보이고 +는 비활성';
  steps.push('--click', '#monthsIn', '--type', '3650d', '--key', 'Enter');
  want(WIDE, '#months[data-period="3650d"]'); want(WIDE, '#monthsUp:disabled[aria-disabled="true"]');
  wantJs(WIDE, `${val(3650)} && ${el('#monthsIn')}.scrollWidth <= ${el('#monthsIn')}.clientWidth`);
  const NAMED = '3개월을 넣고 Enter 없이 ↑: 4개월(넣은 단위를 따름)';
  steps.push('--click', '#monthsIn', '--type', '3개월', '--key', 'ArrowUp');
  wantJs(NAMED, val(4)); want(NAMED, '#monthsUnit[data-unit="m"]'); want(NAMED, '#months[data-period="4m"]'); want(NAMED, '#monthsBox.on[data-unit="m"]');
  const BACK = '일 단위에서 1년 누름: 칸 12, 단위 글자도 개월';
  steps.push('--type', '45d', '--key', 'Enter');
  want(BACK, '#months[data-period="45d"]');
  steps.push('--click', '#months button[data-m="12"]');
  want(BACK, '#months button[data-m="12"][aria-pressed="true"]'); wantJs(BACK, val(12)); want(BACK, '#monthsUnit[data-unit="m"]'); want(BACK, '#monthsBox:not(.on)[data-unit="m"]');
  // a preset clicked while a step still waits for its pause: the preset is the newer choice, the step is dropped
  const CANCEL = '+ 누르고 바로 2년: 2년이 적용되고 13은 버림';
  steps.push('--click', '#monthsUp', '--click', '#months button[data-m="24"]');
  want(CANCEL, '#months[data-period="24m"] button[data-m="24"][aria-pressed="true"]'); wantJs(CANCEL, val(24)); want(CANCEL, '#monthsBox:not(.on)'); want(CANCEL, unusedRows(1));
  steps.push('--click', '#months button[data-m="12"]');
  want(CANCEL, '#months[data-period="12m"] button[data-m="12"][aria-pressed="true"]'); wantJs(CANCEL, val(12));
  const ESC = '↑ 누르고 바로 Esc: 13은 버리고 12 그대로';
  steps.push('--click', '#monthsIn', '--key', 'ArrowUp');
  wantJs(ESC, val(13));
  steps.push('--key', 'Escape');
  wantJs(ESC, val(12)); want(ESC, '#months button[data-m="12"][aria-pressed="true"]'); wantJs(ESC, `document.activeElement !== ${el('#monthsIn')}`);
  // leaving the box by a click on a row: the click still lands (the list is not drawn again under the mouse)
  const ROWCLICK = '칸에서 바로 줄 체크 칸을 누름: 체크됨';
  want(ROWCLICK, '#rows .r:first-child[data-cat="unused"] input:not(:checked)');
  steps.push('--click', '#monthsIn', '--click', '#rows .r:first-child input');
  want(ROWCLICK, '#rows .r:first-child[data-cat="unused"] input:checked');
  const STEP_RESCAN = '+ 누르고 바로 다시 검사: 누른 값 13으로 검사';
  steps.push('--click', '#monthsUp', '--click', '#rescan', '--wait-state', 'scanning');
  want(STEP_RESCAN, '#months[aria-disabled="true"]');
  steps.push('--wait-state', 'ready');
  wantJs(STEP_RESCAN, val(13)); want(STEP_RESCAN, '#monthsBox.on[data-unit="m"]'); want(STEP_RESCAN, none); want(STEP_RESCAN, unusedRows(3));
  const NARROW = '좁은 창: 위쪽 줄이 창 안에 다 들어옴';
  steps.push('--resize', '820x600');
  wantJs(NARROW, `document.documentElement.scrollWidth <= innerWidth && ${el('#rescan')}.getBoundingClientRect().right <= innerWidth && ${el('#monthsUp')}.getBoundingClientRect().width === 24`);
  steps.push('--shot', path.join(SHOTS, 'ui-check-box-narrow.png'), '--resize', '1180x780');
  const logName = '보낸 값: 이어 누른 것은 마지막 값만, 버튼·Esc에 밀린 13은 안 감, 1년에서 단위만 누른 12일과 Enter 없이 친 300일도 안 감, 46일은 감, 다시 검사는 13으로';
  const logCheck = (calls) => {
    const sent = calls.filter(c => c.call === 'setMonths').map(c => Math.round(c.months * 1000) / 1000);
    const scans = calls.filter(c => c.call === 'createScan').map(c => c.months);
    const bad = [];
    const at = sent.indexOf(7);
    if (at < 0 || sent[at + 1] !== 10) bad.push(`after 7 comes ${sent[at + 1]} (want 10): ${sent.join(' ')}`);
    if (sent.includes(13)) bad.push(`13 was sent: ${sent.join(' ')}`);
    const days = (n) => Math.round(n / 30.44 * 1000) / 1000;
    if (sent.includes(days(12))) bad.push(`12 days was sent (the unit clicked on 1년): ${sent.join(' ')}`);
    if (sent.includes(days(300))) bad.push(`300 days was sent (typed after a step, no Enter): ${sent.join(' ')}`);
    if (!sent.includes(Math.round(46 / 30.44 * 1000) / 1000)) bad.push(`46 days not sent: ${sent.join(' ')}`);
    if (scans.at(-1) !== 13 || scans.length !== 2) bad.push(`scans ${scans.join(' ')} (want 12 13)`);
    return bad;
  };
  runs.push({ steps, names, asked, delay: '300', logName, logCheck });
}

// The keep list's path box and the Explorer menu switch (fake backend: the picker answers FAKE_PICK, the menu is a value in memory)
{
  const steps = ['--timeout', '8000', '--wait-state', 'ready'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const BAR = '항상 두기 목록: 경로 칸과 탐색기 메뉴 상태가 보이고 목록에선 숨음';
  want(BAR, '#keepBar[hidden]');
  steps.push('--click', '#keepBtn');
  want(BAR, '#keepBar:not([hidden])'); want(BAR, '#keepAdd:disabled'); want(BAR, '#menuState[data-state="off"]');
  const MENU = '탐색기 메뉴: 켜기 누르면 켜짐, 다시 누르면 꺼짐';
  steps.push('--click', '#menuBtn'); want(MENU, '#menuState[data-state="on"]'); want(MENU, '#menuBtn:not(:disabled)');
  steps.push('--click', '#menuBtn'); want(MENU, '#menuState[data-state="off"]');
  const TYPED = '경로 칸: 적고 Enter면 목록에 들고 칸이 비고, 목록에서 그 아래 줄이 빠짐';
  steps.push('--click', '#keepPath', '--type', 'D:\\fake\\unused');
  want(TYPED, '#keepAdd:not(:disabled)');
  steps.push('--key', 'Enter');
  want(TYPED, '#rows .r.keep[data-key="D:/fake/unused"]'); want(TYPED, '#keepAdd:disabled'); want(TYPED, '#toast[data-open]:not([data-kind="bad"])');
  const BAD = '경로 칸: 드라이브 경로가 아니면 빨간 알림, 목록 그대로';
  steps.push('--click', '#keepPath', '--type', 'fake/rel', '--key', 'Enter');
  want(BAD, '#toast[data-open][data-kind="bad"]'); want(BAD, '#rows:not(:has(.r.keep[data-key="fake/rel"]))');
  steps.push('--key', 'Escape');
  const PICK = '폴더 고르기: 고른 폴더가 칸에 들고 넣기로 목록에 듦';
  steps.push('--click', '#keepPick');
  want(PICK, '#keepAdd:not(:disabled)'); want(PICK, '#keepPick:not(:disabled)');
  steps.push('--click', '#keepAdd');
  want(PICK, '#rows .r.keep[data-key="D:/fake/picked"]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-keep-path.png'), '--click', '#keepBtn');
  want(TYPED, '#keepBar[hidden]'); want(TYPED, '#rows .r[data-cat="cache"]'); want(TYPED, '#rows:not(:has(.r[title^="D:/fake/unused/"]))');
  runs.push({ steps, names, asked, delay: null, env: { FAKE_PICK: 'D:/fake/picked' } });
}

// ⓘ 안내: every ⓘ has its bubble text; resting the mouse on one shows the bubble, moving off hides it (also in the keep list)
{
  const steps = ['--timeout', '8000', '--wait-state', 'ready'], names = [], asked = [];
  const want = (name, s) => { steps.push('--wait-for', s); names.push(name); asked.push([s, name]); };
  const wantJs = (name, s) => { steps.push('--wait-js', s); names.push(name); asked.push([s, name]); };
  const ALL = 'ⓘ: 아이콘마다 풍선 글이 있음, 처음엔 풍선 안 보임';
  want(ALL, '.info[data-info="cats"][data-tip] svg'); want(ALL, ':root:not(:has(.info:not([data-tip]), .info[data-tip=""]))'); want(ALL, '#tip:not([data-open])');
  const HOVER = 'ⓘ: 마우스를 올리면 풍선이 뜨고 떼면 사라짐';
  steps.push('--hover', '#lh .c-st .info');
  want(HOVER, '#tip[data-open]'); want(HOVER, '#lh .c-st .info[aria-describedby="tip"]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-info-verdict.png'));
  steps.push('--hover', '.side .info[data-info="cats"]');
  want(HOVER, '.side .info[data-info="cats"][aria-describedby="tip"]'); want(HOVER, '#tip[data-open]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-info-cats.png'));
  steps.push('--hover', '#rescan');
  want(HOVER, '#tip:not([data-open])'); want(HOVER, ':root:not(:has([aria-describedby="tip"]))');
  const DLG = 'ⓘ: 확인 창 안 풍선이 창 위로 뜨고, Esc로 창을 닫으면 풍선도 사라짐';
  steps.push('--click', '#remove');
  want(DLG, '#overlay[data-open] #dialog dt .info[data-info="admin"][data-tip]');
  steps.push('--hover', '#dialog dt .info[data-info="admin"]');
  want(DLG, '#tip[data-open]'); want(DLG, '#dialog .info[data-info="admin"][aria-describedby="tip"]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-info-dialog.png'));
  steps.push('--key', 'Escape');
  want(DLG, '#overlay:not([data-open])'); want(DLG, '#tip:not([data-open])');
  const KEEP = 'ⓘ: 항상 두기 목록의 탐색기 메뉴 풍선';
  steps.push('--click', '#keepBtn');
  want(KEEP, '#onlyInfo[hidden]');
  steps.push('--hover', '#keepBar .info[data-info="menu"]');
  want(KEEP, '#tip[data-open]');
  steps.push('--shot', path.join(SHOTS, 'ui-check-info-menu.png'));
  runs.push({ steps, names, asked, delay: null });
}

// Every run gets a throw-away state folder (never the PC's own %LOCALAPPDATA%/drive-clean); runs that name the same home share one
const at = process.argv.indexOf('--shard');
const [part, parts] = at < 0 ? [1, 1] : process.argv[at + 1].split('/').map(Number);
const HOMES = path.resolve(HERE, `../../temp/test-run/ui-homes-${part}`);
fs.rmSync(HOMES, { recursive: true, force: true });
let pass = 0, total = 0, failed = false;
const homeOf = (r) => r.home || `run-${runs.indexOf(r)}`;      // runs with the same home stay together in one part
const homes = [...new Set(runs.map(homeOf))];
for (const r of runs.filter(x => homes.indexOf(homeOf(x)) % parts === part - 1)) {
  const began = Date.now();
  const set = [...new Set(r.names)];
  total += set.length + (r.logCheck ? 1 : 0);
  const home = path.join(HOMES, r.home || `run-${runs.indexOf(r)}`);
  fs.mkdirSync(home, { recursive: true });
  const callLog = r.logCheck ? path.join(HOMES, `calls-${runs.indexOf(r)}.jsonl`) : null;
  const cap = spawnSync(process.execPath, [path.join(HERE, 'capture.mjs'), '--serve', '--backend', path.join(HERE, 'fake-backend.mjs'), '--home', home, ...(r.delay ? ['--delay', r.delay] : []), ...r.steps],
    { encoding: 'utf8', windowsHide: true, timeout: 240000, env: { ...process.env, ...(r.env || {}), ...(callLog ? { FAKE_LOG: callLog } : {}) } });
  const out = (cap.stdout || '') + (cap.stderr || '');
  console.log(`run ${runs.indexOf(r) + 1}/${runs.length}: ${((Date.now() - began) / 1000).toFixed(1)}s`);
  if (cap.status === 0) {
    for (const n of set) console.log('PASS ' + n);
    pass += set.length;
    if (r.logCheck) {
      const bad = r.logCheck(fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
      if (bad.length) { failed = true; console.log('UI FAIL ' + r.logName + '  ← ' + bad.join(' / ')); }
      else { console.log('PASS ' + r.logName); pass += 1; }
    }
  } else {
    failed = true;
    console.log(out.trim());
    const hit = r.asked.filter(([s]) => out.includes(`waiting for ${s} `));      // the same selector can belong to more than one check
    console.log('UI FAIL ' + (hit.length ? [...new Set(hit.map(x => x[1]))].join(' / ') + '  ← ' + hit[0][0] : '(capture exit ' + cap.status + ')'));
  }
}
fs.rmSync(HOMES, { recursive: true, force: true });
console.log(`UI ${failed ? 'FAIL' : 'PASS'} ${pass}/${total}`);
process.exit(failed ? 1 : 0);
