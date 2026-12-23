// capture.mjs — open the tool's screen in headless Edge (Chrome when Edge is missing) and save screenshots.
// No window appears: --headless=new, its own throw-away profile, every child process hidden.
//
//   node test/capture.mjs <address> [steps…] <out.png>
//   node test/capture.mjs --serve [--backend <module>] [--home <dir>] [--delay <ms>] [steps…] <out.png>
//
// <address> is the "url" from `node server.mjs --no-window`. With --serve the script starts that server itself
// (no window) and stops it by PID at the end. Unless --backend is the fake one, the served server runs with
// DRIVE_CLEAN_READONLY=1, so a click on 제거 cannot delete anything on a real PC.
//
// Steps run in the order given:
//   --size 1180x780         viewport (default 1180x780; 820x600 for the narrow window). Give it before the address is opened
//   --wait-state <name>     wait until <html data-state> is loading|scanning|ready|confirm|removing|result|error
//   --wait-for "<selector>" wait until the selector matches
//   --click "<selector>"    real mouse click on the centre of the first match
//   --hover "<selector>"    move the mouse there
//   --type "<text>"         replace what the focused box holds with <text> (select all, then real key input)
//   --key Enter             press one key (Enter, Escape, Tab, ArrowUp, ArrowDown) on the focused element
//   --wait-js "<expression>" wait until the expression is truthy in the page (computed styles, values a selector cannot see)
//   --eval "<expression>"   print its value as one "eval: <JSON>" line
//   --shot <file.png>       save a screenshot now
//   --resize 820x600        change the viewport now (the page stays open)
// The last plain argument is a final screenshot taken after waiting for "ready" (only when no step was given).
//   --scale 2               device pixel ratio (default 1)      --motion   keep animations (default: reduced motion)
//   --timeout 60000         per-wait limit in ms (given between steps: the limit from there on)
// Console errors and page exceptions are printed as "console: …" lines; exit code 1 when a step fails, 2 when the page logged errors.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function parse(argv) {
  const o = { size: [1180, 780], scale: 1, motion: false, timeout: 60000, steps: [], rest: [], serve: false, backend: null, home: null, delay: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--size') { const m = /^(\d+)x(\d+)$/.exec(next()); if (!m) throw new Error('--size WxH'); o.size = [Number(m[1]), Number(m[2])]; }
    else if (a === '--scale') o.scale = Number(next());
    else if (a === '--timeout') { const v = Number(next()); if (o.steps.length) o.steps.push(['timeout', v]); else o.timeout = v; }
    else if (a === '--motion') o.motion = true;
    else if (a === '--serve') o.serve = true;
    else if (a === '--backend') o.backend = next();
    else if (a === '--home') o.home = next();
    else if (a === '--delay') o.delay = next();
    else if (['--wait-state', '--wait-for', '--wait-js', '--eval', '--click', '--hover', '--shot', '--resize', '--type', '--key'].includes(a)) o.steps.push([a.slice(2), next()]);
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else o.rest.push(a);
  }
  return o;
}

function findBrowser() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  for (const rel of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
    for (const root of roots) { const exe = path.join(root, rel); if (fs.existsSync(exe)) return exe; }
  }
  throw new Error('Edge or Chrome not found');
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/** Browser-level DevTools connection: the real browser PID (told by the browser itself) and a way to close it. */
async function browserControl(port) {
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('browser devtools socket failed')); });
  let n = 0;
  const ask = (method, params = {}) => new Promise((resolve) => {
    const id = ++n;
    const h = (e) => { const m = JSON.parse(e.data); if (m.id === id) { ws.removeEventListener('message', h); resolve(m.result || null); } };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => resolve(null), 4000);
  });
  const info = await ask('SystemInfo.getProcessInfo');
  const pid = info?.processInfo?.find(p => p.type === 'browser')?.id || 0;
  return {
    pid,
    async newPage() { return (await ask('Target.createTarget', { url: 'about:blank', newWindow: true }))?.targetId || ''; },
    async close() {
      try { await ask('Browser.close'); } catch { /* socket already closed */ }
      try { ws.close(); } catch { /* closed by the browser */ }
      for (const t0 = Date.now(); pid && pidAlive(pid) && Date.now() - t0 < 6000;) await sleep(100);
      if (pid && pidAlive(pid)) spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });   // the PID the browser reported, nothing looked up by name
      for (const t0 = Date.now(); pid && pidAlive(pid) && Date.now() - t0 < 3000;) await sleep(100);
    },
  };
}

function alive(child) { return child && child.exitCode === null && child.signalCode === null; }
async function stopByPid(child, graceMs = 3000) {
  if (!alive(child)) return;
  const gone = new Promise(r => child.once('exit', r));
  await Promise.race([gone, sleep(graceMs)]);
  if (alive(child)) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  await Promise.race([gone, sleep(3000)]);
}

async function startServer(o) {
  const fake = path.join(HERE, 'fake-backend.mjs');
  const env = { ...process.env, DRIVE_CLEAN_NO_WINDOW: '1' };
  if (o.backend) env.DRIVE_CLEAN_BACKEND = path.resolve(o.backend);
  if (o.home) env.DRIVE_CLEAN_HOME = path.resolve(o.home);
  if (o.delay) env.FAKE_DELAY = o.delay;
  const isFake = !!o.backend && path.resolve(o.backend).toLowerCase() === fake.toLowerCase();
  if (!isFake) env.DRIVE_CLEAN_READONLY = '1';
  const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs'), '--no-window'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const line = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', d => { buf += d; const n = buf.indexOf('\n'); if (n >= 0) resolve(buf.slice(0, n)); });
    child.once('exit', code => reject(new Error(`server ended (${code}) ${err}`)));
    setTimeout(() => reject(new Error('server did not start in 15s ' + err)), 15000);
  });
  const info = JSON.parse(line);
  if (info.already) { throw new Error(`a server is already running for this home folder (pid ${info.pid}); give another --home`); }
  return { child, info };
}

async function main() {
  const o = parse(process.argv.slice(2));
  let server = null, browser = null, profile = null, ws = null, control = null;
  const consoleLines = [];
  let failed = null;
  try {
    let url;
    if (o.serve) { server = await startServer(o); url = server.info.url; }
    else { url = o.rest.shift(); if (!url) throw new Error('address missing (or use --serve)'); }
    const finalShot = o.rest.pop() || null;
    if (o.rest.length) throw new Error(`unexpected argument ${o.rest[0]}`);
    if (!o.steps.length && finalShot) o.steps.push(['wait-state', 'ready']);
    if (finalShot) o.steps.push(['shot', finalShot]);
    if (!o.steps.some(s => s[0] === 'shot')) throw new Error('nothing to save: give an output file or --shot');

    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-clean-cap-'));
    browser = spawn(findBrowser(), [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${o.size[0]},${o.size[1]}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-gpu', 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });

    // The browser writes the port it picked into DevToolsActivePort. On this PC the msedge.exe we start hands over to
    // another msedge process and ends at once, so the real browser is reached (and later closed) through that port.
    let port = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 20000 && !port;) {
      try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0; } catch { /* not written yet */ }
      if (!port) await sleep(100);
    }
    if (!port) throw new Error('browser debugging port not found');
    control = await browserControl(port);
    // a page of our own: Edge now and then closes the empty one it starts with and opens another a second later
    const page = await control.newPage();
    if (!page) throw new Error('no page target');

    ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${page}`);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('devtools socket failed')); });
    let seq = 0; const waiting = new Map();
    ws.onclose = () => { for (const { reject } of waiting.values()) reject(new Error('the browser closed the page')); waiting.clear(); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && waiting.has(m.id)) { const { resolve, reject } = waiting.get(m.id); waiting.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); return; }
      if (m.method === 'Runtime.exceptionThrown') consoleLines.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleLines.push('error: ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleLines.push(`${m.params.entry.source}: ${m.params.entry.text} ${m.params.entry.url || ''}`);
    };
    // a call the browser never answers ends the run with its name instead of hanging it, and tells whether the page itself still runs
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const t = setTimeout(async () => {
        if (!waiting.delete(id)) return;
        const page = method === 'Runtime.evaluate' ? '' : await Promise.race([send('Runtime.evaluate', { expression: "document.documentElement.dataset.state + ', focus ' + document.hasFocus()", returnByValue: true }).then(r => `, page runs (${r.result.value})`, () => ', page stuck'), sleep(3000).then(() => ', page stuck')]);
        reject(new Error(`no answer in 20s${page}: ${method} ${JSON.stringify(params).slice(0, 200)}`));
      }, 20000);
      waiting.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const until = async (what, expression) => {
      for (const t0 = Date.now(); Date.now() - t0 < o.timeout;) { if (await evaluate(expression)) return; await sleep(50); }
      throw new Error(`timed out waiting for ${what} (state now: ${await evaluate('document.documentElement?.dataset.state')})`);
    };
    const centre = async (selector) => {
      await until(selector, `!!document.querySelector(${JSON.stringify(selector)})`);
      // two painted frames first: a mouse event goes by what was last painted, and an element that has just come in is not in that yet
      const box = await evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })`);
      if (!box.w || !box.h) throw new Error(`${selector} has no size (hidden?)`);
      return box;
    };

    await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: o.size[0], height: o.size[1], deviceScaleFactor: o.scale, mobile: false });
    if (!o.motion) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.navigate', { url });

    for (const [kind, value] of o.steps) {
      if (kind === 'timeout') o.timeout = value;
      else if (kind === 'wait-state') await until(`state ${value}`, `document.documentElement?.dataset.state === ${JSON.stringify(value)}`);
      else if (kind === 'wait-for') await until(value, `!!document.querySelector(${JSON.stringify(value)})`);
      else if (kind === 'wait-js') await until(value, `!!(${value})`);
      else if (kind === 'eval') console.log('eval: ' + JSON.stringify(await evaluate(value)));
      else if (kind === 'hover' || kind === 'click') {
        const { x, y } = await centre(value);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        if (kind === 'click') {
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        }
        await sleep(60);
      } else if (kind === 'type') {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, commands: ['selectAll'] });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
        await send('Input.insertText', { text: value });
        await sleep(60);
      } else if (kind === 'key') {
        const KEYS = { Enter: 13, Escape: 27, Tab: 9, ArrowUp: 38, ArrowDown: 40 };
        if (!KEYS[value]) throw new Error('--key Enter|Escape|Tab|ArrowUp|ArrowDown');
        const k = { key: value, code: value, windowsVirtualKeyCode: KEYS[value], nativeVirtualKeyCode: KEYS[value] };
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
        if (value === 'Enter') await send('Input.dispatchKeyEvent', { type: 'char', ...k, text: String.fromCharCode(13) });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
        await sleep(60);
      } else if (kind === 'resize') {
        const m = /^([0-9]+)x([0-9]+)$/.exec(value);
        if (!m) throw new Error('--resize WxH');
        await send('Emulation.setDeviceMetricsOverride', { width: Number(m[1]), height: Number(m[2]), deviceScaleFactor: o.scale, mobile: false });
        await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
        await sleep(120);
      } else if (kind === 'shot') {
        await evaluate('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
        const file = path.resolve(value);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        console.log(`shot: ${file.replace(/\\/g, '/')} (${await evaluate('document.documentElement.dataset.state')})`);
      }
    }
  } catch (e) {
    failed = e;
  } finally {
    try { ws?.close(); } catch { /* already closed */ }
    if (!control && profile) {
      // Failed before the browser connection was made: the port file is the only way back to that browser.
      try { control = await browserControl(Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0])); } catch { /* it never came up */ }
    }
    if (control) await control.close();
    await stopByPid(browser, 500);
    if (control?.pid && pidAlive(control.pid)) { console.error(`browser pid ${control.pid} is still running; profile kept at ${profile}`); profile = null; }
    if (server) {
      // Ask it to leave (it removes its lock file); the PID kill is only the fallback.
      try { await fetch(`http://127.0.0.1:${server.info.port}/api/quit`, { method: 'POST', headers: { 'x-dc-token': server.info.token }, signal: AbortSignal.timeout(2000) }); } catch { /* fallback below */ }
      await stopByPid(server.child, 3000);
    }
    if (profile) {
      for (let n = 0; n < 10; n++) { try { await fs.promises.rm(profile, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    }
  }
  for (const line of consoleLines) console.log('console: ' + line);
  if (failed) { console.error('capture failed: ' + failed.message); process.exit(1); }
  process.exit(consoleLines.length ? 2 : 0);
}

main();
