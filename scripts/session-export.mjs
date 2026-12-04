#!/usr/bin/env node
/**
 * session-export.mjs — 从「账号快照」或「运行中的客户端(CDP)」导出可用的 WorkBuddy 会话，
 * 并顺手探一次额度，确认这口票是不是活的。
 *
 * 用法：
 *   node scripts/session-export.mjs --snapshot 2566
 *   node scripts/session-export.mjs --cdp 9222
 *   node scripts/session-export.mjs --cdp 9222 --write-gateway D:\wbgw\accounts.json
 *
 * 只打印结论与积分，绝不打印 cookie / token 值。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const execFileP = promisify(execFile);

const HOME = os.homedir();
const VAULT = path.join(HOME, '.workbuddy-accounts');
const ENDPOINT = 'https://www.workbuddy.cn/billing/meter/get-user-resource-summary';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--snapshot') out.snapshot = argv[++i];
    else if (a === '--cdp') out.cdp = Number(argv[++i]);
    else if (a === '--write-gateway') out.gateway = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function readCookiesFromDb(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("select host_key, name, value from cookies where host_key like '%workbuddy.cn'")
      .all();
    return rows.filter((r) => r.value);
  } finally {
    db.close();
  }
}

function toCookieHeader(rows) {
  const jar = new Map();
  for (const r of rows) jar.set(r.name, r.value);
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 把 billing 返回压成 {left,total,packages}；字段沿用客户端源码的 cycleRemain/cycleTotal */
function summarizeBilling(data) {
  const pkgs = Array.isArray(data?.packages) ? data.packages : [];
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
  let left = 0;
  let total = 0;
  const detail = [];
  for (const p of pkgs) {
    const l = num(p.cycleRemain ?? p.cycle_remain ?? p.remain);
    const t = num(p.cycleTotal ?? p.cycle_total ?? p.total);
    left += l;
    total += t;
    detail.push({ code: p.packageCode ?? p.commodityCode ?? '?', left: l, total: t });
  }
  return { left, total, packages: detail };
}

async function probe(cookieHeader, uid) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
      'X-User-Id': uid,
      'X-Domain': 'www.workbuddy.cn',
    },
    body: '{}',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 就留空 */
  }
  return { status: res.status, ok: res.ok && json?.code === 0, json };
}

async function fromSnapshot(name) {
  const tgz = path.join(VAULT, `${name}.tgz`);
  if (!fs.existsSync(tgz)) throw new Error(`找不到快照 ${tgz}`);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wb-snap-'));
  // Git Bash 的 tar 会把 "C:/..." 当成远程主机，所以 cwd 切到 vault、只用文件名
  await execFileP('tar', ['-xzf', `${name}.tgz`, '-C', tmp], { cwd: VAULT });

  const cookies = readCookiesFromDb(path.join(tmp, 'app', 'session', 'Network', 'Cookies'));
  const snap = JSON.parse(
    await fsp.readFile(path.join(tmp, 'storage', 'skeleton', 'account-snapshot.json'), 'utf8'),
  ).primary;
  await fsp.rm(tmp, { recursive: true, force: true });
  return { cookies, snap, source: `snapshot:${name}` };
}

async function cdpSend(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id !== id) return;
      ws.removeEventListener('message', onMsg);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function fromCdp(port) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await listRes.json();
  const page = targets.find((t) => t.type === 'page' && /workbuddy\.cn/.test(t.url)) || targets.find((t) => t.type === 'page');
  if (!page) throw new Error('CDP 里没找到页面 target');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });

  const { cookies } = await cdpSend(ws, 1, 'Network.getAllCookies');
  const uidRes = await cdpSend(ws, 2, 'Runtime.evaluate', {
    expression: "localStorage.getItem('wb_uid') || document.cookie.match(/uid=([^;]+)/)?.[1] || ''",
    returnByValue: true,
  });
  ws.close();

  const rows = cookies
    .filter((c) => /workbuddy\.cn$/.test(c.domain.replace(/^\./, '')))
    .map((c) => ({ host_key: c.domain, name: c.name, value: c.value }));
  return {
    cookies: rows,
    snap: { uid: uidRes?.result?.value || '', nickname: '(运行中客户端)' },
    source: `cdp:${port}`,
  };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || (!args.snapshot && !args.cdp)) {
    console.log('用法: node scripts/session-export.mjs --snapshot <名字> | --cdp <端口> [--write-gateway <路径>]');
    process.exit(args.help ? 0 : 1);
  }

  const got = args.snapshot ? await fromSnapshot(args.snapshot) : await fromCdp(args.cdp);
  const header = toCookieHeader(got.cookies);
  if (!header) throw new Error('没取到 www.workbuddy.cn 的 cookie');

  const probeRes = await probe(header, got.snap.uid);
  const alive = probeRes.status === 200 && probeRes.json?.code === 0;

  const report = {
    account: got.snap.nickname,
    uid: got.snap.uid,
    source: got.source,
    cookieCount: got.cookies.length,
    alive,
    httpStatus: probeRes.status,
  };
  if (alive) report.credits = summarizeBilling(probeRes.json.data);
  else report.reason = probeRes.json?.data?.msg || probeRes.json?.error_description || '未知';
  console.log(JSON.stringify(report, null, 2));

  if (alive && args.gateway) {
    const entry = {
      uid: got.snap.uid,
      nickname: got.snap.nickname,
      cookie: header,
      region: 'cn',
      updatedAt: new Date().toISOString(),
      expiresAt: null,
    };
    let box = { accounts: [] };
    if (fs.existsSync(args.gateway)) {
      try {
        box = JSON.parse(await fsp.readFile(args.gateway, 'utf8'));
      } catch {
        /* 坏文件就重建 */
      }
    }
    box.accounts = (box.accounts || []).filter((a) => a.uid !== entry.uid).concat(entry);
    await fsp.writeFile(args.gateway, JSON.stringify(box, null, 2), { mode: 0o600 });
    console.log(`已写入网关账号文件: ${args.gateway}（现在共 ${box.accounts.length} 个号）`);
  }

  process.exit(alive ? 0 : 2);
}

main().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
