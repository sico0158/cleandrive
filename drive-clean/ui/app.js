// app.js — the one screen of the drive clean tool.
// <html data-state> tells tests and the capture script where the screen is:
//   loading → scanning → ready → confirm → removing → result → ready   (error when the scan could not run)
//   settings, rollback: the settings window and its "previous version" question
const $ = (s, r = document) => r.querySelector(s);
const root = document.documentElement;
const token = new URLSearchParams(location.search).get('t') || '';

const CATS = [
  ['cache', '캐시'], ['installer', '설치 파일'], ['log', '로그·덤프'], ['temp', '임시 파일'],
  ['leftover', '잔여 폴더'], ['recycle', '휴지통'], ['unused', '장기 미사용'], ['duplicate', '중복 파일'],
];
const CAT_NAME = Object.fromEntries(CATS);
const SKIP_NAME = { running: '실행 중', locked: '사용 중', changed: '검사 후 변경', protected: '보호 위치', link: '링크 폴더', error: '오류', chosen: '휴지통 용량',
  admin: '관리자 권한', uninstall: '제거 버튼 전용', 'over-quota': '용량 초과', 'not-supported': '휴지통 없음',
  guard: 'Windows 보안', kept: '제외 목록', tangled: '권한 오류', unverified: '영구 삭제됨', stopped: '이동 중단' };
const NO_RECYCLE_NAME = { 'over-quota': '용량 초과', 'not-supported': '휴지통 없음', tangled: '권한 오류' };

const st = {
  drives: [], scanDrives: [], items: [], progress: {}, walk: null,
  scan: 'idle', seq: -1, error: null, period: '12m', inUnit: 'm', periodWant: null,
  filter: 'all', onlyChecked: false, onlyHold: new Set(), checked: new Map(), keep: [], recycleCheck: true, menu: 'off',
  sort: { key: 'size', dir: 'desc' },      // list order: size (biggest first) or date (oldest first), a second click turns it round
  dialog: null,          // null | 'confirm' | 'removing' | 'result' | 'settings' | 'rollback'
  update: null,          // /api/update: the program's own version and what an update is doing
  loaded: false,
};

// ---------------------------------------------------------------- small helpers

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (typeof v === 'boolean') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false && kid !== '') el.append(kid);
  return el;
}

// A control that cannot be used now: the disabled property and aria-disabled always say the same thing.
function setOff(el, off) {
  el.disabled = !!off;
  if (off) el.setAttribute('aria-disabled', 'true'); else el.removeAttribute('aria-disabled');
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'x-dc-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { text: data.message || '' });
  return data;
}
const say = (e) => e.text || e.message;      // the server's words for the screen, otherwise its code

function fmtSize(n) {
  if (!n) return '0';
  const gb = n / 1024 ** 3;
  if (gb >= 0.1) return (gb >= 1000 ? Math.round(gb).toLocaleString('en-US') : gb.toFixed(1)) + 'GB';
  const mb = n / 1024 ** 2;
  if (mb >= 1) return Math.round(mb) + 'MB';
  return Math.max(1, Math.round(n / 1024)) + 'KB';
}
const gbInt = (n) => Math.round(n / 1024 ** 3).toLocaleString('en-US');
// free space before and after a delete: two decimals, so a change of a few hundred MB still shows in the two numbers
const fmtFree = (n) => (n >= 1024 ** 3 ? (n / 1024 ** 3).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + 'GB' : fmtSize(n));
const sumSize = (list) => list.reduce((s, i) => s + i.size, 0);
const countSize = (list) => (list.length ? `${list.length} · ${fmtSize(sumSize(list))}` : '0');

// ---------------------------------------------------------------- ⓘ 안내
// What a feature does is not written on the screen: it sits in the bubble of the ⓘ next to its name (the hub's infoIcon look).
// index.html places <span class="info" data-info="key">; dialogs add theirs with info(key). One plain line each.
const TIPS = {
  period: '이 기간 넘게 사용하지 않은 폴더·프로그램을 "장기 미사용"에 표시 · 칸에 45일·3개월처럼 입력 후 Enter, 단위를 누르면 일↔개월 전환',
  drives: '선택한 드라이브만 검사 · 숫자는 여유 공간 / 전체 용량 · 페이지 파일·최대 절전 파일은 Windows 시스템 파일이라 크기만 표시',
  cats: '캐시: 삭제해도 자동 재생성\n설치 파일: 재다운로드 가능\n로그·덤프: 이전 기록\n임시 파일: 사용 후 남은 파일\n잔여 폴더: 제거한 프로그램이 남긴 폴더\n휴지통: 삭제한 파일\n장기 미사용: 설정한 기간 넘게 사용하지 않은 폴더·프로그램\n중복 파일: 같은 파일이 여러 위치에 있음',
  keep: '제외 목록의 폴더는 검사 결과에 표시하지 않고 삭제하지 않음 · 목록 줄에 마우스를 올리고 "제외"로 추가',
  only: '선택한 항목만 표시',
  verdict: '삭제 가능: 자동 재생성되거나 재다운로드 가능, 기본 선택\n확인 필요: 직접 확인 후 선택, 기본 선택 안 함\n관리자: 삭제할 때 관리자 확인 창 표시\n권한 오류: 관리자 권한으로 권한을 수정한 뒤 영구 삭제\n실행 중: 프로그램이 사용 중이라 삭제 불가\nWindows 보안: 보호된 폴더 안이라 삭제 불가',
  keepPath: '폴더 경로를 입력하거나 선택해 그 폴더 전체를 제외 목록에 추가',
  menu: '켜면 탐색기 폴더 우클릭 메뉴에 "드라이브 정리: 제외 목록에 추가"가 생김 · 이 창을 열지 않아도 추가 가능',
  delMode: '"확인 필요" 항목을 휴지통으로 이동할지 영구 삭제할지 선택 · "삭제 가능" 항목은 항상 영구 삭제',
  admin: '이 항목을 삭제할 때 관리자 확인 창이 한 번 표시됨 · 거절하면 그 항목만 건너뜀',
  noRecycle: '휴지통 용량 초과, 휴지통이 없는 드라이브, 권한 오류 항목 · 항목마다 영구 삭제나 건너뛰기 선택',
  skipped: '실행 중·사용 중: 프로그램이 사용 중이라 남김\n검사 후 변경: 검사 후 내용이 바뀌어 남김\n보호 위치: 작업 폴더 등 보호 대상이라 남김\n링크 폴더: 다른 위치를 가리키는 폴더라 남김\n제거 버튼 전용: 줄 안 "제거"로만 삭제\n관리자 권한: 관리자 확인을 거절함\n휴지통 용량·용량 초과·휴지통 없음: 건너뛰기를 선택함\n이동 중단: 휴지통에서 찾을 수 없는 항목이 생겨 나머지는 이동하지 않음\n오류: 삭제 실패',
  space: '삭제 전과 후의 여유 공간 · 휴지통으로 이동한 용량은 휴지통을 비워야 늘어남',
  lost: '휴지통으로 이동했지만 휴지통에서 찾을 수 없음 · 복원 불가',
  autoCheck: '프로그램을 켤 때 새 버전이 있는지 확인 · 다운로드와 설치는 버튼을 눌렀을 때만 진행',
  proxy: '비워 두면 환경 변수와 Windows 프록시 설정 사용 · 예: 10.0.0.1:8080',
  readiness: '네트워크: 새 버전 확인과 다운로드에 사용\n프로그램 폴더: 업데이트하려면 쓰기 권한 필요\n실행 환경: 이 프로그램을 실행하는 Node.js',
  updateActs: '지금 확인: 새 버전이 있는지 확인\n파일로 업데이트: 다른 PC에서 받은 zip 파일로 업데이트, 같은 폴더에 .sha256 파일 필요\n이전 버전으로: 업데이트하기 전 버전으로 복원, 설정·제외 목록·삭제 기록은 유지',
};
const INFO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.6h.01"/></svg>';
function fillInfo(el) {
  const text = TIPS[el.dataset.info] || '';
  el.tabIndex = 0;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', text);
  el.dataset.tip = text;
  el.innerHTML = INFO_SVG;
  return el;
}
const info = (key) => fillInfo(h('span', { class: 'info', 'data-info': key }));

// One bubble for the whole screen: shown after a short rest on an ⓘ (at once when moving from one ⓘ to the next),
// below it or above when there is no room; gone on leave, a click, a scroll or Escape. Keyboard focus shows it too.
const tip = (() => {
  let cur = null, timer = 0, lastShown = 0;
  function hide() {
    clearTimeout(timer);
    const node = $('#tip');
    if (node.hasAttribute('data-open')) lastShown = Date.now();
    delete node.dataset.open;
    cur?.removeAttribute('aria-describedby');
    cur = null;
  }
  function place(t, node) {
    const r = t.getBoundingClientRect();
    node.style.left = '0px'; node.style.top = '0px';
    const w = node.offsetWidth, hh = node.offsetHeight;
    const below = r.bottom + 8 + hh < innerHeight - 8;
    node.style.left = `${Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8)}px`;
    node.style.top = `${below ? r.bottom + 8 : Math.max(8, r.top - 8 - hh)}px`;
  }
  function show(t) {
    if (t === cur) return;
    hide();
    if (!t.dataset.tip) return;
    cur = t;
    timer = setTimeout(() => {
      if (!cur?.isConnected) { hide(); return; }
      const node = $('#tip');
      node.textContent = cur.dataset.tip;
      place(cur, node);
      cur.setAttribute('aria-describedby', 'tip');
      requestAnimationFrame(() => { if (cur) node.dataset.open = ''; });
    }, Date.now() - lastShown < 400 ? 0 : 450);
  }
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const t = e.target.closest?.('.info[data-tip]');
    if (t) show(t); else if (cur) hide();
  });
  document.addEventListener('focusin', (e) => { const t = e.target.closest?.('.info[data-tip]'); if (t && t.matches(':focus-visible')) show(t); });
  document.addEventListener('focusout', (e) => { if (cur && e.target === cur && !cur.matches(':hover')) hide(); });
  document.addEventListener('pointerout', (e) => { if (cur && !e.relatedTarget) hide(); });   // left the window
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('scroll', hide, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && cur) hide(); }, true);
  return { hide };
})();

let toastTimer = null;
// kind: '' plain, 'ok' something started, 'bad' it did not happen (a red edge; tests wait on data-kind)
function toast(text, kind = '', ms = 4000) {
  if (st.update?.phase === 'applying') return;      // the server is ending on purpose: a lost connection is no error now
  const el = $('#toast');
  el.textContent = text;
  el.dataset.kind = kind;
  el.dataset.open = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => delete el.dataset.open, ms);
}

// ---------------------------------------------------------------- state

const driveOn = (letter) => st.drives.find(d => d.letter === letter)?.checked !== false;
const canCheck = (i) => i.selectable && !i.running && !i.guard;
const shownItems = () => st.items.filter(i => driveOn(i.drive));
const inCategory = (i) => st.filter === 'all' || i.category === st.filter;
const isPicked = (i) => canPick(i) && !!st.checked.get(i.id);
// 선택 항목만: the category and sort still apply; a row unticked while it is on stays (onlyHold)
// until the view is turned off, another category is picked or a new scan starts
const visibleItems = () => shownItems().filter(i => inCategory(i) && (!st.onlyChecked || isPicked(i) || st.onlyHold.has(i.id)));
function setCheck(i, on) {
  if (!on && st.onlyChecked) st.onlyHold.add(i.id);
  st.checked.set(i.id, on);
}
// Rows that can be removed now: all of them once the scan is over, and while it runs the rows of finished categories.
const catReady = (cat) => st.scan === 'done' || (st.scan === 'scanning' && st.progress[cat]?.state === 'done');
// A row whose category is still being searched cannot be checked yet; what it was (or would be) checked as comes back when it can.
const canPick = (i) => canCheck(i) && catReady(i.category);
const readyCats = () => CATS.map(([c]) => c).filter(catReady).join();
const selectedItems = () => shownItems().filter(isPicked);

// The server sends rows biggest first, then by name; ties keep that order. Rows without a date stay at the end.
function sortRows(list) {
  const { key, dir } = st.sort;
  const sign = dir === 'asc' ? 1 : -1;
  return [...list].sort((a, b) => {
    if (key !== 'date') return (a.size - b.size) * sign;
    if (!a.lastUsed || !b.lastUsed) return a.lastUsed ? -1 : b.lastUsed ? 1 : 0;
    return a.lastUsed < b.lastUsed ? -sign : a.lastUsed > b.lastUsed ? sign : 0;
  });
}

function setItems(items) {
  st.items = items || [];
  for (const i of st.items) {
    if (!st.checked.has(i.id)) st.checked.set(i.id, i.verdict === 'ok');   // ok starts checked, check starts unchecked
    if (!canCheck(i)) st.checked.set(i.id, false);
  }
}

function applySnapshot(s) {
  // an answer that left the server before a newer scan began (안 쓴 기간 sent, then 다시 검사 at once) would undo "scanning"
  if (s.seq !== undefined && s.seq < st.seq) return;
  if (s.seq !== undefined && s.seq !== st.seq) { st.seq = s.seq; st.checked.clear(); st.onlyHold.clear(); }   // a new scan starts from the default checks
  st.scan = s.state; if (s.period) st.period = s.period; st.progress = s.progress || {}; st.walk = s.walk || null; st.stopped = !!s.stopped;
  st.error = s.error || null; st.scanDrives = s.drives || [];
  setItems(s.items);
  render();
}

function syncView() {
  const base = st.scan === 'scanning' ? 'scanning' : st.scan === 'done' ? 'ready' : st.scan === 'error' ? 'error' : 'loading';
  root.dataset.state = st.dialog || base;
}

// ---------------------------------------------------------------- render

function render() { renderTop(); renderDrives(); renderSide(); renderRows(); renderSel(); syncView(); }

function renderTop() {
  const scanning = st.scan === 'scanning';
  const stopped = st.scan === 'done' && st.stopped;
  $('#scanBadge').hidden = !scanning && !stopped;
  $('#scanBadge').dataset.kind = stopped ? 'stopped' : 'scanning';
  $('#scanBadge .spin').hidden = stopped;
  $('#scanText').textContent = stopped ? '검사 중지' : st.walk ? `검사 중 · ${st.walk}` : '검사 중';
  $('#stop').hidden = !scanning;
  if (st.walk) root.dataset.walk = st.walk; else delete root.dataset.walk;
  // the period can change only on a finished scan: until then the whole group shows as off (why sits in its title, not on the screen)
  const locked = st.scan !== 'done' || st.stopped;
  const seg = $('#months');
  const why = !locked ? '' : st.scan === 'scanning' ? '검사 중 변경 불가' : st.stopped || st.scan === 'error' ? '다시 검사 후 변경 가능' : '';
  if (locked) seg.setAttribute('aria-disabled', 'true'); else seg.removeAttribute('aria-disabled');
  if (why) seg.title = why; else seg.removeAttribute('title');
  seg.dataset.period = st.period;
  for (const b of seg.querySelectorAll('button[data-m]')) {
    b.setAttribute('aria-pressed', String(`${b.dataset.m}m` === st.period));
    setOff(b, locked);
  }
  const mi = $('#monthsIn');
  setOff(mi, locked); setOff($('#monthsUnit'), locked);
  if (document.activeElement !== mi && !stepTimer && !st.periodWant) {   // not while a value is being typed, stepped or sent
    mi.value = periodBoxText();
    st.inUnit = st.period.slice(-1);
  }
  showUnit();
  $('#monthsBox').classList.toggle('on', !isPresetPeriod(st.period));
  $('#monthsBox').dataset.unit = st.inUnit;
  setOff($('#rescan'), !st.loaded || st.dialog === 'removing');
}

// Windows' own big files: measured and shown under their drive, never listed as something to delete.
function systemRows(d) {
  const sy = d.system || {};
  return [['페이지 파일', (sy.pagefile || 0) + (sy.swapfile || 0)], ['최대 절전 파일', sy.hiberfil || 0]].filter(x => x[1] > 0);
}

function renderDrives() {
  const box = $('#drives');
  const sig = JSON.stringify(st.drives.map(d => [d.letter, d.label, d.kind, d.size, d.free, systemRows(d)]));
  if (box.dataset.sig === sig) {       // same values: only the checks can differ (a rebuild would drop keyboard focus)
    for (const el of box.querySelectorAll('.drv')) $('input', el).checked = !!st.drives.find(d => d.letter === el.dataset.letter)?.checked;
    return;
  }
  box.dataset.sig = sig;
  box.replaceChildren(...st.drives.flatMap(d => [
    h('label', { class: 'check drv', 'data-letter': d.letter },
      h('input', { type: 'checkbox', checked: !!d.checked, onchange: (e) => toggleDrive(d, e.target.checked) }),
      h('span', { class: 'nmv' }, `${d.letter}: `, h('em', { text: d.label || d.kind || '' })),
      h('span', { class: 'v num', text: `${gbInt(d.free)} / ${gbInt(d.size)}GB` }),
    ),
    ...systemRows(d).map(([name, bytes]) => h('div', { class: 'sysl', 'data-of': d.letter },
      h('span', { text: name }), h('span', { class: 'v num', text: fmtSize(bytes) }))),
  ]));
}

function catValue(el, list, busy) {
  el.replaceChildren(...[busy && h('i', { class: 'spin' }), (!busy || list.length) ? countSize(list) : null].filter(Boolean));
}

function renderSide() {
  const shown = shownItems();
  const scanning = st.scan === 'scanning';
  for (const b of $('#cats').children) {
    const cat = b.dataset.cat;
    b.setAttribute('aria-pressed', String(st.filter === cat));
    const list = cat === 'all' ? shown : shown.filter(i => i.category === cat);
    const busy = scanning && (cat === 'all' || st.progress[cat]?.state !== 'done');
    b.dataset.busy = String(busy);
    catValue($('.v', b), list, busy);
  }
  $('#keepBtn').setAttribute('aria-pressed', String(st.filter === 'keep'));
  $('#keepN').textContent = String(st.keep.length);
}

function rowButton(text, act, fn) {
  return h('button', { type: 'button', class: 'btn sm ghost', 'data-act': act, text, onclick: fn });
}

const LRM = String.fromCharCode(8206);
function itemRow(i) {
  const cb = h('input', {
    type: 'checkbox', 'aria-label': i.name, checked: canPick(i) && !!st.checked.get(i.id),
    onchange: (e) => { setCheck(i, e.target.checked); renderSel(); },
  });
  setOff(cb, !canPick(i));
  const badges = [];
  if (i.running) badges.push(h('span', { class: 'badge warn', text: '실행 중' }));
  if (i.guard) badges.push(h('span', { class: 'badge warn', text: 'Windows 보안' }));
  else badges.push(i.verdict === 'ok' ? h('span', { class: 'badge ok', text: '삭제 가능' }) : h('span', { class: 'badge warn', text: '확인 필요' }));
  // a tangled row always goes through the administrator step: one badge says both, three would not fit a narrow window
  if (i.tangled) badges.push(h('span', { class: 'badge warn', text: '권한 오류' }));
  else if (i.admin) badges.push(h('span', { class: 'badge', text: '관리자' }));
  return h('div', {
    class: `r${i.running || i.guard ? ' off' : ''}${!canPick(i) && !i.running && !i.guard ? ' lock' : ''}${i.actionType === 'uninstall-only' ? ' uo' : ''}`,
    'data-id': i.id, 'data-cat': i.category, 'data-verdict': i.verdict, title: i.keyPath,
    onclick: (e) => {
      if (e.target.closest('button,input') || !canPick(i)) return;
      cb.checked = !cb.checked; setCheck(i, cb.checked); renderSel();
    },
  },
    cb,
    h('span', { class: 'nmw' },
      h('span', { class: 'nmi' },
        h('span', { class: 'nmt' },
          h('span', { class: 'nml' }, h('span', { class: 'nm', text: i.name })),
          // second text line: kind (note) and the reason or unused period (why); a row with neither has no second line
          (i.note || i.why) && h('span', { class: 'l2' },
            i.note && h('span', { class: 'k', text: i.note }),
            i.note && i.why && h('span', { class: 'dot', text: ' · ' }),
            i.why && h('span', { class: 'w', text: i.why }),
          ),
          // the end of a path tells rows apart, so a long path is cut at its start (right-to-left box, text kept left-to-right)
          h('span', { class: 'pth', text: LRM + (i.keyPath || '') + LRM }),
        ),
        h('span', { class: 'rb' },
          rowButton('열기', 'open', () => act('/api/open', i)),
          rowButton('제외', 'keep', () => keepItem(i)),
        ),
      ),
      i.uninstall && rowButton(uninstalling.has(i.id) ? '실행 중' : '제거', 'uninstall', () => uninstall(i)),
    ),
    h('span', { class: 'c-cat', text: CAT_NAME[i.category] || i.category }),
    h('span', { class: 'c-drv', text: i.drive }),
    h('span', { class: 'c-sz num', text: fmtSize(i.size) }),
    h('span', { class: 'c-dt num', text: i.lastUsed || '' }),
    h('span', { class: 'c-st' }, badges),
  );
}

// A narrow window drops the date column (style.css). Asked only while the item list is shown: the keep list hides every column head.
const dateColumnShown = () => $('#lh .sort[data-sort="date"]').getClientRects().length > 0;

function keepRow(k) {
  const isPath = /^[A-Za-z]:\//.test(k.key);
  return h('div', { class: 'r keep', 'data-key': k.key },
    h('span', { class: 'nm', text: k.label || k.key }),
    h('span', { class: 'kp mono', text: isPath ? k.key : '' }),
    h('button', { type: 'button', class: 'btn sm ghost', 'data-act': 'unkeep', text: '해제', onclick: () => unkeep(k) }),
  );
}

function renderRows() {
  const box = $('#rows');
  const keepMode = st.filter === 'keep';
  $('#lh').classList.toggle('keepmode', keepMode);
  for (const el of document.querySelectorAll('#lh .col')) el.hidden = keepMode;
  $('#all').hidden = keepMode;
  $('#onlyChecked').hidden = keepMode;
  $('#onlyInfo').hidden = keepMode;
  $('#onlyChecked').setAttribute('aria-pressed', String(st.onlyChecked));
  $('#keepBar').hidden = !keepMode;
  if (keepMode) {
    $('#found').textContent = `제외 목록 ${st.keep.length}건`;
    box.replaceChildren(...(st.keep.length ? st.keep.map(keepRow) : [h('div', { class: 'empty', text: '제외 항목 없음' })]));
    return;
  }
  if (st.sort.key === 'date' && !dateColumnShown()) st.sort = { key: 'size', dir: 'desc' };
  for (const b of document.querySelectorAll('#lh .sort')) {
    const on = b.dataset.sort === st.sort.key;
    b.setAttribute('aria-pressed', String(on));
    if (on) b.dataset.dir = st.sort.dir; else delete b.dataset.dir;
  }
  const list = sortRows(visibleItems());
  $('#found').textContent = `항목 ${list.length}건`;
  if (list.length) { box.replaceChildren(...list.map(itemRow)); return; }
  const text = st.scan === 'error' ? '검사 실패' : st.onlyChecked ? '선택 항목 없음' : st.scan === 'done' ? '항목 없음' : '검사 중';
  box.replaceChildren(h('div', { class: 'empty' }, text, st.scan === 'error' && h('div', { class: 'hint mono', text: st.error || '' })));
}

function renderSel() {
  const all = $('#all');
  if (st.filter !== 'keep') {
    const can = visibleItems().filter(canPick);
    const on = can.filter(i => st.checked.get(i.id)).length;
    setOff(all, can.length === 0);
    all.checked = can.length > 0 && on === can.length;
    all.indeterminate = on > 0 && on < can.length;
  }
  const picked = shownItems().filter(i => inCategory(i) && isPicked(i)).length;
  $('#onlyN').textContent = picked;
  $('#onlyChecked').dataset.n = picked;
  const sel = selectedItems();
  $('#sum').textContent = sel.length ? `선택 ${sel.length}건 · ${fmtSize(sumSize(sel))}` : '선택 0건';
  setOff($('#remove'), sel.length === 0 || !!st.dialog);
  for (const b of $('#delMode').children) b.setAttribute('aria-pressed', String((b.dataset.recycle === '1') === st.recycleCheck));
}

// ---------------------------------------------------------------- actions

// 안 쓴 기간: a token "12m" / "45d" from the server. The presets are the month buttons. The box takes "45", "45d", "45일",
// "3m", "3개월"; a bare number is in the unit shown next to it. The server reads the text and refuses what is not a period.
const isPresetPeriod = (t) => t.endsWith('m') && [...$('#months').querySelectorAll('button[data-m]')].some(b => `${b.dataset.m}m` === t);
const periodBoxText = () => st.period.slice(0, -1);   // the box always shows the number in use (12 on 1년), a preset lights its button as well
const PERIOD_RANGE = { m: [1, 120], d: [1, 3650] };   // the same limits as lib/period.mjs
const STEP_APPLY_MS = 400;   // a run of steps is sent once, this long after the last one

// The number the box holds now; text that does not start with one counts as the period in use.
function boxNumber() {
  const m = /^\s*([0-9]+)/.exec($('#monthsIn').value);
  return m ? Number(m[1]) : Number(st.period.slice(0, -1));
}
const UNIT_TEXT = { m: 'm', '개월': 'm', '달': 'm', d: 'd', '일': 'd' };   // the unit words lib/period.mjs reads

// − and +: off with the box, and at the end of the range
function showSteps() {
  const locked = $('#monthsIn').disabled;
  const [lo, hi] = PERIOD_RANGE[st.inUnit];
  const n = boxNumber();
  setOff($('#monthsDown'), locked || n <= lo);
  setOff($('#monthsUp'), locked || n >= hi);
  // the box is a spin button for screen readers: its number, range and unit
  const mi = $('#monthsIn');
  mi.setAttribute('aria-valuemin', lo); mi.setAttribute('aria-valuemax', hi);
  mi.setAttribute('aria-valuenow', n); mi.setAttribute('aria-valuetext', `${n}${st.inUnit === 'd' ? '일' : '개월'}`);
}

// One step up or down (the − + buttons, ↑ ↓ in the box): the box shows it at once, the list follows after a short pause.
let stepTimer = null;
function step(by) {
  const mi = $('#monthsIn');
  if (mi.disabled) return;
  const word = (/^\s*[0-9]+\s*([a-zA-Z가-힣]+)\s*$/.exec(mi.value)?.[1] || '').toLowerCase();
  const named = Object.hasOwn(UNIT_TEXT, word) ? UNIT_TEXT[word] : null;
  if (named && named !== st.inUnit) { st.inUnit = named; showUnit(); }   // "45d" typed, then a step: it stays days
  const [lo, hi] = PERIOD_RANGE[st.inUnit];
  mi.value = String(Math.min(hi, Math.max(lo, boxNumber() + by)));
  showSteps();
  clearTimeout(stepTimer);
  stepTimer = setTimeout(applyBox, STEP_APPLY_MS);
}

// What the box holds becomes the period (Enter, leaving the box, the pause after a step).
function applyBox() { return setPeriod($('#monthsIn').value, st.inUnit); }

let rescanTimer = null;
async function startScan() {
  clearTimeout(rescanTimer);
  try {
    // a period chosen a moment ago (the box loses focus when 다시 검사 is clicked) may not be back from the server yet;
    // a step still waiting for its pause goes along as well
    let stepped = null;
    if (stepTimer) { clearTimeout(stepTimer); stepTimer = null; stepped = { period: $('#monthsIn').value, unit: st.inUnit }; }
    const want = st.periodWant || stepped || { period: st.period };
    st.periodWant = null;
    await api('POST', '/api/scan', { drives: st.drives.filter(d => d.checked).map(d => d.letter), ...want });
  } catch (e) { toast(say(e)); }
}

async function stopScan() {
  if (st.scan !== 'scanning') return;
  try { applySnapshot(await api('POST', '/api/stop')); } catch (e) { if (e.message !== 'not scanning') toast(say(e)); }   // it ended by itself in that moment: nothing to say
}

function toggleDrive(d, on) {
  d.checked = on;
  api('POST', '/api/settings', { drives: { [d.letter]: on } }).catch(e => toast(say(e)));
  // A drive that was not part of the last scan has to be read; an unchecked one just leaves the list.
  if (on && !st.scanDrives.includes(d.letter)) { clearTimeout(rescanTimer); rescanTimer = setTimeout(startScan, 800); }
  render();
}

async function setPeriod(text, unit) {
  clearTimeout(stepTimer); stepTimer = null;   // a step still waiting for its pause is over: this value is the newer one
  text = String(text).trim();
  // nothing to send: only the box goes back (the rows are left alone, a click on one may be what took the focus away)
  if (/^[0-9]+$/.test(text) && `${Number(text)}${unit}` === st.period) { renderTop(); return 'same'; }
  if (!text || st.scan !== 'done' || st.stopped) { renderTop(); return 'skip'; }
  const want = { period: text, unit };
  st.periodWant = want;
  try {
    const snap = await api('POST', '/api/months', want);   // a refused text comes back as the current state: the box shows it again
    if (st.periodWant === want) st.periodWant = null;      // answered: the box follows the state again (not when a newer value is already on its way)
    applySnapshot(snap);
    return snap.refused ? 'refused' : 'ok';
  } catch (e) {
    if (e.message !== 'scan not finished') toast(say(e));   // 다시 검사 went first and took this period
    render();
    return 'skip';
  } finally { if (st.periodWant === want) st.periodWant = null; }
}

function showUnit() {
  const u = $('#monthsUnit');
  u.textContent = st.inUnit === 'd' ? '일' : '개월';
  u.dataset.unit = st.inUnit;
  showSteps();   // the range belongs to the unit
}

async function flipUnit() {
  const mi = $('#monthsIn');
  const before = st.inUnit;
  st.inUnit = before === 'd' ? 'm' : 'd';
  showUnit();
  // on 6개월·1년·2년 the unit only starts an edit (Enter or leaving the box takes it, Esc drops it): one click must not turn 12개월 into 12일
  const onPreset = isPresetPeriod(st.period) && mi.value.trim() === periodBoxText();
  if (onPreset || !/^[0-9]+$/.test(mi.value.trim())) { mi.focus(); return; }
  const r = await setPeriod(mi.value, st.inUnit);   // the number in the box now counts in the other unit
  if (r === 'refused' || r === 'skip') { st.inUnit = before; showUnit(); }   // not taken: the unit goes back with the value
}

async function act(path, i) {
  try { await api('POST', path, { id: i.id }); } catch (e) { toast(say(e)); }
}

// 제거 on a program row starts that program's own uninstaller. The server answers once it started
// (after the UAC prompt, if the uninstaller asks for one) or says why it did not.
const uninstalling = new Set();
async function uninstall(i) {
  if (uninstalling.has(i.id)) return;
  uninstalling.add(i.id); renderRows();
  toast(`제거 프로그램 실행 중 · ${i.name}`, '', 120000);
  try {
    const r = await api('POST', '/api/uninstall', { id: i.id });
    if (r.started) toast(`제거 프로그램 실행됨 · ${i.name}`, 'ok', 8000);
    else toast(`제거 실패 · ${r.why || '원인 불명'}`, 'bad', 10000);
  } catch (e) {
    toast(`제거 실패 · ${e.message}`, 'bad', 10000);
  } finally {
    uninstalling.delete(i.id); renderRows();
  }
}

async function keepItem(i) {
  try {
    const out = await api('POST', '/api/keep', { id: i.id });
    st.keep = out.keep; setItems(out.items); render();
  } catch (e) { toast(say(e)); }
}

// ---------------------------------------------------------------- keep list: a folder by path, the Explorer menu

const KEEP_WHY = { 'not-local': '드라이브 폴더 아님', missing: '폴더 없음', 'not-folder': '폴더 아님', unreadable: 'keep.json 읽기 실패', busy: 'keep.json 사용 중',
  'no-launcher': '실행 파일 없음', readonly: '읽기 전용' };
const MENU_TEXT = { on: '켜짐', off: '꺼짐', other: '다른 위치', unknown: '알 수 없음' };
const MENU_BTN = { on: '끄기', off: '켜기', other: '위치 변경', unknown: '켜기' };

async function keepPath() {
  const box = $('#keepPath');
  const path = box.value.trim();
  if (!path) return;
  $('#keepAdd').disabled = true;
  try {
    const out = await api('POST', '/api/keep', { path });
    if (out.refused) { toast(KEEP_WHY[out.refused] || out.refused, 'bad'); $('#keepAdd').disabled = false; return; }
    st.keep = out.keep; setItems(out.items);
    box.value = '';
    toast(out.added ? '제외 목록에 추가됨' : '이미 제외 목록에 있음');
    render();
  } catch (e) { toast(KEEP_WHY[e.message] || e.message, 'bad'); }
  $('#keepAdd').disabled = !box.value.trim();
}

async function pickKeepFolder() {
  const b = $('#keepPick');
  b.disabled = true;
  try {
    const { path } = await api('POST', '/api/keep/pick');
    if (path) { $('#keepPath').value = path; $('#keepAdd').disabled = false; $('#keepPath').focus(); }
  } catch (e) { toast(KEEP_WHY[e.message] || e.message, 'bad'); }
  b.disabled = false;
}

function renderMenu(state) {
  st.menu = state in MENU_TEXT ? state : 'unknown';
  $('#menuState').dataset.state = st.menu;
  $('#menuText').textContent = MENU_TEXT[st.menu];
  $('#menuBtn').textContent = MENU_BTN[st.menu];
}

// The Explorer menu writes keep.json while this window is open: the list is read again when it is opened and
// when the window comes back to the front. When it changed, the rows are asked again (the server hides kept ones).
async function reloadKeep() {
  try {
    const was = JSON.stringify(st.keep);
    st.keep = (await api('GET', '/api/keep')).keep;
    if (JSON.stringify(st.keep) === was) return;
    if (!st.dialog && st.loaded) setItems((await api('GET', '/api/items')).items);
    render();
  } catch { /* the old list stays */ }
}

async function loadMenu() {
  try { renderMenu((await api('GET', '/api/shell-menu')).state); } catch { renderMenu('unknown'); }
}

async function toggleMenu() {
  const b = $('#menuBtn');
  b.disabled = true;
  try { renderMenu((await api(st.menu === 'on' ? 'DELETE' : 'POST', '/api/shell-menu')).state); } catch (e) { toast(KEEP_WHY[e.message] || e.message, 'bad'); }
  b.disabled = false;
}

async function unkeep(k) {
  try { st.keep = (await api('DELETE', '/api/keep', { key: k.key })).keep; render(); } catch (e) { toast(say(e)); }
}

// ---------------------------------------------------------------- dialog (confirm → removing → result)

let dialogBack = null;
function openDialog(kind, title, body, foot, focusEl) {
  const first = !st.dialog;
  if (first) dialogBack = document.activeElement;
  st.dialog = kind;
  tip.hide();
  $('#dialog').replaceChildren(
    h('div', { class: 'dlg-h', id: 'dlgTitle', text: title }),
    h('div', { class: 'dlg-b' }, body),
    foot && h('div', { class: 'dlg-f' }, foot),
  );
  $('#overlay').dataset.open = '';
  $('.win').inert = true;
  render();
  (focusEl || $('#dialog')).focus?.();
}

function closeDialog() {
  tip.hide();
  st.dialog = null;
  delete $('#overlay').dataset.open;
  $('.win').inert = false;
  render();
  if (dialogBack?.isConnected) dialogBack.focus?.();
  dialogBack = null;
}

async function askRemove() {
  const ids = selectedItems().map(i => i.id);
  if (!ids.length) return;
  setOff($('#remove'), true);
  let pre;
  try {
    pre = await api('POST', '/api/preview', { ids, recycleCheck: st.recycleCheck });
    applySnapshot(await api('GET', '/api/items'));        // preview re-reads which apps are open
  } catch (e) { toast(say(e)); renderSel(); return; }
  if (st.dialog || st.update?.phase === 'applying') { renderSel(); return; }       // 설정 was opened meanwhile

  const names = new Map(st.items.map(i => [i.id, i]));
  const running = new Set(pre.running || []);
  const go = (pre.ids || ids).filter(id => !running.has(id));
  const noRecycle = (pre.noRecycle || []).filter(n => !running.has(n.id));
  const choice = Object.fromEntries(noRecycle.map(n => [n.id, 'skip']));
  if (!go.length) { toast('실행 중'); renderSel(); return; }
  // rows that really go to the Recycle Bin: "check" rows that are not open in an app and that the bin can take
  const toRecycle = go.filter(id => names.get(id)?.verdict === 'check' && names.get(id)?.actionType === 'delete' && !noRecycle.some(n => n.id === id)).length;

  const rowsKv = [
    ['선택', `${pre.count}건 · ${fmtSize(pre.size)}`, 'count'],
    ['확인 필요', `${pre.checkCount}건`, 'check'],
    st.recycleCheck && ['휴지통으로 이동', `${toRecycle}건`, 'recycle'],
    ['관리자 권한', `${pre.adminCount}건`, 'admin'],
    running.size > 0 && ['실행 중', `${running.size}건`, 'running'],
  ].filter(Boolean);
  const body = [h('dl', { class: 'kv' }, rowsKv.map(([k, v, key]) => [h('dt', {}, k, key === 'admin' && info('admin')), h('dd', { class: 'num', 'data-k': key, text: v })]))];
  if (noRecycle.length) {
    body.push(h('div', { class: 'sub' }, `휴지통 이동 불가 ${noRecycle.length}건`, info('noRecycle')));
    for (const n of noRecycle) {
      const seg = h('div', { class: 'seg', role: 'group', 'aria-label': names.get(n.id)?.name || n.id },
        ...[['delete', '영구 삭제'], ['skip', '건너뛰기']].map(([val, text]) => h('button', {
          type: 'button', 'data-v': val, 'aria-pressed': String(choice[n.id] === val), text,
          onclick: () => { choice[n.id] = val; for (const b of seg.children) b.setAttribute('aria-pressed', String(b.dataset.v === val)); },
        })));
      body.push(h('div', { class: 'pick', 'data-id': n.id },
        h('span', { class: 'nm', text: names.get(n.id)?.name || n.id }),
        h('span', { class: 'sz num', text: fmtSize(n.size) }),
        h('span', { class: 'badge warn', text: NO_RECYCLE_NAME[n.reason] || n.reason }),
        seg));
    }
  }
  const cancel = h('button', { type: 'button', class: 'btn', id: 'dlgCancel', text: '취소', onclick: closeDialog });
  const ok = h('button', { type: 'button', class: 'btn danger', id: 'dlgOk', text: '제거', onclick: () => doRemove(go, choice, names, noRecycle) });
  openDialog('confirm', '제거', body, [cancel, ok], cancel);
}

async function doRemove(ids, choice, names, noRecycle) {
  openDialog('removing', '제거 중', h('div', { class: 'working' }, h('i', { class: 'spin' }), h('span', { class: 'num', id: 'workText', text: `0 / ${ids.length}` })), null);
  let res;
  try { res = await api('POST', '/api/remove', { ids, recycleCheck: st.recycleCheck, overQuota: choice }); }
  catch (e) { closeDialog(); toast(say(e)); return; }

  const done = new Set(res.done || []);
  const skipped = [...(res.skipped || [])];
  for (const [id, v] of Object.entries(choice)) if (v === 'skip' && ids.includes(id) && !done.has(id) && !skipped.some(s => s.id === id)) skipped.push({ id, reason: 'chosen', why: noRecycle.find(n => n.id === id)?.reason });
  const body = [h('div', { class: 'metrics' },
    h('div', { class: 'metric' }, h('div', { class: 'k', text: '확보' }), h('div', { class: 'n num', id: 'resFreed', text: fmtSize(res.freed) })),
    h('div', { class: 'metric' }, h('div', { class: 'k', text: '휴지통으로 이동' }), h('div', { class: 'n num', id: 'resRecycled', text: fmtSize(res.recycled) })),
    h('div', { class: 'metric' }, h('div', { class: 'k', text: '건너뜀' }), h('div', { class: 'n num', id: 'resSkipped', text: `${skipped.length}건` })),
  )];
  // free space of each drive read before and after the delete (what went to the Recycle Bin does not show up here)
  const space = res.space || [];
  if (space.length) {
    body.push(h('div', { class: 'sub' }, '여유 공간', info('space')));
    body.push(h('dl', { class: 'kv', id: 'resSpace' }, space.map(s => [
      h('dt', { text: `${s.letter}:` }),
      h('dd', { class: 'num', 'data-letter': s.letter, 'data-gain': String(s.after - s.before) },
        `${fmtFree(s.before)} → ${fmtFree(s.after)}`, s.after > s.before && h('span', { class: 'gain', text: `+${fmtSize(s.after - s.before)}` })),
    ])));
    for (const s of space) { const d = st.drives.find(x => x.letter === s.letter); if (d) d.free = s.after; }
  }
  if (skipped.length) {
    body.push(h('div', { class: 'sub' }, `건너뜀 ${skipped.length}건`, info('skipped')));
    for (const s of skipped) {
      body.push(h('div', { class: 'pick', 'data-id': s.id, 'data-reason': s.reason },
        h('span', { class: 'nm', text: names.get(s.id)?.name || s.id }),
        s.files > 0 && h('span', { class: 'sz num', text: `파일 ${s.files}개` }),
        h('span', { class: 'badge warn', text: (s.reason === 'chosen' && NO_RECYCLE_NAME[s.why]) || SKIP_NAME[s.reason] || s.reason })));
    }
  }
  // sent to the Recycle Bin but no record was found there afterwards: those files cannot be restored
  const lost = res.unverified || [];
  if (lost.length) {
    body.push(h('div', { class: 'sub', id: 'resLost' }, `영구 삭제됨 ${lost.length}건`, info('lost')));
    for (const u of lost) {
      body.push(h('div', { class: 'pick', 'data-id': u.id, 'data-reason': 'unverified' },
        h('span', { class: 'nm', text: names.get(u.id)?.name || u.id }),
        u.files > 0 && h('span', { class: 'sz num', text: `파일 ${u.files}개` }),
        h('span', { class: 'badge bad', text: fmtSize(u.size || 0) })));
    }
  }
  if (res.logFile) body.push(h('div', { class: 'logline mono', text: res.logFile }));
  const ok = h('button', { type: 'button', class: 'btn', id: 'dlgOk', text: '확인', onclick: closeDialog });
  try { applySnapshot(await api('GET', '/api/items')); } catch { /* the event stream brings the list */ }
  openDialog('result', '결과', body, [ok], ok);
}

// ---------------------------------------------------------------- the program's own update: line under the header, settings

const mb = (n) => (n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0);
const REACHED = ['ok', 'none', 'notfound', 'ratelimit'];     // GitHub answered, whatever the answer was
let closedOpen = false;       // a record that cannot be closed for good (not undone yet) was put away in this window

/** What the line shows now: { kind, title, sub, tone, at, buttons } or null. */
function updateLine(u) {
  const btn = (id, text, fn, off) => ({ id, text, fn, off });
  const later = btn('updLater', '나중에', () => updateAct('later'));
  if (u.phase === 'applying') return { kind: 'applying', title: '업데이트 적용 중', sub: '잠시 뒤 다시 시작' };
  if (u.phase === 'downloading') {
    const part = u.total ? Math.min(1, u.got / u.total) : 0;
    return { kind: 'downloading', title: `${u.target} 다운로드 중`, sub: `${Math.floor(part * 100)}% · ${mb(u.got)}/${mb(u.total)}MB`, at: part, buttons: [btn('updCancel', '취소', () => updateAct('cancel'))] };
  }
  if (u.phase === 'verifying') return { kind: 'verifying', title: '업데이트 파일 검사 중', spin: true };
  if (u.result && !u.result.ok && !(u.result.open && closedOpen)) {
    const again = u.result.open ? null : u.phase === 'ready' ? btn('updRetry', '다시 시도', () => updateAct('apply'), !!u.busy) : u.hasNew ? btn('updRetry', '다시 시도', () => updateAct('download')) : null;
    return { kind: 'failed', title: '업데이트 실패', sub: u.result.message, tone: 'bad', buttons: [again, btn('updLater', '나중에', () => { closedOpen = true; return updateAct('ack'); })] };
  }
  if (u.phase === 'error') return { kind: 'error', title: '업데이트 실패', sub: u.message, tone: 'bad', buttons: [u.hasNew && btn('updRetry', '다시 시도', () => updateAct('download')), later] };
  if (!u.banner) return null;
  if (u.phase === 'ready') return { kind: 'ready', title: `${u.staged} 업데이트 준비됨`, sub: u.busy, warn: true, buttons: [btn('updApply', '다시 시작', () => updateAct('apply'), !!u.busy), later] };
  return { kind: 'available', title: `새 버전 ${u.latest}`, sub: `현재 ${u.current}${u.size ? ` · ${mb(u.size)}MB` : ''}`, buttons: [btn('updGo', '업데이트', () => updateAct('download')), later] };
}

let barTimer = null;
function renderUpdate() {
  const u = st.update;
  if (!u) return;
  $('#appVer').hidden = !u.current;
  $('#appVer').textContent = u.current ? `v${u.current}` : '';
  const bar = $('#updateBar'), row = $('#updateRow'), line = updateLine(u);
  const look = line && [line.kind, ...(line.buttons || []).filter(Boolean).map(b => b.id)].join(' ');
  if (!line) {
    if ('open' in bar.dataset) {
      if (row.contains(document.activeElement)) $('#settingsBtn').focus();
      delete bar.dataset.open;
      clearTimeout(barTimer);
      barTimer = setTimeout(() => { bar.hidden = true; delete bar.dataset.kind; delete row.dataset.look; row.replaceChildren(); }, 240);    // after it is folded
    }
  } else {
    clearTimeout(barTimer);
    // the same line again (progress, a reason that came or went): only the changed parts, so focus and hover stay
    if (row.dataset.look !== look || !row.firstChild) {
      const had = row.contains(document.activeElement);
      row.replaceChildren(
        ...[line.spin && h('i', { class: 'spin' }),
          h('span', { class: `h num${line.tone ? ` ${line.tone}` : ''}`, role: 'status' }),
          line.kind === 'downloading' && h('span', { class: 'pbar', role: 'progressbar', 'aria-label': '다운로드', 'aria-valuemin': '0', 'aria-valuemax': '100' }, h('i')),
          h('span', { class: `s num${line.warn ? ' warn' : ''}` }), h('span', { class: 'sp' }),
          ...(line.buttons || []).filter(Boolean).map((b, i) => h('button', { type: 'button', id: b.id, class: `btn sm ${i === 0 && b.id !== 'updLater' ? 'outline' : 'ghost'}`, text: b.text }))].filter(Boolean));
      bar.dataset.kind = line.kind;
      row.dataset.look = look;
      if (had) (row.querySelector('button') || $('#settingsBtn')).focus();
    }
    const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    put($('.h', row), line.title);
    put($('.s', row), line.sub || '');
    $('.s', row).title = line.tone ? line.sub || '' : '';
    if (line.at !== undefined) { $('.pbar i', row).style.setProperty('--at', line.at); $('.pbar', row).setAttribute('aria-valuenow', Math.floor(line.at * 100)); }
    for (const b of (line.buttons || []).filter(Boolean)) { const el = $(`#${b.id}`, row); el.onclick = b.fn; if (el.disabled !== !!b.off) setOff(el, b.off); el.title = b.off ? u.busy : ''; }
    if (!('open' in bar.dataset)) { bar.hidden = false; void bar.offsetHeight; bar.dataset.open = ''; }
  }
  if (st.dialog === 'settings') fillSettings();
}

function applyUpdate(u) {
  const was = st.update;
  if (was && u.n < was.n) return;       // older than what is shown (the answer to 취소 came after the event that it is over)
  st.update = u;
  if (u.phase === 'applying' && was?.phase !== 'applying') { delete $('#toast').dataset.open; if (st.dialog && st.dialog !== 'removing') closeDialog(); }
  if (u.result?.ok) {        // said once: closing it is what the server is told
    toast(`${u.result.to} 버전으로 ${u.result.action === 'rollback' ? '복원' : '업데이트'}됨`, 'ok', 6000);
    u.result = null;
    api('POST', '/api/update/ack').catch(() => {});
  }
  renderUpdate();
}

async function loadUpdate() { try { applyUpdate(await api('GET', '/api/update')); } catch { /* the next event brings it */ } }

async function updateAct(name, body) {
  try {
    const u = await api('POST', `/api/update/${name}`, body || {});
    applyUpdate(u);
    return u;
  } catch (e) { toast(say(e), 'bad', 6000); return null; }
}

// ---- 설정: version, connection, the look at the start, proxy, readiness, actions

let ready = null;
async function loadReady() { try { ready = (await api('GET', '/api/ready')).items; } catch { ready = null; } if (st.dialog === 'settings') fillSettings(); }
const READY_NAME = { network: '네트워크', writable: '프로그램 폴더', runtime: '실행 환경' };

function settingsChanged() {
  const u = st.update;
  return $('#setAuto').checked !== u.auto || $('#setProxy').value.trim() !== u.proxy;
}
const typedProxy = () => { const p = $('#setProxy').value.trim(); return p === st.update.proxy ? {} : { proxy: p }; };

function openSettings() {
  if (!st.update || st.dialog) return;
  const u = st.update;
  const row = (name, tipKey, ...dd) => [h('dt', {}, name, tipKey && info(tipKey)), h('dd', {}, dd)];
  // the button is off while its work runs: the focus comes back to it, or to the next thing that can be pressed
  const act = (id, text, fn) => h('button', { type: 'button', class: 'btn sm outline', id, text, onclick: async () => {
    await fn();
    if (st.dialog !== 'settings' || document.activeElement !== document.body) return;
    const el = $(`#${id}`);
    (el.disabled ? $('#dlgCancel') : el).focus();
  } });
  const body = [
    h('dl', { class: 'set' },
      row('버전', null, h('span', { class: 'num', id: 'setVer' })),
      row('연결', null, h('span', { class: 'num', id: 'setNet' })),
      row('자동 확인', 'autoCheck', h('label', { class: 'check' }, h('input', { type: 'checkbox', id: 'setAuto', checked: u.auto, onchange: fillSettings }), '켤 때 확인')),
      row('프록시', 'proxy', h('input', { type: 'text', class: 'field sm mono', id: 'setProxy', placeholder: '자동', maxlength: '200', autocomplete: 'off', spellcheck: 'false', 'aria-label': '프록시', oninput: fillSettings,
        onkeydown: (e) => { if (e.key === 'Enter' && settingsChanged()) saveSettings(); } }))),
    h('div', { class: 'sub' }, '준비 상태', info('readiness')),
    h('dl', { class: 'set', id: 'setReady' }),
    h('div', { class: 'acts' },
      act('setCheck', '지금 확인', checkNow),
      act('setGo', '업데이트', () => updateAct(st.update.phase === 'ready' ? 'apply' : 'download')),
      act('setFile', '파일로 업데이트', updateFromFile),
      act('setBack', '이전 버전으로', askRollback), info('updateActs')),
  ];
  const cancel = h('button', { type: 'button', class: 'btn', id: 'dlgCancel', text: '취소', onclick: closeDialog });
  const ok = h('button', { type: 'button', class: 'btn', id: 'dlgOk', text: '저장', onclick: saveSettings });
  openDialog('settings', '설정', body, [cancel, ok], cancel);
  $('#setProxy').value = u.proxy;
  fillSettings();
  loadReady();
}

let picking = false;
function fillSettings() {
  const u = st.update, el = $('#setVer');
  if (!el || !u) return;
  el.textContent = !u.supported ? '소스 실행' : u.hasNew ? `${u.current} · 최신 ${u.latest}` : u.status === 'ok' ? `${u.current} · 최신 버전` : u.current;
  const net = $('#setNet'), good = REACHED.includes(u.status), time = u.checkedAt ? new Date(u.checkedAt).toTimeString().slice(0, 5) : '';
  net.textContent = u.checking ? '확인 중' : !u.status ? '확인 안 함' : good ? `연결됨 · ${u.status === 'ok' ? '' : `${u.netMessage} · `}${time} 확인` : `연결 안 됨 · ${u.netMessage}`;
  net.className = `num${u.checking || !u.status ? '' : good ? ' good' : ' bad'}`;
  const moving = ['downloading', 'verifying', 'applying'].includes(u.phase);
  setOff($('#setCheck'), !u.supported || u.checking || moving);
  $('#setGo').textContent = u.phase === 'ready' ? '다시 시작' : '업데이트';
  setOff($('#setGo'), moving || (u.phase === 'ready' ? !!u.busy : !u.hasNew));
  $('#setGo').title = u.phase === 'ready' ? u.busy : '';
  setOff($('#setFile'), !u.supported || moving || picking);
  setOff($('#setBack'), !u.prevVersion || moving || !!u.busy);
  $('#setBack').title = u.prevVersion ? u.busy || u.prevVersion : '';
  setOff($('#dlgOk'), !settingsChanged());
  const items = ready || Object.keys(READY_NAME).map(key => ({ key, ok: null, text: '확인 중' }));
  const sig = JSON.stringify(items);
  const box = $('#setReady');
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.replaceChildren(...items.flatMap(i => [h('dt', { text: READY_NAME[i.key] }), h('dd', { 'data-k': i.key },
    h('span', { class: `num${i.ok === false ? ' bad' : i.ok ? ' good' : ''}`, text: i.text }),
    i.ok === false && h('button', { type: 'button', class: 'btn sm outline', text: '다시 확인', onclick: i.key === 'network' ? checkNow : loadReady }))]));
}

async function checkNow() {
  const u = await updateAct('check', typedProxy());
  if (u) loadReady();
}

async function updateFromFile() {
  picking = true; fillSettings();
  const u = await updateAct('file');
  picking = false;
  if (u && !u.canceled && st.dialog === 'settings') closeDialog();      // the line under the header goes on from here
  else if (st.dialog === 'settings') fillSettings();
}

async function saveSettings() {
  const u = await updateAct('settings', { auto: $('#setAuto').checked, proxy: $('#setProxy').value });
  if (u && st.dialog === 'settings') { closeDialog(); toast('설정 저장됨'); }
}

function askRollback() {
  const u = st.update;
  const cancel = h('button', { type: 'button', class: 'btn', id: 'dlgCancel', text: '취소', onclick: closeDialog });
  const ok = h('button', { type: 'button', class: 'btn', id: 'dlgOk', text: '다시 시작', onclick: async () => { setOff(ok, true); if (!await updateAct('rollback')) setOff(ok, false); } });
  openDialog('rollback', '이전 버전으로', [h('dl', { class: 'kv' }, h('dt', { text: '현재' }), h('dd', { class: 'num', text: u.current }), h('dt', { text: '복원할 버전' }), h('dd', { class: 'num', text: u.prevVersion }))], [cancel, ok], cancel);
}

// ---------------------------------------------------------------- wiring

function wire() {
  for (const el of document.querySelectorAll('.info[data-info]')) fillInfo(el);
  $('#cats').replaceChildren(...[['all', '전체'], ...CATS].map(([cat, name]) => h('button', {
    type: 'button', class: 'cat', 'data-cat': cat, 'aria-pressed': 'false',
    onclick: () => { st.filter = cat; st.onlyHold.clear(); $('#scroller').scrollTop = 0; render(); },
  }, h('span', { text: name }), h('span', { class: 'v num' }))));
  $('#keepBtn').addEventListener('click', () => {
    st.filter = st.filter === 'keep' ? 'all' : 'keep'; st.onlyHold.clear(); $('#scroller').scrollTop = 0; render();
    if (st.filter === 'keep') { loadMenu(); reloadKeep(); }
  });
  const kp = $('#keepPath');
  kp.addEventListener('input', () => { $('#keepAdd').disabled = !kp.value.trim(); });
  kp.addEventListener('keydown', (e) => { if (e.key === 'Enter') keepPath(); else if (e.key === 'Escape') { kp.value = ''; $('#keepAdd').disabled = true; } });
  $('#keepAdd').addEventListener('click', keepPath);
  $('#keepPick').addEventListener('click', pickKeepFolder);
  $('#menuBtn').addEventListener('click', toggleMenu);
  window.addEventListener('focus', () => { if (st.loaded && !st.dialog) reloadKeep(); });
  $('#months').addEventListener('click', (e) => { const b = e.target.closest('button[data-m]'); if (b && !b.disabled) setPeriod(b.dataset.m, 'm'); });
  const mi = $('#monthsIn');
  // the box holds the number in use: a click selects it, so typing replaces it
  mi.addEventListener('focus', () => mi.select());
  // typing after a step: the step no longer waits to be taken (a half-typed number must not be sent)
  mi.addEventListener('input', () => { clearTimeout(stepTimer); stepTimer = null; showSteps(); });
  // leaving the box takes what it holds (Enter leaves it); the same value again changes nothing
  mi.addEventListener('blur', applyBox);
  mi.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') mi.blur();
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); step(e.key === 'ArrowUp' ? 1 : -1); }
    else if (e.key === 'Escape') {   // back to the period in use, value and unit
      clearTimeout(stepTimer); stepTimer = null;
      mi.value = periodBoxText(); st.inUnit = st.period.slice(-1);
      mi.blur();
    }
  });
  // the unit and the − + buttons are not focus stops for the mouse: a click on them leaves the box as it is (no blur)
  for (const id of ['#monthsUnit', '#monthsDown', '#monthsUp']) $(id).addEventListener('mousedown', (e) => e.preventDefault());
  $('#monthsUnit').addEventListener('click', flipUnit);
  $('#monthsDown').addEventListener('click', () => step(-1));
  $('#monthsUp').addEventListener('click', () => step(1));
  $('#rescan').addEventListener('click', startScan);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#stop').addEventListener('click', stopScan);
  for (const b of document.querySelectorAll('#lh .sort')) {
    b.addEventListener('click', () => {
      const key = b.dataset.sort;
      st.sort = st.sort.key === key ? { key, dir: st.sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'date' ? 'asc' : 'desc' };
      $('#scroller').scrollTop = 0;
      renderRows();
    });
  }
  $('#onlyChecked').addEventListener('click', () => { st.onlyChecked = !st.onlyChecked; st.onlyHold.clear(); $('#scroller').scrollTop = 0; renderRows(); renderSel(); });
  $('#all').addEventListener('change', (e) => {
    for (const i of visibleItems()) if (canPick(i)) setCheck(i, e.target.checked);
    renderRows(); renderSel();
  });
  // 휴지통으로 | 바로 지우기: what a "check" row does when removed (the "ok" rows are always deleted outright)
  for (const b of $('#delMode').children) b.addEventListener('click', () => {
    const v = b.dataset.recycle === '1';
    if (v === st.recycleCheck) return;
    st.recycleCheck = v; renderSel();
    api('POST', '/api/settings', { recycleCheck: st.recycleCheck }).catch(err => toast(err.message));
  });
  $('#remove').addEventListener('click', askRemove);
  $('#close').addEventListener('click', async () => { try { await api('POST', '/api/quit'); } catch { /* server already gone */ } window.close(); });
  $('#overlay').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget && st.dialog !== 'removing') closeDialog(); });
  document.addEventListener('keydown', (e) => {
    if (!st.dialog) return;
    if (e.key === 'Escape' && st.dialog !== 'removing') { e.preventDefault(); closeDialog(); return; }
    if (e.key !== 'Tab') return;
    const f = [...$('#dialog').querySelectorAll('button:not(:disabled), input:not(:disabled), .info[tabindex]')];
    if (!f.length) { e.preventDefault(); return; }
    const at = f.indexOf(document.activeElement);
    if (e.shiftKey && at <= 0) { e.preventDefault(); f.at(-1).focus(); }
    else if (!e.shiftKey && (at === -1 || at === f.length - 1)) { e.preventDefault(); f[0].focus(); }
  });
  // the window got narrow while the list was in date order: the date column is gone, so the order goes back to size
  new ResizeObserver(() => { if (st.sort.key === 'date' && st.filter !== 'keep' && !dateColumnShown()) renderRows(); }).observe($('.list'));
  let lastLook = 0;
  window.addEventListener('focus', async () => {      // an app closed meanwhile → its row opens up again
    if (st.dialog || st.scan !== 'done' || Date.now() - lastLook < 5000) return;
    lastLook = Date.now();
    try { applySnapshot(await api('GET', '/api/items?running=1')); } catch { /* next focus tries again */ }
  });
}

function connect() {
  const es = new EventSource(`/api/events?t=${encodeURIComponent(token)}`);
  const on = (name, fn) => es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
  on('state', (s) => { applySnapshot(s); if (s.state === 'idle') startScan(); });
  on('update', applyUpdate);
  es.addEventListener('open', loadUpdate);
  es.addEventListener('error', () => { if (st.update?.phase === 'applying') window.close(); });     // the new version opens its own window
  on('progress', (p) => {
    const was = readyCats();
    st.progress = p.progress || {}; st.walk = p.walk || null;
    renderTop(); renderSide();
    if (readyCats() !== was && st.filter !== 'keep') renderRows();      // a category that got through opens its rows
    renderSel();
  });
  on('items', (p) => { if (p.period) st.period = p.period; setItems(p.items); render(); });
  on('done', applySnapshot);
  on('removing', (p) => {
    const el = $('#workText');
    if (el && p.total) el.textContent = `${p.index || 0} / ${p.total}`;
  });
}

async function boot() {
  wire();
  render();
  loadUpdate();
  try {
    const d = await api('GET', '/api/drives');
    st.drives = d.drives; st.recycleCheck = d.recycleCheck; st.period = d.period || '12m';
    st.keep = (await api('GET', '/api/keep')).keep;
    st.loaded = true;
  } catch (e) {
    st.scan = 'error'; st.error = e.message; render();
    return;
  }
  render();
  connect();
}

boot();
