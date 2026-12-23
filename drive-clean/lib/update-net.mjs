// update-net.mjs — the update check's way out: which proxy, requests with a time limit, a download that is hashed on the way.
// Proxy: the value in the settings window → HTTPS_PROXY (NO_PROXY respected) → the Windows internet options.
//   Node does not read the Windows options by itself, so they are read with reg.exe and handed to the agent (proxyEnv).
// Addresses: https to the GitHub hosts below only, also after every redirect. Tests add hosts with DRIVE_CLEAN_UPDATE_HOSTS
//   ("127.0.0.1:1234"; http is accepted for those). Nothing about the PC or the user is sent.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkerr } from '../swap.mjs';

const UA = 'cleandrive-updater';
export const HOSTS = ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];

// ---------------------------------------------------------------- proxy

/** "host:port" or "http://host:port" → "http://host:port" ('' when it is not one). */
export function normProxy(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol) || !u.hostname || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return '';
    return `${u.protocol}//${u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : ''}${u.host}`;
  } catch { return ''; }
}
export const proxyHasLogin = (s) => { try { return !!new URL(normProxy(s)).username; } catch { return /@/.test(String(s || '')); } };
/** For the log and the screen: name:password@ is covered. */
export const maskProxy = (s) => String(s || '').replace(/\/\/[^/@\s]*@/g, '//***@');

/** Does this host go around the proxy? list: NO_PROXY or the Windows exception list. */
export function bypassed(host, list) {
  host = String(host).toLowerCase();
  for (let p of String(list || '').split(/[;,]/).map(x => x.trim().toLowerCase()).filter(Boolean)) {
    if (p === '*') return true;
    if (p === '<local>') { if (!host.includes('.')) return true; continue; }
    p = p.replace(/:\d+$/, '');
    if (p.includes('*')) { if (new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(host)) return true; continue; }
    if (p.startsWith('.')) p = p.slice(1);
    if (host === p || host.endsWith(`.${p}`)) return true;
  }
  return false;
}

/** The Windows internet options: { server, override }. */
export function readWindowsProxy() {
  return new Promise((resolve) => {
    const none = { server: '', override: '' };
    if (process.platform !== 'win32') return resolve(none);
    const reg = path.join(process.env.SystemRoot || process.env.windir || 'C:/Windows', 'System32', 'reg.exe');
    execFile(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true, timeout: 3000 }, (err, out) => {
      if (err) return resolve(none);
      const val = (name) => { const m = new RegExp(`^\\s+${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'im').exec(String(out)); return m ? m[1] : ''; };
      const on = /^(0x1|1)$/i.test(val('ProxyEnable'));
      resolve({ server: on ? val('ProxyServer') : '', override: on ? val('ProxyOverride') : '' });
    });
  });
}
/** "host:port" or "http=h:p;https=h:p" → the one for https. */
export function pickWinServer(s) {
  s = String(s || '').trim();
  if (!s.includes('=')) return normProxy(s);
  const map = {};
  for (const part of s.split(';')) { const i = part.indexOf('='); if (i > 0) map[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim(); }
  return normProxy(map.https || map.http || '');
}

/** → { url, from: 'setting' | 'env' | 'windows' | '' } */
export async function resolveProxy({ setting = '', env = process.env, host = '', readWin = readWindowsProxy } = {}) {
  const s = normProxy(setting);
  if (s) return { url: s, from: 'setting' };
  const e = normProxy(env.HTTPS_PROXY || env.https_proxy || '');
  if (e) return bypassed(host, env.NO_PROXY || env.no_proxy) ? { url: '', from: '' } : { url: e, from: 'env' };
  let w = { server: '', override: '' };
  try { w = await readWin(); } catch { /* not readable: no proxy */ }
  const url = pickWinServer(w.server);
  return url && !bypassed(host, w.override) ? { url, from: 'windows' } : { url: '', from: '' };
}

// ---------------------------------------------------------------- requests

const extraHosts = (env) => String(env.DRIVE_CLEAN_UPDATE_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
export function allowedUrl(url, env = process.env) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (extraHosts(env).includes(u.host.toLowerCase())) return /^https?:$/.test(u.protocol);
  return u.protocol === 'https:' && HOSTS.includes(u.host.toLowerCase());
}

const aborted = () => mkerr('EABORT', 'canceled');
function open(url, { headers = {}, proxy = '', timeoutMs, signal, env }) {
  return new Promise((resolve, reject) => {
    if (!allowedUrl(url, env)) return reject(mkerr('EHOST', 'address not allowed'));
    if (signal?.aborted) return reject(aborted());
    const u = new URL(url), tls = u.protocol === 'https:', lib = tls ? https : http;
    const agent = new lib.Agent({ keepAlive: false, ...(proxy ? { proxyEnv: { [tls ? 'HTTPS_PROXY' : 'HTTP_PROXY']: proxy } } : {}) });
    const end = (fn, v) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); fn(v); };
    const req = lib.request(u, { headers: { 'User-Agent': UA, ...headers }, agent }, (res) => end(resolve, res));
    const stop = () => { end(reject, aborted()); req.destroy(); };
    const timer = setTimeout(() => { end(reject, mkerr('ETIMEDOUT', 'no answer')); req.destroy(); }, timeoutMs);
    signal?.addEventListener('abort', stop);
    req.on('error', (e) => end(reject, e.code ? e : mkerr('ENET', e.message)));
    req.end();
  });
}

/** Follows redirects; each new address is checked again, https never turns into http, and a new host gets no login headers. */
async function follow(url, o) {
  let headers = { ...o.headers };
  for (let i = 0; i < 6; i++) {
    const res = await open(url, { ...o, headers });
    if (![301, 302, 303, 307, 308].includes(res.statusCode) || !res.headers.location) return res;
    res.resume();
    const next = new URL(res.headers.location, url);
    if (url.startsWith('https:') && next.protocol !== 'https:') throw mkerr('EREDIRECT', 'https to http');
    if (next.host !== new URL(url).host) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie|proxy-authorization)$/i.test(k)));
    url = next.href;
  }
  throw mkerr('EREDIRECT', 'too many redirects');
}

/** Small answers (JSON, a hash file). The limit covers everything from the connection to the last byte. */
export async function request(url, { headers, proxy, timeoutMs = 5000, maxBytes = 5 * 1024 * 1024, signal, env = process.env } = {}) {
  const limit = AbortSignal.timeout(timeoutMs);
  const both = signal ? AbortSignal.any([signal, limit]) : limit;
  const late = (e) => (limit.aborted && !signal?.aborted ? mkerr('ETIMEDOUT', 'no answer') : e);
  try {
    const res = await follow(url, { headers, proxy, timeoutMs, signal: both, env });
    return await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      const stop = () => { res.destroy(); reject(aborted()); };
      both.addEventListener('abort', stop);
      res.on('data', (c) => { size += c.length; if (size > maxBytes) { reject(mkerr('ETOOBIG', 'answer too big')); res.destroy(); } else chunks.push(c); });
      res.on('error', (e) => reject(e.code ? e : mkerr('ENET', e.message)));
      res.on('aborted', () => reject(mkerr('ENET', 'cut off')));
      res.on('end', () => { both.removeEventListener('abort', stop); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }); });
    });
  } catch (e) { throw late(e); }
}

/** Download to <dest>.partial, renamed when complete. Gives up after idleMs without a byte. → { sha256, size } */
export async function download(url, dest, { proxy, idleMs = 30000, maxBytes, signal, onProgress, env = process.env } = {}) {
  const res = await follow(url, { headers: { Accept: 'application/octet-stream' }, proxy, timeoutMs: idleMs, signal, env });
  if (res.statusCode !== 200) { res.resume(); throw Object.assign(mkerr('EHTTP', `HTTP ${res.statusCode}`), { status: res.statusCode }); }
  const len = Number(res.headers['content-length'] || 0);
  if (len > maxBytes) { res.destroy(); throw mkerr('ETOOBIG', 'file too big'); }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.partial`;
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part);
      let idle, over = false;
      const settle = (e) => {
        if (over) return;
        over = true;
        clearTimeout(idle); signal?.removeEventListener('abort', stop);
        if (!e) return resolve();
        res.destroy();
        out.once('close', () => reject(e));      // closed first: an open file cannot be removed
        out.destroy();
      };
      const stop = () => settle(aborted());
      const arm = () => { clearTimeout(idle); idle = setTimeout(() => settle(mkerr('ETIMEDOUT', 'download stopped')), idleMs); };
      signal?.addEventListener('abort', stop);
      if (signal?.aborted) stop();
      arm();
      res.on('data', (c) => {
        if (over) return;
        size += c.length;
        if (size > maxBytes) return settle(mkerr('ETOOBIG', 'file too big'));
        hash.update(c);
        if (!out.write(c)) { res.pause(); out.once('drain', () => res.resume()); }
        arm();
        onProgress?.(size, len);
      });
      res.on('error', (e) => settle(e.code ? e : mkerr('ENET', e.message)));
      res.on('aborted', () => settle(mkerr('ENET', 'cut off')));
      res.on('end', () => { clearTimeout(idle); out.end(); });
      out.on('error', settle);
      out.on('close', () => settle(len && size !== len ? mkerr('ENET', 'size differs') : null));
    });
  } catch (e) { try { fs.unlinkSync(part); } catch { /* not made */ } throw e; }
  try { fs.unlinkSync(dest); } catch { /* first time */ }
  fs.renameSync(part, dest);
  return { sha256: hash.digest('hex'), size };
}
