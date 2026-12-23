// update-ui-check.mjs — node drive-clean/test/update-ui-check.mjs [run name]
// The version in the header, the update line under it and the settings window, in headless Edge (capture.mjs, no window).
// Each run is a small release folder of its own (update-fixture.mjs) with the fake backend and a release address on this PC.
// Also measured: contrast of every text (WCAG AA 4.5:1), no status dots, no .primary, every ⓘ has a bubble.
// Screenshots go to temp/test-run/shots/update-*.png. Runs go four at a time.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from '../swap.mjs';
import { makePackage, releaseServer, shaMap, writeList, zipPackage } from './update-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T = path.resolve(HERE, '../../temp/test-run', `update-ui-${process.pid}`);
const SHOTS = path.resolve(HERE, '../../temp/test-run/shots');
const only = process.argv[2] || '';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let pass = 0; const failed = [];
fs.mkdirSync(T, { recursive: true });

// ---- the page measured from inside ----
// text colour against what is really behind it: half-clear layers are laid over each other from the page up
const CONTRAST = (sel) => `(() => {
  const rgba = (c) => { const x = document.createElement('canvas').getContext('2d', { willReadFrequently: true }); x.clearRect(0, 0, 1, 1); x.fillStyle = c; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = (c) => { const f = c.slice(0, 3).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * f[0] + .7152 * f[1] + .0722 * f[2]; };
  const out = [];
  for (const root of document.querySelectorAll(${JSON.stringify(sel)})) for (const el of [root, ...root.querySelectorAll('*')]) {
    const text = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data.trim()).join('') || (el.matches('input[type=text]') ? el.value || el.placeholder : '');
    if (!text || !el.getClientRects().length || el.closest(':disabled')) continue;
    const layers = []; for (let p = el; p; p = p.parentElement) layers.push(rgba(getComputedStyle(p).backgroundColor));
    const back = layers.reverse().reduce((b, a) => over(a, b), [18, 18, 18, 1]);
    const ink = over(rgba(getComputedStyle(el.matches('input') && !el.value ? el : el, el.matches('input') && !el.value ? '::placeholder' : null).color), back);
    const [hi, lo] = [lum(ink), lum(back)].sort((a, b) => b - a);
    out.push([Math.round((hi + .05) / (lo + .05) * 100) / 100, text.slice(0, 24)]);
  }
  return out.sort((a, b) => a[0] - b[0]);
})()`;
const q = (s) => `document.querySelector(${JSON.stringify(s)})`;
const text = (s) => `(${q(s)}?.textContent ?? null)`;
const BAR = '#updateBar', openBar = (kind) => `#updateBar[data-open][data-kind="${kind}"]`;

const BUTTONS = `[...document.querySelectorAll('#updateRow button')].map(b => b.id)`;
const POST = (s, name, body) => `fetch('/api/update/${name}', { method: 'POST', headers: { 'x-dc-token': '${s.token}', 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then(r => r.json()).then(u => u.phase)`;

// ---- one run ----
const servers = new Set();
function serve(pkg, home, env) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(pkg, 'drive-clean', 'server.mjs')], { cwd: pkg, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, DRIVE_CLEAN_HOME: home, DRIVE_CLEAN_BACKEND: path.join(HERE, 'fake-backend.mjs'), DRIVE_CLEAN_NO_WINDOW: '1', DRIVE_CLEAN_IDLE_MS: '0', HTTPS_PROXY: '', FAKE_DELAY: '10', ...env } });
    servers.add(c);
    let b = '';
    c.stdout.on('data', d => { b += d; if (b.includes('\n')) resolve({ child: c, ...JSON.parse(b.split('\n')[0]) }); });
    c.once('exit', () => { servers.delete(c); reject(new Error(`server ended: ${b}`)); });
  });
}
function capture(url, steps) {
  return new Promise((resolve) => {
    let out = '';
    const c = spawn(process.execPath, [path.join(HERE, 'capture.mjs'), url, '--timeout', '20000', ...steps], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
    c.on('close', (code) => resolve({ code, out, values: out.split('\n').filter(l => l.startsWith('eval: ')).map(l => (l.trim() === 'eval: undefined' ? null : JSON.parse(l.slice(6)))) }));
  });
}
/** list: ['name', step…, expected] — a step pair ['--eval', js] with an expected value (or a function) is compared; others just have to work. */
async function run(name, { version = '1.0.0', pkg, home = {}, rel, env = {}, list, after, refused = 0 }) {
  if (only && only !== name) return;
  const dir = path.join(T, name), H = path.join(dir, 'home');
  const root = pkg ? pkg(path.join(dir, 'app')) : makePackage(path.join(dir, 'app'), version);
  fs.mkdirSync(H, { recursive: true });
  for (const [f, v] of Object.entries(home)) { if (typeof v === 'function') v(path.join(H, f)); else writeJson(path.join(H, f), v); }
  const srv = rel ? await releaseServer(rel) : null;
  const s = await serve(root, H, { ...(srv ? srv.env : {}), ...env });
  const steps = [], wants = [];
  if (typeof list === 'function') list = list(s, dir);
  for (const [what, args, want] of list) { steps.push(...args); if (args.at(-2) === '--eval') wants.push([what, want]); }
  if (!steps.includes('--shot')) steps.push('--shot', path.join(SHOTS, `update-${name}.png`));
  const r = await capture(s.url, steps);
  const evals = [...r.values];
  const lines = [];
  for (const [what, want] of wants) {
    const got = evals.shift();
    if (want === undefined) continue;       // a step whose answer does not matter
    let ok;
    try { ok = typeof want === 'function' ? want(got) : JSON.stringify(got) === JSON.stringify(want); } catch { ok = false; }
    if (ok) pass++; else failed.push(`${name}: ${what}`);
    lines.push(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n       ${JSON.stringify(got)}`}`);
  }
  // an answer the server refuses on purpose shows up in the page's console as well
  const said = r.out.split('\n').filter(l => l.startsWith('console: '));
  if (r.code === 0 || (r.code === 2 && said.length === refused && said.every(l => /status of 400/.test(l)))) pass++; else { failed.push(`${name}: page (exit ${r.code})`); lines.push(`  FAIL page: ${r.out.split('\n').filter(l => /console:|failed/.test(l)).join(' / ')}`); }
  if (after) for (const [what, ok, extra] of await after({ root, H, s, srv })) { if (ok) pass++; else failed.push(`${name}: ${what}`); lines.push(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n       ${extra}`}`); }
  if (s.child.exitCode === null) { s.child.kill(); await new Promise(x => (s.child.exitCode !== null || s.child.signalCode ? x() : s.child.once('exit', x))); }
  await srv?.close();
  console.log(`${name}\n${lines.join('\n')}`);
}
const readable = (l) => l.length > 0 && l[0][0] >= 4.5;
const measured = [];
const aa = (sel, what) => [`${what}: 글자 명암비 4.5:1 이상`, ['--eval', CONTRAST(sel)], (l) => { measured.push([what, l[0]]); return readable(l); }];
const shot = (n) => ['shot', ['--shot', path.join(SHOTS, `update-${n}.png`)]];
const wait = (sel) => ['wait', ['--wait-for', sel]];
const js = (e) => ['wait', ['--wait-js', e]];
const click = (sel) => ['click', ['--click', sel]];
const NO_DOTS = ['배너·설정 창에 상태 점과 .primary 없음', ['--eval', `document.querySelectorAll('${BAR} .dot, ${BAR} .d, ${BAR} .primary, #dialog .dot, #dialog .d, #dialog .primary, #settingsBtn.primary').length + [...document.querySelectorAll('${BAR}, #dialog')].filter(e => /[●•]/.test(e.textContent)).length`], 0];

// ---- releases ----
const NEW = makePackage(path.join(T, 'rel'), '1.1.0');
const Z = zipPackage(NEW, path.join(T, 'zips'), '1.1.0');
const ok = { version: '1.1.0', ...Z };
const quiet = { update: { auto: false, proxy: '' } };
const staged = { 'updates/staged/1.1.0': (d) => fs.cpSync(NEW, d, { recursive: true }) };

const jobs = [
  () => run('available', { rel: { ...ok, mode: 'slow' }, list: [
    wait(openBar('available')),
    ['머리에 지금 버전', ['--eval', text('#appVer')], 'v1.0.0'],
    ['새 버전·현재·크기', ['--eval', `[...document.querySelectorAll('#updateRow .h, #updateRow .s')].map(e => e.textContent).join('|')`], (t) => /^새 버전 1\.1\.0\|현재 1\.0\.0 · [\d.]+MB$/.test(t)],
    ['버튼은 업데이트·나중에', ['--eval', `[...document.querySelectorAll('#updateRow button')].map(b => b.textContent + ':' + b.className)`], ['업데이트:btn sm outline', '나중에:btn sm ghost']],
    aa(`${BAR}, .top`, '배너(새 버전)'), NO_DOTS, shot('available'),
    click('#updGo'), wait(openBar('downloading')), js(`Number(${q('#updateRow .pbar')}?.getAttribute('aria-valuenow')) >= 10`),
    ['진행 글과 막대가 같은 값', ['--eval', `(() => { const p = Number(${q('#updateRow .pbar')}.getAttribute('aria-valuenow')); return ${text('#updateRow .h')} + '|' + ${text('#updateRow .s')}.startsWith(p + '% · ') + '|' + (Math.abs(parseFloat(${q('#updateRow .pbar i')}.style.getPropertyValue('--at')) * 100 - p) < 1); })()`], '1.1.0 다운로드 중|true|true'],
    aa(BAR, '배너(다운로드)'), shot('downloading'),
    click('#updCancel'), wait(openBar('available')),
    click('#updLater'), js(`${q(BAR)}.hidden`),
    ['나중에: 배너가 접히고 알림 없음', ['--eval', `[${q(BAR)}.getBoundingClientRect().height, 'open' in ${q('#toast')}.dataset]`], [0, false]],
    click('#settingsBtn'), ['state', ['--wait-state', 'settings']],
    ['설정에서는 계속 업데이트 가능', ['--eval', `[${text('#setVer')}, ${text('#setGo')}, ${q('#setGo')}.disabled]`], ['1.0.0 · 최신 1.1.0', '업데이트', false]],
  ] }),

  () => run('settings', { refused: 1, rel: { version: '1.0.0' }, home: { 'settings.json': quiet }, list: [
    ['state', ['--wait-state', 'ready']],
    ['새 버전이 없으면 배너 없음', ['--eval', `${q(BAR)}.hidden`], true],
    click('#settingsBtn'), ['state', ['--wait-state', 'settings']], wait('#setReady dd[data-k="writable"] .good'),
    ['처음 값', ['--eval', `[...document.querySelectorAll('#dialog .set')[0].querySelectorAll('dt')].map(e => e.textContent).concat(${text('#setVer')}, ${text('#setNet')}, ${q('#setAuto')}.checked, ${q('#setProxy')}.placeholder)`], ['버전', '연결', '자동 확인', '프록시', '1.0.0', '확인 안 함', false, '자동']],
    ['저장은 바꾼 것이 있을 때만', ['--eval', `${q('#dlgOk')}.disabled`], true],
    ['이전 버전이 없으면 버튼 꺼짐', ['--eval', `[${q('#setBack')}.disabled, ${q('#setGo')}.disabled, ${q('#setFile')}.disabled]`], [true, true, false]],
    click('#setCheck'), js(`/연결됨/.test(${text('#setNet')}) && ${text('#setReady dd[data-k="network"]')} === '연결됨'`),
    ['지금 확인: 최신 버전, 확인한 시각', ['--eval', `[${text('#setVer')}, /^연결됨 · \\d\\d:\\d\\d 확인$/.test(${text('#setNet')}), ${text('#setReady dd[data-k="network"]')}]`], ['1.0.0 · 최신 버전', true, '연결됨']],
    aa('#dialog', '설정 창'), NO_DOTS, shot('settings'),
    ['ⓘ마다 풍선 글', ['--eval', `[...document.querySelectorAll('#dialog .info')].map(e => e.dataset.tip.length > 10 && e.getAttribute('aria-label') === e.dataset.tip)`], [true, true, true, true]],
    ['hover', ['--hover', '#dialog .acts .info']], wait('#tip[data-open]'),
    ['ⓘ에 올리면 창 위에 풍선', ['--eval', `(() => { const r = ${q('#tip')}.getBoundingClientRect(); return [${text('#tip')}.startsWith('지금 확인:'), r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight]; })()`], [true, true]],
    aa('#tip', 'ⓘ 풍선'),
    ['Tab은 창 안에서 돎(입력 칸 포함)', ['--eval', `(() => { const f = [...document.querySelectorAll('#dialog button:not(:disabled), #dialog input:not(:disabled), #dialog .info')]; f.at(-1).focus(); return [f.includes(${q('#setProxy')}), f.includes(${q('#setAuto')}), ${q('.win')}.inert]; })()`], [true, true, true]],
    click('#setProxy'), ['type', ['--type', 'http://me:pw@proxy:8080']], click('#dlgOk'), wait('#toast[data-open][data-kind="bad"]'),
    ['계정이 든 프록시는 거절하고 창은 그대로', ['--eval', `[${text('#toast')}, document.documentElement.dataset.state]`], ['계정이 포함된 프록시 주소는 저장 불가', 'settings']],
    click('#setProxy'), ['type', ['--type', 'proxy.corp:8080']], click('#setAuto'), click('#dlgOk'), ['state', ['--wait-state', 'ready']],
    ['저장하면 알리고 닫힘', ['--eval', text('#toast')], '설정 저장됨'],
    click('#settingsBtn'), ['state', ['--wait-state', 'settings']],
    ['다시 열면 저장한 값', ['--eval', `[${q('#setProxy')}.value, ${q('#setAuto')}.checked]`], ['proxy.corp:8080', true]],
    click('#setAuto'), ['esc', ['--key', 'Escape']], ['state', ['--wait-state', 'ready']],
    ['닫으면 초점이 설정 버튼으로', ['--eval', `document.activeElement?.id`], 'settingsBtn'],
  ], after: ({ H }) => [['취소한 것은 저장 안 됨', JSON.stringify(readJson(path.join(H, 'settings.json')).update) === '{"auto":true,"proxy":"proxy.corp:8080"}', JSON.stringify(readJson(path.join(H, 'settings.json')))]] }),

  () => run('ready', { env: { FAKE_DELAY: '250' }, home: { 'settings.json': quiet, ...staged }, list: [
    wait(openBar('ready')), js(`${text('#updateRow .s')} === '검사 중'`),
    ['검사 중: 이유가 보이고 다시 시작은 꺼짐', ['--eval', `[${text('#updateRow .h')}, ${q('#updApply')}.disabled, getComputedStyle(${q('#updateRow .s')}).color === getComputedStyle(${q('#updateRow .s')}).getPropertyValue('--warn') || getComputedStyle(${q('#updateRow .s')}).color]`], ['1.1.0 업데이트 준비됨', true, 'rgb(242, 189, 104)']],
    aa(BAR, '배너(준비됨)'), shot('ready-busy'),
    ['state', ['--wait-state', 'ready']], js(`!${q('#updApply')}.disabled`),
    ['검사가 끝나면 켜짐', ['--eval', text('#updateRow .s')], ''],
    click('#updApply'), wait(openBar('applying')),
    ['적용 중 글, 버튼 없음', ['--eval', `[...document.querySelectorAll('#updateRow .h, #updateRow .s')].map(e => e.textContent).concat(document.querySelectorAll('#updateRow button').length)`], ['업데이트 적용 중', '잠시 뒤 다시 시작', 0]],
    aa(BAR, '배너(적용 중)'), shot('applying'),
    ['later', ['--eval', `new Promise(r => setTimeout(() => r('open' in ${q('#toast')}.dataset), 1500))`], false],
  ], after: async ({ root, H, s }) => {
    let l = null;
    for (let i = 0; i < 300 && !l; i++) { const x = readJson(path.join(H, 'server.lock')); if (x && x.pid !== s.pid) l = x; else await sleep(100); }
    if (l) { try { process.kill(l.pid); } catch { /* it ended */ } }
    await sleep(300);
    return [['새 버전으로 바뀌고 다시 켜짐', !!l && readJson(path.join(root, 'version.json')).version === '1.1.0' && JSON.stringify(shaMap(root, ['.update-prev'])) === JSON.stringify(shaMap(NEW)), JSON.stringify(readJson(path.join(H, 'updates', 'last-swap.json')))]];
  } }),

  () => run('offline', { env: { DRIVE_CLEAN_UPDATE_API: 'http://127.0.0.1:9', DRIVE_CLEAN_UPDATE_HOSTS: '127.0.0.1:9' }, list: [
    ['state', ['--wait-state', 'ready']],
    ['끊긴 채 켬: 배너·알림 없음', ['--eval', `[${q(BAR)}.hidden, 'open' in ${q('#toast')}.dataset, document.documentElement.dataset.state]`], [true, false, 'ready']],
    click('#settingsBtn'), wait('#setNet.bad'), wait('#setReady dd[data-k="network"] button'),
    ['설정에만 표시', ['--eval', `[${text('#setNet')}, ${text('#setReady dd[data-k="network"]')}]`], ['연결 안 됨 · 인터넷 연결 없음', '인터넷 연결 없음다시 확인']],
    aa('#dialog', '설정 창(연결 안 됨)'), shot('offline'),
  ] }),

  () => run('failed', { rel: { ...ok, mode: 'slow' }, home: { 'updates/last-swap.json': { ok: false, action: 'apply', from: '1.0.0', to: '1.1.0', rolledBack: true, reason: 'selftest', acked: false } }, list: [
    wait(openBar('failed')),
    ['실패 이유와 복구가 먼저 보임', ['--eval', `[${text('#updateRow .h')}, ${text('#updateRow .s')}]`], ['업데이트 실패', '새 버전 자가 점검 실패 · 1.0.0 버전으로 복구됨']],
    aa(BAR, '배너(실패)'), NO_DOTS, shot('failed'), wait('#updRetry'),
    click('#updLater'), wait(openBar('available')),
  ], after: ({ H }) => [['닫은 것이 기록됨', readJson(path.join(H, 'updates', 'last-swap.json')).acked === true, '']] }),

  () => run('broken', { rel: { ...ok, sum: (() => { const f = path.join(T, 'zips', 'bad.sha256'); fs.writeFileSync(f, '0'.repeat(64)); return f; })() }, list: [
    wait(openBar('available')), click('#updGo'), wait(openBar('error')),
    ['변조된 파일: 이유, 다시 시도·나중에', ['--eval', `[${text('#updateRow .s')}].concat([...document.querySelectorAll('#updateRow button')].map(b => b.textContent))`], ['SHA-256 불일치', '다시 시도', '나중에']],
    ['narrow', ['--resize', '820x600']],
    ['좁은 창에서 머리와 배너가 안 넘침', ['--eval', `[document.documentElement.scrollWidth <= innerWidth, ...['.top', '#updateRow'].map(s => { const e = ${'document.querySelector(s)'}; return e.scrollWidth <= e.clientWidth; })]`], [true, true, true]],
    shot('narrow'),
  ] }),

  () => run('done', { version: '1.1.0', home: { 'settings.json': quiet, 'updates/last-swap.json': { ok: true, action: 'apply', from: '1.0.0', to: '1.1.0', rolledBack: false, reason: '', acked: false } },
    pkg: (d) => { makePackage(d, '1.1.0'); makePackage(path.join(d, '.update-prev'), '1.0.0'); return d; }, list: [
      wait('#toast[data-open][data-kind="ok"]'),
      ['끝난 업데이트는 알림 한 번', ['--eval', `[${text('#toast')}, ${text('#appVer')}, ${q(BAR)}.hidden]`], ['1.1.0 버전으로 업데이트됨', 'v1.1.0', true]],
      ['state', ['--wait-state', 'ready']], shot('done'),
      click('#settingsBtn'), wait('#setBack:not(:disabled)'), click('#setBack'), ['state', ['--wait-state', 'rollback']],
      ['이전 버전으로: 버전을 보이고 한 번 더 확인', ['--eval', `[...document.querySelectorAll('#dialog .kv dd, #dialog .dlg-f button')].map(e => e.textContent)`], ['1.1.0', '1.0.0', '취소', '다시 시작']],
      aa('#dialog', '이전 버전 확인 창'), shot('rollback'),
    ], after: ({ H }) => [['알린 것이 기록됨', readJson(path.join(H, 'updates', 'last-swap.json')).acked === true, '']] }),

  () => run('motion', { rel: ok, list: [
    ['keep', ['--motion']], wait(openBar('available')),
    ['배너 펼침 320ms, 높이로', ['--eval', `(() => { const c = getComputedStyle(${q(BAR)}); return [c.transitionProperty, c.transitionDuration]; })()`], ['grid-template-rows, opacity', '0.32s, 0.32s']],
    js(`${q(BAR)}.getBoundingClientRect().height >= 48`),
    ['접힘 220ms: 중간 높이를 지나 0', ['--eval', `new Promise(done => { const b = ${q(BAR)}, seen = []; b.querySelector('#updLater').click(); const t0 = performance.now(); (function f() { const h = b.getBoundingClientRect().height; seen.push(h); if (b.hidden || performance.now() - t0 > 3000) done([getComputedStyle(b).transitionDuration, seen.some(x => x > 4 && x < 44), b.hidden]); else requestAnimationFrame(f); })(); })`], ['0.22s, 0.22s', true, true]],
  ] }),

  // the same line, other buttons: found a new version while a failure is shown
  () => run('again', { rel: ok, home: { 'settings.json': quiet }, list: (s, dir) => {
    const same = zipPackage(makePackage(path.join(dir, 'same'), '1.0.0'), path.join(dir, 'zips'), '1.0.0');
    return [
      ['state', ['--wait-state', 'ready']],
      ['wait', ['--eval', POST(s, 'file', { path: same.zip })]], wait(openBar('error')),
      ['새 버전이 없는 실패: 나중에만', ['--eval', BUTTONS], ['updLater']],
      click('#settingsBtn'), ['state', ['--wait-state', 'settings']],
      ['focus', ['--eval', `${q('#setCheck')}.focus()`]], ['key', ['--key', 'Enter']], js(`/최신 1\\.1\\.0/.test(${text('#setVer')})`),
      ['새 버전을 찾으면 다시 시도가 생기고 설정 창도 갱신됨', ['--eval', `[${BUTTONS}, /^연결됨/.test(${text('#setNet')}), ${q('#setCheck')}.disabled, ${q('#setGo')}.disabled]`], [['updRetry', 'updLater'], true, false, false]],
      ['키보드로 누른 버튼에 초점이 돌아옴', ['--eval', `document.activeElement.id`], 'setCheck'],
      ['esc', ['--key', 'Escape']], ['state', ['--wait-state', 'ready']],
      ['focus', ['--eval', `${q('#updLater')}.focus()`]], ['key', ['--key', 'Enter']], js(`${q(BAR)}.hidden`),
      ['줄이 접히면 초점은 설정 버튼으로', ['--eval', `document.activeElement.id`], 'settingsBtn'],
    ];
  } }),

  () => run('retry', { rel: ok, home: { 'updates/last-swap.json': { ok: false, action: 'apply', from: '1.0.0', to: '1.1.0', rolledBack: true, reason: 'selftest', acked: false } }, list: [
    wait(openBar('failed')), wait('#updRetry'), click('#updRetry'), wait(openBar('ready')),
    ['다시 시도가 되면 옛 실패 글이 남지 않음', ['--eval', `[${text('#updateRow .h')}, ${BUTTONS}]`], ['1.1.0 업데이트 준비됨', ['updApply', 'updLater']]],
  ], after: ({ H }) => [['옛 실패는 닫힌 것으로 기록됨', readJson(path.join(H, 'updates', 'last-swap.json')).acked === true, '']] }),

  () => run('busy', { env: { FAKE_DELAY: '400' }, home: { 'settings.json': quiet, ...staged, 'updates/last-swap.json': { ok: false, action: 'apply', from: '1.0.0', to: '1.1.0', rolledBack: true, reason: 'copy', acked: false } }, list: [
    wait(openBar('failed')), wait('#updRetry:disabled'),
    ['꺼진 다시 시도에 이유가 보임', ['--eval', `${q('#updRetry')}.title`], '검사 중'],
    ['state', ['--wait-state', 'ready']], js(`!${q('#updRetry')}.disabled`),
    ['켜지면 이유가 없어짐', ['--eval', `${q('#updRetry')}.title`], ''],
    // the answer to 제거 comes late, 설정 was opened meanwhile
    ['late', ['--eval', `(() => { const f = window.fetch; window.fetch = (u, o) => (/preview/.test(u) ? new Promise(r => setTimeout(() => r(f(u, o)), 1200)) : f(u, o)); return true; })()`]],
    click('#remove'), click('#settingsBtn'), ['state', ['--wait-state', 'settings']], click('#setProxy'), ['type', ['--type', 'proxy.corp:1']],
    ['wait', ['--eval', `new Promise(r => setTimeout(() => r(true), 2500))`]],
    ['늦게 온 삭제 확인이 설정 창을 덮지 않음', ['--eval', `[document.documentElement.dataset.state, ${q('#setProxy')}?.value]`], ['settings', 'proxy.corp:1']],
    ['esc', ['--key', 'Escape']], ['state', ['--wait-state', 'ready']],
    ['설정을 닫으면 제거를 다시 누를 수 있음', ['--eval', `${q('#remove')}.disabled`], false],
  ] }),

  () => run('source', { pkg: (d) => { makePackage(d, '1.0.0'); fs.unlinkSync(path.join(d, 'version.json')); writeList(d); return d; }, list: [
    ['state', ['--wait-state', 'ready']], click('#settingsBtn'), wait('#setReady dd[data-k="writable"] .good'),
    ['소스 실행: 버전 글 없음, 업데이트 버튼 꺼짐', ['--eval', `[${q('#appVer')}.hidden, ${text('#setVer')}, ...['#setCheck', '#setGo', '#setFile', '#setBack'].map(s => document.querySelector(s).disabled)]`], [true, '소스 실행', true, true, true, true]],
    shot('source'),
  ] }),
];
const queue = [...jobs];
await Promise.all(Array.from({ length: 4 }, async () => { for (let j; (j = queue.shift());) await j().catch(e => { failed.push(e.message); console.log(`FAIL ${e.stack}`); }); }));
for (const c of servers) c.kill();
for (let i = 0; i < 10; i++) { try { await fs.promises.rm(T, { recursive: true, force: true }); break; } catch { await sleep(300); } }
console.log('\n가장 낮은 명암비');
for (const [what, low] of measured) console.log(`  ${low?.[0]}:1  ${what} (${low?.[1]})`);
console.log(`\n${pass} passed, ${failed.length} failed${failed.length ? `: ${failed.join(' / ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
