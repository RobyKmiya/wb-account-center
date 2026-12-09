/**
 * 打包一个目录（tgz），对「被别的进程占着」的文件容错。
 *
 * 背景：WorkBuddy 的 app/session 里有一堆 webview 子 session（Partitions/…），
 * 它们的 Cookies / leveldb 经常被别的进程独占。以前一个文件转不动，
 * 整个快照就废了，签到直接崩在半路。现在：
 *   - 纯缓存、子 session、SQLite 边车文件 → 跳过并在日志里写清楚
 *   - 身份文件（主 Cookies、leveldb、keyblob、settings.json 等）→ 依旧报错
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 可以安全跳过的路径 */
const SKIPPABLE =
  /(^|\/)Partitions\/|[\/\\](Cache|Code Cache|GPUCache|Dawn[A-Za-z]*Cache)([\/\\]|$)|-(wal|shm|journal)$|\.tmp$/i;

function lockedFrom(stderr) {
  const out = new Set();
  for (const line of String(stderr || '').split(/\r?\n/)) {
    const m =
      /Couldn't open (?:'([^']+)'|([^:]+)):/.exec(line) ||
      /Could not open (?:'([^']+)'|([^:]+)):/.exec(line) ||
      /cannot open (?:'([^']+)'|([^:]+)):/.exec(line);
    if (m) {
      const p = (m[1] || m[2] || '').trim().replace(/\\/g, '/');
      if (p) out.add(p);
    }
  }
  return [...out];
}

export async function packDir({ tar, cwd, dest, paths, excludes = [], timeout = 180000, onLog, tolerant = false }) {
  const skip = new Set();
  let lastError = null;

  for (let pass = 1; pass <= 8; pass++) {
    const args = ['-czf', dest];
    for (const ex of excludes) args.push('--exclude', ex);
    for (const s of skip) args.push('--exclude', s);
    args.push(...paths);

    try {
      await run(tar, args, { cwd, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 });
      if (skip.size) {
        const head = [...skip].slice(0, 3).join(', ');
        onLog?.(`已跳过 ${skip.size} 个被占用的缓存/会话文件（${head}${skip.size > 3 ? ' …' : ''}）`);
      }
      return { skipped: [...skip] };
    } catch (e) {
      lastError = e;
      const locked = lockedFrom(e.stderr || e.message);
      const fresh = locked.filter((p) => !skip.has(p));
      const fatal = fresh.filter((p) => !SKIPPABLE.test(p));

      if (fatal.length && !tolerant) {
        await fsp.rm(dest, { force: true }).catch(() => {});
        throw new Error(`打包失败：${fatal[0]} 被占用（应用退干净了吗？）`);
      }
      if (fatal.length && tolerant) {
        // 宽容模式：应用必须保持运行时用。锁着的身份文件跳过并记账，
        // 由调用方把 skipped 写进快照元数据 —— 不静默假装快照完整。
        for (const p of fatal) skip.add(p);
        onLog?.(`运行中捕获：${fatal.slice(0, 3).join(', ')}${fatal.length > 3 ? ' …' : ''} 被占用，已跳过`);
        continue;
      }
      if (!fresh.length) {
        if (!skip.size) {
          await sleep(900); // 句柄可能刚释放，再给一次机会
          continue;
        }
        break;
      }
      for (const p of fresh) skip.add(p);
      onLog?.(`跳过被占用的文件：${fresh.slice(0, 3).join(', ')}${fresh.length > 3 ? ' …' : ''}`);
    }
  }

  await fsp.rm(dest, { force: true }).catch(() => {});
  const detail = String(lastError?.stderr || lastError?.message || '')
    .split('\n')
    .filter(Boolean)
    .slice(0, 4)
    .join(' | ');
  throw new Error(`打包失败（请确认应用已完全退出）：${detail}`);
}
