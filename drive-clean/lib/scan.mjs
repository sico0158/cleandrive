// scan.mjs — runs every finder for the chosen drives and hands the rows to the screen as they come.
// Read only: nothing here deletes or changes a file.
import { norm, key, driveOf, fmtSize } from './paths.mjs';
import { isProtected } from './protect.mjs';
import { walkDrive, findNode, MIN_DIR } from './walk.mjs';
import { scanRules, coveredByRules } from './rules.mjs';
import { scanTemp } from './tempscan.mjs';
import { scanRecycle } from './recyclescan.mjs';
import { prepareUnused, computeUnused } from './unused.mjs';
import { findDuplicates } from './dup.mjs';
import { loadKeep, isKept } from './keep.mjs';
import { refreshRunning } from './drives.mjs';
import { markGuard } from './cfa.mjs';
import { markTangled } from './acl.mjs';
import { makeItem } from './item.mjs';
import { isElevated } from './elevate.mjs';
import { loadInstalled } from './installed.mjs';
import { findLeftovers } from './leftover.mjs';
import { scanWinapp2, scanBrowserDbs } from './extra.mjs';

export const CATEGORIES = ['cache', 'installer', 'log', 'temp', 'leftover', 'recycle', 'unused', 'duplicate'];

const EMPTY_INSTALLED = { programs: [], appx: [], steam: { libraries: [], apps: [] }, exeDirs: [] };

function countText(n) {
  return n >= 10000 ? Math.round(n / 10000) + '만 개' : n + '개';
}

/**
 * Start a scan. opts: { drives:["C","D"], months:12, onProgress, onItems }
 *   onProgress({ category, state:"running"|"done", count, size, detail })  — category may be "walk"
 *   onItems(items[])  — the rows to show now (kept places already left out)
 * Returns { done, items(), setMonths(m), drop(ids), cancel(), info() }.
 * cancel() stops the scan where it is: the rows found so far stay, nothing more is added.
 * A category whose progress said "done" gets no more rows, so its rows can be removed while the rest still runs
 * (a row that does come later is a mistake in the order below and is written to info().errors).
 */
export function createScan({ drives = [], months = 12, onProgress = () => {}, onItems = () => {} } = {}) {
  const letters = drives.map(d => String(d).toUpperCase()[0]);
  const ac = new AbortController();
  const raw = new Map();
  const gone = [];              // rows that left the list while the scan ran or after it (removed, kept): their places stay covered
  const catState = Object.fromEntries(CATEGORIES.map(c => [c, 'running']));
  const info = { walk: {}, winapp2: null, errors: [], startedAt: Date.now(), seconds: null };
  let unusedCtx = null;
  let curMonths = months;
  let timer = null;

  const visible = () => {
    const keeps = loadKeep();
    return [...raw.values()].filter(it => !isKept(it, keeps)).sort((a, b) => b.size - a.size);
  };
  const report = c => {
    const rows = visible().filter(it => it.category === c);
    onProgress({ category: c, state: catState[c], count: rows.length, size: rows.reduce((a, it) => a + it.size, 0) });
  };
  const flush = () => { timer = null; if (!ac.signal.aborted) onItems(visible()); };
  const emit = () => { if (!timer) timer = setTimeout(flush, 250); };
  const put = async items => {
    if (!items || !items.length || ac.signal.aborted) return;
    await refreshRunning(items).catch(() => {});
    await markGuard(items).catch(() => {});
    await markTangled(items).catch(() => {});
    if (ac.signal.aborted) return;        // stopped while the marks were read: the list stays as it was at the stop
    for (const it of items) raw.set(it.id, it);
    for (const c of new Set(items.map(it => it.category))) {
      if (catState[c] === 'done') fail('late', c + ' got rows after it was through');
      report(c);
    }
    emit();
  };
  const finish = (...cats) => { for (const c of cats) { catState[c] = 'done'; report(c); } emit(); };
  const fail = (what, e) => info.errors.push(what + ': ' + (e && e.message || e));

  const done = (async () => {
    const elevated = isElevated();
    for (const c of CATEGORIES) report(c);

    // whole-drive reads start first: they take the longest
    // the top line says per drive how far the read is and which drives are through, so a long read shows it moves
    const tick = {};
    const through = {};
    const walkText = () => letters.filter(x => tick[x] != null)
      .map(x => `${x} ${countText(tick[x])}${through[x] ? ' 완료' : ''}`).join(' · ');
    const walkStep = detail => onProgress({ category: 'walk', state: 'running', detail });
    const walksP = Promise.all(letters.map(d =>
      walkDrive(d + ':/', {
        signal: ac.signal,
        onTick: m => { tick[d] = m.files; walkStep(walkText()); },
      }).then(w => { info.walk[d] = w.stats; tick[d] = w.stats.files; through[d] = 1; walkStep(walkText()); return w; })
        .catch(e => { fail('walk ' + d, e); if (tick[d] != null) through[d] = 1; walkStep(walkText()); return null; })));

    // temp is through only after the rule lists below: they name temp places too
    const tempP = scanTemp({ drives: letters, elevated }).then(put).catch(e => fail('temp', e));
    // what goes to the bin from now on (rows can be removed while the scan runs) is not "in the bin" for this scan
    const recycleP = scanRecycle({ drives: letters, elevated, since: info.startedAt }).then(put).catch(e => fail('recycle', e)).then(() => finish('recycle'));

    let installed = EMPTY_INSTALLED;
    try { installed = await loadInstalled(); } catch (e) { fail('installed', e); }
    if (ac.signal.aborted) return [];

    let ruleItems = [];
    try { ruleItems = await scanRules({ installed, drives: letters, elevated }); await put(ruleItems); } catch (e) { fail('rules', e); }
    if (ac.signal.aborted) return [];
    try {
      const r = await scanWinapp2({ drives: letters, ruleItems, elevated });
      info.winapp2 = r.info;
      await put(r.items);
    } catch (e) { fail('winapp2', e); }
    if (ac.signal.aborted) return [];
    try { await put(await scanBrowserDbs({ drives: letters })); } catch (e) { fail('browserdb', e); }
    finish('cache', 'installer', 'log');
    await tempP;
    finish('temp');
    await recycleP;

    const walks = new Map();
    for (const w of await walksP) if (w) walks.set(w.root[0], w);
    if (ac.signal.aborted) return [];
    // the three kinds below need the whole read; each says its step on the top line until the last is through
    walkStep('잔여 폴더 확인 중');

    // leftovers: candidates come without sizes; the walk gives them
    try {
      const known = [...raw.values(), ...gone];
      const rows = [];
      for (const c of await findLeftovers(installed)) {
        const p = norm(c.path);
        if (!letters.includes(driveOf(p)) || isProtected(p)) continue;
        const w = walks.get(p[0]);
        const node = w && findNode(w, p);
        if (!node || node.s < MIN_DIR || node.p) continue;
        if (coveredByRules([p], known)) continue;
        rows.push(makeItem({ category: 'leftover', name: c.name || p.split('/').pop(), keyPath: p, paths: [p],
          size: node.s, count: node.c, newest: node.m, verdict: 'check', source: 'walk', note: c.why || '설치 목록에 없음' }));
      }
      await put(rows);
    } catch (e) { fail('leftover', e); }
    finish('leftover');
    walkStep('장기 미사용 폴더 찾는 중');

    try {
      unusedCtx = await prepareUnused({ walks, installed, elevated });
      await put(dropCovered(computeUnused(unusedCtx, curMonths)));
    } catch (e) { fail('unused', e); }
    finish('unused');
    walkStep('중복 파일 비교 중');

    try {
      const skipZones = [...(unusedCtx ? unusedCtx.steamZones : []), ...(unusedCtx ? unusedCtx.programDirs : [])];
      await put(await findDuplicates({ walks, skipZones }));
    } catch (e) { fail('duplicate', e); }
    finish('duplicate');
    onProgress({ category: 'walk', state: 'done', detail: '' });

    info.seconds = (Date.now() - info.startedAt) / 1000;
    if (timer) { clearTimeout(timer); timer = null; }
    const rows = visible();
    onItems(rows);
    return rows;
  })();

  // an unused row that is the same place as a leftover / rule row would show the folder twice
  function dropCovered(rows) {
    const other = [...[...raw.values()].filter(it => it.category !== 'unused'), ...gone];
    return rows.filter(r => !other.some(o => key(o.keyPath) === key(r.keyPath)));
  }

  return {
    done,
    items: visible,
    info: () => info,
    setMonths(m) {
      curMonths = m;
      if (unusedCtx) {
        for (const [id, it] of raw) if (it.category === 'unused') raw.delete(id);
        const fresh = dropCovered(computeUnused(unusedCtx, m));
        for (const it of fresh) raw.set(it.id, it);
        report('unused');
        // the marks a row gets in put() come a moment later for these rows; deleting checks them again anyway
        refreshRunning(fresh).catch(() => {}).then(() => markGuard(fresh)).catch(() => {})
          .then(() => markTangled(fresh)).catch(() => {}).then(() => { if (!ac.signal.aborted) emit(); });
      }
      return visible();
    },
    drop(ids) {
      for (const id of ids || []) { const it = raw.get(id); if (it) { gone.push(it); raw.delete(id); } }
      if (!ac.signal.aborted) for (const c of CATEGORIES) report(c);
    },
    cancel() { ac.abort(); if (timer) clearTimeout(timer); },
  };
}

export { fmtSize };
