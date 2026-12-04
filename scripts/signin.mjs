/**
 * WorkBuddy 每日签到 —— CDP 驱动版
 *
 * 原理：通过 Electron 的 DevTools 协议连到正在运行的客户端渲染进程，
 *       在页面上下文里按文本定位「签到 / 今日礼包 / 立即领取」并点击。
 *
 * 边界：不读取、不复制任何登录凭据；不调用任何私有 HTTP 接口；
 *       登录态全程留在客户端自身。
 *
 * 用法（本文件既是模块，也是命令行脚本）：
 *   node signin.mjs            正常签到
 *   node signin.mjs --probe    只探测，不点击，输出页面结构供诊断
 *   node signin.mjs --port 9222
 *
 * 模块用法（面板内直接调用，不再 spawn 子进程）：
 *   const { code } = await signIn({ port, onLog, signal });
 *
 * 为什么改成模块：单文件 exe（Node SEA）里根本没有 scripts/signin.mjs 这个文件，
 * 以前 `spawn(process.execPath, [SIGNIN, ...])` 会因为 cwd 不存在直接报 ENOENT，
 * 表现为「切号成功、页面也起来了，但每个账号都签到失败」。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 打包成 CJS 后 import.meta.url 为空，这里必须兜住 */
function selfFile() {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return '';
  }
}

// 由上层（checkin.mjs）通过环境变量指定统一日志目录
const LOG_DIR = (() => {
  if (process.env.WBAC_LOG_DIR) return process.env.WBAC_LOG_DIR;
  const self = selfFile();
  return self ? path.join(path.dirname(self), 'logs') : path.join(process.cwd(), 'logs');
})();

/* ---------------- 日志 ---------------- */

function makeLogger({ onLog, writeFile = true, dir = LOG_DIR } = {}) {
  const lines = [];
  const stamp = () => new Date().toLocaleString('zh-CN', { hour12: false });
  return {
    log(msg) {
      const line = `[${stamp()}] ${msg}`;
      lines.push(line);
      try {
        console.log(line);
      } catch {
        /* 无控制台（exe 无窗口）时忽略 */
      }
      try {
        onLog?.(line);
      } catch {
        /* 上层回调出错不能影响签到 */
      }
    },
    flush() {
      if (!writeFile || !lines.length) return;
      try {
        fs.mkdirSync(dir, { recursive: true });
        const d = new Date();
        const name = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.log`;
        fs.appendFileSync(path.join(dir, name), lines.join('\n') + '\n', 'utf8');
      } catch {
        /* 日志写失败不影响签到 */
      }
    },
  };
}

/* ---------------- 可中断的等待 ---------------- */

export function canceledError(message = '已停止') {
  return Object.assign(new Error(message), { canceled: true });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(canceledError());
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(canceledError());
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function ensureLive(signal) {
  if (signal?.aborted) throw canceledError();
}

/* ---------------- 最小 CDP 客户端 ---------------- */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.dead = false;
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }

  static async open(wsUrl, signal) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000);
      const cleanup = () => {
        clearTimeout(t);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(canceledError());
      };
      ws.addEventListener('open', () => {
        cleanup();
        resolve();
      });
      ws.addEventListener('error', () => {
        cleanup();
        reject(new Error('WebSocket 连接失败'));
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}, signal) {
    if (signal?.aborted) return Promise.reject(canceledError());
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, 15000);
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(t);
        reject(canceledError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, signal) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, signal);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || '页面脚本执行异常');
    }
    return r.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/* ---------------- 页面内注入的脚本片段 ---------------- */

// 通用工具：可见性判断 + 文本命中选择
const HELPERS = `
  // 块区排除：会话列表项 / 聊天正文 里也有「签到」等字样，绝不能点
  const __blocked = (el) => !!el.closest('.conversation-item, .conversation-list-content, .conversation-section-content, .cr-document, .cr-agent, .cr-user-content');

  // 更新提示区排除：左下角「新版本 5.12.3 / 重启更新」横幅属于客户端更新器，
  // 一旦被点到就会重启客户端（签到必然中断），所以整块拉黑，只认不点。
  const __updWords = ['重启更新', '立即更新', '马上更新', '更新并重启', '重启并更新', '立即升级', '新版本'];
  const __cls = (el) => {
    const c = el && el.className;
    if (!c) return '';
    return typeof c === 'string' ? c : String(c.baseVal || '');
  };
  const __isUpdater = (el) => {
    let cur = el;
    for (let i = 0; i < 3 && cur && cur.nodeType === 1; i++, cur = cur.parentElement) {
      if (/update|upgrad/i.test(__cls(cur))) return true;
      const t = (cur.innerText || cur.textContent || '').replace(/\\s+/g, '');
      if (t && t.length <= 60 && __updWords.some((w) => t.includes(w))) return true;
    }
    return false;
  };

  // 穿透 shadow DOM：签到气泡（.daily-checkin > .wb-slot）的内容全在 shadow root 里，
  // document.querySelectorAll 完全看不到 —— 这是 11-20 / 11-21 两天都找不到入口的根因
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
  const __all = (sel) => {
    const out = [];
    for (const r of __roots()) for (const el of r.querySelectorAll(sel)) out.push(el);
    return out;
  };
  const __allText = () => {
    let s = '';
    for (const r of __roots()) {
      const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => {
          const p = n.parentElement;
          if (!p) return NodeFilter.FILTER_REJECT;
          if (p.closest('style,script')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let n;
      while ((n = w.nextNode())) s += n.nodeValue + ' ';
    }
    return s.replace(/\\s+/g, ' ').trim();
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
  const __text = (el) => {
    const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    const a = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || '')) || '';
    return (t + ' ' + a).trim();
  };
`;

// 扫描：返回所有命中关键词的可见元素（按文本长度升序，越短越像按钮本体）
const scanExpr = (keywords) => `
(() => {
  ${HELPERS}
  const kws = ${JSON.stringify(keywords)};
  const out = [];
  for (const el of __all('button,a,div,span,li,section,svg,img,p')) {
    if (__blocked(el) || __isUpdater(el)) continue;
    if (!__vis(el)) continue;
    const t = __text(el);
    if (!t) continue;
    const k = kws.find((k) => t.includes(k));
    if (!k) continue;
    const r = el.getBoundingClientRect();
    out.push({
      kw: k,
      tag: el.tagName.toLowerCase(),
      text: t.slice(0, 60),
      len: t.length,
      area: Math.round(r.width * r.height),
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      cls: String(el.className || '').slice(0, 70),
    });
  }
  out.sort((a, b) => a.len - b.len || a.area - b.area);
  return out.slice(0, 40);
})()
`;

// 点击：用命中元素里最像可点按钮的那个（文本最短），并做事件兼容
const clickExpr = (keywords) => `
(() => {
  ${HELPERS}
  const kws = ${JSON.stringify(keywords)};
  const cands = [];
  for (const el of __all('button,a,div,span,li,section,p')) {
    if (__blocked(el) || __isUpdater(el)) continue;
    if (!__vis(el)) continue;
    const t = __text(el);
    if (!t) continue;
    const kw = kws.find((k) => t.includes(k));
    if (!kw) continue;
    const r = el.getBoundingClientRect();
    // 文本与关键词完全相等者优先，其次越短越像按钮本体
    const exact = t === kw ? 0 : 1;
    cands.push({ el, len: t.length, exact, area: r.width * r.height, t });
  }
  if (!cands.length) return { ok: false, reason: 'no-match' };
  cands.sort((a, b) => a.exact - b.exact || a.len - b.len || a.area - b.area);
  const { el, t } = cands[0];
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const fire = (type, Ctor) => {
    const ev = new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy });
    el.dispatchEvent(ev);
  };
  try {
    fire('pointerdown', PointerEvent);
    fire('mousedown', MouseEvent);
    fire('pointerup', PointerEvent);
    fire('mouseup', MouseEvent);
    // 只点一次：以前 dispatch('click') + el.click() 会连点两下，
    // 对「头像/菜单」这种开关型元素等于开了又关，等于没点
    if (typeof el.click === 'function') el.click();
    else fire('click', MouseEvent);
  } catch (e) {
    return { ok: false, reason: 'dispatch-error: ' + e.message, text: t };
  }
  return { ok: true, text: t.slice(0, 60), tag: el.tagName.toLowerCase() };
})()
`;

// 兜底：签到入口常藏在「左下角头像 → 账户菜单」里，先把菜单点开
const avatarExpr = `
(() => {
  ${HELPERS}
  const sels = [
    '[class*="avatar" i]',
    '[id*="avatar" i]',
    '[aria-label*="头像"]',
    '[title*="头像"]',
    '[aria-label*="账户"]',
    '[aria-label*="账号"]',
  ];
  const cands = [];
  for (const s of sels) {
    for (const el of __all(s)) {
      if (__blocked(el) || __isUpdater(el) || !__vis(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 120 || r.height > 120) continue; // 头像应该是个小圆块
      cands.push({ el, sel: s, area: r.width * r.height, r });
    }
  }
  if (!cands.length) return { ok: false, reason: 'no-avatar' };
  cands.sort((a, b) => a.area - b.area);
  const { el, sel, r } = cands[0];
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const fire = (type, Ctor) => {
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy }));
  };
  try {
    fire('pointerdown', PointerEvent);
    fire('mousedown', MouseEvent);
    fire('pointerup', PointerEvent);
    fire('mouseup', MouseEvent);
    // 同样只点一次，避免开/关菜单被连点两下
    if (typeof el.click === 'function') el.click();
    else fire('click', MouseEvent);
  } catch (e) {
    return { ok: false, reason: 'dispatch-error: ' + e.message };
  }
  return { ok: true, sel, text: __text(el).slice(0, 30) };
})()
`;

// 完成态词表：与 KEY_DONE 共用，避免两处不一致
// （11-21 就是因为这里漏了「领取成功」，把一次真实成功的领取判成「未确认」）
export const DONE_WORDS = [
  '已领取',
  '领取成功',
  '明日再来',
  '明天再来',
  '今天已领',
  '今日已领',
  '已签到',
  '已签到成功',
  '今日已签到',
];

// 结果判定：页面上是否已出现「已领取 / 领取成功 / 明日再来」
const stateExpr = `(() => {
  ${HELPERS}
  const all = __allText();
  const doneWords = ${JSON.stringify(DONE_WORDS)};
  const done = doneWords.find((w) => all.includes(w)) || null;
  return { done, hasBody: all.length > 0, bodyHead: all.replace(/\\s+/g, ' ').slice(0, 200) };
})()
`;

// 客户端更新提示检测（只检测、只上报，绝不点击）
const updaterExpr = `(() => {
  ${HELPERS}
  for (const el of __all('div,span,button,p,a')) {
    if (!__vis(el) || !__isUpdater(el)) continue;
    const t = __text(el);
    if (!t || t.length > 40) continue;
    if (!__updWords.some((w) => t.includes(w))) continue;
    return { shown: true, text: t.slice(0, 40) };
  }
  return { shown: false };
})()
`;

/* ---------------- 主流程 ---------------- */

// 关键词表
// 注意：绝不能用裸「签到」——侧边栏里就有叫「WorkBuddy 每日自动签到」的会话，
// 2026-11-20 12:45 那次就是被它顶替，点开了会话而不是签到面板。
const KEY_OPEN = ['Buddy加油站', '加油站', '签到领积分', '今日礼包', '每日签到'];
const KEY_CLAIM = ['立即领取', '立即签', '领取今日', '领取'];
const KEY_DONE = DONE_WORDS;

async function targets(port) {
  // 20 秒：客户端冷启动时 DevTools 的 HTTP 线程可能还在忙，
  // 5 秒会把它误判成「没以调试模式启动」（实测出现 "aborted due to timeout"）
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(20000) });
  const list = await res.json();
  return list.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      !/devtools|chrome-extension/i.test(t.url || '')
  );
}

async function runOnPage(t, ctx) {
  const { log, signal, probe } = ctx;
  const client = await CDP.open(t.webSocketDebuggerUrl, signal);
  try {
    await client.send('Runtime.enable').catch(() => {});

    const label = `${t.title || '(无标题)'} | ${(t.url || '').slice(0, 80)}`;
    log(`→ 检查页面: ${label}`);

    const state0 = await client.eval(stateExpr, signal);
    if (!state0 || !state0.hasBody) {
      log('  页面无内容，跳过');
      return { status: 'skip' };
    }

    // 更新提示：只记录，不点。用户明确表示不更新，任何「重启更新」都不能碰。
    const upd = await client.eval(updaterExpr, signal).catch(() => null);
    if (upd?.shown) {
      log(`  检测到客户端更新提示「${upd.text}」，已忽略（按设置不更新，不会点它）`);
    }

    if (state0.done) {
      log(`  已处于完成态（命中「${state0.done}」），无需签到`);
      return { status: 'already' };
    }

    if (probe) {
      const found = await client.eval(scanExpr([...KEY_OPEN, ...KEY_CLAIM]), signal);
      log(`  探测命中 ${found.length} 个元素：`);
      for (const f of found.slice(0, 15)) {
        log(`    · [${f.kw}] <${f.tag}> "${f.text}" ${f.area}px² @(${f.x},${f.y})`);
      }
      log(`  页面可见文本开头: ${state0.bodyHead}`);
      return { status: 'probe' };
    }

    // 第一步：左下角签到气泡当前就停在签到页时，直接点「立即领取」
    let claim = await client.eval(clickExpr(KEY_CLAIM), signal);

    // 签到页在气泡轮播里，且常被广告页占位：逐个点圆点切页，直到出现「立即领取」
    // （实测 4 页：①立即领取=签到页 ②立即使用 ③查看详情 ④立即前往）
    if (!claim?.ok) {
      const nDots = await client.eval(`(() => { ${HELPERS} return __all('button.dot').length; })()`, signal);
      if (nDots > 0) log(`  气泡轮播共 ${nDots} 页，逐页找签到页…`);
      for (let i = 0; i < Math.min(nDots || 0, 6); i++) {
        ensureLive(signal);
        const clicked = await client.eval(
          `(() => { ${HELPERS} const d = __all('button.dot')[${i}]; if (!d) return false; d.click(); return true; })()`,
          signal
        );
        if (!clicked) break;
        await sleep(900, signal);
        claim = await client.eval(clickExpr(KEY_CLAIM), signal);
        if (claim?.ok) {
          log(`  第 ${i + 1} 页是签到页`);
          break;
        }
      }
    }

    // 没找到就先把加油站卡片点开，再找领取按钮
    if (!claim?.ok) {
      const open = await client.eval(clickExpr(KEY_OPEN), signal);
      if (open?.ok) log(`  已点击入口: "${open.text}"`);
      await sleep(1500, signal);
      claim = await client.eval(clickExpr(KEY_CLAIM), signal);

      // 入口藏在「左下角头像 → 账户菜单」里：点开头像再试一轮
      if (!claim?.ok) {
        const av = await client.eval(avatarExpr, signal);
        if (av?.ok) {
          log(`  入口未直接可见，已点开头像菜单（${av.sel}）`);
          await sleep(1200, signal);
          const open2 = await client.eval(clickExpr(KEY_OPEN), signal);
          if (open2?.ok) log(`  已点击入口: "${open2.text}"`);
          await sleep(1200, signal);
          claim = await client.eval(clickExpr(KEY_CLAIM), signal);
        } else if (!open?.ok) {
          log('  未找到「Buddy加油站」入口，也没找到头像菜单');
        }
      }
    }

    if (claim?.ok) log(`  已点击领取: "${claim.text}"`);
    else log('  未找到「立即领取」，可能已领过或面板结构变化');

    await sleep(1800, signal);

    // 第三步：验证
    const state1 = await client.eval(stateExpr, signal);
    if (state1?.done) {
      log(`  ✓ 签到完成，页面状态命中「${state1.done}」`);
      return { status: 'success', evidence: state1.done };
    }

    // 再等一轮，有些弹窗有动画
    await sleep(2000, signal);
    const state2 = await client.eval(stateExpr, signal);
    if (state2?.done) {
      log(`  ✓ 签到完成，页面状态命中「${state2.done}」`);
      return { status: 'success', evidence: state2.done };
    }

    // 兜底验证：点过「立即领取」后按键消失（签到页被消费、轮播也少一页），同样算成功
    // —— 提示文案可能是短暂的 toast，等我们回来查时已经消失
    if (claim?.ok) {
      const gone = await client.eval(
        `(() => { ${HELPERS} return !__all('button').some((b) => /立即领取/.test(b.textContent || '')); })()`,
        signal
      );
      if (gone) {
        log('  ✓ 签到完成（「立即领取」按钮已消失，签到页已被消费）');
        return { status: 'success', evidence: 'claim-button-gone' };
      }
    }

    log(`  ⚠ 未能确认签到结果。当前页面文本: ${state2?.bodyHead || '(空)'}`);
    return { status: 'unknown' };
  } finally {
    client.close();
  }
}

/**
 * 在指定调试端口上完成一次签到。
 *
 * @param {object} opts
 * @param {number} opts.port      调试端口
 * @param {boolean} [opts.probe]  只探测不点击
 * @param {Function} [opts.onLog] 逐行日志回调（面板用它实时显示）
 * @param {AbortSignal} [opts.signal] 中止信号：面板「停止」按钮用它立刻中断
 * @param {number} [opts.timeoutMs] 总超时
 * @returns {Promise<{code:number, status:string, results:Array}>}
 *          code: 0=签到成功 4=今日已领 1=结果不明 2=连不上端口 3=没有可用页面
 */
export async function signIn(opts = {}) {
  const { port = 9222, probe = false, onLog, signal, timeoutMs = 180000, logDir } = opts;
  const { log, flush } = makeLogger({ onLog, dir: logDir || LOG_DIR });

  // 总超时：单独一个 controller，和外部中止信号合并
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const merged = (() => {
    if (!signal) return deadline.signal;
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, deadline.signal]);
    // 退路：手动转发
    const ctl = new AbortController();
    const fwd = () => ctl.abort();
    signal.addEventListener('abort', fwd, { once: true });
    deadline.signal.addEventListener('abort', fwd, { once: true });
    return ctl.signal;
  })();

  try {
    log('========== WorkBuddy 自动签到开始 ==========');
    if (probe) log('模式: 仅探测（不点击）');

    let list = null;
    let lastErr = null;
    for (let i = 0; i < 2; i++) {
      ensureLive(signal);
      try {
        list = await targets(port);
        break;
      } catch (e) {
        lastErr = e;
        if (i === 0) {
          log(`连接调试端口 ${port} 失败（${e.message}），2 秒后重试…`);
          await sleep(2000, merged);
        }
      }
    }

    if (!list) {
      log(`✗ 无法连接调试端口 ${port}：${lastErr?.message || '未知错误'}`);
      log('  可能原因：① 客户端没有以调试模式启动；② 客户端启动后自行退出（例如在装自动更新），页面从未创建。');
      return { code: 2, status: 'no-port', results: [] };
    }

    if (!list.length) {
      log('✗ 调试端口可用，但没有找到可操作的页面');
      return { code: 3, status: 'no-page', results: [] };
    }

    log(`发现 ${list.length} 个页面目标`);

    const results = [];
    for (const t of list) {
      ensureLive(signal);
      try {
        results.push({ target: t.title, ...(await runOnPage(t, { log, signal: merged, probe })) });
      } catch (e) {
        if (e?.canceled) throw e;
        log(`  页面处理异常: ${e.message}`);
        results.push({ target: t.title, status: 'error', error: e.message });
      }
    }

    // 退出码约定：0=本次签到成功  4=今天本来就已领过  1=结果不明  2/3=连接或页面问题
    const success = results.some((r) => r.status === 'success');
    const already = results.some((r) => r.status === 'already');

    if (!probe) {
      if (success) log('========== 结束：签到成功 ==========');
      else if (already) log('========== 结束：今日已领过，无需重复 ==========');
      else log('========== 结束：未能确认签到，请查看上方日志 ==========');
    }

    const code = probe ? 0 : success ? 0 : already ? 4 : 1;
    return { code, status: success ? 'success' : already ? 'already' : 'unknown', results };
  } catch (e) {
    if (e?.canceled) {
      // 区分「手动停止」和「单账号超时」：前者要中断整个任务，后者只算这个账号未确认
      if (signal?.aborted) {
        log('⏹ 签到已被手动中止');
        throw canceledError();
      }
      log(`⏹ 本次签到超时（${Math.round(timeoutMs / 1000)} 秒），按「未确认」处理`);
      return { code: 1, status: 'timeout', results: [] };
    }
    log(`✗ 未捕获异常: ${e?.stack || e?.message || e}`);
    return { code: 1, status: 'error', results: [] };
  } finally {
    clearTimeout(timer);
    flush();
  }
}

/* ---------------- 命令行入口 ---------------- */

const isCli = (() => {
  if (process.env.WBAC_SIGNIN_MODULE === '1') return false;
  const self = selfFile();
  if (!self || !process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(self);
  } catch {
    return false;
  }
})();

if (isCli) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--port');
  signIn({
    port: i >= 0 && args[i + 1] ? Number(args[i + 1]) : 9222,
    probe: args.includes('--probe'),
    onLog: () => {}, // CLI 下 makeLogger 已经打到 stdout
  })
    .then((r) => process.exit(r.code))
    .catch(() => process.exit(1));
}
