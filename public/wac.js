/* WAC · 账号切换中心
   左边应用栏 / 右边账号区 + 状态面板。原生 JS，不引任何库。 */
(function () {
  'use strict';

  var state = { apps: [], sel: null, busy: false, loaded: false };
  var timer = null;

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- 小工具 ---------------- */

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function toast(msg, isErr) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'w-toast show' + (isErr ? ' err' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.className = 'w-toast'; }, isErr ? 4200 : 2400);
  }

  function ago(iso) {
    if (!iso) return '时间未知';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '时间未知';
    var s = Math.round((Date.now() - d.getTime()) / 1000);
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    if (s < 86400 * 30) return Math.floor(s / 86400) + ' 天前';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function hashHue(s) {
    var h = 0;
    s = String(s || '?');
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return h;
  }

  // 数字账号（如 159****8896）取尾 4 位，比一个“1”好认得多
  function avatarText(acc) {
    var base = String(acc.nickname || acc.name || '?');
    if (base.indexOf('*') >= 0) {
      var tail = base.split('*').pop();
      if (tail) return tail.slice(-4);
    }
    var digits = String(acc.name || '').replace(/\D/g, '');
    if (!/[^\d*]/.test(base) && digits.length >= 4) return digits.slice(-4);
    return base.charAt(0).toUpperCase() || '?';
  }

  /* ---------------- 网络 ---------------- */

  function api(path, opts) {
    return fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          return { status: r.status, ok: r.ok, body: j };
        });
      });
  }

  function nowText() {
    var d = new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function showLogs(logs) {
    var pre = $('logText');
    if (!logs || !logs.length) {
      pre.textContent = '还没有操作';
      $('logTime').textContent = '';
      return;
    }
    pre.textContent = logs.join('\n');
    $('logTime').textContent = nowText();
    pre.scrollTop = pre.scrollHeight;
  }

  /* ---------------- 渲染 ---------------- */

  function renderRail() {
    var box = $('appList');
    box.textContent = '';
    state.apps.forEach(function (a) {
      var btn = el('button', 'w-app' + (a.id === state.sel ? ' active' : ''));
      btn.type = 'button';
      var dot = el('span', 'w-app-dot' + (a.running ? ' online' : ''));
      dot.style.background = a.running ? 'var(--ok)' : 'var(--text-3)';
      btn.appendChild(dot);
      btn.appendChild(el('span', 'w-app-name', a.name));
      btn.appendChild(el('span', 'w-app-num', String(a.accountCount)));
      btn.onclick = function () { select(a.id); };
      box.appendChild(btn);
    });
  }

  function currentApp() {
    for (var i = 0; i < state.apps.length; i++) {
      if (state.apps[i].id === state.sel) return state.apps[i];
    }
    return null;
  }

  function renderPane() {
    var a = currentApp();
    if (!a) return;

    $('appName').textContent = a.name;
    var caps = a.capabilities || {};
    $('appVendor').textContent = (a.vendor ? a.vendor + ' · ' : '') +
      (caps.checkin ? '切号 + 签到 + 积分' : '切号 + 快照');

    var pills = $('appPills');
    pills.textContent = '';
    pills.appendChild(el('span', 'w-pill ' + (a.running ? 'on' : 'off'), a.running ? '运行中' : '未启动'));
    if (!a.exeExists) pills.appendChild(el('span', 'w-pill warn', '找不到程序'));

    $('btnLaunch').disabled = state.busy || a.running;
    $('btnQuit').disabled = state.busy || !a.running;
    $('btnCapture').disabled = state.busy;
    $('btnCapture').title = a.running ? '需先完全退出 ' + a.name : '把当前登录状态存为一个账号';

    var meta = $('appMeta');
    meta.textContent = '';
    meta.appendChild(el('span', '', '程序'));
    meta.appendChild(el('code', '', a.exe || '—'));
    meta.appendChild(el('span', '', '快照库'));
    meta.appendChild(el('code', '', a.vaultDir || '—'));

    $('accCount').textContent = a.accountCount ? '共 ' + a.accountCount + ' 个' + (a.activeAccounts && a.activeAccounts[0] ? ' · 当前 ' + a.activeAccounts[0] : '') : '';

    var grid = $('accGrid');
    grid.textContent = '';

    if (!a.accounts || !a.accounts.length) {
      var box = el('div', 'w-empty');
      box.appendChild(el('h3', '', '还没有 ' + a.name + ' 的账号快照'));
      var ol = el('ol');
      var steps = a.running
        ? ['在 ' + a.name + ' 里确认要保存的是哪个账号', '完全退出 ' + a.name + '（托盘也退掉）', '回来点右上角「捕获当前账号」并起个名']
        : ['确认当前 ' + a.name + ' 登录的是哪个账号', '点右上角「捕获当前账号」并起个名', '以后换号就点对应卡片上的「切换」'];
      steps.forEach(function (s) { ol.appendChild(el('li', '', s)); });
      box.appendChild(ol);
      grid.appendChild(box);
    } else {
      a.accounts.forEach(function (acc) { grid.appendChild(accountCard(a, acc)); });
    }

    // 右侧说明
    var tips = $('tipText');
    tips.textContent = '';
    var lines = [];
    if (a.note) lines.push(a.note);
    lines.push('切号 = 先退出应用 → 备份当前状态到 _prev → 换入目标账号的数据。失败会整块回滚。');
    if (caps.checkin) lines.push('签到与积分账本在完整面板里。');
    lines.forEach(function (s, i) {
      if (i) tips.appendChild(document.createElement('br'));
      tips.appendChild(document.createTextNode(s));
    });

    var link = $('deepLink');
    if (caps.checkin) { link.hidden = false; link.href = '/workbuddy.html'; }
    else { link.hidden = true; }
  }

  function accountCard(app, acc) {
    var card = el('div', 'w-acc' + (acc.active ? ' current' : ''));

    var hue = hashHue(acc.name);
    var av = el('div', 'w-avatar', avatarText(acc));
    av.style.background = 'hsl(' + hue + ' 52% 46%)';
    card.appendChild(av);

    var body = el('div', 'w-acc-body');
    var nameRow = el('div', 'w-acc-name');
    nameRow.appendChild(document.createTextNode(acc.nickname || acc.name));
    if (acc.active) nameRow.appendChild(el('span', 'w-tag', '当前'));
    body.appendChild(nameRow);

    var sub = [];
    if (acc.nickname && acc.nickname !== acc.name) sub.push(acc.name);
    if (acc.sizeText) sub.push(acc.sizeText);
    sub.push(ago(acc.capturedAt));
    body.appendChild(el('div', 'w-acc-sub', sub.join(' · ')));
    card.appendChild(body);

    var ops = el('div', 'w-acc-ops');
    if (!acc.active) {
      var sw = el('button', 'w-btn', '切换');
      sw.type = 'button';
      sw.disabled = state.busy;
      sw.onclick = function () { doSwitch(app, acc); };
      ops.appendChild(sw);
    }
    var del = el('button', 'w-icon-btn', '×');
    del.type = 'button';
    del.title = '删除这个快照（丢到回收区）';
    del.disabled = state.busy;
    del.onclick = function () { doDelete(app, acc); };
    ops.appendChild(del);
    card.appendChild(ops);

    return card;
  }

  /* ---------------- 动作 ---------------- */

  function withBusy(fn) {
    if (state.busy) return Promise.resolve();
    state.busy = true;
    renderPane();
    return Promise.resolve()
      .then(fn)
      .catch(function (e) { toast(String((e && e.message) || e), true); })
      .then(function () {
        state.busy = false;
        return refresh(true);
      });
  }

  function doSwitch(app, acc) {
    var msg = '把「' + app.name + '」切到 ' + (acc.nickname || acc.name) + '？\n\n会先退出 ' + app.name + '，再换入这个账号的数据；当前状态自动存成 _prev。';
    if (app.id === 'today') msg += '\n\n注意：如果有对话跑在 Today 里，切号会把它中断。';
    if (!confirm(msg)) return;

    withBusy(function () {
      return api('/api/apps/' + app.id + '/switch', {
        method: 'POST',
        body: JSON.stringify({ name: acc.name, confirm: true }),
      }).then(function (r) {
        showLogs(r.body.logs);
        if (r.ok && r.body.ok) {
          toast('已切到 ' + (acc.nickname || acc.name));
          if (app.id !== 'today') api('/api/apps/' + app.id + '/launch', { method: 'POST', body: '{}' }).catch(function () {});
        } else {
          toast(r.body.error || '切换失败', true);
        }
      });
    });
  }

  function doDelete(app, acc) {
    if (!confirm('把账号「' + (acc.nickname || acc.name) + '」的快照丢到回收区？\n\n不会退出登录，只是删快照；需要时能从快照库手动找回。')) return;
    withBusy(function () {
      return api('/api/apps/' + app.id + '/delete', { method: 'POST', body: JSON.stringify({ name: acc.name }) }).then(function (r) {
        showLogs(r.body.logs);
        toast(r.body.ok ? '已移到回收区' : (r.body.error || '删除失败'), !r.body.ok);
      });
    });
  }

  function doCapture(app) {
    var name = prompt('给当前 ' + app.name + ' 的登录状态起个名字\n（例如 158 / 备用号 / 工作号）');
    if (name == null) return;
    name = name.trim();
    if (!name) return toast('名字不能为空', true);
    if (/[\\/:*?"<>|]/.test(name)) return toast('名字里不能有 \\ / : * ? " < > |', true);

    withBusy(function () {
      return api('/api/apps/' + app.id + '/capture', { method: 'POST', body: JSON.stringify({ name: name }) }).then(function (r) {
        showLogs(r.body.logs);
        toast(r.body.ok ? '已捕获：' + name : (r.body.error || '捕获失败'), !r.body.ok);
      });
    });
  }

  function doQuit(app) {
    if (!confirm('退出 ' + app.name + '？')) return;
    withBusy(function () {
      return api('/api/apps/' + app.id + '/quit', { method: 'POST', body: '{}' }).then(function (r) {
        showLogs(r.body.logs);
        toast(r.body.ok ? app.name + ' 已退出' : (r.body.error || '退出失败'), !r.body.ok);
      });
    });
  }

  function doLaunch(app) {
    withBusy(function () {
      return api('/api/apps/' + app.id + '/launch', { method: 'POST', body: '{}' }).then(function (r) {
        showLogs(r.body.logs);
        toast(r.body.ok ? app.name + ' 已启动' : (r.body.error || '启动失败'), !r.body.ok);
      });
    });
  }

  /* ---------------- 刷新 ---------------- */

  function refresh(keepLogs) {
    return api('/api/apps').then(function (r) {
      if (!r.ok) throw new Error('拉取应用列表失败（HTTP ' + r.status + '）');
      state.apps = r.body.apps || [];
      if (!state.sel) {
        var want = null;
        try { want = new URLSearchParams(location.search).get('app'); } catch {}
        var hit = want && state.apps.filter(function (a) { return a.id === want; })[0];
        if (hit) state.sel = hit.id;
        else if (state.apps.length) state.sel = state.apps[0].id;
      }
      if (state.sel && !state.apps.some(function (a) { return a.id === state.sel; })) {
        state.sel = state.apps[0] && state.apps[0].id;
      }
      $('sysDot').className = 'w-sys-dot ok';
      $('sysText').textContent = '服务正常';
      state.loaded = true;
      renderRail();
      renderPane();
      if (!keepLogs) showLogs(null);
    }).catch(function (e) {
      $('sysDot').className = 'w-sys-dot bad';
      $('sysText').textContent = '连不上服务';
      if (!state.loaded) toast('连不上本地服务：' + ((e && e.message) || e), true);
    });
  }

  function select(id) {
    state.sel = id;
    showLogs(null);
    renderRail();
    renderPane();
  }

  function tick() {
    if (state.busy || document.hidden) return;
    refresh(true).catch(function () {});
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    $('btnCapture').onclick = function () { var a = currentApp(); if (a) doCapture(a); };
    $('btnQuit').onclick = function () { var a = currentApp(); if (a) doQuit(a); };
    $('btnLaunch').onclick = function () { var a = currentApp(); if (a) doLaunch(a); };

    document.addEventListener('keydown', function (e) {
      if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.key === 'r' || e.key === 'R') refresh(true);
      if (e.key === 'c' || e.key === 'C') { var a = currentApp(); if (a) doCapture(a); }
      if (e.key === 'Escape') showLogs(null);
    });

    api('/api/status').then(function (r) {
      $('verText').textContent = 'v' + ((r.body && r.body.version) || '—');
    }).catch(function () {});

    refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(tick, 20000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
