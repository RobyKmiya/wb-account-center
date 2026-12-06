/**
 * WAC · 从快照里认身份
 *
 * 老快照（v1 时代）没有 meta.json，面板上就看不出「到底是哪个号」。
 * 这里从 tgz 里只解出身份那一个文件，读出 uid/昵称或算一个指纹，
 * 然后把结果写回 meta.json，下次就不用再解包。
 *
 * 只解身份文件，不碰凭据；指纹是 sha256 前 12 位，不可逆。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TAR =
  process.platform === 'win32' && fs.existsSync('C:\\Windows\\System32\\tar.exe')
    ? 'C:\\Windows\\System32\\tar.exe'
    : 'tar';

const cache = new Map();

function sha12(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

async function readFromSnapshot(app, tgz, relFiles) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wac-id-'));
  try {
    await run(TAR, ['-xzf', tgz, '-C', tmp, ...relFiles], {
      windowsHide: true,
      timeout: 25000,
    }).catch(() => {});
    const out = { uid: '', nickname: '', fingerprint: '' };

    if (app.identity?.kind === 'fingerprint') {
      try {
        const buf = await fsp.readFile(path.join(tmp, app.identity.file));
        out.fingerprint = sha12(buf);
      } catch { /* 没这个文件 */ }
      return out;
    }

    try {
      const j = JSON.parse(
        await fsp.readFile(path.join(tmp, 'storage', 'skeleton', 'account-snapshot.json'), 'utf8'),
      );
      out.uid = j?.primary?.uid || '';
      out.nickname = j?.primary?.nickname || '';
    } catch { /* 旧快照没这个文件 */ }
    return out;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** 给账号列表补上 uid / 昵称 / 指纹，顺便写回 meta.json */
export async function enrichAccounts(app, accounts) {
  for (const acc of accounts) {
    if (acc.uid || acc.fingerprint) continue;
    const tgz = path.join(app.vaultDir, `${acc.name}.tgz`);
    if (!fs.existsSync(tgz)) continue;

    let stamp = 0;
    try {
      stamp = (await fsp.stat(tgz)).mtimeMs;
    } catch { /* ignore */ }
    const key = `${app.id}:${acc.name}:${stamp}`;

    let info = cache.get(key);
    if (!info) {
      const rel =
        app.identity?.kind === 'fingerprint'
          ? [app.identity.file]
          : ['storage/skeleton/account-snapshot.json'];
      info = await readFromSnapshot(app, tgz, rel).catch(() => null);
      if (!info) continue;
      cache.set(key, info);
    }

    acc.uid = info.uid || '';
    acc.nickname = info.nickname || '';
    acc.fingerprint = info.fingerprint || '';

    // 写回 meta，下次直接读，不再解包
    try {
      const metaFile = path.join(app.vaultDir, `${acc.name}.meta.json`);
      const old = fs.existsSync(metaFile)
        ? JSON.parse(await fsp.readFile(metaFile, 'utf8'))
        : {};
      const next = {
        ...old,
        name: acc.name,
        app: app.id,
        capturedAt: old.capturedAt || acc.capturedAt || '',
        uid: acc.uid,
        nickname: acc.nickname,
        fingerprint: acc.fingerprint,
      };
      await fsp.writeFile(metaFile, JSON.stringify(next, null, 2), 'utf8');
    } catch { /* 写不进去不影响显示 */ }
  }
  return accounts;
}
