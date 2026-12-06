/* WAC · 账号切换中心前端（原生 JS，无框架、无外部依赖） */

const $ = (id) => document.getElementById(id);
const grid = $('appGrid');
const toastEl = $('toast');
let busy = 0; // 正在跑动作时暂停自动刷新
let timer = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function toast(msg, isErr = false) {
  toastEl.textContent = msg;
  toastEl.className = 'wac-toast show' + (isErr ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    toastEl.className = 'wac-toast' + (isErr ? ' err' : '');
  }, isErr ? 6000 : 3200);
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `HTTP ${res.status}` };
  }
  data.__status = res.status;
  return data;
}

function shortId(a) {
  if (a.nickname) return a.nickname;
  if (a.uid) return a.uid.slice(0, 8);
  if (a.fingerprint) return '指纹 ' + a.fingerprint.slice(0, 6);
  return '未识别身份';
}

function accRow(app, a) {
  return `
    <div class="acc ${a.active ? 'is-active' : ''}">
      <div class="acc-main">
        <div class="acc-name">
          ${esc(a.name)}
          ${a.active ? '<span class="pill on">当前</span>' : ''}
        </div>
        <div class="acc-sub">${esc(shortId(a))} · ${esc(a.sizeText || '')}</div>
      </div>
      <div class="acc-ops">
        <button class="btn btn-sm ${a.active ? '' : 'btn-primary'}" data-act="switch" data-app="${esc(app.id)}" data-name="${esc(a.name)}" ${a.active ? 'disabled' : ''}>${a.active ? '已在用' : '切换'}</button>
        <button class="btn btn-sm btn-danger" data-act="delete" data-app="${esc(app.id)}" data-name="${esc(a.name)}" title="删除快照">×</button>
      </div>
    </div>`;
}

function appCard(app) {
  const accs = (app.accounts || []).map((a) => accRow(app, a)).join('');
  const caps = app.capabilities || {};
  const runningPill = app.running
    ? '<span class="pill on">运行中</span>'
    : '<span class="pill off">已退出</span>';
  const warn =
    !app.exeExists ? '<span class="pill warn">未找到程序</span>'
    : !app.dataDirExists ? '<span class="pill warn">未登录过</span>' : '';

  return `
  <section class="card" data-app="${esc(app.id)}">
    <div class="card-head">
      <div class="card-id">
        <span class="card-dot" style="background:${esc(app.color || '#5b8def')}"></span>
        <div>
          <h2 class="card-name">${esc(app.name)}</h2>
          <p class="card-vendor">${esc(app.vendor || '')} · ${(app.accounts || []).length} 个账号快照</p>
        </div>
      </div>
      <div>${runningPill} ${warn}</div>
    </div>

    <div class="card-meta">
      <span>数据：<code>${esc(app.dataDirExists ? '已就绪' : '不存在')}</code></span>
      <span>快照库：<code>${esc(app.vaultDir)}</code></span>
    </div>

    <div class="acc-list">
      ${accs || '<div class="acc-empty">还没有账号快照。先登录好这个账号，完全退出应用后点下面的「捕获当前账号」。</div>'}
    </div>

    <div class="card-actions">
      <button class="btn btn-sm btn-primary" data-act="capture" data-app="${esc(app.id)}">捕获当前账号</button>
      <button class="btn btn-sm" data-act="launch" data-app="${esc(app.id)}">启动</button>
      <button class="btn btn-sm" data-act="quit" data-app="${esc(app.id)}" ${app.running ? '' : 'disabled'}>退出</button>
      <span class="spacer"></span>
      ${app.id === 'workbuddy' ? '<a class="btn btn-sm btn-ghost" href="/workbuddy.html">完整面板（签到/账本）→</a>' : ''}
    </div>

    ${app.note ? `<div class="hint">⚠ ${esc(app.note)}</div>` : ''}
    ${caps.checkin ? '' : ''}
    <div class="log-box" id="log-${esc(app.id)}" hidden></div>
  </section>`;
}

function render(data) {
  const apps = data.apps || [];
  if (!apps.length) {
    grid.innerHTML = '<div class="wac-loading">没有可用的应用。</div>';
    return;
  }
  grid.innerHTML = apps.map(appCard).join('');

  const bad = apps.filter((a) => !a.exeExists || !a.dataDirExists);
  const note = $('globalNote');
  if (bad.length) {
    note.hidden = false;
    note.textContent =
      '这些应用需要看一眼：' +
      bad.map((a) => `${a.name}（${!a.exeExists ? '程序路径不对' : '还没登录过'}）`).join('、') +
      '。可以在 config.json 里改 exe / dataDir。';
  } else {
    note.hidden = true;
  }
}

function showLog(appId, lines) {
  const box = $('log-' + appId);
  if (!box || !lines || !lines.length) return;
  box.hidden = false;
  box.textContent = lines.join('\n');
}

async function load() {
  try {
    const data = await api('GET', '/api/apps');
    if (data.__status !== 200) throw new Error(data.error || `HTTP ${data.__status}`);
    render(data);
    const ver = data.apps && data.apps.length ? 'WAC · v' + (window.__WAC_VERSION__ || '2.0.0') : '';
    if (ver) $('verText').textContent = ver;
  } catch (e) {
    grid.innerHTML = `<div class="wac-loading">读取失败：${esc(e.message)}</div>`;
  }
}

async function runAppAction(appId, act, name) {
  const base = `/api/apps/${encodeURIComponent(appId)}`;
  busy++;
  try {
    if (act === 'capture') {
      const n = prompt('给这个账号起个名字（中文/字母/数字，30 字以内）：');
      if (!n) return;
      toast('正在打包登录态，请稍等…');
      const r = await api('POST', `${base}/capture`, { name: n.trim() });
      showLog(appId, r.logs);
      if (!r.ok) throw new Error(r.error || '捕获失败');
      toast('已捕获：' + n.trim());
    }

    if (act === 'switch') {
      const ok = confirm(`切换到「${name}」？\n会先把 ${appId === 'today' ? 'Today' : 'WorkBuddy'} 完全退出，再恢复登录态，然后重新启动。`);
      if (!ok) return;
      toast('切换中，请稍等…');
      let r = await api('POST', `${base}/switch`, { name, confirm: appId !== 'today' });
      if (r.__status === 409 && r.needsConfirm) {
        if (!confirm(r.error)) throw new Error('已取消');
        r = await api('POST', `${base}/switch`, { name, confirm: true });
      }
      showLog(appId, r.logs);
      if (!r.ok) throw new Error(r.error || '切换失败');
      toast(`已切到「${name}」`);
    }

    if (act === 'delete') {
      if (!confirm(`删除快照「${name}」？\n（会移到回收区，不是直接抹掉）`)) return;
      const r = await api('POST', `${base}/delete`, { name });
      showLog(appId, r.logs);
      if (!r.ok) throw new Error(r.error || '删除失败');
      toast('已删除：' + name);
    }

    if (act === 'quit') {
      const r = await api('POST', `${base}/quit`);
      showLog(appId, r.logs);
      if (!r.ok) throw new Error('退出失败（可能还有进程占着）');
      toast('已退出');
    }

    if (act === 'launch') {
      const r = await api('POST', `${base}/launch`);
      showLog(appId, r.logs);
      if (!r.ok) throw new Error(r.error || '启动失败');
      toast('已启动（PID ' + r.pid + '）');
    }
  } catch (e) {
    toast(e.message || '操作失败', true);
  } finally {
    busy--;
    await load();
  }
}

grid.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn || btn.disabled) return;
  runAppAction(btn.dataset.app, btn.dataset.act, btn.dataset.name);
});

$('btnRefresh').addEventListener('click', async () => {
  if (busy) return toast('还有操作在跑，稍等');
  await load();
  toast('已刷新');
});

function startAuto() {
  clearInterval(timer);
  timer = setInterval(() => {
    if (document.hidden || busy) return;
    load();
  }, 20000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !busy) load();
});

load();
startAuto();
