/**
 * 本地 HTTP 服务：静态界面 + JSON API
 * 只监听 127.0.0.1，不对外网暴露。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT,
  PUBLIC_DIR,
  LOG_DIR,
  CONFIG,
  EXE,
  PORT,
  HOST,
  VERSION,
  ensureDataDirs,
} from './paths.mjs';
import * as acc from './accounts.mjs';
import * as checkin from './checkin.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function fail(res, code, message) {
  sendJson(res, code, { ok: false, error: message });
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function fmtSize(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

async function buildAccounts() {
  const [list, status] = await Promise.all([acc.listSnapshots(), acc.getStatus()]);
  const current = await acc.identityOf(status.dataDir);
  const recs = checkin.todayRecords();
  return list.map((s) => ({
    ...s,
    sizeText: fmtSize(s.size),
    today: recs[s.name] || null,
    active: !!s.uid && s.uid === current.uid,
  }));
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(path.resolve(PUBLIC_DIR))) {
    return fail(res, 403, 'forbidden');
  }
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('not file');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

async function todayLogTail(limit = 200) {
  const d = new Date();
  const name = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.log`;
  try {
    const text = await fsp.readFile(path.join(LOG_DIR, name), 'utf8');
    return text.trim().split('\n').slice(-limit);
  } catch {
    return [];
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;
    const m = req.method;

    /* ---------- API ---------- */
    if (p === '/api/status' && m === 'GET') {
      const status = await acc.getStatus();
      const current = await acc.identityOf(status.dataDir);
      return sendJson(res, 200, {
        ...status,
        currentUid: current.uid,
        currentNickname: current.nickname,
        version: VERSION,
        node: process.version,
        platform: process.platform,
        job: checkin.getJob(),
        config: {
          debugPort: CONFIG.checkin.debugPort,
          restoreAfterRun: CONFIG.checkin.restoreAfterRun,
          serverPort: PORT,
        },
      });
    }

    if (p === '/api/accounts' && m === 'GET') {
      return sendJson(res, 200, await buildAccounts());
    }

    if (p === '/api/accounts/capture' && m === 'POST') {
      const { name } = await readBody(req);
      const info = await acc.capture(String(name || '').trim());
      return sendJson(res, 200, { ok: true, account: info });
    }

    if (p === '/api/accounts/switch' && m === 'POST') {
      const { name } = await readBody(req);
      const info = await acc.switchTo(String(name || '').trim());
      return sendJson(res, 200, { ok: true, identity: info });
    }

    if (p === '/api/accounts/delete' && m === 'POST') {
      const { name } = await readBody(req);
      await acc.deleteSnapshot(String(name || '').trim());
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/app/quit' && m === 'POST') {
      const ok = await acc.quitApp();
      return sendJson(res, 200, { ok, running: !(await acc.isRunning()) });
    }

    if (p === '/api/app/launch' && m === 'POST') {
      const body = await readBody(req);
      const pid = await acc.launchApp({ debugPort: body.debugPort ? Number(body.debugPort) : undefined });
      return sendJson(res, 200, { ok: true, pid });
    }

    if (p === '/api/checkin/all' && m === 'POST') {
      const body = await readBody(req);
      const job = await checkin.startAll({ includeBackup: !!body.includeBackup });
      return sendJson(res, 200, { ok: true, job });
    }

    if (p === '/api/checkin/one' && m === 'POST') {
      const body = await readBody(req);
      const job = await checkin.startOne(String(body.name || '').trim());
      return sendJson(res, 200, { ok: true, job });
    }

    if (p === '/api/job' && m === 'GET') {
      return sendJson(res, 200, checkin.getJob());
    }

    if (p === '/api/history' && m === 'GET') {
      return sendJson(res, 200, {
        today: checkin.todayKey(),
        records: checkin.todayRecords(),
        history: checkin.getHistory(),
        labels: checkin.LABELS,
      });
    }

    if (p === '/api/logs' && m === 'GET') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 2000);
      return sendJson(res, 200, { lines: await todayLogTail(limit) });
    }

    if (p === '/api/settings' && m === 'GET') {
      return sendJson(res, 200, {
        version: VERSION,
        node: process.version,
        nodeExe: process.execPath,
        appDir: ROOT,
        platform: process.platform,
        exe: EXE,
        exeExists: fs.existsSync(EXE),
        dataDir: CONFIG.workbuddy.dataDir,
        vaultDir: CONFIG.workbuddy.vaultDir,
        host: HOST,
        port: PORT,
        checkin: CONFIG.checkin,
      });
    }

    /* ---------- 静态资源 ---------- */
    if (m === 'GET' || m === 'HEAD') {
      return await serveStatic(req, res, p);
    }

    return fail(res, 404, 'not found');
  } catch (e) {
    return fail(res, 500, e.message || String(e));
  }
});

function openBrowser(url) {
  if (process.env.WBAC_NO_OPEN === '1') return;
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    /* ignore */
  }
}

let retries = 0;
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  if (retries < 8) {
    retries++;
    console.log(`[server] 端口 ${PORT} 暂不可用，重试 ${retries}/8 …`);
    setTimeout(() => server.listen(PORT, HOST), 1000);
    return;
  }
  console.error(`[server] 端口 ${PORT} 已被其他程序占用`);
  process.exit(1);
});

ensureDataDirs();
await checkin.loadState();

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log('');
  console.log('  WorkBuddy Account Center');
  console.log(`  ${url}`);
  console.log(`  账号目录: ${CONFIG.workbuddy.vaultDir}`);
  console.log('');
  openBrowser(url);
});
