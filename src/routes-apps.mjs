/**
 * WAC · 多应用路由
 *
 * 全部长在 /api/apps 下面，和原来的 WorkBuddy 接口完全分开，
 * 所以老面板不会因为这一层出问题而挂掉。
 */
import { getApp, listApps } from './apps/registry.mjs';
import * as snap from './apps/snapshot.mjs';

const APP_PATH = /^\/api\/apps(?:\/([\w-]+))?(?:\/([\w-]+))?\/?$/;

/** 把 onLog 收集成数组，一并返回给前端 */
function collector() {
  const lines = [];
  return { lines, onLog: (s) => { if (s) lines.push(String(s)); } };
}

export async function handleApps({ req, res, p, m, sendJson, fail, readBody }) {
  if (!p.startsWith('/api/apps')) return false;

  const match = p.match(APP_PATH);
  if (!match) return false;
  const appId = match[1];
  const action = match[2];

  /* ---------- 总览 ---------- */
  if (!appId && m === 'GET') {
    sendJson(res, 200, await snap.overview());
    return true;
  }

  let app;
  try {
    app = getApp(appId);
  } catch (e) {
    fail(res, 404, e.message);
    return true;
  }

  /* ---------- 单个应用 ---------- */
  if (!action && m === 'GET') {
    sendJson(res, 200, await snap.detail(app));
    return true;
  }
  if (!action) {
    fail(res, 405, 'method not allowed');
    return true;
  }

  let body = {};
  if (m === 'POST') {
    try {
      body = (await readBody(req)) || {};
    } catch {
      body = {};
    }
  }
  const { lines, onLog } = collector();

  try {
    if (action === 'capture' && m === 'POST') {
      if (!body.name) return fail(res, 400, '缺少账号名'), true;
      const meta = await snap.capture(app, body.name, { onLog });
      sendJson(res, 200, { ok: true, meta, logs: lines });
      return true;
    }

    if (action === 'switch' && m === 'POST') {
      if (!body.name) return fail(res, 400, '缺少账号名'), true;
      // 切 Today 会先把 Today 客户端退掉：前端必须显式二次确认
      if (app.id === 'today' && body.confirm !== true) {
        sendJson(res, 409, {
          ok: false,
          needsConfirm: true,
          error: '切换 Today 会先退出 Today 客户端，正在里面的对话会中断。确认后再试。',
        });
        return true;
      }
      const r = await snap.switchTo(app, body.name, { onLog });
      let launchPid = null;
      if (body.launch !== false) {
        try {
          launchPid = await snap.launchApp(app, { onLog });
        } catch (e) {
          onLog(`启动失败（不影响切号）：${e.message}`);
        }
      }
      sendJson(res, 200, { ok: true, ...r, launchPid, logs: lines });
      return true;
    }

    if (action === 'delete' && m === 'POST') {
      if (!body.name) return fail(res, 400, '缺少账号名'), true;
      const r = await snap.removeAccount(app, body.name, { onLog });
      sendJson(res, 200, { ok: true, ...r, logs: lines });
      return true;
    }

    if (action === 'quit' && m === 'POST') {
      const ok = await snap.quitApp(app, { onLog });
      sendJson(res, 200, { ok, logs: lines });
      return true;
    }

    if (action === 'launch' && m === 'POST') {
      const pid = await snap.launchApp(app, { debugPort: body.debugPort, onLog });
      sendJson(res, 200, { ok: true, pid, logs: lines });
      return true;
    }

    if (action === 'status' && m === 'GET') {
      sendJson(res, 200, await snap.statusOf(app));
      return true;
    }

    fail(res, 404, `未知动作：${action}`);
    return true;
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e.message || String(e), logs: lines });
    return true;
  }
}
