// Shared by the scan tests: a scratch folder under temp/test-run/a-test that protect.mjs lets through.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const A_TEST = path.resolve(here, '../../temp/test-run/a-test').replace(/\\/g, '/');

/** Make a fresh scratch folder for one test file and point the tool's state + protect escape at it. */
export async function scratch(name) {
  const dir = A_TEST + '/' + name + '-' + process.pid;
  await fs.promises.mkdir(dir + '/home', { recursive: true });
  await fs.promises.writeFile(dir + '/.drive-clean-test', '');
  // this run's own pc.json: one folder name that is kept wherever it is (see lib/pcconf.mjs)
  await fs.promises.writeFile(dir + '/home/pc.json', JSON.stringify({ '*': { protectNames: ['corpdata'] } }));
  process.env.DRIVE_CLEAN_HOME = dir + '/home';
  process.env.DRIVE_CLEAN_TEST_ROOT = dir;
  const { resetProtect } = await import('../lib/protect.mjs');
  resetProtect();
  return dir;
}
/** Remove only what scratch() made (fs.promises.rm: rmSync crashes on Hangul paths on this Node/Windows). */
export async function cleanup(dir) {
  if (!dir.startsWith(A_TEST + '/')) throw new Error('refusing to remove ' + dir);
  await fs.promises.rm(dir, { recursive: true, force: true });
}
export async function put(file, content = 'x') {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, content);
}
export async function touchOld(p, days) {
  const t = new Date(Date.now() - days * 86400000);
  await fs.promises.utimes(p, t, t);
}
/** Set an old change time on a folder and everything in it. */
export async function ageTree(dir, days) {
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const p = dir + '/' + e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) await ageTree(p, days); else await touchOld(p, days);
  }
  await touchOld(dir, days);
}
