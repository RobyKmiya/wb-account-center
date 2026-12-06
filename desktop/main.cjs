/* WAC 桌面壳
 *
 * 一个 Electron 窗口，里面跑的就是原来那套本地服务（同一个引擎、同一份账号库）。
 * 两种启动方式：
 *   1) 5301 已有人在跑（老的 exe / 开发时的 node）→ 直接连上去，不抢端口
 *   2) 没人跑 → 在当前进程里把 server.bundle.cjs require 起来，然后开窗口
 *
 * 关键：应用资源在 app.asar 里（只读），所以用 WBAC_ROOT 指资源、
 * WBAC_DATA_DIR 指用户目录，两边不打架。
 */

const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const PORT = Number(process.env.WBAC_PORT || 5301);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const isDev = process.env.WBAC_DEV === '1';

// ---------- 单实例 ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let stateFile = null;

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  // ---------- 路径接管（必须在 require 引擎之前设好） ----------
  if (!isDev) {
    process.env.WBAC_ROOT = app.getAppPath();
    process.env.WBAC_DATA_DIR = path.join(app.getPath('userData'), 'data');
  }
  process.env.WBAC_NO_OPEN = '1';
  process.env.WBAC_PORT = String(PORT);

  function probe() {
    return new Promise((resolve) => {
      const req = http.get(`${ORIGIN}/api/status`, { timeout: 1200 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }

  async function waitPort(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await probe()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  function startEmbeddedServer() {
    try {
      require('./server.bundle.cjs');
      return null;
    } catch (e) {
      return e;
    }
  }

  // ---------- 窗口位置记忆 ----------
  function loadBounds() {
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (j && j.width > 600 && j.height > 400) return j;
    } catch {}
    return { width: 1180, height: 820 };
  }

  function saveBounds() {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    try {
      const b = win.getBounds();
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(b));
    } catch {}
  }

  function createWindow() {
    const b = loadBounds();
    win = new BrowserWindow({
      width: b.width,
      height: b.height,
      x: b.x,
      y: b.y,
      minWidth: 940,
      minHeight: 620,
      show: false,
      title: 'WAC · 账号切换中心',
      backgroundColor: '#0f1115',
      icon: path.join(__dirname, 'icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    win.removeMenu();
    win.once('ready-to-show', () => win.show());
    win.on('resize', saveBounds);
    win.on('move', saveBounds);
    win.on('close', saveBounds);
    win.on('closed', () => { win = null; });

    // 站内链接在窗口里跳，站外链接交给默认浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith(ORIGIN)) return { action: 'allow' };
      shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(ORIGIN)) {
        e.preventDefault();
        shell.openExternal(url).catch(() => {});
      }
    });

    win.loadURL(ORIGIN);
  }

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    stateFile = path.join(app.getPath('userData'), 'window.json');

    let serverErr = null;
    if (!isDev) {
      const already = await probe();
      if (!already) {
        serverErr = startEmbeddedServer();
        if (!serverErr) await waitPort(20000);
      }
    }

    if (serverErr) {
      dialog.showErrorBox('WAC 启动失败', String(serverErr && serverErr.stack ? serverErr.stack : serverErr));
    }

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => { app.quit(); });
}
