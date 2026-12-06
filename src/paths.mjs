/**
 * 路径与配置
 * 读取优先级：环境变量 > config.json > 内置默认值
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// 单文件 exe（Node SEA）里 import.meta.url 不是普通文件路径，不能用它算根目录。
// 打包后 process.execPath 就是 exe 本身，数据目录固定放在 exe 同级的 data/。
const EXEC_DIR = path.dirname(process.execPath);
const PACKAGED = path.basename(process.execPath).toLowerCase() !== 'node.exe';
const devDir = PACKAGED
  ? ''
  : typeof __filename !== 'undefined'
    ? path.dirname(__filename)
    : path.dirname(fileURLToPath(import.meta.url));

// 桌面壳（Electron）会接管：应用资源在 asar 里，数据必须落到用户目录，
// 所以这里允许 WBAC_ROOT / WBAC_DATA_DIR 覆盖，其余逻辑不变。
export const ROOT = process.env.WBAC_ROOT ? process.env.WBAC_ROOT : PACKAGED ? EXEC_DIR : path.resolve(devDir, '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const DATA_DIR = process.env.WBAC_DATA_DIR ? process.env.WBAC_DATA_DIR : path.join(ROOT, 'data');
export const LOG_DIR = path.join(DATA_DIR, 'logs');
export const STATE_FILE = path.join(DATA_DIR, 'checkin-state.json');

const DEFAULTS = {
  workbuddy: {
    exe: 'D:\\Workbuddy\\WorkBuddy.exe',
    dataDir: '~/.workbuddy',
    vaultDir: '~/.workbuddy-accounts',
  },
  server: {
    host: '127.0.0.1',
    port: 5301,
  },
  checkin: {
    // debugPort 现在只是「兜底端口」：默认每次拉起都换一个空闲端口，
    // 避免固定 9222 被上一个实例刚结束的套接字（TIME_WAIT / 残留句柄）占住。
    debugPort: 9222,
    dynamicPort: true,
    // 实测冷启动 12~14 秒才可交互，10 秒偏紧
    renderWaitMs: 14000,
    // 端口等待放宽：杀进程 + 切号 + 冷启动叠在一起时 60 秒不够用
    portWaitMs: 120000,
    // 单个账号失败（含端口/页面没起来）自动重试的次数
    attempts: 2,
    restoreAfterRun: true,
  },
};

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = deepMerge(base[k] || {}, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function readConfigFile() {
  const candidates = [process.env.WBAC_CONFIG, path.join(ROOT, 'config.json')].filter(Boolean);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      }
    } catch (e) {
      console.warn(`[config] 读取 ${file} 失败: ${e.message}`);
    }
  }
  return {};
}

const config = deepMerge(DEFAULTS, readConfigFile());

if (process.env.WB_EXE) config.workbuddy.exe = process.env.WB_EXE;
if (process.env.WBAC_PORT) config.server.port = Number(process.env.WBAC_PORT);
if (process.env.WBAC_VAULT) config.workbuddy.vaultDir = process.env.WBAC_VAULT;
if (process.env.WBAC_DATA) config.workbuddy.dataDir = process.env.WBAC_DATA;

export const CONFIG = config;
export const WB_DIR = expandHome(config.workbuddy.dataDir);
export const VAULT = expandHome(config.workbuddy.vaultDir);
export const EXE = expandHome(config.workbuddy.exe);

/**
 * daemon（CodeBuddy 内核）的登录态文件 FileAuthStorage。
 * 它不在 dataDir 里，而是藏在 AppData 深处——「切换后闪现目标账号又被弹回」
 * 的根因就是它没跟着账号走：daemon 启动时从这里恢复会话，令牌是谁就登录谁。
 * 必须随账号一起捕获 / 切换。
 */
export const AUTH_FILE = path.join(
  os.homedir(),
  'AppData',
  'Local',
  'CodeBuddyExtension',
  'Data',
  'Public',
  'auth',
  'workbuddy-desktop.info',
);
export const PORT = Number(config.server.port) || 5301;
export const HOST = config.server.host || '127.0.0.1';
export const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    // 单文件 exe 里没有 package.json：用打包时注入的版本号（--define:__WBAC_VERSION__）
    try {
      return typeof __WBAC_VERSION__ === 'string' ? __WBAC_VERSION__ : '0.0.0';
    } catch {
      return '0.0.0';
    }
  }
})();

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.mkdirSync(VAULT, { recursive: true });
}
