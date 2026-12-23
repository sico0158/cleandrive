// launcher-check.mjs — node drive-clean/test/launcher-check.mjs [<launcher source .cs>]
// The exe (drive-clean/launcher/DriveCleanLauncher.cs) when Node.js is missing or older than 24: the question, the
// winget install, the nodejs.org msi install (SHA-256), the PATH read again from the registry, the start that follows.
// Also: the node.exe in runtime/ goes first, and an update that was cut off is undone before the start.
// Windows never open: the exe runs with DRIVE_CLEAN_SETUP_TEST=1, which prints each window as a line on standard output.
// Nothing is installed: node, winget and msiexec are small fake exes built here (they only write a log line, and
// the "install" copies a fake node.exe into a test folder). The real nodejs.org is read only (index.json,
// SHASUMS256.txt and the msi are downloaded, the fake msiexec does not run it) and skipped when offline.
// The optional argument builds another source (used to check that the checks catch a broken launcher).
// The real progress window is checked only when LAUNCHER_CHECK_DESKRUN names a program that can start an exe on a separate
// window station (nothing is drawn on the screen in use); otherwise that one group is skipped.
// Everything is made under temp/test-run/launcher-<pid> and removed at the end.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '..');
const SRC = path.resolve(process.argv[2] || path.join(TOOL, 'launcher', 'DriveCleanLauncher.cs'));
const T = path.resolve(HERE, '../../temp/test-run/launcher-' + process.pid);
const CSC = path.join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
const w = (p) => p.replace(/\//g, '\\');
fs.mkdirSync(T, { recursive: true });

let pass = 0, fail = 0;
const failed = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; failed.push(name); console.log('  FAIL ' + name + (extra ? '\n       ' + String(extra).split('\n').join('\n       ') : '')); }
}
function skip(name, why) { console.log('  skip ' + name + ' (' + why + ')'); }

// ---- builds ----
const FAKE = `using System; using System.IO; using System.Text;
static class Fake {
  static void Say(string s) { var o = Console.OpenStandardOutput(); var b = new UTF8Encoding(false).GetBytes(s); o.Write(b, 0, b.Length); o.Flush(); }
  static int Main(string[] a) {
    string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
    string dir = Path.GetDirectoryName(self);
    string name = Path.GetFileNameWithoutExtension(self).ToLowerInvariant();
    string log = Environment.GetEnvironmentVariable("FAKE_LOG");
    string joined = string.Join(" ", a);
    string path0 = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')[0];
    if (name == "node") {
      if (a.Length == 1 && a[0] == "-v") {
        if (log != null) File.AppendAllText(log, "VER node " + dir + "\\n");
        Say(File.ReadAllText(Path.Combine(dir, "ver.txt")).Trim()); return 0;
      }
      if (log != null) File.AppendAllText(log, "RUN node " + dir + " args=" + joined + " cwd=" + Environment.CurrentDirectory + " launcher=" + Environment.GetEnvironmentVariable("DRIVE_CLEAN_LAUNCHER") + " path0=" + path0 + "\\n", new UTF8Encoding(false));
      if (a.Length >= 3 && a[0].EndsWith("keep-cli.mjs")) Say("제외 목록에 추가됨\\n" + a[2]);
      return 0;
    }
    if (name == "winget" && a.Length > 0 && a[0] == "--version") { if (log != null) File.AppendAllText(log, "CALL winget --version\\n"); Say("v1.9.0"); return 0; }
    string size = "";
    if (name == "msiexec") {
      string msi = a.Length > 1 ? a[1] : "";
      size = File.Exists(msi) ? " msi=" + new FileInfo(msi).Length : " msi=missing";
      string w = "open", d = "gone", r = "blocked";
      try { using (File.Open(msi, FileMode.Open, FileAccess.Write, FileShare.ReadWrite)) { } } catch (IOException) { w = "blocked"; } catch (UnauthorizedAccessException) { w = "blocked"; }
      try { using (File.Open(msi, FileMode.Open, FileAccess.Read, FileShare.Read)) { r = "open"; } } catch (IOException) { }
      try { File.Move(msi, msi + ".moved"); File.Move(msi + ".moved", msi); } catch (IOException) { d = "blocked"; }
      size += " hold=write:" + w + ",move:" + d + ",read:" + r;
    }
    if (log != null) File.AppendAllText(log, "CALL " + name + " " + joined + size + "\\n", new UTF8Encoding(false));
    int code = int.Parse(Environment.GetEnvironmentVariable("FAKE_EXIT") ?? "0");
    string from = Environment.GetEnvironmentVariable("FAKE_INSTALL_FROM"), to = Environment.GetEnvironmentVariable("FAKE_INSTALL_TO");
    if ((code == 0 || code == 3010 || Environment.GetEnvironmentVariable("FAKE_COPY") != null) && from != null && to != null) {
      Directory.CreateDirectory(to);
      foreach (string f in Directory.GetFiles(from)) File.Copy(f, Path.Combine(to, Path.GetFileName(f)), true);
    }
    string nap = Environment.GetEnvironmentVariable("FAKE_SLEEP"); if (nap != null) System.Threading.Thread.Sleep(int.Parse(nap));
    string say = Environment.GetEnvironmentVariable("FAKE_OUT"); if (say != null) Say(say);
    return code;
  }
}
`;
function csc(src, out, target) {
  const r = spawnSync(CSC, ['/nologo', '/target:' + target, '/codepage:65001', '/r:System.Web.Extensions.dll', '/out:' + out, src], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) { console.log('build failed: ' + src + '\n' + (r.stdout || '') + (r.stderr || '')); process.exit(2); }
}
const APP = path.join(T, 'app');
fs.mkdirSync(path.join(APP, 'drive-clean'), { recursive: true });
fs.writeFileSync(path.join(APP, 'drive-clean', 'server.mjs'), '');
fs.writeFileSync(path.join(APP, 'drive-clean', 'keep-cli.mjs'), '');
const EXE = path.join(APP, '드라이브 정리.exe');
csc(SRC, EXE, 'winexe');
fs.writeFileSync(path.join(T, 'fake.cs'), FAKE);
csc(path.join(T, 'fake.cs'), path.join(T, 'fake.exe'), 'exe');

function dirWith(name, exe, ver) {
  const d = path.join(T, name);
  fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(T, 'fake.exe'), path.join(d, exe));
  if (ver) fs.writeFileSync(path.join(d, 'ver.txt'), ver);
  return d;
}
const OLD = dirWith('bin-node23', 'node.exe', 'v23.1.0');     // node 23 on PATH
const NEW = dirWith('bin-node24', 'node.exe', 'v24.2.0');     // node 24 on PATH
const WINGET = dirWith('bin-winget', 'winget.exe');
const MSIEXEC = dirWith('bin-msiexec', 'msiexec.exe');
const PAYLOAD26 = dirWith('payload26', 'node.exe', 'v26.14.0');
const PAYLOAD23 = dirWith('payload23', 'node.exe', 'v23.9.0');
const NONE = path.join(T, 'nowhere');                         // a folder that does not exist
fs.mkdirSync(path.join(T, 'tmp'), { recursive: true });

// ---- a small nodejs.org: index.json, SHASUMS256.txt, the msi ----
const MSI = crypto.randomBytes(300000);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const INDEX = JSON.stringify([
  { version: 'v27.0.0-alpha.0.2.0', date: '2026-12-01', files: ['win-x64-msi', 'win-x64-zip'], lts: false },
  { version: 'v26.14.1', date: '2026-12-02', files: ['win-x64-zip'], lts: 'Lithium' },
  { version: 'v26.14.0', date: '2026-11-30', files: ['linux-x64', 'win-x64-msi', 'win-x64-zip'], lts: 'Lithium' },
  { version: 'v26.13.0', date: '2026-11-01', files: ['win-x64-msi'], lts: 'Lithium' },
  { version: 'v24.0.0', date: '2026-01-01', files: ['win-x64-msi'], lts: 'Krypton' },
]);
const srv = { reqs: [], sums: 'good', msi: 'ok', msiBytes: null };
const body = () => srv.msiBytes || MSI;
const server = http.createServer((req, res) => {
  srv.reqs.push(req.method + ' ' + req.url);
  if (req.url === '/dist/index.json') { res.end(INDEX); return; }
  if (req.url === '/dist/v26.14.0/SHASUMS256.txt') {
    const h = srv.sums === 'good' ? sha(body()) : srv.sums === 'bad' ? sha(Buffer.from('other')) : '';
    res.end((h ? h + '  node-v26.14.0-x64.msi\n' : '') + 'ffff'.repeat(16) + '  node-v26.14.0-x86.msi\n');
    return;
  }
  if (req.url === '/dist/v26.14.0/node-v26.14.0-x64.msi') {
    if (srv.msi === '404') { res.statusCode = 404; res.end('no'); return; }
    res.setHeader('content-length', body().length); res.end(body()); return;
  }
  res.statusCode = 404; res.end('no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port + '/dist';
const closed = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const DEAD = 'http://127.0.0.1:' + closed + '/dist';

// ---- one launch of the exe ----
let n = 0;
const HOME = path.join(T, 'home');                              // the state folder: never the real one of this PC
async function launch({ exe = EXE, args = [], path: dirs = [], reg = NONE, answer, base = BASE, env = {}, testMode = true, timeout = 60000, sig = false } = {}) {
  const id = ++n;
  const log = path.join(T, 'run' + id + '.log');
  const e = {
    SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: path.join(T, 'tmp'), TMP: path.join(T, 'tmp'),
    PATH: dirs.map(w).join(';'), FAKE_LOG: log, DRIVE_CLEAN_HOME: w(HOME),
    ...(testMode ? { DRIVE_CLEAN_SETUP_TEST: '1', DRIVE_CLEAN_SETUP_REGPATH: w(reg), DRIVE_CLEAN_SETUP_BASE: base, DRIVE_CLEAN_SETUP_MSIEXEC: w(path.join(MSIEXEC, 'msiexec.exe')), ...(sig ? {} : { DRIVE_CLEAN_SETUP_NOSIG: '1' }) } : {}),
    ...(answer ? { DRIVE_CLEAN_SETUP_ANSWER: answer } : {}),
    ...env,
  };
  srv.reqs.length = 0;
  const child = spawn(exe, args, { env: e, cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const pid = child.pid;
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { out += d.toString('utf8'); });
  const code = await new Promise((r) => {
    const t = setTimeout(() => { spawnSync('taskkill', ['/pid', String(pid), '/f'], { windowsHide: true }); r(-999); }, timeout);
    child.on('exit', (c) => { clearTimeout(t); r(c); });
  });
  const lines = out.split(/\r?\n/).filter(Boolean);
  const logText = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  // the launched fake node writes its line a moment after the exe left, on a busy PC some seconds after
  const wrote = () => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('RUN node');
  for (let i = 0; i < 80 && out.includes('[node]') && !wrote(); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 400));
  return { code, out, lines, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : logText, reqs: [...srv.reqs], id };
}
const has = (r, re) => r.lines.some((l) => re.test(l));
const runs = (r) => r.log.split('\n').filter((l) => l.startsWith('RUN node'));
const calls = (r, name) => r.log.split('\n').filter((l) => l.startsWith('CALL ' + name));
const WINGET_ARGS = 'install --id OpenJS.NodeJS.LTS --exact --source winget --silent --accept-package-agreements --accept-source-agreements';
const SERVER = path.join(APP, 'drive-clean', 'server.mjs');
const tmpLeft = () => fs.readdirSync(path.join(T, 'tmp')).filter((f) => f.startsWith('drive-clean-node-'));

// ---- source facts the flow stands on ----
{
  console.log('source');
  const s = fs.readFileSync(SRC, 'utf8');
  ok(s.includes('const string DistBase = "https://nodejs.org/dist";') && s.includes('const string WingetId = "OpenJS.NodeJS.LTS";'), 'official sources only: nodejs.org/dist and the winget id OpenJS.NodeJS.LTS');
  const urls = [...s.matchAll(/https?:\/\/[^\s"')]+/g)].map((m) => m[0]).filter((u) => !/github|microsoft\.com|fwlink|^http:\/\/127\.0\.0\.1:$/.test(u));
  ok(urls.every((u) => /^https:\/\/nodejs\.org(\/dist)?$/.test(u)), 'only https://nodejs.org addresses in the source', urls.join('\n'));
  ok(/SecurityProtocol \|= /.test(s) && !/SecurityProtocol = /.test(s), 'TLS 1.2 is added to the protocols (|=), not assigned over them');
  ok(s.includes('"OpenJS Foundation"') && s.includes('WinVerifyTrust'), 'the msi signature is checked (WinVerifyTrust) against the signer OpenJS Foundation');
}

// ---- 1. node is fine: no question, started by its full path ----
console.log('node 24 on PATH');
{
  const r = await launch({ path: [NEW, OLD] });
  ok(r.code === 0 && !has(r, /\[질문\]|\[알림|\[진행/), 'no window, exit 0', r.out);
  const x = runs(r);
  ok(x.length === 1 && x[0].includes('RUN node ' + w(NEW) + ' ') && x[0].includes('args=' + w(SERVER) + ' cwd='), 'server started with that node and the server file', r.log);
  ok(x[0] && x[0].includes('cwd=' + w(path.join(APP, 'drive-clean'))) && x[0].includes('launcher=' + w(EXE)), 'working folder is drive-clean, DRIVE_CLEAN_LAUNCHER is the exe', x[0]);
  ok(x[0] && x[0].includes('path0=' + w(NEW)), 'the chosen node folder leads the PATH it passes on', x[0]);
}
{
  const r = await launch({ path: [OLD, NEW] });
  ok(r.code === 0 && runs(r).length === 1 && runs(r)[0].includes('RUN node ' + w(NEW)), 'node 23 first, 24 later on PATH: the 24 one is used, no question', r.log);
}
{
  const r = await launch({ path: [OLD], reg: NEW });
  ok(r.code === 0 && runs(r)[0] && runs(r)[0].includes('RUN node ' + w(NEW)) && !has(r, /질문/), 'node 24 only in the registry PATH (open before the install): found', r.log);
}
{
  const r = await launch({ path: [NEW], testMode: false });
  ok(r.code === 0 && r.out === '' && runs(r).length === 1, 'normal mode (no test switch): silent start with node 24', r.out + r.log);
}

// ---- 2. the question ----
console.log('question and no');
for (const [label, dirs, now] of [['node 23', [OLD], '23.1.0'], ['no node', [], '없음']]) {
  const r = await launch({ path: dirs, answer: 'no' });
  const q = r.lines.find((l) => l.startsWith('[질문]')) || '';
  ok(q.includes('Node.js 24 이상이 필요합니다.') && q.includes('현재: ' + now) && q.includes('설치할까요?'), label + ': question names the need and the current state', r.out);
  ok(r.code === 3 && has(r, /\[답\] 아니오/) && has(r, /\[알림:안내\] Node\.js 설치 안 함 \| https:\/\/nodejs\.org /), label + ': No leaves with the nodejs.org address, exit 3', r.out);
  ok(runs(r).length === 0 && calls(r, 'winget').length === 0 && r.reqs.length === 0 && !has(r, /진행/), label + ': nothing started, nothing installed, nothing downloaded', r.log);
}

// ---- 3. winget ----
console.log('winget');
{
  const inst = path.join(T, 'inst-w1');
  const r = await launch({ path: [OLD, WINGET], reg: inst, answer: 'yes', env: { FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst } });
  const c = calls(r, 'winget');
  ok(c.length === 2 && c[1] === 'CALL winget ' + WINGET_ARGS, 'winget install with the official id, source winget, silent and both agreements', c.join('\n'));
  ok(has(r, /\[진행:열림\] Node\.js 설치 중/) && has(r, /\[진행\] winget 설치 중/) && has(r, /\[진행:닫힘\]/), 'progress window opens, shows the state, closes', r.out);
  const x = runs(r);
  ok(r.code === 0 && x.length === 1 && x[0].includes('RUN node ' + w(inst) + ' ') && x[0].includes('path0=' + w(inst)), 'the new node (found through the registry PATH) starts the server at once', r.log + r.out);
  ok(calls(r, 'msiexec').length === 0 && r.reqs.length === 0, 'no download when winget is there', r.reqs.join('\n'));
}
{
  const r = await launch({ path: [WINGET], answer: 'yes', env: { FAKE_EXIT: '5' } });
  ok(r.code === 4 && has(r, /\[알림:경고\] Node\.js 설치 실패 \| 설치 실패 \(winget 코드 0x00000005\) \| https:\/\/nodejs\.org /), 'winget fails: code shown, exit 4', r.out);
  ok(runs(r).length === 0, 'nothing started after a failure');
}
// what winget prints for a msi that ends badly (en-US; ko-KR text from winget-cli Localization/Resources/ko-KR/winget.resw)
const wingetOut = (tail) => [
  'Found Node.js (LTS) [OpenJS.NodeJS.LTS] Version 26.14.0',
  'This application is licensed to you by its owner.',
  'Microsoft is not responsible for, nor does it grant any licenses to, third-party packages.',
  'Downloading https://nodejs.org/dist/v26.14.0/node-v26.14.0-x64.msi',
  '  ██████████████████████████████  1602 KB / 30.0 MB',
  'Successfully verified installer hash', 'Starting package install...', tail, ''].join('\r\n');
const MSI_INSTALL_FAILED = '-1978335159';   // 0x8A150049 APPINSTALLER_CLI_ERROR_MSI_INSTALL_FAILED
for (const [exit, out, label] of [
  [MSI_INSTALL_FAILED, wingetOut('Installer failed with exit code: 1602'), 'msi cancelled, exit code 1602'],
  [MSI_INSTALL_FAILED, wingetOut('Installer failed with exit code: 1223'), 'msi cancelled, exit code 1223'],
  [MSI_INSTALL_FAILED, wingetOut('Installer failed with exit code: 0x800704C7'), 'msi cancelled, 0x800704C7'],
  [MSI_INSTALL_FAILED, wingetOut('Installer failed with exit code: -2147023673'), 'msi cancelled, -2147023673'],
  [MSI_INSTALL_FAILED, wingetOut('설치 관리자가 종료 코드로 인해 실패함: 1602'), 'ko-KR text, exit code 1602'],
  ['-1978334964', wingetOut('You cancelled the installation.'), 'winget exit 0x8A15010C (INSTALL_CANCELLED_BY_USER)'],
]) {
  const r = await launch({ path: [WINGET], answer: 'yes', env: { FAKE_EXIT: exit, FAKE_OUT: out } });
  ok(r.code === 4 && has(r, /\| 설치 취소됨 \(관리자 확인 거절\) \|/), 'winget: ' + label + ': cancel text', r.out);
}
{
  const r = await launch({ path: [WINGET], answer: 'yes', env: { FAKE_EXIT: '-1978335159', FAKE_OUT: wingetOut('Installer failed with exit code: 1603') } });
  ok(r.code === 4 && has(r, /\| 설치 실패 \(winget 코드 0x8A150049\) \|/), 'winget: msi exit code 1603 (not a cancel; the 1602 in the progress line does not count): failure text with the winget code', r.out);
}
{
  const inst = path.join(T, 'inst-w4');
  const r = await launch({ path: [WINGET], reg: inst, answer: 'yes', env: { FAKE_EXIT: '-1978334967', FAKE_OUT: wingetOut('Restart your PC to finish installation.'), FAKE_COPY: '1', FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst } });
  ok(r.code === 0 && runs(r).length === 1, 'winget exit 0x8A150109 (restart wanted to finish): node already found, server started', r.out);
  const r2 = await launch({ path: [WINGET], answer: 'yes', env: { FAKE_EXIT: '-1978334967', FAKE_OUT: wingetOut('Restart your PC to finish installation.') } });
  ok(r2.code === 4 && has(r2, /\| 설치됨, PC를 다시 시작한 뒤 실행하세요 \|/) && runs(r2).length === 0, 'winget exit 0x8A150109 and no node 24 yet: "installed, restart the PC" text, exit 4', r2.out);
}
{
  const r = await launch({ path: [WINGET], answer: 'yes', env: { DRIVE_CLEAN_SETUP_THROW: '1' } });
  ok(r.code === 4 && has(r, /\[알림:경고\] Node\.js 설치 실패 \| 설치 실패 \(InvalidOperationException\) \|/) && calls(r, 'winget').length === 0, 'an exception in the install (test mode too): "설치 실패 (exception name)", exit 4', r.out);
}
{
  const r = await launch({ path: [WINGET], answer: 'yes', base: DEAD, env: { FAKE_EXIT: '1' } });
  ok(r.code === 4 && has(r, /\| 인터넷 연결 없음 \|/), 'winget fails and nodejs.org is unreachable: no internet text', r.out);
}
{
  const inst = path.join(T, 'inst-w3');
  const r = await launch({ path: [WINGET], reg: inst, answer: 'yes', env: { FAKE_INSTALL_FROM: PAYLOAD23, FAKE_INSTALL_TO: inst } });
  ok(r.code === 4 && has(r, /설치 후 Node\.js 24 이상을 찾지 못함/) && runs(r).length === 0, 'winget says done but node is still older than 24: failure text, not started', r.out);
}

// ---- 4. msi from nodejs.org ----
console.log('msi (no winget)');
{
  const inst = path.join(T, 'inst-m1');
  const r = await launch({ path: [OLD], reg: inst, answer: 'yes', env: { FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst } });
  ok(r.reqs.join('|') === 'GET /dist/index.json|GET /dist/v26.14.0/SHASUMS256.txt|GET /dist/v26.14.0/node-v26.14.0-x64.msi', 'reads index.json, takes the newest LTS msi (v26.14.0), its SHASUMS256.txt, then the msi', r.reqs.join('\n'));
  const c = calls(r, 'msiexec');
  ok(c.length === 1 && /^CALL msiexec \/i \S*node-v26\.14\.0-x64\.msi \/qn \/norestart msi=300000 hold=write:blocked,move:blocked,read:open$/.test(c[0]), 'msiexec /i <msi> /qn /norestart runs on the downloaded file, which nobody else can write, move or delete meanwhile', c.join('\n'));
  ok(has(r, /\[진행\] 버전 확인 중/) && has(r, /\[진행\] 다운로드 중 /) && has(r, /\[진행\] SHA-256 확인 중/) && has(r, /\[진행\] Node\.js 26\.14\.0 설치 중/), 'progress states: version, download, SHA-256, install', r.out);
  ok(r.code === 0 && runs(r).length === 1 && runs(r)[0].includes('RUN node ' + w(inst)), 'then the new node starts the server', r.log + r.out);
  ok(tmpLeft().length === 0, 'the downloaded msi folder is removed', tmpLeft().join(','));
}
{
  srv.sums = 'bad';
  const r = await launch({ path: [OLD], answer: 'yes' });
  ok(r.code === 4 && has(r, /\| SHA-256 불일치 \|/) && calls(r, 'msiexec').length === 0 && runs(r).length === 0, 'SHA-256 does not match: failure text, msiexec never runs', r.out + r.log);
  ok(tmpLeft().length === 0, 'the file is removed after a mismatch', tmpLeft().join(','));
  srv.sums = 'missing';
  const r2 = await launch({ path: [OLD], answer: 'yes' });
  ok(r2.code === 4 && has(r2, /SHA-256 목록에 node-v26\.14\.0-x64\.msi 없음/) && calls(r2, 'msiexec').length === 0, 'the msi has no line in SHASUMS256.txt: failure text, msiexec never runs', r2.out);
  srv.sums = 'good';
}
{
  srv.msi = '404';
  const r = await launch({ path: [OLD], answer: 'yes' });
  ok(r.code === 4 && has(r, /\| 다운로드 실패 \(HTTP 404\) \|/) && calls(r, 'msiexec').length === 0, 'download fails (404): failure text', r.out);
  srv.msi = 'ok';
}
{
  const r = await launch({ path: [OLD], answer: 'yes', base: DEAD });
  ok(r.code === 4 && has(r, /\| 인터넷 연결 없음 \|/) && calls(r, 'msiexec').length === 0 && runs(r).length === 0, 'no internet: failure text, nothing runs', r.out);
}
{
  const r = await launch({ path: [OLD], answer: 'yes', sig: true });
  ok(r.code === 4 && has(r, /\| 서명 확인 실패 \(0x800B0(003|100)\) \|/) && has(r, /\[진행\] 서명 확인 중/) && calls(r, 'msiexec').length === 0, 'unsigned msi (hash fine): "서명 확인 실패 (0x800B0003 or 0x800B0100)", msiexec never runs', r.out + r.log);
}
for (const [exit, re, label] of [['1223', /\| 설치 취소됨 \(관리자 확인 거절\) \|/, 'exit 1223 (admin window refused)'], ['1602', /\| 설치 취소됨 \(관리자 확인 거절\) \|/, 'exit 1602 (cancelled)'], ['1603', /\| 설치 실패 \(코드 1603\) \|/, 'exit 1603 (failed)']]) {
  const r = await launch({ path: [OLD], answer: 'yes', env: { FAKE_EXIT: exit } });
  ok(r.code === 4 && has(r, re) && runs(r).length === 0, 'msiexec ' + label + ': failure text, exit 4', r.out);
}
{
  const inst = path.join(T, 'inst-m2');
  const r = await launch({ path: [], reg: inst, answer: 'yes', env: { FAKE_EXIT: '3010', FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst } });
  ok(r.code === 0 && runs(r).length === 1, 'msiexec exit 3010 (done, restart wanted): node already found, server started', r.out);
  const r2 = await launch({ path: [], answer: 'yes', env: { FAKE_EXIT: '3010' } });
  ok(r2.code === 4 && has(r2, /\| 설치됨, PC를 다시 시작한 뒤 실행하세요 \|/), 'msiexec exit 3010 and no node 24 yet: "installed, restart the PC" text', r2.out);
}

// a file signed by someone else with a matching hash: served as the msi
{
  const other = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((f) => fs.existsSync(f));
  if (!other) skip('signed by another publisher', 'msedge.exe not found');
  else {
    const keep = [srv.msiBytes, srv.sumsFor];
    srv.msiBytes = fs.readFileSync(other);
    const r = await launch({ path: [OLD], answer: 'yes', sig: true });
    srv.msiBytes = null;
    ok(r.code === 4 && has(r, /\| 서명자 불일치 \(Microsoft Corporation\) \|/) && calls(r, 'msiexec').length === 0, 'valid signature by Microsoft Corporation, not OpenJS Foundation: "서명자 불일치 (Microsoft Corporation)", msiexec never runs', r.out);
  }
}

// ---- 5. Explorer folder menu (--keep) ----
console.log('--keep');
{
  const r = await launch({ args: ['--keep', 'D:\\Games\\'], path: [NEW] });
  const x = runs(r);
  ok(x.length === 1 && x[0].includes('args=' + w(path.join(APP, 'drive-clean', 'keep-cli.mjs')) + ' add D:\\Games\\ cwd='), 'node 24: keep-cli.mjs add <folder>, trailing backslash doubled', r.log);
  ok(r.code === 0 && has(r, /\[알림:안내\] 제외 목록에 추가됨 \| D:\\Games\\$/), 'the printed result is shown', r.out);
}
{
  const r = await launch({ args: ['--keep', 'D:\\Games'], path: [OLD], answer: 'no' });
  ok(r.code === 3 && has(r, /\[질문\].*현재: 23\.1\.0/) && runs(r).length === 0, '--keep with node 23: the same question; No leaves', r.out);
}
{
  const inst = path.join(T, 'inst-k');
  const r = await launch({ args: ['--keep', 'D:\\Games'], path: [OLD, WINGET], reg: inst, answer: 'yes', env: { FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst } });
  ok(r.code === 0 && has(r, /\[진행:열림\]/) && runs(r).length === 1 && runs(r)[0].includes('RUN node ' + w(inst)) && has(r, /\[알림:안내\] 제외 목록에 추가됨/), '--keep: install, then the folder is added with the new node and the result shown', r.out + r.log);
}

// ---- 5b. a release: node.exe in runtime/ ----
console.log('runtime/node.exe');
function appWith(name) {
  const d = path.join(T, name);
  fs.mkdirSync(path.join(d, 'drive-clean'), { recursive: true });
  fs.mkdirSync(path.join(d, 'runtime'));
  fs.copyFileSync(EXE, path.join(d, '드라이브 정리.exe'));
  fs.copyFileSync(path.join(T, 'fake.exe'), path.join(d, 'runtime', 'node.exe'));
  fs.writeFileSync(path.join(d, 'drive-clean', 'server.mjs'), 'old server');
  fs.writeFileSync(path.join(d, 'drive-clean', 'keep-cli.mjs'), 'old cli');
  return { dir: d, exe: path.join(d, '드라이브 정리.exe'), node: path.join(d, 'runtime', 'node.exe') };
}
{
  const a = appWith('release');
  const r = await launch({ exe: a.exe, path: [NEW, OLD] });
  ok(r.code === 0 && r.lines.length === 1 && r.lines[0] === '[node] ' + w(a.node), 'the node in runtime/ goes before a newer one on PATH, no question', r.out);
  ok(runs(r).length === 1 && runs(r)[0].includes('RUN node ' + w(path.dirname(a.node)) + ' ') && !r.log.includes('VER node'), 'the server starts with it, PATH is not searched', r.log);
  const k = await launch({ exe: a.exe, args: ['--keep', 'D:\\Games'], path: [] });
  ok(k.code === 0 && runs(k).length === 1 && has(k, /\[알림:안내\] 제외 목록에 추가됨/), '--keep uses it as well (nothing on PATH)', k.out + k.log);
}

// ---- 5c. an update that was cut off is undone by the exe itself ----
console.log('cut-off update');
{
  const U = path.join(HOME, 'updates'), marker = path.join(U, 'swap.json'), pending = path.join(U, 'pending.json'), last = path.join(U, 'last-swap.json');
  // a virus scanner holds an exe for a moment after it was written
  const again = (fn) => { for (let i = 0; ; i++) { try { return fn(); } catch (e) { if (i > 20) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); } } };
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const reset = () => { fs.mkdirSync(U, { recursive: true }); for (const f of [marker, pending, last]) { try { fs.unlinkSync(f); } catch { /* not there */ } } };
  const OLDFILES = ['드라이브 정리.exe', 'runtime/node.exe', 'drive-clean/server.mjs', 'drive-clean/keep-cli.mjs', 'drive-clean/lib/한글 이름.mjs', 'version.json', 'files.json'];
  // a folder in the middle of a swap: 1.0.0 is in .update-prev, some files are already 1.1.0, one is missing, one is half
  const half = (name) => {
    const a = appWith(name), at = (...p) => path.join(a.dir, ...p);
    fs.mkdirSync(at('drive-clean', 'lib'));
    fs.writeFileSync(at('drive-clean', 'lib', '한글 이름.mjs'), 'old lib');
    fs.writeFileSync(at('version.json'), '{"name":"cleandrive","version":"1.0.0"}');
    fs.writeFileSync(at('files.json'), JSON.stringify(OLDFILES.slice(0, 5).map(p => ({ path: p, size: fs.statSync(at(p)).size, sha256: sha(fs.readFileSync(at(p))) }))));
    for (const p of OLDFILES) { fs.mkdirSync(path.dirname(at('.update-prev', p)), { recursive: true }); fs.copyFileSync(at(p), at('.update-prev', p)); }
    again(() => fs.appendFileSync(a.exe, 'the exe of 1.1.0'));            // still runs, other bytes
    again(() => fs.writeFileSync(a.node, 'half of a node.exe'));
    fs.writeFileSync(at('drive-clean', 'server.mjs'), 'new server');
    fs.unlinkSync(at('drive-clean', 'lib', '한글 이름.mjs'));
    fs.writeFileSync(at('drive-clean', 'lib', 'only-new.mjs'), 'new');
    fs.writeFileSync(at('version.json'), '{"name":"cleandrive","version":"1.1.0"}');
    fs.writeFileSync(at('my notes.txt'), 'a file of the owner');
    reset();
    const own = at('.update-prev', 'swap.json');
    for (const f of [marker, own]) fs.writeFileSync(f, JSON.stringify({ state: 'swapping', pkgDir: a.dir, backupDir: at('.update-prev'), action: 'apply', from: '1.0.0', to: '1.1.0', tracked: OLDFILES, placed: [...OLDFILES, 'drive-clean/lib/only-new.mjs'], tries: 0, at: 1 }));
    fs.writeFileSync(pending, JSON.stringify({ pkgDir: a.dir }));
    return { ...a, at, own };
  };
  const same = (a) => OLDFILES.filter(p => { try { return !fs.readFileSync(a.at(p)).equals(fs.readFileSync(a.at('.update-prev', p))); } catch { return true; } });

  {
    const a = half('cut1');
    const r = await launch({ exe: a.exe, path: [] });
    ok(r.code === 0 && same(a).length === 0, 'every file is back as it was, also node.exe and the running exe', r.out + same(a).join());
    ok(!fs.existsSync(a.at('drive-clean', 'lib', 'only-new.mjs')) && fs.readFileSync(a.at('my notes.txt'), 'utf8') === 'a file of the owner', 'files only the new version has are gone, a file of the owner stays');
    ok(!fs.existsSync(marker) && !fs.existsSync(a.own) && !fs.existsSync(pending) && read(last).rolledBack === true && read(last).reason === 'interrupted' && read(last).from === '1.0.0', 'the record is gone, the result is noted for the window', fs.existsSync(last) ? fs.readFileSync(last, 'utf8') : 'no last-swap.json');
    ok(runs(r).length === 1 && !has(r, /\[알림/), 'then the server starts with the node that was put back, no window', r.out + r.log);
  }
  {
    const a = half('cut2');
    fs.unlinkSync(a.at('.update-prev', 'runtime', 'node.exe'));
    const before = fs.readFileSync(a.at('drive-clean', 'server.mjs'), 'utf8');
    const r = await launch({ exe: a.exe, path: [NEW] });
    ok(r.code === 7 && has(r, /\[알림:경고\] 업데이트 복구 실패 \| 백업에 없는 파일: runtime\/node\.exe \|/) && runs(r).length === 0 && read(marker).tries === 1 && read(a.own).tries === 1, 'incomplete backup: said, nothing started, one try counted', r.out);
    ok(fs.readFileSync(a.at('drive-clean', 'server.mjs'), 'utf8') === before, 'nothing was changed by the failed try');
    const r2 = await launch({ exe: a.exe, path: [NEW] });
    ok(r2.code === 8 && has(r2, /업데이트 복구 실패: 다시 설치 필요/) && read(marker).tries === 2, 'second failure: "다시 설치 필요"', r2.out);
    // the owner unpacks the zip again over the folder
    for (const p of OLDFILES) if (p !== 'runtime/node.exe') fs.copyFileSync(a.at('.update-prev', p), a.at(p));
    again(() => fs.copyFileSync(path.join(T, 'fake.exe'), a.node));
    const r3 = await launch({ exe: a.exe, path: [] });
    ok(r3.code === 0 && !fs.existsSync(marker) && !fs.existsSync(a.own) && runs(r3).length === 1, 'unpacked again: the old record is dropped and the program starts', r3.out);
  }
  {
    const a = half('cut3');
    const m = read(marker);
    fs.writeFileSync(path.join(T, 'outside.txt'), 'outside');
    for (const f of [marker, a.own]) fs.writeFileSync(f, JSON.stringify({ ...m, placed: [...m.placed, '../outside.txt'] }));
    const r = await launch({ exe: a.exe, path: [NEW] });
    ok(r.code === 7 && has(r, /기록의 경로 오류/) && fs.existsSync(path.join(T, 'outside.txt')), 'a record with a path out of the folder is refused', r.out);
  }
  {
    const a = half('cut4'), b = appWith('other');
    const r = await launch({ exe: b.exe, path: [] });
    ok(r.code === 0 && has(r, /\[알림:경고\] 다른 폴더의 업데이트가 중단됨 \| /) && fs.existsSync(marker) && runs(r).length === 1, 'record of another folder: said with its path, kept, this one starts', r.out);
    fs.writeFileSync(marker, JSON.stringify({ ...read(marker), pkgDir: path.join(T, 'moved away') }));
    const r2 = await launch({ exe: b.exe, path: [] });
    ok(r2.code === 0 && has(r2, /중단된 업데이트 기록 삭제됨/) && !fs.existsSync(marker) && runs(r2).length === 1, 'that folder is gone: the record is dropped', r2.out);
    // it was only renamed: undone there, from the record next to the copies
    const moved = path.join(T, 'cut4 옮김');
    again(() => fs.renameSync(a.dir, moved));
    const m = { ...a, at: (...p) => path.join(moved, ...p) };
    const r3 = await launch({ exe: path.join(moved, path.basename(a.exe)), path: [] });
    ok(r3.code === 0 && same(m).length === 0 && !fs.existsSync(m.at('.update-prev', 'swap.json')) && runs(r3).length === 1, 'the folder was renamed after the cut: undone in its new place', r3.out + same(m).join());
  }
  {
    const a = half('cut6');
    const gone = [...'ZYXWVUTSRQPONMLKJIHG'].find(c => !fs.existsSync(c + ':/'));
    const b = appWith('other2');
    fs.writeFileSync(marker, JSON.stringify({ ...read(marker), pkgDir: gone + ':/Tools/cleandrive', at: 7 }));
    const r = await launch({ exe: b.exe, path: [] });
    ok(r.code === 0 && has(r, /다른 폴더의 업데이트가 중단됨/) && fs.existsSync(marker), 'a drive that is not connected now: the record stays', r.out);
    const r2 = await launch({ exe: a.exe, path: [] });
    ok(r2.code === 0 && same(a).length === 0 && !fs.existsSync(a.own) && fs.existsSync(marker), 'the own record is used, the one of the other folder stays', r2.out + same(a).join());
  }
  {
    const a = half('cut8');
    for (const f of [marker, a.own, a.at('.update-prev', 'files.json')]) fs.writeFileSync(f, Buffer.alloc(200));
    const all = () => ['드라이브 정리.exe', 'runtime/node.exe', 'drive-clean/server.mjs', 'drive-clean/keep-cli.mjs', 'drive-clean/lib/only-new.mjs', 'version.json', 'files.json', 'my notes.txt'].map((p) => (fs.existsSync(a.at(p)) ? sha(fs.readFileSync(a.at(p))) : 'gone')).join();
    const was = all(), kept = fs.readFileSync(a.at('files.json'));
    const r = await launch({ exe: a.exe, path: [NEW] });
    ok(r.code === 7 && has(r, /업데이트 복구 실패/) && all() === was && runs(r).length === 0, 'records and the list of the copies damaged: said, no file is removed', r.out);
    const r2 = await launch({ exe: a.exe, path: [NEW] });
    ok(r2.code === 8 && all() === was, 'the second time as well: "다시 설치 필요"', r2.out);
    fs.writeFileSync(a.at('.update-prev', 'files.json'), kept);
    const r3 = await launch({ exe: a.exe, path: [] });
    ok(r3.code === 0 && same(a).length === 0 && runs(r3).length === 1, 'the list can be read again: undone after all', r3.out + same(a).join());
  }
  for (const [name, spoil] of [['one', (a) => [marker]], ['the own one', (a) => [a.own]], ['both', (a) => [marker, a.own]]]) {
    const a = half('cut7 ' + name);
    for (const f of spoil(a)) fs.writeFileSync(f, '{"state":"swap');
    const r = await launch({ exe: a.exe, path: [] });
    ok(r.code === 0 && same(a).length === 0 && !fs.existsSync(marker) && !fs.existsSync(a.own) && read(last).from === '1.0.0' && runs(r).length === 1, 'damaged record (' + name + '): undone all the same', r.out + same(a).join());
  }
  {
    const a = half('cut5');
    const lock = path.join(HOME, 'server.lock');
    const pong = http.createServer((q, s) => s.end(JSON.stringify({ app: 'drive-clean', pid: process.pid })));
    await new Promise((r) => pong.listen(0, '127.0.0.1', r));
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, port: pong.address().port }));
    const r = await launch({ exe: a.exe, path: [NEW] });
    ok(r.code === 6 && has(r, /업데이트 복구 대기 \| 열린 창을 닫고/) && fs.existsSync(marker) && read(marker).tries === 0 && runs(r).length === 0, 'another window is open: nothing touched, said', r.out);
    pong.close(); pong.closeAllConnections?.();
    fs.unlinkSync(lock);
    // the helper is at work: its node.exe is running
    const helper = path.join(U, 'helper');
    fs.mkdirSync(helper, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(helper, 'node.exe'));
    const c = spawn(path.join(helper, 'node.exe'), ['-e', 'setTimeout(()=>{},60000)'], { windowsHide: true, stdio: 'ignore' });
    await new Promise((r2) => c.once('spawn', r2));
    const r2 = await launch({ exe: a.exe, path: [NEW] });
    ok(r2.code === 5 && has(r2, /업데이트 적용 중/) && read(marker).tries === 0 && runs(r2).length === 0, 'an update is running right now: left alone, said', r2.out);
    c.kill();
    await new Promise((r3) => c.once('exit', r3));
    const r3 = await launch({ exe: a.exe, path: [] });
    ok(r3.code === 0 && same(a).length === 0, 'the helper is over: undone at the next start', r3.out);
  }
  reset();
}

// ---- 6. real PATH from the registry, and the real nodejs.org ----
console.log('real data');
{
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "foreach($s in 'Machine','User'){ [Environment]::GetEnvironmentVariable('Path',$s) }"], { encoding: 'utf8', windowsHide: true });
  const reg = (ps.stdout || '').split(/\r?\n/).join(';').split(';').map((d) => d.trim().replace(/%([^%]+)%/g, (m, k) => process.env[k] || m)).filter(Boolean);
  const real = reg.map((d) => path.join(d, 'node.exe')).find((f) => fs.existsSync(f));
  if (!real) skip('registry PATH read', 'no node.exe in the registry PATH on this PC');
  else {
    // test mode without REGPATH would use the registry; the switch value "-" is not a folder, so build the env by hand
    const log = path.join(T, 'real-reg.log');
    const child = spawn(EXE, [], { env: { SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: path.join(T, 'tmp'), TMP: path.join(T, 'tmp'), PATH: w(OLD), FAKE_LOG: log, DRIVE_CLEAN_HOME: w(HOME), DRIVE_CLEAN_SETUP_TEST: '1' }, cwd: APP, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    await new Promise((r) => child.on('exit', r));
    ok(out.includes('[node] ' + real + ' ') || out.toLowerCase().includes('[node] ' + real.toLowerCase() + ' '), 'node.exe found through the real registry PATH while this process PATH has only node 23', out + '\nexpected ' + real);
    ok(!/\[질문\]/.test(out), 'no question when the registry PATH holds node 24 or newer', out);
  }
}
{
  let netOk = false;
  try { const res = await fetch('https://nodejs.org/dist/index.json', { method: 'HEAD', signal: AbortSignal.timeout(8000) }); netOk = res.ok; } catch { /* offline */ }
  if (!netOk) skip('real nodejs.org', 'offline');
  else {
    const inst = path.join(T, 'inst-real');
    const r = await launch({ path: [OLD], reg: inst, answer: 'yes', base: 'https://nodejs.org/dist', env: { FAKE_INSTALL_FROM: PAYLOAD26, FAKE_INSTALL_TO: inst }, timeout: 180000, sig: true });
    const c = calls(r, 'msiexec');
    const m = c[0] && c[0].match(/msiexec \/i \S*node-v(\d+\.\d+\.\d+)-x64\.msi \/qn \/norestart msi=(\d+)/);
    ok(r.code === 0 && m && Number(m[1].split('.')[0]) >= 24 && Number(m[2]) > 10e6, 'real nodejs.org: newest LTS msi downloaded, real SHASUMS256.txt hash matched, fake msiexec got the file', r.out + r.log + (m ? ' ' + m[1] : ''));
    ok(has(r, /\[진행\] SHA-256 확인 중/) && has(r, /\[진행\] 서명 확인 중/), 'real nodejs.org: SHA-256 step and signature step ran (the real msi is signed by OpenJS Foundation)', r.out);
    ok(/hold=write:blocked,move:blocked,read:open/.test(c[0] || ''), 'real nodejs.org: the 35 MB file is held while msiexec runs', c[0]);
    ok(tmpLeft().length === 0, 'real nodejs.org: the 30 MB download is removed', tmpLeft().join(','));
  }
}

// ---- 7. the real progress window, run on a separate window station so nothing shows on the screen in use ----
// LAUNCHER_CHECK_DESKRUN = a program that starts <name> <exe> [args] there (name 'ws:<id>' = own window station); skipped when unset
console.log('progress window');
{
  const DESKRUN = process.env.LAUNCHER_CHECK_DESKRUN || '';
  if (!DESKRUN || !fs.existsSync(DESKRUN)) skip('progress window', 'LAUNCHER_CHECK_DESKRUN not set');
  else {
    const H = `using System; using System.Diagnostics; using System.Reflection; using System.Threading;
static class H {
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
  static int Main(string[] a) {
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    var asm = Assembly.LoadFrom(a[0]);
    var m = asm.GetType("DriveCleanLauncher").GetMethod("RunInstall", BindingFlags.NonPublic | BindingFlags.Static);
    System.Windows.Forms.Application.EnableVisualStyles();
    // a separate window station is not "interactive" for WinForms; say it is so the form can be shown there
    var si = typeof(System.Windows.Forms.SystemInformation);
    si.GetField("isUserInteractive", BindingFlags.NonPublic | BindingFlags.Static).SetValue(null, true);
    si.GetField("processWinStation", BindingFlags.NonPublic | BindingFlags.Static).SetValue(null, GetProcessWindowStation());
    string res = "?"; var sw = Stopwatch.StartNew();
    var t = new Thread(delegate () { res = (string)m.Invoke(null, null) ?? "null"; });
    t.SetApartmentState(ApartmentState.STA); t.Start();
    if (!t.Join(40000)) { Console.WriteLine("HANG"); return 9; }
    Console.WriteLine("result=" + res + " ms=" + sw.ElapsedMilliseconds);
    return 0;
  }
}`;
    fs.writeFileSync(path.join(T, 'h.cs'), H);
    csc(path.join(T, 'h.cs'), path.join(T, 'h.exe'), 'exe');
    const runWin = (env) => new Promise((resolve) => {
      const child = spawn(DESKRUN, ['ws:lc_' + process.pid + '_' + (++n), path.join(T, 'h.exe'), EXE], {
        env: { SystemRoot: process.env.SystemRoot, windir: process.env.windir, TEMP: path.join(T, 'tmp'), TMP: path.join(T, 'tmp'), PATH: w(WINGET), ...env },
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { out += d.toString('utf8'); });
      const pid = child.pid;
      const t = setTimeout(() => { spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }); }, 60000);
      child.on('exit', (c) => { clearTimeout(t); resolve({ code: c, out: out.trim() }); });
    });
    const a = await runWin({ FAKE_SLEEP: '1500', FAKE_LOG: path.join(T, 'win1.log') });
    const ms = Number((a.out.match(/ms=(\d+)/) || [])[1] || 0);
    ok(a.code === 0 && /^result=null /.test(a.out) && ms >= 1400 && ms < 15000, 'window open while winget runs (1.5 s), closes by itself, install result null', a.out);
    ok(/install --id OpenJS\.NodeJS\.LTS/.test(fs.existsSync(path.join(T, 'win1.log')) ? fs.readFileSync(path.join(T, 'win1.log'), 'utf8') : ''), 'winget ran from the window worker', '');
    const b = await runWin({ FAKE_SLEEP: '300', FAKE_EXIT: '5', FAKE_LOG: path.join(T, 'win2.log') });
    ok(b.code === 0 && /^result=(설치 실패 \(winget 코드 0x00000005\)|인터넷 연결 없음) /.test(b.out), 'window closes after a failure and gives back the failure text', b.out);
  }
}

server.close();
try { await fs.promises.rm(T, { recursive: true, force: true }); } catch { /* a leftover only */ }
console.log('\n' + pass + ' passed, ' + fail + ' failed' + (fail ? ': ' + failed.join(' / ') : ''));
process.exit(fail ? 1 : 0);
