/**
 * 用真实 Chromium 跑一遍 readPointsFromPage：
 * 假页面复刻客户端的 shadow DOM + 头像触发器 + loading 态，验证能点到、能等到、能读对。
 *
 * 用法：node t-panel.mjs <debugPort>
 */
import { readPointsFromPage } from '../src/credits.mjs';

const port = Number(process.argv[2] || 5999);

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || '页面脚本异常');
    return r.result?.value;
  }
}

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) throw new Error('没有页面 target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener('open', r, { once: true });
  ws.addEventListener('error', j, { once: true });
});
const cdp = new CDP(ws);
await cdp.send('Runtime.enable');

// 保证从「菜单关闭」的初始状态开始测（上一次跑完可能留着弹层）
await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
await new Promise((r) => setTimeout(r, 300));

const logs = [];
const t0 = Date.now();
const got = await readPointsFromPage(cdp, (l) => logs.push(l));
console.log('结果:', JSON.stringify(got));
console.log('耗时:', Date.now() - t0, 'ms');
console.log('日志:', logs.join(' | ') || '(无)');

let fail = 0;
const eq = (name, a, b) => {
  const ok = a === b;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(a)}${ok ? '' : ` (期望 ${JSON.stringify(b)})`}`);
};
eq('points', got?.points, 721.53);
eq('raw', got?.pointsRaw, '721.53');
eq('user', got?.panelUser, '159****2566');
eq('plan', got?.panelPlan, '体验版');
eq('expiry', got?.panelExpiry, '');
eq('source', got?.pointsSource, 'avatar-menu');

// 账号对不上时必须拒绝，不能把 A 的余额记到 B 头上
const mismatch = await readPointsFromPage(cdp, () => {}, { expect: '159****9999' });
eq('mismatch->null', mismatch, null);

// 同一个面板再读一次（已展开时不应该重复点开失败）
const again = await readPointsFromPage(cdp, () => {}, { expect: '159****2566' });
eq('re-read points', again?.points, 721.53);

ws.close();
console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
process.exit(fail ? 1 : 0);
