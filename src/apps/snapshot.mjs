/**
 * WAC · 通用账号快照引擎
 *
 * 不认识的用户名密码，也不知道任何应用的登录协议；
 * 只把「身份相关的那几个路径」整体打包、整体恢复。
 * 所以同一套代码既能管 WorkBuddy，也能管 Today，以后加别的应用照旧。
 *
 * 重要：凭据文件只当二进制搬，不解析、不打印、不落进日志。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { listApps, getApp } from './registry.mjs';
import { enrichAccounts } from './identity-snap.mjs';

const run = promisify(execFile);

// Git Bash 的 GNU tar 会把 "C:" 当远程主机，必须优先用 Windows 自带的 bsdtar
const TAR =
  process.platform === 'win32' && fs.existsSync('C:\\Windows\\System32\\tar.exe')
    ? 'C:\\Windows\\System32\\tar.exe'
    : 'tar';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRASH_DIRNAME = '.wac-trash';
const MAX_TRASH = 3;

export function validateName(name) {
  if (!/^[\w\u4e00-\u9fa5-]{1,30}$/.test(String(name || ''))) {
    throw new Error('账号名只能包含中文、字母、数字、下划线和短横线（1-30 字）');
  }
  return name;
}

export function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${v} B`;
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/* ---------------- 进程 ---------------- */

function psName(name) {
  return path.basename(String(name)).replace(/\.exe$/i, '');
}

/**
 * 扫描某个应用的进程，把「还活着的」和「死透但没被系统回收的残留」分开。
 * taskkill /F 会留下没有 ExecutablePath 的进程壳，它们永远等不消失，
 * 不能当成「客户端还在运行」。
 */
async function scanProcesses(app) {
  const names = (app.processes || []).map(psName).filter(Boolean);
  if (!names.length) return { live: [], ghost: [] };
  const filter = names.map((n) => `Name = '${n}.exe'`).join(' OR ');
  const script = [
    `$all = @(Get-CimInstance Win32_Process -Filter "${filter}")`,
    `$live = @($all | Where-Object { $_.ExecutablePath })`,
    `$ghost = @($all | Where-Object { -not $_.ExecutablePath })`,
    `Write-Output ('LIVE=' + ($live.ProcessId -join ','))`,
    `Write-Output ('GHOST=' + ($ghost.ProcessId -join ','))`,
  ].join('; ');
  const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 10000,
  });
  const text = String(stdout || '');
  const pids = (key) =>
    (text.match(new RegExp(`${key}=([^\\r\\n]*)`))?.[1] || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  return { live: pids('LIVE'), ghost: pids('GHOST') };
}

export async function isRunning(app) {
  if (process.env.WAC_SKIP_RUNNING_CHECK === '1') return false;
  if (process.platform !== 'win32') return false;
  try {
    return (await scanProcesses(app)).live.length > 0;
  } catch {
    return false;
  }
}

async function waitDead(app, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await isRunning(app))) return true;
    await sleep(400);
  }
  return !(await isRunning(app));
}

async function taskkill(args) {
  try {
    await run('taskkill', args, { windowsHide: true, timeout: 10000 });
  } catch { /* 进程可能已退出 */ }
}

/** 退出某个应用；返回是否真的退干净了 */
export async function quitApp(app, { onLog } = {}) {
  let scan = { live: [], ghost: [] };
  try {
    scan = await scanProcesses(app);
  } catch { /* 扫描失败退回普通判断 */ }

  if (scan.ghost.length) {
    onLog?.(`忽略 ${scan.ghost.length} 个无法结束的残留进程（PID ${scan.ghost.slice(0, 3).join(', ')}${scan.ghost.length > 3 ? '…' : ''}）`);
  }
  if (!scan.live.length) {
    onLog?.(`${app.name} 本来就没在运行`);
    return true;
  }

  onLog?.(`正在退出 ${app.name}…`);
  for (const exe of app.processes) await taskkill(['/IM', exe]);
  if (await waitDead(app, 3000)) return true;

  onLog?.('温和退出未生效，强制结束进程树…');
  for (const exe of app.processes) await taskkill(['/T', '/F', '/IM', exe]);
  if (await waitDead(app, 3000)) return true;

  try {
    const names = app.processes.map(psName).join("','");
    await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        `Get-Process -Name '${names}' -ErrorAction SilentlyContinue | Stop-Process -Force`],
      { windowsHide: true, timeout: 10000 },
    );
  } catch { /* ignore */ }
  return waitDead(app, 3000);
}

/** 启动应用；debugPort 存在时带上远程调试端口 */
export async function launchApp(app, { debugPort, onLog } = {}) {
  if (!fs.existsSync(app.exe)) {
    throw new Error(`找不到 ${app.name} 可执行文件：${app.exe}`);
  }
  const args = debugPort ? [`--remote-debugging-port=${debugPort}`] : [];
  onLog?.(`启动 ${app.name}${debugPort ? `（调试端口 ${debugPort}）` : ''}…`);
  const child = spawn(app.exe, args, {
    cwd: path.dirname(app.exe),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return child.pid;
}

/* ---------------- 身份 ---------------- */

function sha12(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

/**
 * 读一个目录的账号身份。
 *  - workbuddy：uid / 昵称来自 account-snapshot.json（不碰凭据）
 *  - fingerprint：对凭据指针文件算一个 12 位指纹，仅用于区分不同账号，不解读内容
 */
export async function identityOfDir(app, dir) {
  const out = { uid: '', nickname: '', fingerprint: '', hasSession: false };

  if (app.identity?.kind === 'fingerprint') {
    const f = path.join(dir, app.identity.file);
    try {
      const buf = await fsp.readFile(f);
      out.fingerprint = sha12(buf);
      out.hasSession = buf.length > 0;
    } catch { /* 没登录过 */ }
    return out;
  }

  // workbuddy：先看 daemon 登录态里的 uid（它才是真正决定登录成谁的文件）
  for (const extra of app.extraFiles || []) {
    if (!fs.existsSync(extra)) continue;
    try {
      const text = await fsp.readFile(extra, 'utf8');
      const m = text.match(/"uid"\s*:\s*"([0-9a-f-]{36})"/);
      if (m) {
        out.uid = m[1];
        break;
      }
    } catch { /* 读不出就当没有 */ }
  }

  try {
    const j = JSON.parse(await fsp.readFile(path.join(dir, 'storage', 'skeleton', 'account-snapshot.json'), 'utf8'));
    if (!out.uid) out.uid = j?.primary?.uid || '';
    out.nickname = j?.primary?.nickname || '';
  } catch { /* 旧快照没有这个文件 */ }

  try {
    out.hasSession = (await fsp.stat(path.join(dir, 'app', 'session', 'Network', 'Cookies'))).size > 0;
  } catch { /* ignore */ }
  return out;
}

/** 当前真实登录身份 */
export function identityNow(app) {
  return identityOfDir(app, app.dataDir);
}

/* ---------------- 快照库 ---------------- */

function vaultOf(app) {
  ensureDir(app.vaultDir);
  return app.vaultDir;
}

function tgzOf(app, name) {
  return path.join(app.vaultDir, `${name}.tgz`);
}

function metaOf(app, name) {
  return path.join(app.vaultDir, `${name}.meta.json`);
}

/** 附加文件的旁挂路径：第 0 个沿用旧的 .auth 命名，保证老快照库兼容 */
function extraSidecarOf(app, name, i) {
  return path.join(app.vaultDir, i === 0 ? `${name}.auth` : `${name}.extra${i}`);
}

function readMetaSync(app, name) {
  try {
    return JSON.parse(fs.readFileSync(metaOf(app, name), 'utf8'));
  } catch {
    return null;
  }
}

/** 列出账号快照（默认不列 _prev 这类内部快照） */
export async function listAccounts(app, { includeHidden = false } = {}) {
  vaultOf(app);
  let files = [];
  try {
    files = await fsp.readdir(app.vaultDir);
  } catch {
    return [];
  }
  const names = files
    .filter((f) => f.toLowerCase().endsWith('.tgz'))
    .map((f) => f.slice(0, -4))
    .filter((n) => includeHidden || !n.startsWith('_'));

  const out = [];
  for (const name of names) {
    const tgz = tgzOf(app, name);
    let st = null;
    try {
      st = await fsp.stat(tgz);
    } catch { /* ignore */ }
    const meta = readMetaSync(app, name) || {};
    out.push({
      name,
      size: st?.size || 0,
      sizeText: fmtSize(st?.size || 0),
      capturedAt: meta.capturedAt || (st ? st.mtime.toISOString() : ''),
      uid: meta.uid || '',
      nickname: meta.nickname || '',
      fingerprint: meta.fingerprint || '',
      hasExtra: (app.extraFiles || []).length > 0,
    });
  }
  await enrichAccounts(app, out);
  out.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
  return out;
}

/* ---------------- 打包 / 恢复 ---------------- */

/** 把当前登录态打包到 dest（tgz 绝对路径） */
async function packCurrent(app, dest) {
  const paths = app.snapPaths.filter((p) => fs.existsSync(path.join(app.dataDir, p)));
  if (!paths.length) throw new Error(`在 ${app.dataDir} 下找不到可打包的账号文件`);

  const args = ['-czf', dest];
  for (const ex of app.excludes || []) args.push('--exclude', ex);
  args.push(...paths);

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await run(TAR, args, {
        cwd: app.dataDir,
        windowsHide: true,
        timeout: 180000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return;
    } catch (e) {
      lastError = e;
      // 刚退出客户端时文件句柄可能还没释放，等一下再试一次
      if (attempt === 1) await sleep(800);
    }
  }
  // 打包失败时 bsdtar 仍可能留下残缺的 tgz（比如 Cookies 被锁）。
  // 残缺快照比没有更坑：列表里看着正常，切过去才报错。直接删掉。
  await fsp.rm(dest, { force: true }).catch(() => {});
  const detail = String(lastError?.stderr || lastError?.message || '')
    .split('\n').filter(Boolean).slice(0, 4).join(' | ');
  throw new Error(`打包失败（请确认 ${app.name} 已完全退出）：${detail}`);
}

/** 把附加单文件（如 daemon 登录态）旁挂保存 */
async function saveExtras(app, name) {
  const files = app.extraFiles || [];
  for (let i = 0; i < files.length; i++) {
    const src = files[i];
    const dst = extraSidecarOf(app, name, i);
    try {
      if (fs.existsSync(src)) await fsp.copyFile(src, dst);
      else await fsp.rm(dst, { force: true });
    } catch (e) {
      throw new Error(`附加文件保存失败（${path.basename(src)}）：${e.message}`);
    }
  }
}

async function restoreExtras(app, name) {
  const files = app.extraFiles || [];
  for (let i = 0; i < files.length; i++) {
    const src = extraSidecarOf(app, name, i);
    if (!fs.existsSync(src)) continue;
    await fsp.mkdir(path.dirname(files[i]), { recursive: true });
    await fsp.copyFile(src, files[i]);
  }
}

function trashRoot(app) {
  return path.join(app.dataDir, TRASH_DIRNAME);
}

async function moveToTrash(app, trash) {
  for (const p of app.snapPaths) {
    const src = path.join(app.dataDir, p);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(trash, p);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    try {
      await fsp.rename(src, dst);
    } catch {
      // 极端情况下（跨卷 / 占用）退回复制
      await fsp.cp(src, dst, { recursive: true });
      await fsp.rm(src, { recursive: true, force: true });
    }
  }
}

async function restoreFromTrash(app, trash) {
  for (const p of app.snapPaths) {
    const src = path.join(trash, p);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(app.dataDir, p);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rm(dst, { recursive: true, force: true });
    try {
      await fsp.rename(src, dst);
    } catch {
      await fsp.cp(src, dst, { recursive: true });
    }
  }
}

async function pruneTrash(app) {
  const root = trashRoot(app);
  try {
    const dirs = (await fsp.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const old of dirs.slice(MAX_TRASH)) {
      await fsp.rm(path.join(root, old), { recursive: true, force: true }).catch(() => {});
    }
  } catch { /* 没有回收区 */ }
}

/* ---------------- 对外动作 ---------------- */

/** 捕获当前登录态 */
export async function capture(app, name, { onLog } = {}) {
  validateName(name);
  vaultOf(app);
  if (name.startsWith('_')) throw new Error('账号名不能以下划线开头（下划线保留给内部快照）');
  if (await isRunning(app)) throw new Error(`请先完全退出 ${app.name} 再捕获`);

  const out = tgzOf(app, name);
  if (fs.existsSync(out)) throw new Error(`快照「${name}」已存在，请先删除旧快照`);

  onLog?.(`正在打包 ${app.name} 当前登录态…`);
  await packCurrent(app, out);
  await saveExtras(app, name);

  const info = await identityOfDir(app, app.dataDir);
  const meta = {
    name,
    app: app.id,
    capturedAt: new Date().toISOString(),
    uid: info.uid,
    nickname: info.nickname,
    fingerprint: info.fingerprint,
    size: (await fsp.stat(out)).size,
  };
  await fsp.writeFile(metaOf(app, name), JSON.stringify(meta, null, 2), 'utf8');
  onLog?.(`已捕获「${name}」${info.nickname ? `（${info.nickname}）` : ''}`);
  return meta;
}

/**
 * 切换到某个快照。
 * 顺序：退出客户端 → 把当前状态移进回收区 → 解包目标快照 → 失败就整块回滚。
 * 全程动的是文件，不读、不写任何凭据内容。
 */
export async function switchTo(app, name, { onLog } = {}) {
  validateName(name);
  const tgz = tgzOf(app, name);
  if (!fs.existsSync(tgz)) throw new Error(`找不到快照「${name}」`);

  const wasRunning = await isRunning(app);
  if (wasRunning) {
    const ok = await quitApp(app, { onLog });
    if (!ok) throw new Error(`${app.name} 退出失败，已中止切换（未动任何文件）`);
  }

  // 切前把当前状态存成 _prev，误切可回
  try {
    const prev = tgzOf(app, '_prev');
    if (fs.existsSync(app.dataDir)) {
      await packCurrent(app, prev);
      await saveExtras(app, '_prev');
      onLog?.('已把当前登录态备份为 _prev');
    }
  } catch (e) {
    onLog?.(`⚠ _prev 备份未完成（不影响切换）：${e.message}`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const trash = path.join(trashRoot(app), `${name}-${stamp}`);
  ensureDir(trash);

  onLog?.(`正在恢复快照「${name}」…`);
  await moveToTrash(app, trash);

  try {
    await run(TAR, ['-xzf', tgz, '-C', app.dataDir], {
      windowsHide: true,
      timeout: 300000,
      maxBuffer: 16 * 1024 * 1024,
    });
    await restoreExtras(app, name);
  } catch (e) {
    onLog?.(`✖ 解包失败，正在回滚到切换前状态…`);
    await restoreFromTrash(app, trash).catch(() => {});
    throw new Error(`切换失败，已回滚：${e.message}`);
  }

  await pruneTrash(app);
  const info = await identityOfDir(app, app.dataDir);
  onLog?.(`已切换到「${name}」`);
  return {
    ok: true,
    wasRunning,
    identity: info,
    active: await isActive(app, name),
  };
}

/** 当前登录态是否就是这份快照 */
export async function isActive(app, name) {
  const meta = readMetaSync(app, name);
  if (!meta) return false;
  const now = await identityOfDir(app, app.dataDir);
  if (app.identity?.kind === 'fingerprint') {
    return !!now.fingerprint && now.fingerprint === meta.fingerprint;
  }
  return !!now.uid && now.uid === meta.uid;
}

/** 删除快照（移到回收区，不直接抹掉） */
export async function removeAccount(app, name, { onLog } = {}) {
  validateName(name);
  const tgz = tgzOf(app, name);
  if (!fs.existsSync(tgz)) throw new Error(`找不到快照「${name}」`);
  if (name === '_prev') throw new Error('_prev 是回滚用的内部快照，不能在这里删');
  const trash = path.join(trashRoot(app), `deleted-${name}-${Date.now()}`);
  ensureDir(trash);
  for (const f of [tgz, metaOf(app, name)]) {
    if (fs.existsSync(f)) await fsp.rename(f, path.join(trash, path.basename(f))).catch(() => {});
  }
  for (let i = 0; i < (app.extraFiles || []).length; i++) {
    const f = extraSidecarOf(app, name, i);
    if (fs.existsSync(f)) await fsp.rename(f, path.join(trash, path.basename(f))).catch(() => {});
  }
  onLog?.(`已删除快照「${name}」（可在 ${trash} 找回）`);
  return { ok: true, trash };
}

/** 单个应用的运行状态 */
export async function statusOf(app) {
  const running = await isRunning(app);
  const accounts = await listAccounts(app);
  const active = [];
  for (const a of accounts) if (await isActive(app, a.name)) active.push(a.name);
  return {
    id: app.id,
    name: app.name,
    vendor: app.vendor,
    color: app.color,
    exe: app.exe,
    exeExists: app.exeExists,
    dataDir: app.dataDir,
    dataDirExists: app.dataDirExists,
    vaultDir: app.vaultDir,
    running,
    accountCount: accounts.length,
    activeAccounts: active,
    capabilities: app.capabilities || {},
    note: app.note || '',
  };
}

/** 所有应用的总览（中心页用） */
export async function overview() {
  const apps = listApps().filter((a) => a.capabilities?.switch);
  const out = [];
  for (const app of apps) out.push(await detail(app));
  return { apps: out, updatedAt: new Date().toISOString() };
}

/** 一个应用的全量详情：状态 + 账号列表 */
export async function detail(app) {
  const status = await statusOf(app);
  const accounts = await listAccounts(app);
  for (const a of accounts) a.active = status.activeAccounts.includes(a.name);
  return { ...status, accounts };
}

export { getApp, listApps };
