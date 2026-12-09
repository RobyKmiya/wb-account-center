/**
 * WAC · 应用注册表
 *
 * 一个「应用」（app）只是一份描述：账号状态放在哪、进程叫什么、怎么启动、
 * 哪些路径属于身份。真正的切换逻辑与应用无关，全在 ./snapshot.mjs 里，
 * 按这份描述执行。新增一个可切号的应用 = 在 DEFS 里加一段，不用改其它代码。
 *
 * 红线：这里只写「路径」，绝不写任何凭据内容。凭据文件只被整体打包搬走，
 * 不被解析、不被打印。
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { CONFIG } from '../paths.mjs';

const HOME = os.homedir();
export const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
export const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

/** 展开 ~ / %APPDATA% / %LOCALAPPDATA% / %USERPROFILE% */
export function expandPath(p) {
  if (!p) return p;
  let s = String(p);
  s = s.replace(/%(APPDATA|LOCALAPPDATA|USERPROFILE)%/gi, (_, k) => {
    const key = String(k).toUpperCase();
    if (key === 'APPDATA') return APPDATA;
    if (key === 'LOCALAPPDATA') return LOCALAPPDATA;
    return HOME;
  });
  if (s === '~') return HOME;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(HOME, s.slice(2));
  return s;
}

/**
 * WorkBuddy 的 daemon（CodeBuddy 内核）登录态。
 * 它不在数据目录里，而在 AppData 深处；不跟着账号走就会「切完又被弹回」。
 * 单独列出来，因为它在 dataDir 之外。
 */
export const WB_AUTH_FILE = path.join(
  HOME, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info',
);

/** 内置应用定义。config.json 的 apps.<id> 可以覆盖任意字段。 */
const DEFS = {
  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy',
    vendor: 'CodeBuddy',
    color: '#5b8def',
    exe: 'D:\\Workbuddy\\WorkBuddy.exe',
    dataDir: '~/.workbuddy',
    vaultDir: '~/.workbuddy-accounts',
    /** 退出时要结束的进程名（不带 .exe 也行）。5.12 起主进程是 WorkBuddy-app.exe，
     *  WorkBuddy.exe 只剩一个 500KB 启动器，两个都要收。 */
    processes: ['WorkBuddy.exe', 'WorkBuddy-app.exe'],
    /** dataDir 之外还要跟着账号走的单文件 */
    extraFiles: [WB_AUTH_FILE],
    snapPaths: [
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
    ],
    excludes: [
      // 每个 webview 的子 session（文档预览、乐享等）常被别的进程独占，
      // 而且本来就不该跟着账号走，整块排除掉。
      'app/session/Partitions',
      'app/session/Cache',
      'app/session/Code Cache',
      'app/session/GPUCache',
      'app/session/DawnGraphiteCache',
      'app/session/DawnWebGPUCache',
      'app/session/Service Worker/CacheStorage',
    ],
    /** 身份怎么认：workbuddy = 读 account-snapshot.json 的 uid */
    identity: { kind: 'workbuddy' },
    capabilities: { switch: true, checkin: true, credits: true },
    note: '',
  },

  today: {
    id: 'today',
    name: 'Today',
    vendor: 'Today',
    color: '#2fb3a6',
    exe: 'D:\\Program Files (x86)\\Today\\Today CN\\TodayCN.exe',
    dataDir: '%APPDATA%\\Today CN',
    vaultDir: '~/.wac-accounts/today',
    processes: ['TodayCN.exe', 'TodayCN.runtime.exe', 'TodayWindowsPlatformHost.exe'],
    extraFiles: [],
    /**
     * Today 桌面端是 Electron，身份集中在：
     *   account-credentials.head / slot-a / slot-b  ← 主凭据（A/B 双槽 + 指针）
     *   Network/Cookies                             ← 网页会话
     *   Local Storage / IndexedDB / Session Storage ← 前端登录态
     *   Preferences / Local State                   ← 用户级配置
     * 缓存类目录一律不碰（体积大且与身份无关）。
     */
    snapPaths: [
      'account-credentials.head',
      'account-credentials.slot-a',
      'account-credentials.slot-b',
      'Network/Cookies',
      'Network/Cookies-journal',
      'Local Storage/leveldb',
      'Session Storage',
      'IndexedDB',
      'Preferences',
      'Local State',
      'WebStorage/QuotaManager',
    ],
    excludes: [],
    /**
     * 运行中也能捕获：实测 Today 运行时 11 个身份路径里 10 个可读，
     * 只有 Network/Cookies 与其 -journal 被 SQLite 独占；凭据本身（account-credentials.*）一直可读。
     * 所以不再要求退出 Today —— 退出就会断掉正在进行的对话，这条路对它本来就走不通。
     */
    hotCapture: true,
    /** 身份怎么认：today = 凭据指针文件的指纹（只算 sha256，不读内容语义） */
    identity: { kind: 'fingerprint', file: 'account-credentials.head' },
    capabilities: { switch: true, checkin: false, credits: false },
    note: '切换 Today 会先退出 Today 客户端；如果当前对话就运行在 Today 里，切换会中断它。',
  },
};

/** 允许被 config.json 覆盖的字段白名单，避免把奇怪的东西注进来 */
const OVERRIDABLE = [
  'name', 'vendor', 'color', 'exe', 'dataDir', 'vaultDir',
  'processes', 'extraFiles', 'snapPaths', 'excludes', 'note', 'enabled', 'hotCapture',
];

function build(def, override) {
  const app = { ...def };
  for (const key of OVERRIDABLE) {
    if (override && override[key] !== undefined) app[key] = override[key];
  }
  app.exe = expandPath(app.exe);
  app.dataDir = expandPath(app.dataDir);
  app.vaultDir = expandPath(app.vaultDir);
  app.extraFiles = (app.extraFiles || []).map(expandPath);
  app.enabled = app.enabled !== false;
  app.exeExists = false;
  app.dataDirExists = false;
  try {
    app.exeExists = fs.existsSync(app.exe);
  } catch { /* ignore */ }
  try {
    app.dataDirExists = fs.existsSync(app.dataDir);
  } catch { /* ignore */ }
  return app;
}

/** 全局应用列表（按 DEFS 顺序） */
export function listApps() {
  const overrides = (CONFIG && CONFIG.apps) || {};
  const out = [];
  for (const [id, def] of Object.entries(DEFS)) {
    const app = build(def, overrides[id]);
    if (app.enabled) out.push(app);
  }
  return out;
}

/** 按 id 取一个应用；找不到就抛错（路由层负责转成 404） */
export function getApp(id) {
  const app = listApps().find((a) => a.id === String(id || '').toLowerCase());
  if (!app) throw new Error(`未知应用：${id}`);
  return app;
}

/** 只返回「能切号」的应用 id，用于参数校验 */
export function appIds() {
  return listApps().filter((a) => a.capabilities?.switch).map((a) => a.id);
}
