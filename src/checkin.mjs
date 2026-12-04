/**
 * 多账号每日签到的编排器
 *
 * 单账号签到需要：客户端以 --remote-debugging-port 启动 → CDP 点「立即领取」。
 * 因此多账号只能串行：退出 → 切号 → 带端口启动 → 签到 → 下一个。
 *
 * 备份账号（名字以 _ 开头，如 _prev）默认跳过。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { ROOT, LOG_DIR, STATE_FILE, CONFIG, WB_DIR } from './paths.mjs';
import * as acc from './accounts.mjs';
import { captureFromCdp } from './credits.mjs';

const SIGNIN = path.join(ROOT, 'scripts', 'signin.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const LABELS = {
  queued: '排队中',
  running: '进行中',
  success: '已签到',
  already: '今日已领',
  unconfirmed: '待确认',
  failed: '失败',
  skipped: '已跳过',
};

let stateCache = null;

export function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export async function loadState() {
  if (stateCache) return stateCache;
  try {
    stateCache = JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
  } catch {
    stateCache = { days: {} };
  }
  if (!stateCache.days || typeof stateCache.days !== 'object') stateCache.days = {};
  return stateCache;
}

async function saveState() {
  await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const keys = Object.keys(stateCache.days).sort();
  while (keys.length > 60) delete stateCache.days[keys.shift()];
  await fsp.writeFile(STATE_FILE, JSON.stringify(stateCache, null, 2), 'utf8');
}

export function todayRecords() {
  return stateCache?.days?.[todayKey()] || {};
}

export function getHistory() {
  const days = stateCache?.days || {};
  return Object.keys(days)
    .sort()
    .reverse()
    .map((date) => ({ date, accounts: days[date] }));
}

async function record(name, status, error) {
  const st = await loadState();
  const day = todayKey();
  st.days[day] = st.days[day] || {};
  st.days[day][name] = {
    status,
    at: new Date().toISOString(),
    ...(error ? { error } : {}),
  };
  await saveState();
}

/* ---------------- 任务状态 ---------------- */

let job = {
  id: null,
  running: false,
  mode: null,
  startedAt: null,
  finishedAt: null,
  total: 0,
  index: 0,
  current: null,
  results: {},
  logs: [],
};

export function getJob() {
  return job;
}

function pushJobLog(line) {
  if (!job) return;
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  for (const l of String(line).split('\n')) {
    if (!l.trim()) continue;
    job.logs.push(`[${stamp}] ${l}`);
  }
  if (job.logs.length > 800) job.logs.splice(0, job.logs.length - 800);
}

function newJob(mode, names) {
  job = {
    id: `${Date.now()}`,
    running: true,
    mode,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    total: names.length,
    index: 0,
    current: null,
    results: Object.fromEntries(names.map((n) => [n, 'queued'])),
    logs: [],
  };
  return job;
}

/* ---------------- 调试端口 / 签到子进程 ---------------- */

/** 端口能不能应答（DevTools HTTP 服务活着） */
export async function portAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/**
 * 端口上有没有「真正可签到的页面」。
 *
 * 只看 /json/version 是不够的：Electron 的 DevTools HTTP 服务比窗口早启动，
 * 客户端如果在开窗前就退出（典型：本地已有下好的自动更新，启动瞬间就
 * "quitting to install"），端口照样能应答，但 /json/list 里一个页面都没有，
 * 甚至连接被接受后永远不回话。只看端口就会掉进「端口已就绪 → 签到却连不上」。
 */
export async function pageTargets(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const list = await r.json();
    if (!Array.isArray(list)) return null;
    return list.filter(
      (t) =>
        t.type === 'page' &&
        t.webSocketDebuggerUrl &&
        !/devtools|chrome-extension/i.test(t.url || '')
    );
  } catch {
    return null;
  }
}

function tryBind(port) {
  return new Promise((resolve) => {
    let srv;
    try {
      srv = net.createServer();
    } catch {
      return resolve(null);
    }
    srv.once('error', () => resolve(null));
    srv.once('listening', () => {
      const p = srv.address()?.port || 0;
      srv.close(() => resolve(p));
    });
    try {
      srv.listen(port, '127.0.0.1');
    } catch {
      resolve(null);
    }
  });
}

/**
 * 挑一个空闲的本地端口。
 * 固定复用 9222 会撞上「上一个实例刚被结束、套接字还没被系统回收」的窗口期，
 * 表现为新实例抢不到监听、等待超时——每次换一个端口就把这类失败整类消掉。
 */
export async function pickFreePort(fallback) {
  for (let i = 0; i < 8; i++) {
    const guess = 9400 + Math.floor(Math.random() * 500);
    const p = await tryBind(guess);
    if (p) return p;
  }
  const ephemeral = await tryBind(0);
  return ephemeral || fallback;
}

function transientError(message) {
  const e = new Error(message);
  e.transient = true;
  return e;
}

function runSignin(port, logFn) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SIGNIN, '--port', String(port)], {
      cwd: path.dirname(SIGNIN),
      env: { ...process.env, WBAC_LOG_DIR: LOG_DIR },
      windowsHide: true,
    });
    const onData = (d) => logFn(String(d));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      logFn('签到脚本超时，已终止');
    }, 180000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      logFn(`签到脚本启动失败：${e.message}`);
      resolve(1);
    });
  });
}

/* ---------------- 单账号 ---------------- */

async function checkInAccount(name, opts, logFn) {
  const { debugPort, renderWaitMs, portWaitMs, dynamicPort } = opts;
  logFn(`—— 账号「${name}」——`);

  logFn('检查并退出 WorkBuddy…');
  if (!(await acc.quitApp({ onLog: logFn }))) {
    const e = new Error('无法完全退出 WorkBuddy，请从托盘手动退出后重试');
    e.permanent = true; // 环境问题，重试也没用
    throw e;
  }

  logFn('切换账号登录态…');
  const ident = await acc.switchTo(name);
  if (ident.authSwapped === false) {
    logFn('⚠ 该快照没有配套 .auth 登录态文件，daemon 会用旧令牌把账号弹回去——请删除后用「捕获」重新保存');
  }
  logFn(`已切换：${ident.nickname || name}${ident.uid ? `（${ident.uid.slice(0, 8)}…）` : ''}`);

  // 每轮都换端口：上一轮实例刚结束时 9222 可能还被残留套接字占着
  const port = dynamicPort === false ? debugPort : await pickFreePort(debugPort);

  await acc.launchApp({ debugPort: port, onLog: logFn });

  logFn('等待调试端口就绪…');
  const deadline = Date.now() + portWaitMs;
  let info = null;
  let pages = [];
  let lastAliveCheck = Date.now();
  while (Date.now() < deadline) {
    info = await portAlive(port);
    if (info) {
      pages = (await pageTargets(port)) || [];
      if (pages.length) break;
    }
    // 端口开着但进程已经自己退了（最常见：有下好的更新，在开窗前就退出安装）
    if (Date.now() - lastAliveCheck > 6000) {
      lastAliveCheck = Date.now();
      // 连查两次再下结论，powershell 偶尔抽风会误报「没在运行」
      if (!(await acc.isRunning()) && !(await acc.isRunning())) {
        throw transientError('客户端启动后自行退出，页面没能起来（多半是有已下载好的自动更新，在开窗前就退出安装）');
      }
    }
    await sleep(1200);
  }
  if (!info) {
    throw transientError(`等待 ${Math.round(portWaitMs / 1000)} 秒后调试端口 ${port} 仍未就绪`);
  }
  if (!pages.length) {
    throw transientError(`调试端口 ${port} 已就绪，但始终没有可签到的页面（客户端可能停在更新/引导界面）`);
  }
  logFn(`调试端口已就绪：${info.Browser || 'Electron'}（页面 ${pages.length} 个）`);

  logFn('等待页面渲染…');
  await sleep(renderWaitMs);

  const code = await runSignin(port, logFn);

  // 额度/到期时间：借用同一个调试端口和该账号的实时登录态旁路抓一次，
  // 失败不影响签到结果（快照里的旧 cookie 会 401，不能拿来当数据源）
  if (code === 0 || code === 4) {
    try {
      await captureFromCdp(port, name, logFn);
    } catch (e) {
      logFn(`  ⚠ 额度抓取失败：${e.message}`);
    }
  }

  const map = { 0: 'success', 4: 'already', 1: 'unconfirmed', 2: 'failed', 3: 'failed' };
  return map[code] || 'failed';
}

/* ---------------- 串行执行 ---------------- */

async function runSequence(names, opts, logFn, setResult) {
  const cfg = CONFIG.checkin;
  const debugPort = opts.debugPort ?? cfg.debugPort;
  const dynamicPort = opts.dynamicPort ?? cfg.dynamicPort;
  const renderWaitMs = opts.renderWaitMs ?? cfg.renderWaitMs;
  const portWaitMs = opts.portWaitMs ?? cfg.portWaitMs;
  const attempts = Math.max(1, Number(opts.attempts ?? cfg.attempts ?? 2));
  const restore = opts.restore ?? cfg.restoreAfterRun;

  const current = await acc.identityOf(WB_DIR);
  const snaps = await acc.listSnapshots();
  const original = snaps.find((s) => s.uid && s.uid === current.uid && !s.isBackup);

  logFn(`开始签到 ${names.length} 个账号${original ? `，结束后恢复到「${original.name}」` : ''}`);

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (job) job.index = i;

    let status = null;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      status = null;
      try {
        status = await checkInAccount(
          name,
          { debugPort, dynamicPort, renderWaitMs, portWaitMs },
          logFn
        );
        // 明确失败/待确认算「可重试」，成功和已领过不再折腾
        if ((status === 'failed' || status === 'unconfirmed') && attempt < attempts) {
          logFn(`↻ 第 ${attempt} 次未成功（${LABELS[status] || status}），重试…`);
          await sleep(1500);
          continue;
        }
        break;
      } catch (e) {
        lastError = e;
        if (e.permanent || attempt >= attempts) break;
        logFn(`↻ ${e.message}；重试…`);
        await sleep(1500);
      }
    }

    if (status) {
      setResult(name, status);
      await record(name, status);
      logFn(`✓「${name}」结果：${LABELS[status] || status}`);
    } else {
      const msg = lastError?.message || '签到未成功（页面未确认）';
      setResult(name, 'failed');
      await record(name, 'failed', msg);
      logFn(`✗「${name}」失败：${msg}`);
    }
  }

  if (restore && original) {
    logFn(`正在恢复到原账号「${original.name}」…`);
    try {
      await acc.quitApp({ onLog: logFn });
      await acc.switchTo(original.name);
      await acc.launchApp({ onLog: logFn });
      logFn(`已恢复到「${original.name}」`);
    } catch (e) {
      logFn(`⚠ 恢复原账号失败：${e.message}`);
    }
  }

  logFn('全部完成');
}

/** 一键签到全部（后台任务，返回当前 job 快照） */
export async function startAll(opts = {}) {
  if (job.running) throw new Error('已有任务在运行，请等待完成');
  const snaps = await acc.listSnapshots();
  const names = snaps.filter((s) => opts.includeBackup || !s.isBackup).map((s) => s.name);
  if (!names.length) throw new Error('没有可签到的账号（备份账号默认跳过）');

  newJob('all', names);
  const logFn = (l) => pushJobLog(l);
  const setResult = (n, s) => {
    job.results[n] = s;
  };

  runSequence(names, opts, logFn, setResult)
    .catch((e) => {
      pushJobLog(`✗ 任务异常：${e.message}`);
    })
    .finally(() => {
      job.running = false;
      job.finishedAt = new Date().toISOString();
      job.current = null;
    });

  return job;
}

/** 单独签到某个账号 */
export async function startOne(name, opts = {}) {
  if (job.running) throw new Error('已有任务在运行，请等待完成');
  acc.validateName(name);

  newJob('one', [name]);
  const logFn = (l) => pushJobLog(l);
  const setResult = (n, s) => {
    job.results[n] = s;
  };

  runSequence([name], { ...opts, restore: false }, logFn, setResult)
    .catch((e) => {
      pushJobLog(`✗ 任务异常：${e.message}`);
    })
    .finally(() => {
      job.running = false;
      job.finishedAt = new Date().toISOString();
      job.current = null;
    });

  return job;
}

/** 命令行一次性执行（适合计划任务），完成后返回各账号结果 */
export async function runAllNow({ includeBackup = false, restore, names: only, onLog = console.log } = {}) {
  await loadState();
  const snaps = await acc.listSnapshots();
  let names = snaps.filter((s) => includeBackup || !s.isBackup).map((s) => s.name);
  if (Array.isArray(only) && only.length) names = names.filter((n) => only.includes(n));
  if (!names.length) throw new Error('没有可签到的账号');

  const results = {};
  await runSequence(names, { restore }, onLog, (n, s) => {
    results[n] = s;
  });
  return results;
}
