/**
 * 账号快照 / 切换 / 捕获 / 删除
 *
 * 原理：
 *   WorkBuddy 的「当前登录是谁」不只存在于 session 目录，还分散在
 *   storage/skeleton/account-snapshot.json、plugin-account-state、keyblob 等文件里。
 *   只备份 app/session + local_storage 会导致切换后又被旧身份拉回去。
 *   所以这里把「身份相关」的 11 个路径整体打包 / 整体恢复。
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WB_DIR, VAULT, EXE } from './paths.mjs';

const run = promisify(execFile);

// Git Bash 的 GNU tar 会把 "C:" 当远程主机，必须优先用 Windows 自带的 bsdtar
const TAR =
  process.platform === 'win32' && fs.existsSync('C:\\Windows\\System32\\tar.exe')
    ? 'C:\\Windows\\System32\\tar.exe'
    : 'tar';

/** 需要随账号一起切换的路径（相对 WorkBuddy 数据目录） */
export const SNAP_PATHS = [
  'app/session',
  'local_storage',
  'storage/skeleton',
  'plugin-account-state',
  'settings.json',
  'keyblob',
  'login-device-nonce',
  'edge-sync-mapping-v4.db',
  'edge-sync-mapping-v4.db-shm',
  'edge-sync-mapping-v4.db-wal',
  'app/users',
];

/** 打包时排除的纯缓存目录 */
const EXCLUDES = [
  'app/session/Cache',
  'app/session/Code Cache',
  'app/session/GPUCache',
  'app/session/DawnGraphiteCache',
  'app/session/DawnWebGPUCache',
  'app/session/Service Worker/CacheStorage',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function validateName(name) {
  if (!/^[\w\u4e00-\u9fa5-]{1,30}$/.test(String(name || ''))) {
    throw new Error('账号名只能包含中文、字母、数字、下划线和短横线（1-30 字）');
  }
  return name;
}

export function ensureVault() {
  fs.mkdirSync(VAULT, { recursive: true });
}

/* ---------------- 进程 ---------------- */

export async function isRunning() {
  if (process.env.WBAC_SKIP_RUNNING_CHECK === '1') return false; // 仅用于自动化测试
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await run('tasklist', ['/FI', 'IMAGENAME eq WorkBuddy.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return /WorkBuddy\.exe/i.test(stdout);
  } catch {
    return false;
  }
}

async function waitDead(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await isRunning())) return true;
    await sleep(400);
  }
  return !(await isRunning());
}

async function taskkill(args) {
  try {
    await run('taskkill', args, { windowsHide: true, timeout: 10000 });
  } catch {
    /* 进程可能已退出 */
  }
}

/** 强制退出 WorkBuddy，返回是否已完全退出 */
export async function quitApp({ onLog } = {}) {
  if (!(await isRunning())) {
    onLog?.('WorkBuddy 本来就没在运行');
    return true;
  }
  onLog?.('正在退出 WorkBuddy…');
  await taskkill(['/IM', 'WorkBuddy.exe']);
  if (await waitDead(3000)) return true;

  onLog?.('温和退出未生效，强制结束进程树…');
  await taskkill(['/T', '/F', '/IM', 'WorkBuddy.exe']);
  if (await waitDead(3000)) return true;

  try {
    await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        "Get-Process WorkBuddy -ErrorAction SilentlyContinue | Stop-Process -Force"],
      { windowsHide: true, timeout: 10000 }
    );
  } catch {
    /* ignore */
  }
  return waitDead(3000);
}

/** 启动 WorkBuddy；debugPort 存在时带上远程调试端口（签到用） */
export async function launchApp({ debugPort, onLog } = {}) {
  if (!fs.existsSync(EXE)) {
    throw new Error(`找不到 WorkBuddy 可执行文件：${EXE}\n请修改 config.json 里的 workbuddy.exe`);
  }
  const args = debugPort ? [`--remote-debugging-port=${debugPort}`] : [];
  onLog?.(`启动 WorkBuddy${debugPort ? `（调试端口 ${debugPort}）` : ''}…`);
  const child = spawn(EXE, args, {
    cwd: path.dirname(EXE),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return child.pid;
}

/* ---------------- 身份读取 ---------------- */

/** 从某个数据目录读取账号身份（uid / 昵称 / 是否存在登录态） */
export async function identityOf(root) {
  let uid = '';
  let nickname = '';
  const acct = path.join(root, 'storage', 'skeleton', 'account-snapshot.json');
  try {
    const j = JSON.parse(await fsp.readFile(acct, 'utf8'));
    uid = j?.primary?.uid || '';
    nickname = j?.primary?.nickname || '';
  } catch {
    /* 旧快照没有这个文件 */
  }

  const cookies = path.join(root, 'app', 'session', 'Network', 'Cookies');
  let hasSession = false;
  try {
    hasSession = (await fsp.stat(cookies)).size > 0;
  } catch {
    /* ignore */
  }
  return { uid, nickname, hasSession };
}

const identCache = new Map();

/** 从 tgz 快照读取身份，按 name + mtime 缓存 */
export async function identityOfSnapshot(name, mtimeMs = 0) {
  const key = `${name}:${mtimeMs}`;
  if (identCache.has(key)) return identCache.get(key);

  const tgz = path.join(VAULT, `${name}.tgz`);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wbac-'));
  let info = { uid: '', nickname: '', hasSession: false };
  try {
    await run(
      TAR,
      ['-xzf', tgz, '-C', tmp, 'storage/skeleton/account-snapshot.json', 'app/session/Network/Cookies'],
      { windowsHide: true, timeout: 20000 }
    ).catch(() => {});
    info = await identityOf(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  identCache.set(key, info);
  return info;
}

/* ---------------- 快照操作 ---------------- */

/** 把当前登录态打包到 dest（tgz 绝对路径） */
export async function snapshotCurrent(dest) {
  const paths = SNAP_PATHS.filter((p) => fs.existsSync(path.join(WB_DIR, p)));
  if (!paths.length) throw new Error(`在 ${WB_DIR} 下找不到可打包的账号文件`);

  const args = ['-czf', dest];
  for (const ex of EXCLUDES) args.push('--exclude', ex);
  args.push(...paths);

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await run(TAR, args, {
        cwd: WB_DIR,
        windowsHide: true,
        timeout: 120000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return;
    } catch (e) {
      lastError = e;
      // 刚退出客户端时文件句柄可能还没释放，等一下再试一次
      if (attempt === 1) await sleep(800);
    }
  }

  const detail = String(lastError?.stderr || lastError?.message || '')
    .split('\n')
    .filter(Boolean)
    .slice(0, 4)
    .join(' | ');
  throw new Error(`打包失败（请确认 WorkBuddy 已完全退出）：${detail}`);
}

async function moveToTrash(trash) {
  for (const p of SNAP_PATHS) {
    const src = path.join(WB_DIR, p);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(trash, p);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rename(src, dst);
  }
}

async function restoreFromTrash(trash) {
  for (const p of SNAP_PATHS) {
    const src = path.join(trash, p);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(WB_DIR, p);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.rename(src, dst);
  }
}

/** 捕获当前账号 */
export async function capture(name) {
  validateName(name);
  ensureVault();
  if (await isRunning()) throw new Error('请先完全退出 WorkBuddy 再捕获（托盘也要退出）');

  const out = path.join(VAULT, `${name}.tgz`);
  if (fs.existsSync(out)) throw new Error(`快照「${name}」已存在，请先删除旧快照`);

  const tmp = `${out}.tmp-${process.pid}`;
  await snapshotCurrent(tmp);
  await fsp.rename(tmp, out);

  const st = await fsp.stat(out);
  const identity = await identityOf(WB_DIR);
  identCache.clear();
  return { name, size: st.size, mtime: st.mtime.toISOString(), ...identity };
}

/** 切换到指定账号（当前账号自动完整备份为 _prev.tgz） */
export async function switchTo(name) {
  validateName(name);
  ensureVault();
  if (await isRunning()) throw new Error('请先完全退出 WorkBuddy 再切换账号');

  const target = path.join(VAULT, `${name}.tgz`);
  if (!fs.existsSync(target)) throw new Error(`没有「${name}」的快照，请先捕获`);

  // 每次切换前无条件刷新 _prev
  const prevTmp = path.join(VAULT, `.prev.tmp-${process.pid}.tgz`);
  await snapshotCurrent(prevTmp);
  await fsp.rename(prevTmp, path.join(VAULT, '_prev.tgz'));

  const trash = path.join(VAULT, `.switch-trash-${Date.now()}`);
  await fsp.mkdir(trash, { recursive: true });
  await moveToTrash(trash);

  try {
    await run(TAR, ['-xzf', target, '-C', WB_DIR], { windowsHide: true, timeout: 120000 });
  } catch (e) {
    await restoreFromTrash(trash);
    throw new Error(`恢复快照失败，已回滚原登录态：${e.message}`);
  }
  await fsp.rm(trash, { recursive: true, force: true }).catch(() => {});
  return await identityOf(WB_DIR);
}

/** 删除快照 */
export async function deleteSnapshot(name) {
  validateName(name);
  const file = path.join(VAULT, `${name}.tgz`);
  if (!fs.existsSync(file)) throw new Error(`没有「${name}」的快照`);
  await fsp.unlink(file);
  identCache.clear();
  return true;
}

/** 列出所有快照（含身份信息） */
export async function listSnapshots() {
  ensureVault();
  const files = (await fsp.readdir(VAULT)).filter((f) => f.endsWith('.tgz') && !f.startsWith('.'));
  const out = [];
  for (const file of files) {
    const name = file.slice(0, -4);
    const full = path.join(VAULT, file);
    let st;
    try {
      st = await fsp.stat(full);
    } catch {
      continue;
    }
    const identity = await identityOfSnapshot(name, st.mtimeMs);
    out.push({
      name,
      size: st.size,
      mtime: st.mtime.toISOString(),
      isBackup: name.startsWith('_'),
      ...identity,
    });
  }
  out.sort((a, b) => {
    if (a.isBackup !== b.isBackup) return a.isBackup ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return out;
}

/** 当前客户端状态 */
export async function getStatus() {
  const running = await isRunning();
  return {
    running,
    exe: EXE,
    exeExists: fs.existsSync(EXE),
    dataDir: WB_DIR,
    vaultDir: VAULT,
  };
}
