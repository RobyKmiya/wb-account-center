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
    const ws = new WebSocket(url);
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
  ['/console/accounts', 'profile'],
  ['/billing/meter/get-user-resource-paid-packages', 'paid'],
  ['/billing/meter/get-user-resource-free-packages', 'free'],
];

function kindOf(url = '') {
  for (const [needle, kind] of WATCH) if (url.includes(needle)) return kind;
  return null;
}

/* ---------------- 头像面板：积分余额 ---------------- */

// 和签到脚本一样，面板内容藏在 shadow DOM 里，必须逐层穿透；这里只读取
// 可见文本、点一下左下角头像，不接触 cookie / token / 任何私有接口。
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
`;

// 找「积分余额」文字，再从它所在的同一小块里取紧跟其后的数字（1,762.85）。
// 先试最短祖先，避免误抓整页里其他数字。
const READ_POINTS_EXPR = `(() => {
  ${DOM_HELPERS}
  const LABEL = '积分余额';
  const RE = /(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?/;
  const found = [];
  for (const root of __roots()) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => ((n.nodeValue || '').trim().includes(LABEL) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT)
    });
    let n;
    while ((n = walker.nextNode())) {
      let el = n.parentElement;
      for (let depth = 0; el && depth < 5; depth++, el = el.parentElement) {
        const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!txt || txt.length > 240) continue;
        const idx = txt.indexOf(LABEL);
        if (idx < 0) continue;
        const m = txt.slice(idx + LABEL.length).match(RE);
        if (!m) continue;
        const value = Number(m[0].replace(/,/g, ''));
        if (!Number.isFinite(value)) continue;
        found.push({ raw: m[0], value, depth, text: txt.slice(0, 140) });
        break;
      }
    }
  }
  found.sort((a, b) => a.depth - b.depth || b.value - a.value);
  return found[0] || null;
})()`;

// 左下角头像：小尺寸 + 靠下靠左优先，和 signin.mjs 的头像兜底同一套选择器。
const CLICK_AVATAR_EXPR = `(() => {
  ${DOM_HELPERS}
  const sels = ['[class*="avatar" i]', '[id*="avatar" i]', '[aria-label*="头像"]',
    '[title*="头像"]', '[aria-label*="账户"]', '[aria-label*="账号"]'];
  const cands = [];
  for (const s of sels) {
    for (const root of __roots()) {
      for (const el of root.querySelectorAll(s)) {
        if (!__vis(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 120 || r.height > 120) continue;
        const score = (r.top > innerHeight * 0.45 ? 0 : 2) + (r.left < innerWidth * 0.45 ? 0 : 1);
        cands.push({ el, score, area: r.width * r.height });
      }
    }
  }
  cands.sort((a, b) => a.score - b.score || a.area - b.area);
  const c = cands[0];
  if (!c) return { ok: false, reason: 'no-avatar' };
  const r = c.el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const fire = (type, Ctor) =>
    c.el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
  try {
    fire('pointerdown', PointerEvent);
    fire('mousedown', MouseEvent);
    fire('pointerup', PointerEvent);
    fire('mouseup', MouseEvent);
    if (typeof c.el.click === 'function') c.el.click();
    else fire('click', MouseEvent);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  return { ok: true, x: Math.round(cx), y: Math.round(cy) };
})()`;

/**
 * 从客户端界面读取积分余额。面板若未展开，先点左下角头像再读。
 * 读不到时返回 null（不抛错），不影响签到与额度抓取。
 */
export async function readPointsFromPage(cdp, logFn = () => {}) {
  let hit = await cdp.eval(READ_POINTS_EXPR);
  if (hit) return { points: hit.value, pointsRaw: hit.raw, pointsSource: 'panel' };

  const av = await cdp.eval(CLICK_AVATAR_EXPR);
  if (!av?.ok) {
    logFn(`  ⚠ 未找到左下角头像（${av?.reason || '未知原因'}）`);
    return null;
  }
  await sleep(900);
  hit = await cdp.eval(READ_POINTS_EXPR);
  if (!hit) {
    await sleep(1200);
    hit = await cdp.eval(READ_POINTS_EXPR);
  }
  if (!hit) {
    logFn('  ⚠ 头像面板已打开，但未读到「积分余额」');
    return null;
  }
  // 读完就收起菜单，避免残留弹层挡住后续操作
  for (const type of ['keyDown', 'keyUp']) {
    await cdp
      .send('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      .catch(() => {});
  }
  return { points: hit.value, pointsRaw: hit.raw, pointsSource: 'avatar-menu' };
}

/**
 * 抓一次额度数据。
 * 依赖：客户端已用目标账号登录，且带 --remote-debugging-port 在运行。
 * 失败不会抛给签到主流程（调用方 catch 后只记一句日志）。
 */
export async function captureFromCdp(port, name, logFn = () => {}) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(10000),
  });
  const targets = await listRes.json();
  const page = targets.find(
    (t) => t.type === 'page' && t.webSocketDebuggerUrl && !/devtools|chrome-extension/i.test(t.url || '')
  );
  if (!page) throw new Error('没有可抓额度数据的页面 target');

  const cdp = await CDP.open(page.webSocketDebuggerUrl);
  const bodies = new Map();
  try {
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const off = cdp.onEvent((msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const r = msg.params?.response;
      const kind = r && kindOf(r.url || '');
      if (kind && r.status === 200) bodies.set(msg.params.requestId, kind);
    });

    // 客户端在页面挂载时就请求额度；重载一次保证能抓到完整响应
    await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
    // 账单摘要是必需项；其余（账户资料/付费套餐）拿到多少算多少，
    // 不必为了等可能根本不会请求的免费套餐接口空耗 12 秒
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline && !bodies.has('summary')) await sleep(400);
    const tail = Date.now() + 1500;
    while (Date.now() < tail && bodies.size < WATCH.length) await sleep(300);

    const payloads = { summary: null, profile: null, paid: null, free: null };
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
    off();

    // 积分余额不在账单接口里，而在左下角头像面板；用同一个 CDP 连接读一次。
    let points = null;
    try {
      points = await readPointsFromPage(cdp, logFn);
    } catch (e) {
      logFn(`  ⚠ 积分余额读取失败：${e.message}`);
    }

    if (!payloads.summary && !payloads.profile && !points) {
      throw new Error('没有抓到账单/账户响应，也没读到头像面板的积分余额');
    }

    const s = parseSummary(payloads.summary);
    const p = payloads.profile ? parseAccountProfile(payloads.profile) : {};
    const expireAt = p.expireAt || parsePackageExpire(payloads.paid, payloads.free);
    const info = {
      name,
      port,
      uid: p.uid || '',
      left: s.left,
      total: s.total,
      packages: s.packages,
      plan: p.editionType || s.plan || (p.isPro ? 'pro' : ''),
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
