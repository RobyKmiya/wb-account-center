/**
 * 本地 HTTP 服务：静态界面 + JSON API
 * 只监听 127.0.0.1，不对外网暴露。
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT,
  PUBLIC_DIR,
  DATA_DIR,
  LOG_DIR,
  CONFIG,
  EXE,
  PORT,
  HOST,
  VERSION,
  AUTH_FILE,
  WB_DIR,
  ensureDataDirs,
} from './paths.mjs';
import * as acc from './accounts.mjs';
import * as checkin from './checkin.mjs';
import * as credits from './credits.mjs';
import { handleApps } from './routes-apps.mjs';
import { signIn } from '../scripts/signin.mjs';

// 单文件 exe（Node SEA）把 public/ 内嵌进二进制；dev 模式下这里只是个空壳。
// 用 createRequire 同步加载，避免顶层 await —— 打包成 CJS 时顶层 await 不可用。
const require = createRequire(
  typeof __filename === 'string' ? __filename : path.join(process.cwd(), '__wbc__.cjs')
);
const sea = (() => {
  try {
    return require('node:sea');
  } catch {
    return null;
  }
})();
const assetOf = (key) => {
  if (!sea?.isSea?.() || !sea?.getAsset) return null;
  try {
    return sea.getAsset(key) || null;
  } catch {
    return null;
  }
};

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

/* ---------------- 账号操作任务 ---------------- */

const ACTION_SPEC = path.join(DATA_DIR, 'action-spec.json');
const ACTION_JOB = path.join(DATA_DIR, 'action-job.json');
const ACTION_WORKER = path.join(ROOT, 'scripts', 'action-worker.mjs');
const ACTION_RUNNER = path.join(DATA_DIR, 'run-action.vbs');

function readActionJob() {
  try {
    return JSON.parse(fs.readFileSync(ACTION_JOB, 'utf8'));
  } catch {
    return { status: 'idle' };
  }
}

function actionBusy() {
  const job = readActionJob();
  if (!job || !['queued', 'running'].includes(job.status)) return false;
  const started = Date.parse(job.startedAt || job.at || 0);
  return !Number.isFinite(started) || Date.now() - started < 10 * 60 * 1000;
}

function patchActionJob(patch) {
  let cur = {};
  try {
    cur = JSON.parse(fs.readFileSync(ACTION_JOB, 'utf8'));
  } catch {
    /* ignore */
  }
  const next = { ...cur, ...patch, at: new Date().toISOString() };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${ACTION_JOB}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, ACTION_JOB);
  } catch {
    /* ignore */
  }
  return next;
}

function actionLog(line) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(
      path.join(DATA_DIR, 'action.log'),
      `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${line}\n`,
      'utf8'
    );
  } catch {
    /* ignore */
  }
}

/**
 * 在本进程里执行账号操作（退出 / 捕获 / 切换）。
 *
 * 单文件 exe 里没有 scripts/action-worker.mjs 这个文件，spawn 会直接失败，
 * 严重时还会用一个参数把 exe 再拉起一遍（等于又开一个面板抢 5301）。
 * 面板 exe 本身就是独立进程、不依附 WorkBuddy 的进程树，所以直接在这里做同样安全。
 */
async function runActionInline(id, spec) {
  const { action, name = '', launch = false } = spec;
  const log = (l) => actionLog(l);
  patchActionJob({ id, action, name, status: 'running', step: 'quitting', error: '' });
  log(`开始操作(进程内): ${action} ${name}`);
  try {
    if (action === 'quit') {
      if (!(await acc.quitApp({ onLog: log }))) throw new Error('无法完全退出 WorkBuddy');
      patchActionJob({ status: 'done', step: 'done', finishedAt: new Date().toISOString() });
      return;
    }

    if (!(await acc.quitApp({ onLog: log }))) throw new Error('无法完全退出 WorkBuddy');

    if (action === 'capture') {
      patchActionJob({ step: 'capturing' });
      const info = await acc.capture(name);
      patchActionJob({
        status: 'done',
        step: 'done',
        identity: { uid: info.uid, nickname: info.nickname },
        finishedAt: new Date().toISOString(),
      });
      log(`捕获完成: ${name} ${info.uid}`);
      return;
    }

    if (action === 'switch') {
      patchActionJob({ step: 'switching' });
      const identity = await acc.switchTo(name);
      log(`切换完成: ${name} -> ${identity.nickname || identity.uid}`);
      if (launch) {
        patchActionJob({ step: 'launching', identity });
        await acc.launchApp({ onLog: log });
      }
      patchActionJob({ status: 'done', step: 'done', identity, finishedAt: new Date().toISOString() });
      return;
    }

    throw new Error(`未知操作: ${action}`);
  } catch (e) {
    log(`操作失败: ${e.message}`);
    patchActionJob({ status: 'failed', step: 'failed', error: e.message, finishedAt: new Date().toISOString() });
  }
}

/**
 * 拉起独立工作进程。
 * 关键：通过 explorer 启动 wscript，让工作进程落在 WorkBuddy 进程树之外，
 *       这样「退出 WorkBuddy」不会把它一起杀掉。
 */
function launchAction(action, payload = {}) {
  const id = `${Date.now()}`;
  const spec = { id, action, name: payload.name || '', launch: !!payload.launch };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ACTION_SPEC, JSON.stringify(spec, null, 2), 'utf8');
  fs.writeFileSync(
    ACTION_JOB,
    JSON.stringify(
      {
        id,
        action,
        name: spec.name,
        status: 'queued',
        step: 'queued',
        startedAt: new Date().toISOString(),
      },
      null,
      2
    ),
    'utf8'
  );

  // 单文件 exe 里 worker 脚本不存在：直接在本进程执行，别再 spawn 一个空任务
  if (!fs.existsSync(ACTION_WORKER)) {
    setTimeout(() => {
      runActionInline(id, spec).catch((e) => actionLog(`操作异常: ${e.message}`));
    }, 50);
    return id;
  }

  // 把面板当前的路径/端口覆盖项传给工作进程，避免它用默认值再起一个服务
  const envLines = ['WBAC_PORT', 'WBAC_DATA', 'WBAC_VAULT', 'WBAC_ACTION_DIR', 'WBAC_CONFIG', 'WB_EXE']
    .filter((k) => process.env[k])
    .map((k) => `env("${k}") = "${String(process.env[k]).replace(/"/g, '""')}"`);

  const vbs = [
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("Process")',
    ...envLines,
    `sh.CurrentDirectory = "${ROOT}"`,
    `sh.Run """${process.execPath}"" ""${ACTION_WORKER}""", 0, False`,
  ].join('\r\n');
  fs.writeFileSync(ACTION_RUNNER, vbs, 'utf8');

  let ok = false;
  try {
    const p = spawn('explorer.exe', [ACTION_RUNNER], { detached: true, stdio: 'ignore', windowsHide: true });
    p.unref();
    ok = true;
  } catch {
    /* fallback below */
  }

  const fallback = () => {
    const p = spawn(process.execPath, [ACTION_WORKER], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    p.unref();
  };
  if (!ok) fallback();
  // explorer 偶发不响应：3 秒后任务还没开始就直接兜底拉起
  setTimeout(() => {
    const job = readActionJob();
    if (job.id === id && job.status === 'queued') fallback();
  }, 3000).unref?.();

  return id;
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
  const [list, status, creditsState] = await Promise.all([
    acc.listSnapshots(),
    acc.getStatus(),
    credits.readCredits(),
  ]);
  const current = await acc.identityOf(status.dataDir, AUTH_FILE);
  const recs = checkin.todayRecords();
  return list.map((s) => ({
    ...s,
    sizeText: fmtSize(s.size),
    today: recs[s.name] || null,
    active: !!s.uid && s.uid === current.uid,
    credits: creditsState[s.name] || null,
  }));
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(path.resolve(PUBLIC_DIR))) {
    return fail(res, 403, 'forbidden');
  }

  // 打包成单文件 exe 后，页面文件在二进制里，不在磁盘上
  const embedded = assetOf(`public/${rel}`);
  if (embedded) {
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
    });
    res.end(Buffer.from(embedded));
    return;
  }

  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('not file');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 本地面板，永远不缓存，避免更新后浏览器还跑旧 JS
      'Cache-Control': 'no-cache, no-store, must-revalidate',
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
      const current = await acc.identityOf(status.dataDir, AUTH_FILE);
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
          dynamicPort: CONFIG.checkin.dynamicPort,
          restoreAfterRun: CONFIG.checkin.restoreAfterRun,
          serverPort: PORT,
        },
      });
    }

    if (p === '/api/accounts' && m === 'GET') {
      return sendJson(res, 200, await buildAccounts());
    }

    if (p === '/api/accounts/capture' && m === 'POST') {
      if (actionBusy()) return fail(res, 409, '已有账号操作在进行，请稍候');
      const { name } = await readBody(req);
      const clean = String(name || '').trim();
      try {
        acc.validateName(clean);
      } catch (e) {
        return fail(res, 400, e.message);
      }
      launchAction('capture', { name: clean });
      return sendJson(res, 200, { ok: true, async: true });
    }

    if (p === '/api/accounts/switch' && m === 'POST') {
      if (actionBusy()) return fail(res, 409, '已有账号操作在进行，请稍候');
      const body = await readBody(req);
      const clean = String(body.name || '').trim();
      try {
        acc.validateName(clean);
      } catch (e) {
        return fail(res, 400, e.message);
      }
      launchAction('switch', { name: clean, launch: !!body.launch });
      return sendJson(res, 200, { ok: true, async: true });
    }

    if (p === '/api/action/status' && m === 'GET') {
      return sendJson(res, 200, readActionJob());
    }

    if (p === '/api/accounts/delete' && m === 'POST') {
      const { name } = await readBody(req);
      await acc.deleteSnapshot(String(name || '').trim());
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/app/quit' && m === 'POST') {
      if (actionBusy()) return fail(res, 409, '已有账号操作在进行，请稍候');
      launchAction('quit');
      return sendJson(res, 200, { ok: true, async: true });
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

    // 停止/中止正在跑的签到（面板上的「停止」按钮）
    if (p === '/api/checkin/cancel' && m === 'POST') {
      const r = checkin.cancelJob();
      if (!r.ok) return fail(res, 409, r.error);
      return sendJson(res, 200, { ok: true, second: !!r.second, job: checkin.getJob() });
    }

    // 只探测不点击：客户端带调试端口启动时，可以先确认「这个页面到底能不能签到」
    if (p === '/api/checkin/probe' && m === 'POST') {
      const body = await readBody(req);
      const port = Number(body.port);
      if (!port) return fail(res, 400, '需要指定调试端口 port');
      const lines = [];
      const r = await signIn({
        port,
        probe: true,
        onLog: (l) => lines.push(l),
        timeoutMs: 45000,
        logDir: LOG_DIR,
      });
      return sendJson(res, 200, { ok: true, code: r.code, status: r.status, lines });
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

    if (p === '/api/credits' && m === 'GET') {
      return sendJson(res, 200, {
        state: await credits.readCredits(),
        file: credits.CREDITS_FILE,
      });
    }

    if (p === '/api/ledger' && m === 'GET') {
      const ledger = await credits.readLedger();
      return sendJson(res, 200, {
        today: checkin.todayKey(),
        days: ledger.days || {},
        file: credits.LEDGER_FILE,
      });
    }

    if (p === '/api/credits/refresh' && m === 'POST') {
      const body = await readBody(req);
      const all = await credits.readCredits();
      const latest = Object.values(all)
        .filter((x) => x && x.port && x.name)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
      // 端口会变（客户端每次重启都换一个）：先用存下的，探不通就从进程命令行里找活的
      let port = Number(body.port) || latest?.port;
      let alive = port ? await acc.isDebugPort(port) : null;
      if (!alive) {
        const ports = await acc.liveDebugPorts();
        if (ports.length) {
          port = ports[0];
          alive = await acc.isDebugPort(port);
        }
      }
      if (!port || !alive) {
        return fail(
          res,
          409,
          '客户端当前不是以调试模式运行的，读不到余额面板。点「抓取全部余额」会自动逐账号重启客户端抓取。'
        );
      }
      let name = String(body.name || latest?.name || '').trim();
      if (!name) {
        try {
          const id = await acc.identityOf(WB_DIR);
          const snaps = await acc.listSnapshots();
          name = snaps.find((s) => s.uid && s.uid === id.uid && !s.isBackup)?.name || '';
        } catch {
          /* 认不出来就算了 */
        }
      }
      if (!name) return fail(res, 409, '认不出当前登录的是哪个账号，先跑一次签到或「抓取全部余额」');
      try {
        const info = await credits.captureFromCdp(port, name);
        return sendJson(res, 200, { ok: true, info });
      } catch (e) {
        return fail(res, 409, `${e.message}（调试端口 ${port}）`);
      }
    }

    if (p === '/api/credits/capture' && m === 'POST') {
      const job = await checkin.startCreditsOnly({});
      return sendJson(res, 200, { ok: true, job });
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

    /* ---------- WAC 多应用中心（不改动上面的老接口） ---------- */
    if (await handleApps({ req, res, p, m, sendJson, fail, readBody })) return;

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
  // 上一个实例刚被杀时，端口常被 TIME_WAIT 占住几十秒（Windows 上直接 bind 会失败），
  // 所以这里要等得比 8 秒久一些，否则面板重启会「看起来起不来」。
  if (retries < 45) {
    retries++;
    console.log(`[server] 端口 ${PORT} 暂不可用，重试 ${retries}/45 …`);
    setTimeout(() => server.listen(PORT, HOST), 1000);
    return;
  }
  console.error(`[server] 端口 ${PORT} 已被其他程序占用`);
  process.exit(1);
});

ensureDataDirs();
checkin.loadState().finally(() => {
  server.listen(PORT, HOST, () => {
    const url = `http://localhost:${PORT}`;
    console.log('');
    console.log('  WorkBuddy Account Center');
    console.log(`  ${url}`);
    console.log(`  账号目录: ${CONFIG.workbuddy.vaultDir}`);
    console.log('');
    openBrowser(url);
  });
});
