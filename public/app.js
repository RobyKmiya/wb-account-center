/* WorkBuddy Account Center — 前端逻辑（无框架） */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const LABELS = {
  queued: '排队中',
  running: '进行中',
  success: '已签到',
  already: '今日已领',
  unconfirmed: '待确认',
  failed: '失败',
  skipped: '已跳过',
};

const state = {
  status: null,
  settings: null,
  accounts: [],
  job: null,
  history: null,
  ledger: null,
  fileLogs: [],
  tab: 'overview',
};

let pollTimer = null;
let toastTimer = null;
let lastJobRunning = false;
let lastAccountsJson = '';
let cleared = { jobId: null, index: 0 };

/* ---------------- 工具 ---------------- */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function hue(str) {
  let h = 0;
  for (const c of String(str)) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtPoints(n) {
  return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const hasPoints = (c) =>
  !!c && c.points !== null && c.points !== undefined && Number.isFinite(Number(c.points));

function fmtCredits(a) {
  const c = a?.credits;
  if (!c || (!c.hasData && !hasPoints(c))) {
    return '<div class="acc-credits pending">积分余额 / 额度：签到后自动抓取</div>';
  }
  const parts = [];
  if (hasPoints(c)) {
    parts.push(`<span>积分余额 <b class="points">${fmtPoints(c.points)}</b></span>`);
  }
  if (c.hasData) {
    const hasQuota = c.left !== null && c.left !== undefined && Number.isFinite(Number(c.left));
    if (hasQuota) {
      const left = Number(c.left) || 0;
      const total = Number(c.total) || 0;
      parts.push(`<span>额度 <b>${left.toLocaleString()}</b>${total ? ` / ${total.toLocaleString()}` : ''}</span>`);
    }
    const exp = c.expireAt ? new Date(c.expireAt) : null;
    if (exp && !Number.isNaN(exp.getTime())) {
      const expText = `${exp.getFullYear()}-${String(exp.getMonth() + 1).padStart(2, '0')}-${String(exp.getDate()).padStart(2, '0')}`;
      parts.push(`<span>到期 <b>${esc(expText)}</b></span>`);
    }
  }
  const upd = c.updatedAt ? fmtDate(c.updatedAt) : '';
  if (upd) parts.push(`<span>${esc(upd)} 更新</span>`);
  return `<div class="acc-credits">${parts.join('<span class="sep">·</span>')}</div>`;
}

function badgeClass(s) {
  if (s === 'success' || s === 'already') return 'ok';
  if (s === 'failed') return 'bad';
  if (s === 'running' || s === 'unconfirmed') return 'warn';
  return 'muted';
}

async function api(path, body) {
  let r;
  try {
    r = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // 面板服务被连带关掉时，浏览器只会给一句 Failed to fetch
    throw new Error('OFFLINE');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) throw new Error(data.error || `请求失败 (${r.status})`);
  return data;
}

function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = `toast ${type}`;
  }, 3600);
}

function confirmBox({ title, text, okText = '确定', danger = false }) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-mask"><div class="modal">
      <h3>${esc(title)}</h3><p>${esc(text)}</p>
      <div class="modal-actions">
        <button class="btn ghost" data-x="0">取消</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" data-x="1">${esc(okText)}</button>
      </div></div></div>`;
    const close = (v) => {
      root.innerHTML = '';
      resolve(v);
    };
    root.querySelector('[data-x="0"]').onclick = () => close(false);
    root.querySelector('[data-x="1"]').onclick = () => close(true);
    root.querySelector('.modal-mask').onclick = (e) => {
      if (e.target.classList.contains('modal-mask')) close(false);
    };
  });
}

function promptBox({ title, text, placeholder = '', value = '' }) {
  return new Promise((resolve) => {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-mask"><div class="modal">
      <h3>${esc(title)}</h3><p>${esc(text)}</p>
      <input class="input" id="mpInput" maxlength="30" placeholder="${esc(placeholder)}" value="${esc(value)}">
      <div class="modal-actions">
        <button class="btn ghost" data-x="0">取消</button>
        <button class="btn primary" data-x="1">确定</button>
      </div></div></div>`;
    const input = root.querySelector('#mpInput');
    input.focus();
    const close = (v) => {
      root.innerHTML = '';
      resolve(v);
    };
    root.querySelector('[data-x="0"]').onclick = () => close(null);
    root.querySelector('[data-x="1"]').onclick = () => close(input.value.trim() || null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter') close(input.value.trim() || null);
      if (e.key === 'Escape') close(null);
    };
    root.querySelector('.modal-mask').onclick = (e) => {
      if (e.target.classList.contains('modal-mask')) close(null);
    };
  });
}

/* ---------------- 渲染 ---------------- */

function renderStatus() {
  const s = state.status;
  if (!s) return;
  $('#sideDot').className = `dot ${s.running ? 'on' : 'off'}`;
  $('#sideStatus').textContent = s.running ? '客户端运行中' : '客户端已退出';
  $('#verText').textContent = `v${s.version}`;

  const accounts = state.accounts.filter((a) => !a.isBackup);
  const done = accounts.filter((a) => a.today && ['success', 'already'].includes(a.today.status)).length;
  $('#statAccounts').textContent = accounts.length;
  $('#statAccountsHint').textContent = state.accounts.some((a) => a.isBackup) ? '不含备份账号' : '本机快照';
  $('#statDone').textContent = `${done}/${accounts.length}`;
  $('#statDoneHint').textContent = done === accounts.length && accounts.length ? '今日全部完成' : '等待签到';
  $('#statRunning').textContent = s.running ? '运行中' : '已退出';
  $('#statPort').textContent =
    s.config?.dynamicPort === false ? String(s.config?.debugPort ?? '—') : '自动分配';

  const withPoints = accounts.filter((a) => hasPoints(a.credits));
  const withQuota = accounts.filter((a) => a.credits?.hasData);
  if (withPoints.length) {
    const sum = withPoints.reduce((n, a) => n + Number(a.credits.points), 0);
    $('#statCredits').textContent = fmtPoints(sum);
    $('#statCreditsHint').textContent = `${withPoints.length}/${accounts.length} 个账号 · 签到后更新`;
  } else if (withQuota.length) {
    const sum = withQuota.reduce((n, a) => n + (Number(a.credits.left) || 0), 0);
    $('#statCredits').textContent = sum.toLocaleString();
    $('#statCreditsHint').textContent = `${withQuota.length}/${accounts.length} 个账号 · 额度（非积分余额）`;
  } else {
    $('#statCredits').textContent = '—';
    $('#statCreditsHint').textContent = '签到后自动抓取';
  }

  const btn = $('#launchBtn');
  if (s.running) {
    btn.textContent = '退出客户端';
    btn.className = 'btn ghost';
  } else {
    btn.textContent = '启动客户端';
    btn.className = 'btn primary';
  }
}

function accountCard(a) {
  const initial = (a.nickname || a.name).slice(0, 1).toUpperCase();
  const today = a.today
    ? `<span class="badge ${badgeClass(a.today.status)}">${LABELS[a.today.status] || a.today.status}</span>`
    : `<span class="badge muted">今日未签</span>`;
  return `<article class="account ${a.isBackup ? 'backup' : ''}" data-name="${esc(a.name)}">
    <div class="acc-head">
      <div class="avatar" style="--h:${hue(a.uid || a.name)}">${esc(initial)}</div>
      <div class="acc-title">
        <div class="acc-name">${esc(a.nickname || a.name)}${a.active ? '<span class="badge active">当前</span>' : ''}</div>
        <div class="acc-sub">UID ${esc((a.uid || '').slice(0, 8) || '未知')}… · ${esc(a.sizeText)}</div>
      </div>
      ${today}
    </div>
    <div class="acc-meta">
      <span class="pill ${a.hasSession ? 'ok' : 'warn'}">${a.hasSession ? '客户端登录态 ✓' : '缺少客户端登录态'}</span>
      <span class="pill ${a.hasAuth !== false ? 'ok' : 'warn'}">${a.hasAuth !== false ? 'daemon 登录态 ✓' : '缺 .auth（切换会被弹回）'}</span>
      <span>${esc(fmtDate(a.mtime))}</span>
      ${a.isBackup ? '<span class="pill backup">备份</span>' : ''}
    </div>
    ${fmtCredits(a)}
    <div class="acc-actions">
      <button class="btn sm" data-act="switch">切换</button>
      <button class="btn sm ghost" data-act="checkin" ${a.isBackup ? 'disabled' : ''}>签到</button>
      <button class="btn sm danger" data-act="delete">删除</button>
    </div>
  </article>`;
}

function emptyBox(text) {
  return `<div class="empty">${esc(text)}</div>`;
}

function renderAccounts(force = false) {
  const json = JSON.stringify(state.accounts);
  if (!force && json === lastAccountsJson) return;
  lastAccountsJson = json;

  const normal = state.accounts.filter((a) => !a.isBackup);
  const overview = $('#overviewAccounts');
  overview.innerHTML = normal.length
    ? normal.slice(0, 6).map(accountCard).join('')
    : emptyBox('还没有账号快照。先退出 WorkBuddy，再点「捕获当前账号」。');

  $('#allAccounts').innerHTML = state.accounts.length
    ? state.accounts.map(accountCard).join('')
    : emptyBox('暂无快照');
  $('#accountCount').textContent = `共 ${state.accounts.length} 个快照`;
}

function renderJob() {
  const job = state.job;
  const existing = $('#jobDock');
  const stopBtn = $('#checkinStopBtn');

  if (!job || !job.running) {
    if (existing) existing.remove();
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.textContent = '停止';
    }
    if (lastJobRunning) {
      lastJobRunning = false;
      const results = job?.results || {};
      const what = job?.mode === 'credits' ? '余额抓取' : '签到';
      const ok = Object.values(results).filter((v) => v === 'success' || v === 'already').length;
      const total = Object.keys(results).length;
      if (job?.status === 'canceled') {
        toast(total ? `${what}已中止：${ok}/${total} 成功` : `${what}已中止`, '');
      } else {
        toast(total ? `${what}任务完成：${ok}/${total} 成功` : `${what}任务已结束`, ok === total ? 'ok' : '');
      }
      refresh();
    }
    return;
  }

  lastJobRunning = true;
  const canceling = job.status === 'canceling';
  if (stopBtn) {
    stopBtn.disabled = false;
    stopBtn.textContent = canceling ? '正在停止…' : job.mode === 'credits' ? '停止抓取' : '停止签到';
  }

  const dock = existing || document.createElement('div');
  if (!existing) {
    dock.id = 'jobDock';
    dock.className = 'job-dock';
    // innerHTML 每次轮询都重建，所以点击事件挂在外层（属性不会丢）
    dock.onclick = (ev) => {
      if (ev.target.closest('#jobStopBtn')) stopJob();
    };
    document.body.appendChild(dock);
  }

  const vals = Object.values(job.results || {});
  const finished = vals.filter((v) => ['success', 'already', 'failed', 'unconfirmed', 'skipped'].includes(v)).length;
  const pct = job.total ? Math.round((finished / job.total) * 100) : 0;
  const logs = (job.logs || []).slice(-5);

  const isCredits = job.mode === 'credits';
  const jobTitle = canceling
    ? '正在停止…'
    : isCredits
      ? '正在抓取全部账号余额'
      : job.mode === 'all'
        ? '正在签到全部账号'
        : '正在签到单个账号';

  dock.innerHTML = `<div class="job-head">
      <div>
        <div class="job-title">${jobTitle}</div>
        <div class="job-sub">${finished}/${job.total} 完成${job.current ? ` · 当前：${esc(job.current)}` : ''}</div>
      </div>
      <div class="row-gap">
        <span class="badge ${canceling ? 'warn' : 'running'}">${canceling ? '停止中' : '运行中'}</span>
        <button class="btn danger sm" id="jobStopBtn" title="${canceling ? '再点一次：连「恢复原账号」也跳过' : '立即中断签到'}">${canceling ? '跳过恢复' : '停止'}</button>
      </div>
    </div>
    <div class="progress"><div class="bar" style="width:${pct}%"></div></div>
    <div class="job-log">${logs.map((l) => `<div>${esc(l)}</div>`).join('') || '<div>准备中…</div>'}</div>`;
}

/** 中止正在跑的签到：第一次立即中断，第二次连恢复原账号也跳过 */
async function stopJob() {
  try {
    const r = await api('/api/checkin/cancel', {});
    toast(r.second ? '已改为跳过恢复原账号' : '已发出停止指令，正在中断…', r.second ? '' : 'ok');
    refresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

function visibleLogs() {
  const logs = state.job?.logs || [];
  if (cleared.jobId === state.job?.id) return logs.slice(cleared.index);
  return logs;
}

function renderConsole() {
  const el = $('#console');
  if (!el) return;
  const lines = [...visibleLogs()];
  if (state.fileLogs.length) {
    lines.push('', '—— 文件日志（今日） ——', ...state.fileLogs);
  }
  el.innerHTML = lines.length
    ? lines
        .map((l) => {
          const cls = /✓|成功|已恢复/.test(l) ? 'ok' : /✗|失败|错误|异常/.test(l) ? 'err' : '';
          return `<div class="${cls}">${esc(l)}</div>`;
        })
        .join('')
    : '<div class="muted">暂无日志。执行签到后会在这里实时显示。</div>';
  el.scrollTop = el.scrollHeight;
}

function renderTodayTable() {
  const accounts = state.accounts.filter((a) => !a.isBackup);
  const box = $('#todayTable');
  if (!accounts.length) {
    box.innerHTML = emptyBox('还没有可签到的账号');
    return;
  }
  const rows = accounts
    .map((a) => {
      const t = a.today;
      return `<tr>
        <td><strong>${esc(a.nickname || a.name)}</strong><div class="muted small">UID ${esc((a.uid || '').slice(0, 8) || '—')}…</div></td>
        <td><span class="badge ${t ? badgeClass(t.status) : 'muted'}">${t ? LABELS[t.status] || t.status : '未签到'}</span></td>
        <td class="muted">${t ? esc(fmtDate(t.at)) : '—'}</td>
        <td class="right"><button class="btn sm ghost" data-row-checkin="${esc(a.name)}">单独签到</button></td>
      </tr>`;
    })
    .join('');
  box.innerHTML = `<table class="tbl">
    <thead><tr><th>账号</th><th>今日状态</th><th>最后执行</th><th class="right">操作</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function renderHistory() {
  const box = $('#historyList');
  const hist = state.history?.history || [];
  if (!hist.length) {
    box.innerHTML = emptyBox('还没有签到记录');
    return;
  }
  box.innerHTML = hist
    .slice(0, 14)
    .map((h) => {
      const chips = Object.entries(h.accounts || {})
        .map(
          ([name, rec]) =>
            `<span class="chip"><span class="badge ${badgeClass(rec.status)}">${LABELS[rec.status] || rec.status}</span>${esc(name)}</span>`
        )
        .join('');
      return `<div class="history-row"><span class="history-date">${esc(h.date)}</span><div class="row-gap" style="flex-wrap:wrap">${chips}</div></div>`;
    })
    .join('');
}

function renderLedger() {
  const box = $('#ledgerList');
  if (!box) return;
  const days = state.ledger?.days || {};
  const dates = Object.keys(days).sort().reverse();
  if (!dates.length) {
    box.innerHTML = emptyBox('还没有积分余额记录。跑一次签到后会自动按账号、按天记下来。');
    return;
  }
  const histories = state.history?.history || [];
  const statusOf = (date, name) => histories.find((h) => h.date === date)?.accounts?.[name];

  box.innerHTML = dates
    .slice(0, 30)
    .map((date) => {
      const rows = Object.entries(days[date] || {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, r]) => {
          const delta = Number.isFinite(Number(r.delta)) ? Number(r.delta) : null;
          const deltaText = delta === null ? '—' : `${delta > 0 ? '+' : ''}${fmtPoints(delta)}`;
          const cls = delta === null ? '' : delta > 0 ? 'up' : delta < 0 ? 'down' : '';
          const st = statusOf(date, name);
          return `<tr>
            <td><strong>${esc(r.name || name)}</strong></td>
            <td>${st ? `<span class="badge ${badgeClass(st.status)}">${LABELS[st.status] || st.status}</span>` : '<span class="badge muted">未签到</span>'}</td>
            <td class="right">${Number.isFinite(Number(r.firstBalance)) ? fmtPoints(r.firstBalance) : '—'}</td>
            <td class="right"><strong>${hasPoints(r) ? fmtPoints(r.balance) : '—'}</strong></td>
            <td class="right"><span class="delta ${cls}">${deltaText}</span></td>
            <td class="right">${r.left !== null && r.left !== undefined && Number.isFinite(Number(r.left)) ? Number(r.left).toLocaleString() : '—'}</td>
            <td class="muted">${fmtDate(r.at)}</td>
          </tr>`;
        })
        .join('');
      const count = Object.keys(days[date] || {}).length;
      return `<div class="ledger-day">
        <div class="ledger-day-head">${esc(date)} <span class="muted small">${count} 个账号</span></div>
        <table class="tbl">
          <thead><tr><th>账号</th><th>签到</th><th class="right">当日首次</th><th class="right">最新余额</th><th class="right">较前一日</th><th class="right">剩余额度</th><th>更新</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    })
    .join('');
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  const rows = [
    ['版本', s.version],
    ['Node', s.node],
    ['平台', s.platform],
    ['客户端路径', s.exe],
    ['客户端存在', s.exeExists ? '是' : '否'],
    ['账号目录', s.vaultDir],
    ['服务地址', `${s.host}:${s.port}`],
    ['调试端口', s.checkin?.dynamicPort === false ? String(s.checkin?.debugPort) : `自动分配（兜底 ${s.checkin?.debugPort}）`],
    ['签到后恢复', s.checkin?.restoreAfterRun ? '是' : '否'],
  ];
  $('#settingsTable').innerHTML = rows
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');

  const node = s.nodeExe || 'node';
  const script = `${s.appDir || ''}\\src\\cli-checkin.mjs`;
  $('#schedCmd').textContent = `schtasks /Create /TN "WorkBuddy每日签到" /TR "\\"${node}\\" \\"${script}\\"" /SC DAILY /ST 09:00 /F`;
}

function renderAll(forceAccounts = false) {
  renderStatus();
  renderAccounts(forceAccounts);
  renderJob();
  renderTodayTable();
  renderHistory();
  renderLedger();
  renderConsole();
  renderSettings();
}

/* ---------------- 数据刷新 ---------------- */

async function refresh() {
  try {
    const [status, accounts, job, history, ledger] = await Promise.all([
      api('/api/status'),
      api('/api/accounts'),
      api('/api/job'),
      api('/api/history'),
      api('/api/ledger'),
    ]);
    state.status = status;
    state.accounts = accounts;
    state.job = job;
    state.history = history;
    state.ledger = ledger;
    renderAll();
  } catch (e) {
    $('#sideDot').className = 'dot off';
    $('#sideStatus').textContent = '面板未响应';
  }
  schedule();
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refresh, state.job?.running ? 1200 : 5000);
}

async function loadSettings() {
  try {
    state.settings = await api('/api/settings');
    renderSettings();
  } catch {
    /* ignore */
  }
}

/* ---------------- 操作 ---------------- */

const STEP_LABELS = {
  queued: '排队中…',
  quitting: '正在退出客户端…',
  capturing: '正在保存账号快照…',
  switching: '正在切换账号…',
  launching: '正在启动客户端…',
  restarting: '正在恢复面板服务…',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function friendly(e) {
  const msg = String(e?.message || e);
  if (msg === 'OFFLINE') return '面板服务已断开，请重新启动面板后再试';
  return msg;
}

/** 等待后台工作进程完成；期间面板服务可能被 WorkBuddy 带走，需要容忍短暂断连 */
async function waitAction(timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let offline = 0;
  let lastStep = '';

  while (Date.now() < deadline) {
    try {
      const j = await api('/api/action/status');
      offline = 0;
      if (j.status === 'done') return j;
      if (j.status === 'failed') throw new Error(j.error || '操作失败');
      if (j.step && j.step !== lastStep) {
        lastStep = j.step;
        if (STEP_LABELS[j.step]) toast(STEP_LABELS[j.step]);
      }
    } catch (e) {
      if (e.message === 'OFFLINE') {
        offline++;
        if (offline === 1) toast('面板服务正在重启，稍等一下…');
        if (offline > 40) throw new Error('面板服务未恢复，请重新启动面板');
      } else {
        throw e;
      }
    }
    await sleep(800);
  }
  throw new Error('操作超时，请查看日志');
}

async function runAction(action, payload = {}) {
  const endpoints = {
    quit: '/api/app/quit',
    capture: '/api/accounts/capture',
    switch: '/api/accounts/switch',
  };
  await api(endpoints[action], payload);
  return waitAction();
}

async function captureFlow(presetName) {
  const name = presetName || (await promptBox({
    title: '捕获当前账号',
    text: '当前登录的是哪个账号？给它起个名字（如：主号、工作号）。捕获过程会自动退出客户端。',
    placeholder: '账号名',
  }));
  if (!name) return;
  try {
    await runAction('capture', { name });
    toast(`已保存账号「${name}」`, 'ok');
    state.accounts = [];
    lastAccountsJson = '';
    await refresh();
  } catch (e) {
    toast(friendly(e), 'err');
    refresh();
  }
}

async function switchFlow(name) {
  const ok = await confirmBox({
    title: `切换到「${name}」？`,
    text: '会先退出 WorkBuddy（当前对话会中断，属正常现象），再恢复该账号的登录态。',
    okText: '切换',
    danger: true,
  });
  if (!ok) return;
  try {
    const job = await runAction('switch', { name });
    const nick = job.identity?.nickname || name;
    toast(`已切换到「${nick}」`, 'ok');
    await refresh();
    const go = await confirmBox({
      title: '切换完成',
      text: `已切换到「${nick}」。现在启动 WorkBuddy 吗？`,
      okText: '启动客户端',
    });
    if (go) {
      await api('/api/app/launch', {});
      toast('已发起启动，稍等几秒…', 'ok');
      setTimeout(refresh, 2500);
    }
  } catch (e) {
    toast(friendly(e), 'err');
    refresh();
  }
}

async function deleteFlow(name) {
  const ok = await confirmBox({
    title: `删除「${name}」？`,
    text: '快照删除后无法恢复。如果这是唯一一份登录态，对应账号需要重新登录。',
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('/api/accounts/delete', { name });
    toast('已删除', 'ok');
    state.accounts = [];
    lastAccountsJson = '';
    await refresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function checkinAll() {
  if (state.job?.running) return toast('已有任务在运行', 'err');
  const accounts = state.accounts.filter((a) => !a.isBackup);
  if (!accounts.length) return toast('没有可签到的账号', 'err');
  const ok = await confirmBox({
    title: '一键签到全部账号',
    text: `将依次处理 ${accounts.length} 个账号：退出客户端 → 切换 → 带调试端口启动 → 签到。全程约 ${
      accounts.length * 40
    } 秒，期间客户端会反复重启，请勿手动操作。备份账号会自动跳过。中途想停，随时点右下角的「停止」。`,
    okText: '开始签到',
  });
  if (!ok) return;
  try {
    await api('/api/checkin/all', {});
    toast('已开始签到任务', 'ok');
    setTab('logs');
    refresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function checkinOne(name) {
  if (state.job?.running) return toast('已有任务在运行', 'err');
  const ok = await confirmBox({
    title: `单独签到「${name}」`,
    text: '会先退出客户端并切换到这个账号，签到完成后客户端会停留在该账号。',
    okText: '开始',
  });
  if (!ok) return;
  try {
    await api('/api/checkin/one', { name });
    toast('已开始签到', 'ok');
    setTab('logs');
    refresh();
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function toggleLaunch() {
  if (state.status?.running) {
    const ok = await confirmBox({
      title: '退出 WorkBuddy？',
      text: '正在进行的对话会中断，属正常现象。',
      okText: '退出',
      danger: true,
    });
    if (!ok) return;
    try {
      await runAction('quit');
      toast('客户端已退出', 'ok');
      refresh();
    } catch (e) {
      toast(friendly(e), 'err');
      refresh();
    }
  } else {
    try {
      await api('/api/app/launch', {});
      toast('已发起启动，稍等几秒…', 'ok');
      setTimeout(refresh, 2500);
    } catch (e) {
      toast(e.message, 'err');
    }
  }
}

/* ---------------- 交互绑定 ---------------- */

function setTab(tab) {
  state.tab = tab;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-page').forEach((p) => {
    p.hidden = p.dataset.page !== tab;
  });
  const titles = {
    overview: ['总览', '管理多账号登录态，一键切换与每日签到'],
    accounts: ['账号', '捕获、切换与删除账号快照'],
    checkin: ['签到', '查看今日状态与历史记录'],
    ledger: ['账本', '每个账号的积分余额与每日变化'],
    logs: ['日志', '签到任务的实时输出'],
    settings: ['设置', '运行配置与定时任务'],
  };
  const t = titles[tab] || titles.overview;
  $('#pageTitle').textContent = t[0];
  $('#pageSub').textContent = t[1];
}

function bind() {
  $('#nav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item');
    if (b) setTab(b.dataset.tab);
  });

  document.addEventListener('click', (e) => {
    const goto = e.target.closest('[data-goto]');
    if (goto) return setTab(goto.dataset.goto);

    const act = e.target.closest('[data-act]');
    if (act) {
      const card = act.closest('.account');
      const name = card?.dataset.name;
      if (!name) return;
      if (act.dataset.act === 'switch') return switchFlow(name);
      if (act.dataset.act === 'checkin') return checkinOne(name);
      if (act.dataset.act === 'delete') return deleteFlow(name);
    }

    const rowBtn = e.target.closest('[data-row-checkin]');
    if (rowBtn) return checkinOne(rowBtn.dataset.rowCheckin);
  });

  $('#refreshBtn').onclick = async () => {
    await refresh();
    toast('已刷新', 'ok');
  };
  $('#launchBtn').onclick = toggleLaunch;
  const refreshCredits = async (btn) => {
    btn.disabled = true;
    btn.textContent = '抓取中…';
    try {
      const r = await api('/api/credits/refresh', {});
      const pts = r.info?.points !== undefined && r.info?.points !== null
        ? ` · 积分 ${fmtPoints(r.info.points)}`
        : '';
      toast(`已更新「${r.info?.name || '账号'}」的余额${pts}`, 'ok');
      await refresh();
      return;
    } catch (e) {
      // 客户端没以调试端口运行 → 提议逐账号重启抓一遍（约 40 秒/账号）
      if (!/调试模式|认不出当前登录/.test(e.message || '')) {
        toast(friendly(e), 'err');
        return;
      }
      const go = await confirmBox({
        title: '需要重新抓一次余额',
        text: '客户端现在不是调试模式，读不到左下角头像面板。可以逐个账号「退出 → 切换 → 带调试端口启动 → 读余额」，约 40 秒/账号，结束后自动恢复原账号。现在开始吗？',
        okText: '开始抓取',
      });
      if (!go) return;
      try {
        await api('/api/credits/capture', {});
        toast('已开始抓取余额，进度看右下角浮窗', 'ok');
        await refresh();
      } catch (e2) {
        toast(friendly(e2), 'err');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新余额';
    }
  };
  $('#creditsRefreshBtn').onclick = (e) => refreshCredits(e.currentTarget);
  $('#ledgerRefreshBtn').onclick = (e) => refreshCredits(e.currentTarget);
  $('#checkinAllBtn').onclick = checkinAll;
  $('#checkinAllBtn2').onclick = checkinAll;
  const stopBtnEl = $('#checkinStopBtn');
  if (stopBtnEl) stopBtnEl.onclick = stopJob;
  $('#captureQuickBtn').onclick = () => captureFlow();
  $('#captureBtn').onclick = () => {
    const name = $('#captureName').value.trim();
    if (!name) return toast('先给账号起个名字', 'err');
    captureFlow(name);
  };
  $('#captureName').onkeydown = (e) => {
    if (e.key === 'Enter') $('#captureBtn').click();
  };

  $('#logRefreshBtn').onclick = async () => {
    try {
      const r = await api('/api/logs?limit=200');
      state.fileLogs = r.lines || [];
      renderConsole();
      toast('已加载今日文件日志', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  $('#logClearBtn').onclick = () => {
    cleared = { jobId: state.job?.id, index: (state.job?.logs || []).length };
    state.fileLogs = [];
    renderConsole();
  };

  $('#themeBtn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('wbac-theme', next);
  };
}

/* ---------------- 启动 ---------------- */

(function init() {
  const saved = localStorage.getItem('wbac-theme');
  document.documentElement.dataset.theme =
    saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

  bind();
  loadSettings();
  refresh();
})();
