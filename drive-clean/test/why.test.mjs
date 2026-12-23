// why.test.mjs — the short reason next to a row's name, and the free-space reading the result screen uses.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { whyOf, monthsUnused } from '../lib/why.mjs';
import { freeSpace } from '../lib/drives.mjs';
import { makeItem } from '../lib/item.mjs';
import { viewItem } from '../server.mjs';

const NOW = Date.parse('2026-12-07T12:00:00');
const DAY = 86400000;

describe('why a row is on the list', () => {
  test('one fixed value per kind of row that is rebuilt, re-downloaded, old record or already thrown away', () => {
    assert.equal(whyOf({ category: 'cache' }, NOW), '자동 재생성');
    assert.equal(whyOf({ category: 'installer' }, NOW), '재다운로드 가능');
    assert.equal(whyOf({ category: 'log' }, NOW), '이전 기록');
    assert.equal(whyOf({ category: 'recycle' }, NOW), '삭제한 파일');
  });

  test('rows whose note already is the reason get nothing', () => {
    for (const category of ['temp', 'leftover', 'duplicate', 'something-new']) assert.equal(whyOf({ category }, NOW), '');
    assert.equal(whyOf(null, NOW), '');
  });

  test('a database that is only made smaller says nothing is lost, whatever its category', () => {
    assert.equal(whyOf({ category: 'cache', action: { type: 'vacuum' } }, NOW), '데이터 유지');
  });

  test('unused rows say for how long, in whole months and from two years on in whole years', () => {
    const ago = (days) => ({ category: 'unused', lastUsedMs: NOW - days * DAY });
    assert.equal(whyOf(ago(10), NOW), '10일 미사용', 'under a month: days (a period in days lists such rows)');
    assert.equal(whyOf(ago(29), NOW), '29일 미사용');
    assert.equal(whyOf({ category: 'unused', lastUsedMs: NOW - 3600000 }, NOW), '', 'under a day there is nothing to say');
    assert.equal(whyOf(ago(31), NOW), '1개월 미사용');
    assert.equal(whyOf(ago(200), NOW), '6개월 미사용');
    assert.equal(whyOf(ago(365 + 70), NOW), '14개월 미사용');
    assert.equal(whyOf(ago(729), NOW), '23개월 미사용');
    assert.equal(whyOf(ago(732), NOW), '2년 미사용');
    assert.equal(whyOf(ago(365 * 5 + 40), NOW), '5년 미사용');
  });

  test('the date text is used when there is no time value; no date or a date in the future gives nothing', () => {
    assert.equal(whyOf({ category: 'unused', lastUsed: '2025-06-02' }, NOW), '18개월 미사용');
    assert.equal(whyOf({ category: 'unused' }, NOW), '');
    assert.equal(whyOf({ category: 'unused', lastUsed: 'not a date' }, NOW), '');
    assert.equal(whyOf({ category: 'unused', lastUsedMs: NOW + 40 * DAY }, NOW), '');
    assert.equal(monthsUnused({ lastUsedMs: NOW + DAY }, NOW), 0);
  });

  test('the row the page gets carries the value made from the real item shape', () => {
    const old = makeItem({ category: 'unused', name: 'old', keyPath: 'D:/old', size: 9, newest: Date.now() - 500 * DAY });
    assert.equal(viewItem(old).why, '16개월 미사용');
    assert.equal(viewItem(makeItem({ category: 'cache', name: 'c', keyPath: 'C:/c', size: 1, verdict: 'ok' })).why, '자동 재생성');
    assert.equal(viewItem(makeItem({ category: 'leftover', name: 'l', keyPath: 'C:/l', note: '설치 목록에 없음' })).why, '');
  });
});

describe('free space reading', () => {
  test('answers for real drives only, by upper-case letter, and matches what Node reports for the drive', async () => {
    const here = process.cwd()[0].toUpperCase();
    const out = await freeSpace([here.toLowerCase(), here, '1', 'CC', '', null]);
    assert.deepEqual(Object.keys(out), [here]);
    const s = fs.statfsSync(here + ':/');
    const now = Number(s.bavail) * Number(s.bsize);
    assert.ok(out[here] > 0 && Math.abs(out[here] - now) < 2 * 1024 ** 3, 'same drive, read a moment apart');
    assert.deepEqual(Object.keys(await freeSpace([here.toLowerCase()])), [here], 'a lower-case letter is the same drive');
    assert.deepEqual(await freeSpace(), {});
  });

  test('a letter with no drive behind it is left out instead of failing', async () => {
    const free = 'ZYXWVUTSRQ'.split('').find(l => !fs.existsSync(l + ':/'));
    if (!free) return;
    assert.deepEqual(await freeSpace([free]), {});
  });
});
