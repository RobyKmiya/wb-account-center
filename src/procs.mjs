/**
 * 进程探测（Windows）。
 *
 * 为什么单独一个文件：
 *   1. powershell / taskkill 不能靠 PATH 找 —— 打包后的 Electron 主进程有时
 *      拿不到完整的系统 PATH，execFile('powershell') 直接 ENOENT，
 *      上层 catch 后当成「没在运行」，于是跳过退出、去打包还被锁着的档案。
 *   2. WMI（Get-CimInstance）在某些环境里会莫名其妙失败，所以备一条
 *      tasklist 通道；两条都挂了就报错，不再默默返回「没在运行」。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const run = promisify(execFile);

const SYS = process.env.SystemRoot || 'C:\\Windows';
export const PS_EXE = path.join(SYS, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const TASKLIST = path.join(SYS, 'System32', 'tasklist.exe');
export const TASKKILL = path.join(SYS, 'System32', 'taskkill.exe');

export function psName(name) {
  return path.basename(String(name)).replace(/\.exe$/i, '');
}

function short(e) {
  return String((e && (e.stderr || e.message)) || e).split(/\r?\n/)[0].slice(0, 160);
}

function pidList(text, key) {
  const m = new RegExp(`${key}=([^\\r\\n]*)`).exec(String(text || ''));
  return (m ? m[1] : '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

async function viaCim(names) {
  const filter = names.map((n) => `Name = '${n}'`).join(' or ');
  const script = [
    `$all = @(Get-CimInstance Win32_Process -Filter "${filter}")`,
    `$live = @($all | Where-Object { $_.ExecutablePath })`,
    `$ghost = @($all | Where-Object { -not $_.ExecutablePath })`,
    `Write-Output ('LIVE=' + ($live.ProcessId -join ','))`,
    `Write-Output ('GHOST=' + ($ghost.ProcessId -join ','))`,
  ].join('; ');
  const { stdout } = await run(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 15000,
  });
  return { live: pidList(stdout, 'LIVE'), ghost: pidList(stdout, 'GHOST') };
}

async function viaTasklist(names) {
  const { stdout } = await run(TASKLIST, ['/FO', 'CSV', '/NH'], {
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const want = new Set(names.map((n) => n.toLowerCase()));
  const live = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line);
    if (m && want.has(m[1].toLowerCase())) live.push(Number(m[2]));
  }
  return { live, ghost: [] };
}

/**
 * 扫一组进程名（带不带 .exe 都行）。
 * 返回 { live, ghost, via }；两条通道都失败时抛错，让调用方自己决定怎么办。
 */
export async function scan(names, { onWarn } = {}) {
  const list = (names || []).map((n) => `${psName(n)}.exe`).filter(Boolean);
  if (!list.length) return { live: [], ghost: [], via: 'none' };
  if (process.platform !== 'win32') return { live: [], ghost: [], via: 'none' };

  let firstErr = null;
  try {
    return { ...(await viaCim(list)), via: 'cim' };
  } catch (e) {
    firstErr = e;
    onWarn?.(`WMI 查进程失败（${short(e)}），换 tasklist 再试`);
  }
  try {
    return { ...(await viaTasklist(list)), via: 'tasklist' };
  } catch (e) {
    throw new Error(`无法检查进程：WMI ${short(firstErr)}；tasklist ${short(e)}`);
  }
}
