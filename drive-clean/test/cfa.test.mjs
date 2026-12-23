// cfa.test.mjs — rows under folders that Windows Security guards are marked and never touched; a scan opens nothing for writing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cfaHit, markGuard, setCfaInfo } from '../lib/cfa.mjs';
import { makeItem, needsAdmin } from '../lib/item.mjs';
import { norm, toolDir } from '../lib/paths.mjs';

const ON = { on: true, folders: ['C:/Users/me/Documents', 'D:/Photos'] };

test('cfaHit: the folder itself and what is below it, only while the setting is on', () => {
  assert.equal(cfaHit(['C:/Users/me/Documents/Game/Logs'], ON), true);
  assert.equal(cfaHit(['c:/users/ME/documents'], ON), true);
  assert.equal(cfaHit(['C:/Users/me/Documents2/x'], ON), false);
  assert.equal(cfaHit(['C:/Users/me/AppData/Local/x', 'D:/Photos/a.jpg'], ON), true);
  assert.equal(cfaHit(['C:/Users/me/Documents/x'], { on: false, folders: ON.folders }), false);
  assert.equal(cfaHit(['C:/Users/me/Documents/x'], null), false);
});

test('markGuard: looks at paths, keyPath and the databases of a vacuum row; uninstall-only rows are left out', async () => {
  setCfaInfo(ON);
  const rows = [
    makeItem({ category: 'log', name: 'a', keyPath: 'C:/Users/me/Documents/Game/Logs' }),
    makeItem({ category: 'cache', name: 'b', keyPath: 'C:/Users/me/AppData/Local/b' }),
    makeItem({ category: 'cache', name: 'c', keyPath: 'C:/Users/me/AppData/Local/c', paths: ['C:/x', 'D:/Photos/thumbs'] }),
    makeItem({ category: 'cache', name: 'd', keyPath: 'C:/Users/me/AppData/Local/d', action: { type: 'vacuum', dbs: ['C:/Users/me/Documents/h.db'] } }),
    makeItem({ category: 'unused', name: 'e', keyPath: 'C:/Users/me/Documents/App', action: { type: 'uninstall-only' } }),
  ];
  await markGuard(rows);
  assert.deepEqual(rows.map(r => r.guard), [true, false, true, true, false]);
  setCfaInfo({ on: false, folders: ON.folders });
  await markGuard(rows);
  assert.deepEqual(rows.map(r => r.guard), [false, false, false, false, false]);
  setCfaInfo(null);
});

test('the scan side never opens a file for writing', () => {
  const scanSide = ['item', 'scan', 'walk', 'walk-worker', 'rules', 'winapp2', 'extra', 'browserdb', 'installed', 'leftover',
    'unused', 'dup', 'tempscan', 'recyclescan', 'drives', 'protect', 'cfa', 'acl'];
  for (const name of scanSide) {
    const text = fs.readFileSync(toolDir() + '/lib/' + name + '.mjs', 'utf8');
    assert.equal(/\bopen(Sync)?\([^)]*['"](r\+|w\+?|a\+?)['"]/.test(text), false, name + '.mjs opens a file for writing');
  }
});

test('needsAdmin: judged by place and by reading only', async () => {
  const pf = norm(process.env.ProgramFiles || 'C:/Program Files');
  assert.equal(await needsAdmin([pf + '/Some App/cache']), true);
  assert.equal(await needsAdmin(['C:/Users/example/AppData/Local/x']), true);
  assert.equal(await needsAdmin([toolDir() + '/test']), false);
  assert.equal(await needsAdmin([]), false);
});
