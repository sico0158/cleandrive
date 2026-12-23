// node --test drive-clean/test/log.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setupEnv, endRun, freshDir } from './b-helpers.mjs';

const env = setupEnv('log');
const { appendLog, readLog, logFile, formatRow, stamp, LOG_COLUMNS } = await import('../lib/log.mjs');

before(async () => { await freshDir(env.home); });
after(async () => { await endRun(env); });

test('log file sits in the state folder', () => {
  assert.equal(logFile(), env.home + '/log.tsv');
});

test('one row = one line with five tab-separated cells', () => {
  const line = formatRow({ time: '2026-12-07 01:02:03', method: 'delete', size: 1234.6, path: 'C:/a b/한글', result: 'ok' });
  assert.equal(line, '2026-12-07 01:02:03\tdelete\t1235\tC:/a b/한글\tok');
  assert.equal(line.split('\t').length, LOG_COLUMNS.length);
});

test('tabs and line breaks inside a cell cannot split a row', () => {
  const line = formatRow({ method: 'delete', size: 1, path: 'C:/a\tb\r\nc', result: 'skipped:changed\nx' });
  assert.equal(line.split('\n').length, 1);
  assert.equal(line.split('\t').length, 5);
});

test('time stamp is local "YYYY-MM-DD HH:MM:SS"', () => {
  assert.match(stamp(new Date(2026, 11, 7, 1, 2, 3)), /^2026-12-07 01:02:03$/);
});

test('append then read back: row count and Korean path survive', async () => {
  const rows = [
    { method: 'delete', size: 100, path: 'C:/Users/user/AppData/Local/캐시 폴더', result: 'ok' },
    { method: 'recycle', size: 200, path: 'D:/old stuff', result: 'ok' },
    { method: 'none', size: 0, path: 'C:/Program Files/App', result: 'skipped:uninstall' },
  ];
  const before = (await readLog()).length;
  const file = await appendLog(rows);
  await appendLog({ method: 'vacuum', size: 5, path: 'C:/x/History', result: 'ok' });
  const back = await readLog();
  assert.equal(file, logFile());
  assert.equal(back.length, before + 4);
  const mine = back.slice(before);
  assert.deepEqual(mine.map(r => r.method), ['delete', 'recycle', 'none', 'vacuum']);
  assert.equal(mine[0].path, 'C:/Users/user/AppData/Local/캐시 폴더');
  assert.equal(mine[0].size, 100);
  assert.equal(mine[2].result, 'skipped:uninstall');
  assert.match(mine[0].time, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  // every line in the file has exactly five cells
  for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) assert.equal(line.split('\t').length, 5);
});

test('empty append writes nothing', async () => {
  const before = (await readLog()).length;
  await appendLog([]);
  assert.equal((await readLog()).length, before);
});
