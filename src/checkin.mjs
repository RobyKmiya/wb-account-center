/**
 * 多账号每日签到的编排器
 *
 * 单账号签到需要：客户端以 --remote-debugging-port 启动 → CDP 点「立即领取」。
 * 因此多账号只能串行：退出 → 切号 → 带端口启动 → 签到 → 下一个。
 *
 * 备份账号（名字以 _ 开头，如 _prev）默认跳过。
 */
import net from 'node:net';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { LOG_DIR, STATE_FILE, CONFIG, WB_DIR, DATA_DIR } from './paths.mjs';
import * as acc from './accounts.mjs';
import { captureFromCdp, readCredits } from './credits.mjs';
// 签到逻辑改成同进程模块调用：单文件 exe 里没有 scripts/signin.mjs 这个文件，
// 以前 spawn(execPath, [signin.mjs]) 会直接 ENOENT（会被误当成「签到失败」）。
import { signIn, canceledError } from '../scripts/signin.mjs';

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

/**
 * 任务状态机：
 *   running  → 正常串行签到
 *   canceling→ 已收到「停止」，正在中断当前账号（再按一次会跳过恢复原账号）
 *   canceled → 已中止
 *   done     → 全部跑完
 */
let job = {
  id: null,
  running: false,
  status: 'idle',
  mode: null,
  startedAt: null,
  finishedAt: null,
  total: 0,
  index: 0,
  current: null,
  cancelRequested: false,
  skipRestore: false,
  canceledAt: null,
  results: {},
  logs: [],
};

/** 当前任务的中止控制器：面板点「停止」时 abort 它，所有等待立刻中断 */
let jobAbort = null;

export function getJob() {
  return job;
}

export function isJobRunning() {
  return !!job?.running;
}

/** 可被「停止」打断的等待 */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(canceledError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(canceledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function ensureLive(signal) {
  if (signal?.aborted) throw canceledError();
}

/**
 * 中止当前签到任务（面板上的「停止」）。
 * 第一次：立即中断正在进行的账号；
 * 第二次：连「恢复原账号」也跳过，彻底停手。
 */
export function cancelJob() {
  if (!job?.running) {
    return { ok: false, error: '当前没有正在运行的签到任务' };
  }
  if (job.status === 'canceling') {
    job.skipRestore = true;
    pushJobLog('再按一次「停止」：恢复原账号也跳过');
    return { ok: true, second: true };
  }
  job.status = 'canceling';
  job.cancelRequested = true;
  job.canceledAt = new Date().toISOString();
  pushJobLog('⏹ 已收到停止指令，正在立即中断…');
  try {
    jobAbort?.abort();
  } catch {
    /* ignore */
  }
  return { ok: true };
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
    status: 'running',
    mode,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    total: names.length,
    index: 0,
    current: null,
    cancelRequested: false,
    skipRestore: false,
    canceledAt: null,
    results: Object.fromEntries(names.map((n) => [n, 'queued'])),
    logs: [],
  };
  jobAbort = new AbortController();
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

/**
 * 跑一次签到。
 *
 * 以前是 spawn(process.execPath, [scripts/signin.mjs])：打包成单文件 exe 后
 * 磁盘上根本没有那个 .mjs，cwd 也不存在，于是必然 `spawn ... ENOENT`，
 * 4 个账号全被判「待确认」。现在直接同进程调用 signIn()，顺便让「停止」
 * 能真正打断它（子进程那种只能 kill，收不到清理机会）。
 */
async function runSignin(port, logFn, signal) {
  const r = await signIn({ port, onLog: logFn, signal, timeoutMs: 180000, logDir: LOG_DIR });
  return r.code;
}

/* ---------------- 单账号 ---------------- */

async function checkInAccount(name, opts, logFn) {
  const { debugPort, renderWaitMs, portWaitMs, dynamicPort, signal, skipSignin } = opts;
  logFn(`—— 账号「${name}」——`);
  ensureLive(signal);

  logFn('检查并退出 WorkBuddy…');
  if (!(await acc.quitApp({ onLog: logFn }))) {
    const e = new Error('无法完全退出 WorkBuddy，请从托盘手动退出后重试');
    e.permanent = true; // 环境问题，重试也没用
    throw e;
  }
  ensureLive(signal);

  logFn('切换账号登录态…');
  const ident = await acc.switchTo(name);
  if (ident.authSwapped === false) {
    logFn('⚠ 该快照没有配套 .auth 登录态文件，daemon 会用旧令牌把账号弹回去——请删除后用「捕获」重新保存');
  }
  logFn(`已切换：${ident.nickname || name}${ident.uid ? `（${ident.uid.slice(0, 8)}…）` : ''}`);
  ensureLive(signal);

  // 每轮都换端口：上一轮实例刚结束时 9222 可能还被残留套接字占着
  const port = dynamicPort === false ? debugPort : await pickFreePort(debugPort);

  await acc.launchApp({ debugPort: port, onLog: logFn });

  logFn('等待调试端口就绪…');
  const deadline = Date.now() + portWaitMs;
  let info = null;
  let pages = [];
  let lastAliveCheck = Date.now();
  while (Date.now() < deadline) {
    ensureLive(signal);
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
    await sleepAbortable(1200, signal);
  }
  if (!info) {
    throw transientError(`等待 ${Math.round(portWaitMs / 1000)} 秒后调试端口 ${port} 仍未就绪`);
  }
  if (!pages.length) {
    throw transientError(`调试端口 ${port} 已就绪，但始终没有可签到的页面（客户端可能停在更新/引导界面）`);
  }
  logFn(`调试端口已就绪：${info.Browser || 'Electron'}（页面 ${pages.length} 个）`);

  logFn('等待页面渲染…');
  await sleepAbortable(renderWaitMs, signal);

  // 只抓余额模式：不点「领取」，直接开门读面板
  let code;
  if (skipSignin) {
    logFn('本次只抓余额，跳过签到…');
    code = 4;
  } else {
    code = await runSignin(port, logFn, signal);
  }

  // 额度/到期时间：借用同一个调试端口和该账号的实时登录态旁路抓一次，
  // 失败不影响签到结果（快照里的旧 cookie 会 401，不能拿来当数据源）
  if (code === 0 || code === 4) {
    try {
      const info = await captureFromCdp(port, name, logFn, {
        // 只有当昵称长得跟面板一样（159****2566）时才核对，避免误判成「串号」
        expect: /^\d{3}\*{4}\d{4}$/.test(String(ident.nickname || '')) ? ident.nickname : '',
      });
      if (skipSignin) {
        return info && info.points !== null && info.points !== undefined ? 'success' : 'unconfirmed';
      }
    } catch (e) {
      logFn(`  ⚠ 额度抓取失败：${e.message}`);
      if (skipSignin) return 'failed';
    }
  }

  const map = { 0: 'success', 4: 'already', 1: 'unconfirmed', 2: 'failed', 3: 'failed' };
  return map[code] || 'failed';
}

/* ---------------- 串行执行 ---------------- */

async function runSequence(names, opts, logFn, setResult) {
  const cfg = CONFIG.checkin;
  const signal = jobAbort?.signal;
  const debugPort = opts.debugPort ?? cfg.debugPort;
  const dynamicPort = opts.dynamicPort ?? cfg.dynamicPort;
  const renderWaitMs = opts.renderWaitMs ?? cfg.renderWaitMs;
  const portWaitMs = opts.portWaitMs ?? cfg.portWaitMs;
  const attempts = Math.max(1, Number(opts.attempts ?? cfg.attempts ?? 2));
  const restore = opts.restore ?? cfg.restoreAfterRun;

  const current = await acc.identityOf(WB_DIR);
  const snaps = await acc.listSnapshots();
  const original = snaps.find((s) => s.uid && s.uid === current.uid && !s.isBackup);

  const skipSignin = !!opts.skipSignin;
  logFn(
    `${skipSignin ? '开始抓取' : '开始签到'} ${names.length} 个账号${
      original ? `，结束后恢复到「${original.name}」` : ''
    }`
  );

  let canceled = false;
  let lastTouched = null;

  try {
    for (let i = 0; i < names.length; i++) {
      ensureLive(signal);
      const name = names[i];
      if (job) {
        job.index = i;
        job.current = name;
      }
      lastTouched = name;

      let status = null;
      let lastError = null;

      for (let attempt = 1; attempt <= attempts; attempt++) {
        status = null;
        try {
          status = await checkInAccount(
            name,
            { debugPort, dynamicPort, renderWaitMs, portWaitMs, signal, skipSignin },
            logFn
          );
          // 明确失败/待确认算「可重试」，成功和已领过不再折腾
          if ((status === 'failed' || status === 'unconfirmed') && attempt < attempts) {
            logFn(`↻ 第 ${attempt} 次未成功（${LABELS[status] || status}），重试…`);
            await sleepAbortable(1500, signal);
            continue;
          }
          break;
        } catch (e) {
          if (e?.canceled) throw e; // 停止指令：直接跳出整轮，不再重试
          lastError = e;
          if (e.permanent || attempt >= attempts) break;
          logFn(`↻ ${e.message}；重试…`);
          await sleepAbortable(1500, signal);
        }
      }

      if (status) {
        setResult(name, status);
        if (!skipSignin) await record(name, status);
        logFn(`✓「${name}」结果：${LABELS[status] || status}`);
      } else {
        const msg = lastError?.message || '签到未成功（页面未确认）';
        setResult(name, 'failed');
        if (!skipSignin) await record(name, 'failed', msg);
        logFn(`✗「${name}」失败：${msg}`);
      }
    }
  } catch (e) {
    if (!e?.canceled) throw e;
    canceled = true;
    logFn('⏹ 已停止：后面的账号不再执行（未开始的记为「已跳过」）');
    for (const [n, s] of Object.entries(job?.results || {})) {
      if (s === 'queued') setResult(n, 'skipped');
    }
  } finally {
    if (job) job.current = null;
  }

  if (restore && original) {
    if (job?.skipRestore) {
      logFn(`已跳过恢复，客户端当前停留在「${lastTouched || original.name}」`);
    } else {
      logFn(`正在恢复到原账号「${original.name}」…`);
      try {
        // 每一步之间都看一眼「跳过恢复」：中止时连按两次停止就能立刻收手
        if (!job?.skipRestore) await acc.quitApp({ onLog: logFn });
        if (!job?.skipRestore) await acc.switchTo(original.name);
        if (!job?.skipRestore) await acc.launchApp({ onLog: logFn });
        if (job?.skipRestore) logFn(`已跳过恢复，客户端当前停留在「${lastTouched || original.name}」`);
        else logFn(`已恢复到「${original.name}」`);
      } catch (e) {
        logFn(`⚠ 恢复原账号失败：${e.message}`);
      }
    }
  }

  logFn(canceled ? '任务已中止' : '全部完成');
  await writeRunReport({ skipSignin, names, canceled });
}

/**
 * 把本轮结果和额度快照落到 data/reports/<天>.md。
 * 签到会重启客户端，面板之外没人看着的时候（自动化/Cron），
 * 这份报告是唯一的「跑完了吗、额度抓到了吗」证据。
 */
async function writeRunReport({ skipSignin, names, canceled }) {
  try {
    const dir = path.join(DATA_DIR, 'reports');
    await fsp.mkdir(dir, { recursive: true });
    const credits = await readCredits();
    const rows = names.map((n) => {
      const st = job?.results?.[n] || 'unknown';
      const c = credits[n] || {};
      const pts = c.points !== null && c.points !== undefined ? c.pointsRaw : '—';
      const quota = c.left !== null && c.left !== undefined ? `${c.left}${c.total ? ' / ' + c.total : ''}` : '—';
      const exp = c.expireAt ? String(c.expireAt).slice(0, 10) : '—';
      const at = c.updatedAt ? String(c.updatedAt).replace('T', ' ').slice(0, 19) : '—';
      return `| ${n} | ${LABELS[st] || st} | ${pts} | ${quota} | ${exp} | ${at} |`;
    });
    const body = [
      `# ${skipSignin ? '额度抓取' : '签到'}报告 · ${todayKey()} ${new Date().toTimeString().slice(0, 8)}`,
      '',
      canceled ? '> 本轮被中止（未跑完的账号记为已跳过）' : '',
      '| 账号 | 结果 | 积分余额 | 额度剩余 | 到期 | 额度更新时间 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows,
      '',
    ]
      .filter((l) => l !== '')
      .join('\n');
    await fsp.writeFile(path.join(dir, `${todayKey()}.md`), `${body}\n`, 'utf8');
  } catch (e) {
    console.warn(`[report] 报告写入失败：${e.message}`);
  }
}

/** 一键签到全部（后台任务，返回当前 job 快照） */
export async function startAll(opts = {}) {
  if (job.running) throw new Error('已有任务在运行，请先「停止」或等待完成');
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
      job.status = job.cancelRequested ? 'canceled' : 'done';
      job.finishedAt = new Date().toISOString();
      job.current = null;
      jobAbort = null;
    });

  return job;
}

/** 单独签到某个账号 */
export async function startOne(name, opts = {}) {
  if (job.running) throw new Error('已有任务在运行，请先「停止」或等待完成');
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
      job.status = job.cancelRequested ? 'canceled' : 'done';
      job.finishedAt = new Date().toISOString();
      job.current = null;
      jobAbort = null;
    });

  return job;
}

/** 只抓余额（不签到）：逐账号切号 → 带端口启动 → 读头像面板 → 恢复原账号 */
export async function startCreditsOnly(opts = {}) {
  if (job.running) throw new Error('已有任务在运行，请先「停止」或等待完成');
  const snaps = await acc.listSnapshots();
  const names = snaps.filter((s) => opts.includeBackup || !s.isBackup).map((s) => s.name);
  if (!names.length) throw new Error('没有可抓取余额的账号（备份账号默认跳过）');

  newJob('credits', names);
  const logFn = (l) => pushJobLog(l);
  const setResult = (n, s) => {
    job.results[n] = s;
  };

  runSequence(names, { ...opts, skipSignin: true }, logFn, setResult)
    .catch((e) => {
      pushJobLog(`✗ 任务异常：${e.message}`);
    })
    .finally(() => {
      job.running = false;
      job.status = job.cancelRequested ? 'canceled' : 'done';
      job.finishedAt = new Date().toISOString();
      job.current = null;
      jobAbort = null;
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
