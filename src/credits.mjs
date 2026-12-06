/**
 * 账号余额 / 积分 / 到期时间
 *
 * 数据不从快照里的旧 cookie 取（实测 11-23 的快照到 11-30 全部 401），
 * 而是在「签到时客户端正带着该账号登录态运行」这个窗口期，用 CDP
 * Network 域旁路监听客户端自己发出的账单请求，解析后落到本地 JSON。
 *
 * 不读取、不保存任何 cookie / token；只留聚合后的数字与到期时间。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';

export const CREDITS_FILE = path.join(DATA_DIR, 'credits-state.json');
export const LEDGER_FILE = path.join(DATA_DIR, 'credits-ledger.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_DAYS = 60;

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* ---------------- 解析（可单测） ---------------- */

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** 时间字段：秒 / 毫秒 / 字符串都吃，统一转成 ISO；0 表示没有 */
export function normalizeExpire(v) {
  if (v === null || v === undefined || v === '') return null;
  let n = Number(v);
  if (!Number.isFinite(n)) {
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  if (n <= 0) return null;
  // 客户端源码里 expireAt 是秒（展示时 *1000）；1e11 以下都按秒处理
  if (n < 1e11) n *= 1000;
  return new Date(n).toISOString();
}

function capacityOf(p) {
  if (!p || typeof p !== 'object') return { left: 0, total: 0 };
  // CapacityType=4 是切片套餐，客户端用 SlicePeriodUsageDetails[0]
  if (Number(p.CapacityType) === 4) {
    const s = p.SlicePeriodUsageDetails?.[0];
    if (s) {
      return {
        total: num(s.SlicePeriodCapacitySizePrecise ?? s.SlicePeriodCapacitySize),
        left: num(s.SlicePeriodCapacityRemainPrecise ?? s.SlicePeriodCapacityRemain),
      };
    }
  }
  return {
    total: num(p.CycleCapacitySizePrecise ?? p.CycleTotalCapacity),
    left: num(p.CycleCapacityRemainPrecise ?? p.CycleRemainCapacity),
  };
}

/** 解析 /billing/meter/get-user-resource-summary 的 data */
export function parseSummary(data) {
  const packages = (Array.isArray(data?.Packages) ? data.Packages : []).map((p) => ({
    code: String(p?.PackageCode ?? p?.package_code ?? ''),
    name: String(p?.PackageName ?? p?.package_name ?? ''),
    ...capacityOf(p),
  }));
  const left = packages.reduce((s, p) => s + p.left, 0);
  const total = packages.reduce((s, p) => s + p.total, 0);
  return {
    left,
    total,
    packages,
    plan: String(data?.SubscriptionPackageName ?? data?.SubscriptionPackageCode ?? ''),
    isPaidUser: !!data?.IsPaidUser,
  };
}

/** 从 /console/accounts 里挑当前 uid 的那条，拿套餐到期信息 */
export function parseAccountProfile(data, uid = '') {
  const list = Array.isArray(data?.accounts) ? data.accounts : Array.isArray(data) ? data : [];
  const one = (uid && list.find((a) => a?.uid === uid)) || list[0] || {};
  return {
    uid: String(one.uid ?? uid ?? ''),
    nickname: String(one.nickname ?? ''),
    editionType: String(one.editionType ?? one.edition_type ?? ''),
    isPro: !!(one.isPro ?? one.is_pro),
    expireAt: normalizeExpire(one.expireAt ?? one.expire_at ?? one.ExpireAt),
    renewFlag: one.renewFlag ?? one.renew_flag ?? null,
    packageCode: String(one.PackageCode ?? one.package_code ?? ''),
  };
}

/** 付费 / 免费套餐接口：用最长的未来到期时间兜底 */
export function parsePackageExpire(...payloads) {
  const times = [];
  for (const data of payloads) {
    for (const a of Array.isArray(data?.Accounts) ? data.Accounts : []) {
      const raw =
        a?.PackageEndTime ?? a?.EndTime ?? a?.ExpireTime ?? a?.expireTime ?? a?.ValidTo ?? null;
      const t = normalizeExpire(raw);
      if (t && Date.parse(t) > Date.now()) times.push(t);
    }
  }
  return times.sort().at(-1) || null;
}

/* ---------------- 存取 ---------------- */

export async function readCredits() {
  try {
    const j = JSON.parse(await fsp.readFile(CREDITS_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

export async function saveCredits(name, info) {
  const all = await readCredits();
  all[name] = { ...info, updatedAt: new Date().toISOString() };
  await fsp.mkdir(path.dirname(CREDITS_FILE), { recursive: true });
  await fsp.writeFile(CREDITS_FILE, JSON.stringify(all, null, 2), 'utf8');
  return all;
}

/* ---------------- 每日积分账本 ---------------- */

export async function readLedger() {
  try {
    const j = JSON.parse(await fsp.readFile(LEDGER_FILE, 'utf8'));
    return j && typeof j === 'object' && j.days && typeof j.days === 'object' ? j : { days: {} };
  } catch {
    return { days: {} };
  }
}

/** 找某账号在本日之前最近一次记录的余额，用来算当天变化 */
function previousBalance(days, today, name) {
  const earlier = Object.keys(days)
    .filter((d) => d < today && days[d]?.[name] && Number.isFinite(Number(days[d][name].balance)))
    .sort()
    .reverse();
  return earlier.length ? Number(days[earlier[0]][name].balance) : null;
}

/**
 * 按账号记一笔「今日账」。同一天重复抓取只更新当天那条（保留首次余额），
 * 避免因手动刷新把一天撑成多行；变化量始终相对于此前最近一天。
 */
export async function recordLedger(name, info) {
  const balance = Number(info?.points);
  if (!Number.isFinite(balance)) return readLedger();

  const ledger = await readLedger();
  const day = localDay();
  const days = ledger.days;
  days[day] = days[day] || {};
  const old = days[day][name] || {};
  const prev = previousBalance(days, day, name);
  days[day][name] = {
    ...old,
    name,
    firstBalance: Number.isFinite(Number(old.firstBalance)) ? Number(old.firstBalance) : balance,
    balance,
    prevBalance: prev,
    delta: prev === null ? null : Number((balance - prev).toFixed(2)),
    pointsRaw: info.pointsRaw || String(balance),
    left: info.left ?? null,
    total: info.total ?? null,
    plan: info.plan || '',
    at: new Date().toISOString(),
    count: (Number(old.count) || 0) + 1,
  };

  const keys = Object.keys(days).sort();
  while (keys.length > MAX_DAYS) delete days[keys.shift()];

  await fsp.mkdir(path.dirname(LEDGER_FILE), { recursive: true });
  await fsp.writeFile(LEDGER_FILE, JSON.stringify(ledger, null, 2), 'utf8');
  return ledger;
}

/* ---------------- CDP 旁路抓包 ---------------- */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = new Set();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.events) fn(msg);
    });
  }

  static async open(url) {
    // Electron 33 以下是 Node 20，没有全局 WebSocket，CDP 直接炸成
  // “页面处理异常: WebSocket is not defined”；报清楚比默默失败强。
  const WS = globalThis.WebSocket;
  if (typeof WS !== 'function') {
    throw new Error('当前运行时的 Node 没有全局 WebSocket（需要 Node 22+），签到无法执行');
  }
  const ws = new WS(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket 连接失败')); }, { once: true });
    });
    return new CDP(ws);
  }

  onEvent(fn) {
    this.events.add(fn);
    return () => this.events.delete(fn);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时: ${method}`));
      }, 12000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || '页面脚本执行异常');
    }
    return r.result?.value;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

const WATCH = [
  ['/billing/meter/get-user-resource-summary', 'summary'],
  ['get-user-resource-summary', 'summary'],
  ['/console/accounts', 'profile'],
  ['/billing/meter/get-user-resource-paid-packages', 'paid'],
  ['/billing/meter/get-user-resource-free-packages', 'free'],
];

/** 只要 URL 沾这些词，就记进「观察到过」清单，抓不到时用来定位端点改名 */
const INTEREST = /billing|meter|quota|usage|credit|points|capacity|subscri|package|account/i;

function kindOf(url = '') {
  for (const [needle, kind] of WATCH) if (url.includes(needle)) return kind;
  return null;
}

/* ---------------- 左下角头像面板：积分余额 ---------------- */

/**
 * 面板的 DOM 是真机抓下来的稳定类名，不靠中文文案（文案随语言/版本变）：
 *   触发器  button.office-shell__account-trigger   （a11y 上是「账户」，展开时 aria-expanded=true）
 *   面板    .account-panel
 *   余额    .account-panel__credits-number         （文本就是 644.58；加载/失败时带 --loading/--failed 修饰）
 *   账号    .account-panel__username-text
 *   套餐    .account-panel__edition-label / .account-panel__edition-expiry
 * 客户端用 shadow DOM，所以要逐层穿透后再 querySelector。
 */
const DOM_HELPERS = `
  const __roots = () => {
    const out = [document];
    const walk = (r) => {
      for (const el of r.querySelectorAll('*')) {
        if (el.shadowRoot) { out.push(el.shadowRoot); walk(el.shadowRoot); }
      }
    };
    walk(document);
    return out;
  };
  const __vis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    if (r.bottom < 0 || r.right < 0) return false;
    if (r.top > innerHeight || r.left > innerWidth) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.1;
  };
  const __q = (sel) => {
    for (const root of __roots()) {
      let el = null;
      try { el = root.querySelector(sel); } catch { el = null; }
      if (el && __vis(el)) return el;
    }
    return null;
  };
  const __num = (txt) => {
    const m = String(txt || '').replace(/\\u00a0/g, ' ').match(/-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|-?\\d+(?:\\.\\d+)?/);
    if (!m) return null;
    const n = Number(m[0].replace(/,/g, ''));
    return Number.isFinite(n) ? { raw: m[0].replace(/\\s/g, ''), value: n } : null;
  };
`;

// 读面板：真正弹出来的是「用户菜单」.user-menu-popover（左下角头像）；
// 设置页里那一块才是 .account-panel，两种都读，按存在的那个走。
const READ_PANEL_EXPR = `(() => {
  ${DOM_HELPERS}
  const txt = (el) => (el && el.textContent ? el.textContent : '').replace(/\\s+/g, ' ').trim();

  let panelKind = '';
  let points = null;
  let raw = '';
  let state = 'none';
  let user = '';
  let plan = '';
  let expiry = '';
  let hint = '';

  // ---------- 1) 左下角用户菜单（5.11.x 实际结构） ----------
  const pop = __q('.user-menu-popover');
  if (pop) {
    panelKind = 'user-menu';
    const cells = [];
    for (const el of pop.querySelectorAll('.user-menu-billing-cell')) {
      const title = txt(el.querySelector('.user-menu-billing-cell-title'));
      const valueEl =
        el.querySelector('.user-menu-billing-cell-value-main') ||
        el.querySelector('.user-menu-billing-cell-value');
      cells.push({ title, text: txt(valueEl) });
    }
    const creditCell =
      cells.find((c) => /积分|余额|credit/i.test(c.title)) ||
      cells.slice().reverse().find((c) => __num(c.text));
    const planCell = cells.find((c) => /套餐|plan/i.test(c.title));
    if (creditCell) {
      const got = __num(creditCell.text);
      if (got) { points = got.value; raw = got.raw; }
      else hint = creditCell.text;
    }
    if (planCell) plan = planCell.text;

    user = txt(__q('.user-menu-header-name-text'));
    const sub = txt(__q('.user-menu-header-subtitle'));
    if (sub) hint = hint || sub;

    const loading = !!__q('.user-menu-credits-status--loading') || /加载|loading/i.test(hint || '');
    const failed = !!__q('.user-menu-credits-status--failed') || /失败|出错|重试|error|failed/i.test(hint || '');
    if (points !== null) state = 'ok';
    else if (failed) state = 'failed';
    else if (loading) state = 'loading';
    else if (creditCell) state = 'unknown';
    else state = 'loading'; // 计费块还没渲染出来
  }

  // ---------- 2) 设置页账户面板（老结构，留着兜底） ----------
  if (!pop) {
    const ap = __q('.account-panel');
    if (ap) {
      panelKind = 'account-panel';
      const numEl = __q('.account-panel__credits-number');
      const got = numEl ? __num(numEl.textContent) : null;
      const cls = numEl ? String(numEl.className || '') : '';
      if (got) { points = got.value; raw = got.raw; state = 'ok'; }
      else if (/--loading/i.test(cls)) state = 'loading';
      else if (/--failed/i.test(cls)) state = 'failed';
      else state = 'unknown';
      user = txt(__q('.account-panel__username-text') || __q('.account-panel__username'));
      plan = txt(__q('.account-panel__edition-label'));
      expiry = txt(__q('.account-panel__edition-expiry'));
      hint = txt(__q('.account-panel__credits-hint'));
    }
  }

  // ---------- 3) 兜底：按「积分余额」文字找（类名再改版时还能用） ----------
  if (!panelKind && points === null) {
    const LABEL = '积分余额';
    for (const root of __roots()) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => ((n.nodeValue || '').indexOf(LABEL) >= 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT)
      });
      let n;
      let textHit = null;
      while ((n = walker.nextNode())) {
        let el = n.parentElement;
        for (let depth = 0; el && depth < 6; depth++, el = el.parentElement) {
          const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!t || t.length > 300) continue;
          const idx = t.indexOf(LABEL);
          if (idx < 0) continue;
          const got = __num(t.slice(idx + LABEL.length));
          if (got) textHit = got;
          break;
        }
        if (textHit) break;
      }
      if (textHit) {
        points = textHit.value;
        raw = textHit.raw;
        state = 'ok';
        panelKind = 'text';
        break;
      }
    }
  }

  return {
    panel: !!panelKind,
    kind: panelKind,
    state,
    points,
    raw,
    user,
    plan,
    expiry,
    hint,
  };
})()`;

// 左下角头像：优先用户菜单触发器（真实结构），再退到 office-shell / 猜类名
const FIND_TRIGGER_EXPR = `(() => {
  ${DOM_HELPERS}
  // 同一页里可能有好几个触发器（折叠侧栏 / 工作台 / 底部用户区），
  // 左下角那个才是我们要的：按「靠下、靠左」打分取最优。
  const fixed = ['.user-menu-trigger', '.office-shell__account-trigger', '.office-shell__account-trigger-wrapper button'];
  const best = [];
  for (const sel of fixed) {
    for (const root of __roots()) {
      let list = [];
      try { list = root.querySelectorAll(sel); } catch { list = []; }
      for (const el of list) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const score = (r.bottom > innerHeight * 0.5 ? 0 : 3) + (r.left < innerWidth * 0.5 ? 0 : 1);
        best.push({ el, r, score, by: sel });
      }
    }
  }
  best.sort((a, b) => a.score - b.score || a.r.width * a.r.height - b.r.width * b.r.height);
  if (best.length) {
    const b = best[0];
    return {
      ok: true,
      x: Math.round(b.r.left + b.r.width / 2),
      y: Math.round(b.r.top + b.r.height / 2),
      expanded: b.el.getAttribute('aria-expanded'),
      label: b.el.getAttribute('aria-label') || '',
      by: b.by,
    };
  }
  const cands = [];
  const loose = ['[class*="user-menu-trigger" i]', '[class*="account-trigger" i]', '[class*="avatar" i]', '[aria-label*="头像"]', '[aria-label*="账户"]', '[aria-label*="账号"]'];
  for (const sel of loose) {
    for (const root of __roots()) {
      for (const el of root.querySelectorAll(sel)) {
        if (!__vis(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 200 || r.height > 200) continue;
        // 左下角优先：越靠下、越靠左分数越低
        const score = (r.top > innerHeight * 0.5 ? 0 : 2) + (r.left < innerWidth * 0.5 ? 0 : 1);
        cands.push({ el, score, area: r.width * r.height });
      }
    }
  }
  cands.sort((a, b) => a.score - b.score || a.area - b.area);
  const c = cands[0];
  if (!c) return { ok: false, reason: 'no-trigger' };
  const r = c.el.getBoundingClientRect();
  return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), expanded: null, label: '', by: 'heuristic' };
})()`;

// 弹层是否已经在 DOM 里（不要求可见，先判断开没开）
const PANEL_OPEN_EXPR = `(() => { ${DOM_HELPERS} return !!__q('.user-menu-popover') || !!__q('.account-panel'); })()`;

/** 真实鼠标点击（Input 域，比 el.click() 更像用户；Radix 的受控 trigger 只认这个） */
async function clickAt(cdp, x, y) {
  const common = { x, y, button: 'left', clickCount: 1, modifiers: 0 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }).catch(() => {});
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...common, buttons: 1 }).catch(() => {});
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common, buttons: 0 }).catch(() => {});
}

async function pressEscape(cdp) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp
      .send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      .catch(() => {});
  }
}

/**
 * 从客户端界面读取积分余额（左下角头像 → 用户菜单 → 积分余额）。
 * 读不到返回 null，不抛错，不影响签到与额度抓取。
 *
 * @param {object} opts.expect 期望的账号显示名（昵称/掩码手机号），仅用于核对，不一致只记日志
 */
export async function readPointsFromPage(cdp, logFn = () => {}, opts = {}) {
  let hit = await cdp.eval(READ_PANEL_EXPR);
  if (hit?.state === 'ok' && hit.points !== null) return finish(hit, 'panel');

  // 面板没开：点头像。真实鼠标点不开时再补一次 DOM click（React onClick 认这个）。
  let panelOpen = !!hit?.panel;
  if (!panelOpen) {
    const trig = await cdp.eval(FIND_TRIGGER_EXPR);
    if (!trig?.ok) {
      logFn(`  ⚠ 未找到左下角头像（${trig?.reason || '未知原因'}）`);
      return null;
    }
    await clickAt(cdp, trig.x, trig.y);
    panelOpen = await waitPanelOpen(cdp, 3000);
    if (!panelOpen) {
      const res = await cdp.eval(`(() => {
        ${DOM_HELPERS}
        const el = __q('.user-menu-trigger') || __q('.office-shell__account-trigger');
        if (!el) return 'no-el';
        el.click();
        return 'clicked';
      })()`);
      if (res === 'clicked') panelOpen = await waitPanelOpen(cdp, 2500);
    }
    if (!panelOpen) {
      logFn('  ⚠ 点了左下角头像，但用户菜单没有弹出来');
      return null;
    }
  }

  // 菜单开了，等余额从「加载中」变成数字
  const deadline = Date.now() + 15000;
  let last = hit;
  while (Date.now() < deadline) {
    last = await cdp.eval(READ_PANEL_EXPR);
    if (last?.state === 'ok' && last.points !== null) {
      const r = finish(last, 'avatar-menu');
      if (!r) return null;
      await pressEscape(cdp);
      return r;
    }
    if (last?.state === 'failed') {
      logFn(`  ⚠ 菜单里的余额显示获取失败${last.hint ? `（${last.hint}）` : ''}`);
      break;
    }
    await sleep(400);
  }
  await pressEscape(cdp);
  if (last?.state === 'loading') logFn('  ⚠ 用户菜单一直停在「加载中」');
  else logFn(`  ⚠ 用户菜单已打开，但没读到积分余额（state=${last?.state || 'none'}${last?.hint ? `，提示：${last.hint}` : ''}）`);
  return null;

  async function waitPanelOpen(inner, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await sleep(250);
      if (await cdp.eval(PANEL_OPEN_EXPR)) return true;
    }
    return false;
  }

  function finish(h, source) {
    if (opts.expect) {
      const want = String(opts.expect).trim();
      const got = String(h.user || '').trim();
      if (want && got && !(got.includes(want) || want.includes(got))) {
        logFn(`  ⚠ 菜单显示的账号是「${got}」，与预期的「${want}」不一致，本次余额不记入该账号`);
        return null;
      }
    }
    return {
      points: h.points,
      pointsRaw: h.raw,
      pointsSource: source,
      panelUser: h.user || '',
      panelPlan: h.plan || '',
      panelExpiry: h.expiry || '',
    };
  }
}

/**
 * 挑出「有账户面板」的那个页面：客户端可能同时开着主窗口 / 工作台 / 其他 webview，
 * 左下角头像只在带 office-shell 的那一页里，随便挑第一个会白跑。
 * 都不带就退回到第一个页面（账单接口照样能抓）。
 */
async function openPanelPage(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(10000),
  });
  const targets = await res.json();
  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) => t.type === 'page' && t.webSocketDebuggerUrl && !/devtools|chrome-extension/i.test(t.url || '')
  );
  if (!pages.length) throw new Error('没有可抓额度数据的页面 target');

  let fallback = null;
  for (const t of pages.slice(0, 8)) {
    let cdp = null;
    try {
      cdp = await CDP.open(t.webSocketDebuggerUrl);
      await cdp.send('Runtime.enable');
      const has = await cdp.eval(
        `(() => { ${DOM_HELPERS} return !!(__q('.user-menu-trigger') || __q('.office-shell__account-trigger') || __q('.account-panel')); })()`
      );
      if (has) {
        if (fallback) fallback.close();
        return cdp;
      }
      if (!fallback) fallback = cdp;
      else cdp.close();
    } catch {
      try {
        cdp?.close();
      } catch {
        /* ignore */
      }
    }
  }
  if (fallback) return fallback;
  throw new Error('没有可抓额度数据的页面 target');
}

/**
 * 抓一次额度数据。
 * 依赖：客户端已用目标账号登录，且带 --remote-debugging-port 在运行。
 * 失败不会抛给签到主流程（调用方 catch 后只记一句日志）。
 */
export async function captureFromCdp(port, name, logFn = () => {}, opts = {}) {
  const cdp = await openPanelPage(port);
  const bodies = new Map();
  const observed = new Set();
  try {
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // 打开用户菜单本身就会发额度的请求，所以先挂监听再点，顺手把响应收下来
    const off = cdp.onEvent((msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const r = msg.params?.response;
      const url = r?.url || '';
      const kind = r && kindOf(url);
      if (r && r.status === 200 && INTEREST.test(url) && observed.size < 40) {
        observed.add(url.split('?')[0]);
      }
      if (kind && r.status === 200) bodies.set(msg.params.requestId, kind);
    });

    // 先读下方头像面板的积分余额：此刻页面处在稳定状态（刚签完到），
    // 不像重载后还要等整个壳重新渲染。读不到不影响后面的账单抓取。
    let points = null;
    try {
      points = await readPointsFromPage(cdp, logFn, { expect: opts.expect });
    } catch (e) {
      logFn(`  ⚠ 积分余额读取失败：${e.message}`);
    }

    const payloads = { summary: null, profile: null, paid: null, free: null };
    const collect = async () => {
      for (const [requestId, kind] of bodies) {
        try {
          const body = await cdp.send('Network.getResponseBody', { requestId });
          if (!body?.body) continue;
          const json = JSON.parse(body.body);
          payloads[kind] = json?.data ?? json;
        } catch {
          /* 单个响应取不到就算了 */
        }
      }
    };

    // 等菜单触发的那批请求回来（一般 1 秒内），能拿到额度就顺带填上
    if (points) {
      const tail = Date.now() + 1500;
      while (Date.now() < tail && bodies.size < WATCH.length) await sleep(200);
      await collect();
    }

    // 余额没读到时才重载兜底（读到了就别折腾：重载后壳要重渲染，又慢又容易抓空）
    if (!points) {
      bodies.clear();
      await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
      // 账单摘要是必需项；其余（账户资料/付费套餐）拿到多少算多少，
      // 不必为了等可能根本不会请求的免费套餐接口空耗 12 秒
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline && !bodies.has('summary')) await sleep(400);
      const tail = Date.now() + 1500;
      while (Date.now() < tail && bodies.size < WATCH.length) await sleep(300);
      // 重载后账单请求不一定自动发（有的版本要开一次头像菜单才拉账）：
      // 追加一次主动开面板，把请求打出去再等一轮
      if (!bodies.has('summary')) {
        try {
          const retry = await readPointsFromPage(cdp, logFn, { expect: opts.expect });
          if (retry) points = retry;
        } catch {
          /* 面板打不开就算了，下面统一报失败 */
        }
        const again = Date.now() + 8000;
        while (Date.now() < again && !bodies.has('summary')) await sleep(400);
      }
      await collect();
    }
    off();

    if (!payloads.summary && !payloads.profile && !points) {
      throw new Error(
        `没有抓到账单/账户响应，也没读到左下角用户菜单的积分余额` +
          `（本次观察到的相关请求：${[...observed].slice(0, 8).join(' | ') || '无'}）`
      );
    }
    if (observed.size && !payloads.summary) {
      logFn(`  · 未命中账单摘要接口，观察到：${[...observed].slice(0, 6).join(' | ')}`);
    }

    const s = parseSummary(payloads.summary);
    const hasSummary = !!payloads.summary;
    const p = payloads.profile ? parseAccountProfile(payloads.profile) : {};
    // 面板上的「套餐 / 到期」也是同一份数据，接口没抓到时用它兜底
    const panelDate = (points?.panelExpiry || '').match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/);
    const expireAt =
      p.expireAt || parsePackageExpire(payloads.paid, payloads.free) || normalizeExpire(panelDate?.[0]);
    const info = {
      name,
      port,
      uid: p.uid || '',
      left: hasSummary ? s.left : null,
      total: hasSummary ? s.total : null,
      packages: hasSummary ? s.packages : [],
      plan: p.editionType || s.plan || points?.panelPlan || (p.isPro ? 'pro' : ''),
      isPro: !!p.isPro,
      expireAt,
      renewFlag: p.renewFlag ?? null,
      ...(points || {}),
      hasData: !!(payloads.summary || p.expireAt || points),
    };
    await saveCredits(name, info);
    if (points) await recordLedger(name, info);
    logFn(
      `  ✓「${name}」${points ? `积分余额 ${points.pointsRaw}` : '额度'}` +
        `${payloads.summary ? ` · 额度剩余 ${info.left}${info.total ? ` / ${info.total}` : ''}` : ''}` +
        `${info.expireAt ? ` · 到期 ${info.expireAt.slice(0, 10)}` : ''}`
    );
    return info;
  } finally {
    cdp.close();
  }
}
