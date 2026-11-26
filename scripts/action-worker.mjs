#!/usr/bin/env node
/**
 * 账号操作工作进程（脱离面板服务独立运行）
 *
 * 背景：退出 WorkBuddy 时，如果面板服务恰好跑在 WorkBuddy 的进程树里，
 *       会被一起杀掉，浏览器端就报 Failed to fetch。
 * 方案：面板只负责「写任务文件 + 拉起本进程 + 立刻返回」；
 *       本进程负责真正退出客户端、切号、并尝试把面板服务拉回来。
 *
 * 输入：data/action-spec.json  { id, action: 'quit'|'capture'|'switch', name, launch }
 * 输出：data/action-job.json   { id, action, name, status, step, error, identity, ... }
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, DATA_DIR, PORT, HOST } from '../src/paths.mjs';
import * as acc from '../src/accounts.mjs';

const ACTION_DIR = process.env.WBAC_ACTION_DIR || DATA_DIR;
const SPEC_FILE = path.join(ACTION_DIR, 'action-spec.json');
const JOB_FILE = path.join(ACTION_DIR, 'action-job.json');
const LOG_FILE = path.join(ACTION_DIR, 'action.log');
const LOCK_FILE = path.join(ACTION_DIR, 'action.lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(line) {
  try {
    fs.mkdirSync(ACTION_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${line}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

function readSpec() {
  try {
    return JSON.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeJob(patch) {
  let cur = {};
  try {
    cur = JSON.parse(fs.readFileSync(JOB_FILE, 'utf8'));
  } catch {
    /* ignore */
  }
  const next = { ...cur, ...patch, at: new Date().toISOString() };
  try {
    fs.mkdirSync(ACTION_DIR, { recursive: true });
    const tmp = `${JOB_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, JOB_FILE);
  } catch (e) {
    log(`写任务状态失败: ${e.message}`);
  }
}

async function serverAlive() {
  try {
    const r = await fetch(`http://${HOST}:${PORT}/api/status`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

/** 面板服务可能刚随 WorkBuddy 一起被杀，这里把它重新拉起来 */
async function ensureServer() {
  if (await serverAlive()) return true;
  writeJob({ step: 'restarting' });
  log('面板服务不可达，正在重新拉起');
  try {
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, WBAC_NO_OPEN: '1' },
    });
    child.unref();
  } catch (e) {
    log(`拉起面板服务失败: ${e.message}`);
    return false;
  }
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (await serverAlive()) {
      log('面板服务已恢复');
      return true;
    }
  }
  log('面板服务未能在 10 秒内恢复');
  return false;
}

/** 防止 explorer 与兜底路径同时拉起两个工作进程 */
function acquireLock() {
  try {
    fs.mkdirSync(ACTION_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, `${process.pid} ${new Date().toISOString()}`, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    try {
      const st = fs.statSync(LOCK_FILE);
      if (Date.now() - st.mtimeMs > 10 * 60 * 1000) {
        fs.unlinkSync(LOCK_FILE);
        fs.writeFileSync(LOCK_FILE, `${process.pid} ${new Date().toISOString()}`, { encoding: 'utf8', flag: 'wx' });
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }
}

function releaseLock() {
  try {
    const pid = String(fs.readFileSync(LOCK_FILE, 'utf8')).split(/\s+/)[0];
    if (pid === String(process.pid)) fs.unlinkSync(LOCK_FILE);
  } catch {
    /* ignore */
  }
}

async function main() {
  if (!acquireLock()) {
    log('已有另一个工作进程在执行，本轮退出');
    return;
  }
  const spec = readSpec();
  if (!spec) throw new Error('缺少任务文件 data/action-spec.json');

  const { action, name = '', launch = false, id = '' } = spec;
  const skipQuit = process.env.WBAC_SKIP_QUIT === '1'; // 仅用于自动化测试

  writeJob({ id, action, name, status: 'running', step: 'quitting', error: '' });
  log(`开始操作: ${action} ${name}`);

  if (action === 'quit') {
    if (!skipQuit && !(await acc.quitApp({ onLog: log }))) throw new Error('无法完全退出 WorkBuddy');
    writeJob({ status: 'done', step: 'done', finishedAt: new Date().toISOString() });
    return;
  }

  if (action === 'capture') {
    if (!skipQuit && !(await acc.quitApp({ onLog: log }))) throw new Error('无法完全退出 WorkBuddy');
    writeJob({ step: 'capturing' });
    const info = await acc.capture(name);
    writeJob({
      status: 'done',
      step: 'done',
      identity: { uid: info.uid, nickname: info.nickname },
      finishedAt: new Date().toISOString(),
    });
    log(`捕获完成: ${name} ${info.uid}`);
    return;
  }

  if (action === 'switch') {
    if (!skipQuit && !(await acc.quitApp({ onLog: log }))) throw new Error('无法完全退出 WorkBuddy');
    writeJob({ step: 'switching' });
    const identity = await acc.switchTo(name);
    log(`切换完成: ${name} -> ${identity.nickname || identity.uid}`);

    if (launch) {
      writeJob({ step: 'launching', identity });
      await acc.launchApp({ onLog: log });
    }
    writeJob({
      status: 'done',
      step: 'done',
      identity,
      finishedAt: new Date().toISOString(),
    });
    return;
  }

  throw new Error(`未知操作: ${action}`);
}

main()
  .catch((e) => {
    log(`操作失败: ${e.message}`);
    writeJob({
      status: 'failed',
      step: 'failed',
      error: e.message,
      finishedAt: new Date().toISOString(),
    });
    process.exitCode = 1;
  })
  .finally(async () => {
    await ensureServer();
    releaseLock();
  });
