// End-to-end backend: the real preview / remove / keep / log, with scan rows made from a test folder
// (DRIVE_CLEAN_TEST_ROOT). Nothing outside that folder is ever put in a row.
import fs from 'node:fs';
import * as real from '../lib/backend.mjs';
import { makeItem } from '../lib/item.mjs';
import { measure } from '../lib/walk.mjs';

export const { listDrives, refreshRunning, freeSpace, loadKeep, addKeep, removeKeep, isElevated, CATEGORIES } = real;

// E2E_CASE=quota: the recycle bin limit is replaced by 2MB so a 1.5MB row does not fit (same switch the unit tests use)
const QUOTA = process.env.E2E_CASE === 'quota' ? { '*': { maxBytes: 2000000, usedBytes: 0 } } : null;
export const preview = (items, o = {}) => real.preview(items, { ...o, quotaOverride: QUOTA });
export const remove = (items, o = {}) => real.remove(items, { ...o, quotaOverride: QUOTA });

const ROOT = String(process.env.DRIVE_CLEAN_TEST_ROOT || '').replace(/\\/g, '/');
if (!ROOT || !ROOT.includes('/temp/')) throw new Error('e2e backend needs DRIVE_CLEAN_TEST_ROOT under a temp folder');
const kids = d => fs.readdirSync(d).map(n => d + '/' + n);

async function row(o) {
  const m = await measure(o.keyPath);
  return makeItem({ ...o, size: m.size, count: m.count, newest: m.newest });
}

export function createScan({ onProgress = () => {}, onItems = () => {} } = {}) {
  let items = [];
  const done = (async () => {
    if (QUOTA) {
      items = [
        await row({ category: 'unused', name: 'Big1', keyPath: ROOT + '/Big1', verdict: 'check', source: 'walk' }),
        await row({ category: 'unused', name: 'Big2', keyPath: ROOT + '/Big2', verdict: 'check', source: 'walk' }),
        await row({ category: 'unused', name: 'Small', keyPath: ROOT + '/Small', verdict: 'check', source: 'walk' }),
        await row({ category: 'leftover', name: 'KeepMe', keyPath: ROOT + '/KeepMe', verdict: 'check', source: 'leftover', keepKey: ROOT + '/KeepMe' }),
      ];
      const keep = await real.loadKeep();
      const kept = new Set((keep.items || keep || []).map(k => String(k.key || k.path || k).toLowerCase()));
      items = items.filter(i => !kept.has(String(i.keepKey || i.keyPath).toLowerCase()));
    } else items = [
      await row({ category: 'cache', name: '시험 캐시', keyPath: ROOT + '/AppCache', paths: kids(ROOT + '/AppCache'), verdict: 'ok', keepKey: 'rule:e2e-cache' }),
      await row({ category: 'unused', name: 'OldFolder', keyPath: ROOT + '/OldFolder', verdict: 'check', source: 'walk' }),
      await row({ category: 'unused', name: 'Changing', keyPath: ROOT + '/Changing', verdict: 'check', source: 'walk' }),
      await row({ category: 'cache', name: '연결 폴더 든 캐시', keyPath: ROOT + '/WithLink', paths: kids(ROOT + '/WithLink'), verdict: 'ok' }),
      await row({ category: 'cache', name: '켜진 앱 캐시', keyPath: ROOT + '/RunningCache', paths: kids(ROOT + '/RunningCache'), verdict: 'ok', procs: ['node.exe'] }),
      await row({ category: 'duplicate', name: 'copy.bin', keyPath: ROOT + '/copy.bin', verdict: 'check', source: 'walk', note: '같은 파일: ' + ROOT + '/OldFolder/x.dat' }),
      await row({ category: 'unused', name: '시험 프로그램', keyPath: ROOT + '/Program', verdict: 'check', source: 'installed',
        action: { type: 'uninstall-only' }, uninstall: { type: 'registry', command: 'none', name: '시험 프로그램' }, note: '설치된 프로그램' }),
      await row({ category: 'temp', name: '임시 파일', keyPath: ROOT + '/Tmp', paths: kids(ROOT + '/Tmp'), verdict: 'ok', source: 'temp' }),
    ];
    // the user saves a new file after the scan measured this folder
    if (!QUOTA) fs.writeFileSync(ROOT + '/Changing/new-after-scan.txt', 'saved after the scan');
    await real.refreshRunning(items);
    for (const c of real.CATEGORIES) {
      const rows = items.filter(i => i.category === c);
      onProgress({ category: c, state: 'done', count: rows.length, size: rows.reduce((a, i) => a + i.size, 0) });
    }
    onProgress({ category: 'walk', state: 'done', detail: '' });
    onItems(items);
    return items;
  })();
  return {
    done,
    items: () => items,
    info: () => ({ errors: [] }),
    setMonths: () => items,
    drop(ids) { items = items.filter(i => !(ids || []).includes(i.id)); },
    cancel() {},
  };
}
