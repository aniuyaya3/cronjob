/* ============================================================
   站点监控 · 前端
   路径路由：/ 状态页 · /login 登录 · /admin 控制台
   ============================================================ */

const app = document.getElementById('app');
let refreshTimer = null;


/* ---------------- 图标（内联 SVG，避免 emoji 字体缺失） ---------------- */

const SVG = (d, size = 16, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;

const ICON = {
  logo: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l2.5-6 3.5 12 3-8 2 2h4"/></svg>`,
  sun: `<svg class="ico-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>`,
  moon: `<svg class="ico-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`,
  bolt: `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4 14h6l-1 8 10-12h-7l1-8z"/></svg>`,
  clock: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
  link: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.5-1.5"/></svg>`,
  check: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
  alert: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2.5 20h19L12 3z"/><path d="M12 9v5M12 17.5v.5"/></svg>`,
  shield: `<svg width="17" height="17" viewBox="0 0 24 24"><path fill="none" d="M0 0h24v24H0z"/><g fill-rule="evenodd"><path fill="#669df6" d="M12 2L3.79 5.42v5.63c0 5.06 3.5 9.8 8.21 11c4.71-1.15 8.21-5.89 8.21-10.95V5.42Zm0 3.79a2.63 2.63 0 1 1-1.86.77A2.63 2.63 0 0 1 12 5.79m4.11 11.15A8.64 8.64 0 0 1 12 19.87a8.64 8.64 0 0 1-4.11-2.93v-2.25c0-1.67 2.74-2.52 4.11-2.52s4.11.85 4.11 2.52z"/><path fill="#4285f4" d="M12 2v3.79a2.63 2.63 0 1 1 0 5.26v1.12c1.37 0 4.11.85 4.11 2.52v2.25A8.64 8.64 0 0 1 12 19.87V22c4.71-1.15 8.21-5.89 8.21-10.95V5.42Z"/></g></svg>`,
  radar: `<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12l6-6"/></svg>`,
  github: `<svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>`,
};

/* ---------------- 小工具 ---------------- */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const pad = (n) => String(n).padStart(2, '0');

function fmtAgo(ts) {
  if (!ts) return '—';
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 5) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const fmtPct = (n) => (n === null || n === undefined ? '—' : `${Number(n).toFixed(2)}%`);
const fmtMs = (n) => (n === null || n === undefined ? '—' : `${Math.round(n)} ms`);

function cronText(expr) {
  const raw = String(expr || '').trim();
  const p = raw.split(/\s+/);
  if (p.length !== 5) return '表达式无效';
  const [mi, ho, dom, mon, dow] = p;
  if (raw === '* * * * *') return '每分钟';
  let m = /^\*\/(\d+)$/.exec(mi);
  if (m && ho === '*' && dom === '*' && mon === '*' && dow === '*') return `每 ${m[1]} 分钟`;
  m = /^\*\/(\d+)$/.exec(ho);
  if (mi === '0' && m && dom === '*' && mon === '*' && dow === '*') return `每 ${m[1]} 小时`;
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*' && dow === '*') {
    return `每天 ${pad(ho)}:${pad(mi)}`;
  }
  if (/^\d+$/.test(mi) && ho === '*' && dom === '*' && mon === '*' && dow === '*') return `每小时第 ${mi} 分`;
  return raw;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    method: opts.method || 'GET',
    headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg, type = 'ok') {
  const wrap = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

/* ---------------- 路由 ---------------- */

function currentPath() {
  const p = location.pathname.replace(/\/+$/, '');
  return p || '/';
}

function navigate(href, replace = false) {
  if (replace) history.replaceState({}, '', href);
  else history.pushState({}, '', href);
  route();
}

function route() {
  stopRefresh();
  const p = currentPath();
  if (p === '/login') return renderLogin();
  if (p === '/admin') return renderAdmin();
  return renderStatus();
}

function stopRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

window.addEventListener('popstate', route);

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (a) {
    e.preventDefault();
    navigate(a.getAttribute('href'));
  }
});

/* ---------------- 主题 ---------------- */

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('aas-theme', next);
  } catch {
    /* ignore */
  }
}

/* ---------------- 通用顶栏 ---------------- */

function topbar({ admin = false } = {}) {
  return `<header class="topbar"><div class="topbar-inner">
    <a class="brand" href="/" data-link><span class="logo">${ICON.logo}</span>站点监控 <small>Cron-Job</small></a>
    <div class="spacer"></div>
    ${admin ? '<a class="btn ghost sm" href="/" data-link>状态页</a>' : ''}
    ${admin ? '<button class="btn ghost sm" data-action="logout">退出</button>' : ''}
    ${admin ? '' : `<a class="btn ghost icon sm" href="/admin" data-link title="管理后台" aria-label="管理后台">${ICON.shield}</a>`}
    <button class="btn ghost icon sm" data-action="theme" title="切换明暗主题" aria-label="切换明暗主题">${ICON.sun}${ICON.moon}</button>
  </div></header>`;
}

/* ============================================================
   状态页
   ============================================================ */

async function renderStatus() {
  app.innerHTML = `
    ${topbar()}
    <div class="wrap page">
      <div class="hero">
        <div>
          <h1>服务状态</h1>
          <p>实时可用性概览 · 每 30 秒自动刷新</p>
        </div>
        <div class="stamp"><span class="live-dot"></span><span id="stamp">连接中…</span></div>
      </div>
      <div id="content"><div class="loading"><span class="spinner"></span>加载中…</div></div>
      <div class="foot">Cron-Job | <a href="https://github.com/aniuyaya3/cronjob" target="_blank" rel="noopener noreferrer"
        class="foot-repo" title="查看源码：github.com/aniuyaya3/cronjob" aria-label="GitHub 仓库">${ICON.github}</a></div>
    </div>`;

  await paintStatus();
  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && currentPath() === '/') paintStatus(true);
  }, 30000);
}

async function paintStatus(silent = false) {
  let data;
  try {
    data = await api('/api/status');
  } catch (e) {
    const box = document.getElementById('content');
    if (box) box.innerHTML = `<div class="empty"><div class="big">${ICON.alert}</div>加载失败：${esc(e.message)}</div>`;
    return;
  }

  const stamp = document.getElementById('stamp');
  if (stamp) stamp.textContent = `更新于 ${fmtClock(data.now)}`;

  const s = data.summary || { up: 0, down: 0, paused: 0, total: 0 };
  const allOk = s.down === 0;

  const banner =
    s.total === 0
      ? `<div class="banner ok"><div class="ico">${ICON.radar}</div>还没有监控项<span class="note">登录后在控制台添加</span></div>`
      : allOk
        ? `<div class="banner ok"><div class="ico">${ICON.check}</div>所有服务运行正常<span class="note">${s.up} / ${s.total} 在线</span></div>`
        : `<div class="banner bad"><div class="ico">${ICON.alert}</div>${s.down} 个服务异常<span class="note">${s.up} / ${s.total} 在线</span></div>`;

  const cards = (data.monitors || []).map((m) => monitorCard(m)).join('');

  const html = `
    <div class="summary-grid">
      <div class="card stat"><div class="k">在线</div><div class="v ok">${s.up}</div><div class="sub">正在正常响应</div></div>
      <div class="card stat"><div class="k">异常</div><div class="v ${s.down ? 'bad' : ''}">${s.down}</div><div class="sub">最近一次检查失败</div></div>
      <div class="card stat"><div class="k">暂停</div><div class="v warn">${s.paused}</div><div class="sub">已停止调度</div></div>
      <div class="card stat"><div class="k">总计</div><div class="v">${s.total}</div><div class="sub">监控项</div></div>
    </div>
    ${banner}
    <div class="mon-list">${cards || '<div class="card empty"><div class="big">${ICON.radar}</div>暂无监控项</div>'}</div>`;

  const box = document.getElementById('content');
  if (box) box.innerHTML = html;
  if (!silent) window.scrollTo({ top: 0 });
}

/** 心跳条：每次检查一个灯（最近的在后），不足 40 个补空槽 */
function beatBar(points) {
  const list = points || [];
  const size = 40;
  const empties = Array.from({ length: Math.max(0, size - list.length) }, () =>
    '<span class="nodata" title="暂无检查"></span>',
  ).join('');
  const filled = list
    .map((p) => {
      const cls = p.ok ? 'ok' : 'bad';
      const title = `${fmtClock(p.ts)} · ${p.ok ? '正常' : '异常'} · ${p.duration ?? '—'}ms${p.error ? ` · ${p.error}` : ''}`;
      return `<span class="${cls}" title="${esc(title)}"></span>`;
    })
    .join('');
  return empties + filled;
}

function monitorCard(m) {
  const last = m.last;
  const state = !m.enabled
    ? ['muted', '已暂停']
    : !last
      ? ['muted', '待检查']
      : last.ok
        ? ['ok', '正常']
        : ['bad', '异常'];

  const beat = beatBar(m.heartbeat);

  // 成功率按心跳条上这批检查算（后端算好，和灯的颜色同源）
  const rate = m.rate ?? null;
  const rateNote = m.rateTotal
    ? `成功率：最近 ${m.rateTotal} 次检查中 ${m.rateOk} 次正常`
    : '成功率：最近 40 次检查，暂无数据';

  // 开启「显示目标域名」时，标题本身就是指向目标站的链接（不额外显示域名文本）；
  // 关闭时后端不返回 url，标题保持纯文本，避免泄露。
  const title = m.url
    ? `<a class="mon-name mon-link" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer" title="打开 ${esc(m.name)}">${esc(m.name)}</a>`
    : `<div class="mon-name">${esc(m.name)}</div>`;

  return `<article class="card mon">
    <div class="mon-head">
      <span class="pill ${state[0]}"><i></i>${state[1]}</span>
      ${title}
      <div class="mon-stats" title="${esc(rateNote)}">
        <span class="k">成功率</span><b>${fmtPct(rate)}</b>
        <span class="dot">·</span>
        <span class="k">响应</span><b>${fmtMs(m.rateMs ?? last?.duration)}</b>
      </div>
    </div>
    <div class="beat">${beat}</div>
    <div class="mon-foot">
      <span>最近检查 ${last ? fmtAgo(last.ts) : '—'}</span>
      <span class="sep">·</span>
      <span>${esc(m.cronText || cronText(m.cron))}</span>
      ${last?.status ? `<span class="sep">·</span><span>HTTP ${last.status}</span>` : ''}
    </div>
  </article>`;
}

/* ============================================================
   登录页
   ============================================================ */

async function renderLogin() {
  let session = { authenticated: false };
  try {
    session = await api('/api/session');
  } catch {
    /* ignore */
  }
  if (session.authenticated) return navigate('/admin', true);

  app.innerHTML = `
    <div class="login-wrap">
      <div class="card login-card">
        <div class="logo-lg">${ICON.logo}</div>
        <h2>登录控制台</h2>
        <div class="sub">管理监控项、触发方式与站点设置</div>
        <form id="loginForm" class="form" autocomplete="on">
          <div class="field">
            <label for="u">用户名</label>
            <input id="u" name="username" autocomplete="username" placeholder="请输入用户名" required />
          </div>
          <div class="field">
            <label for="p">密码</label>
            <input id="p" name="password" type="password" autocomplete="current-password" required />
          </div>
          <div id="tsBox" style="display:none;margin:2px 0 4px"></div>
          <div id="loginErr" style="color:var(--bad);font-size:12.5px;min-height:16px"></div>
          <button class="btn primary" type="submit">登录</button>
        </form>
        <a class="back" href="/" data-link>← 返回状态页</a>
      </div>
      <button class="btn ghost icon sm" data-action="theme" title="切换明暗主题" aria-label="切换明暗主题"
        style="position:fixed;top:18px;right:18px">${ICON.sun}${ICON.moon}</button>
    </div>`;

  const form = document.getElementById('loginForm');
  let tsToken = '';
  let tsWidget = null;

  // 全局失败累计到阈值后，后端会要求人机验证；这里按需加载 Turnstile
  (async () => {
    let cfg = { turnstileSiteKey: null };
    try {
      cfg = await api('/api/auth-config');
    } catch {
      return;
    }
    if (!cfg?.turnstileSiteKey) return;

    const box = document.getElementById('tsBox');
    box.style.display = 'block';
    const mount = () => {
      if (!window.turnstile) return;
      tsWidget = window.turnstile.render(box, {
        sitekey: cfg.turnstileSiteKey,
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        callback: (t) => {
          tsToken = t;
        },
        'expired-callback': () => {
          tsToken = '';
        },
        'error-callback': () => {
          tsToken = '';
        },
      });
    };
    if (window.turnstile) return mount();
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = mount;
    document.head.appendChild(script);
  })();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button');
    const err = document.getElementById('loginErr');
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      await api('/api/login', {
        method: 'POST',
        body: {
          username: form.username.value.trim(),
          password: form.password.value,
          ...(tsToken ? { turnstileToken: tsToken } : {}),
        },
      });
      navigate('/admin', true);
    } catch (ex) {
      err.textContent = ex.message;
      if (ex.status === 403 && tsWidget !== null && window.turnstile) {
        tsToken = '';
        window.turnstile.reset(tsWidget);
      }
      btn.disabled = false;
      btn.textContent = '登录';
    }
  });
}

/* ============================================================
   控制台
   ============================================================ */

let adminData = { monitors: [], settings: { showUrl: false } };

async function renderAdmin() {
  let session;
  try {
    session = await api('/api/session');
  } catch {
    session = { authenticated: false };
  }
  if (!session.authenticated) return navigate('/login', true);

  app.innerHTML = `
    ${topbar({ admin: true })}
    <div class="wrap page">
      <div class="admin-head">
        <div>
          <h1>控制台</h1>
          <div class="sub" id="adminSub">加载中…</div>
        </div>
        <div class="toolbar">
          <button class="btn primary" data-action="new">＋ 新增监控</button>
          <button class="btn" data-action="sync">同步 cron-job.org</button>
          <button class="btn ghost" data-action="settings">设置</button>
        </div>
      </div>
      <div id="syncResult"></div>
      <div class="card panel">
        <div class="bulkbar" id="bulkbar" hidden>
          <label class="pickall"><input type="checkbox" id="pickAll"> 全选</label>
          <span id="pickCount">已选 0 项</span>
          <button class="btn sm danger" data-action="batchDelete" disabled>删除选中</button>
        </div>
        <div class="rows" id="rows"><div class="loading"><span class="spinner"></span>加载中…</div></div>
      </div>
    </div>`;

  const rowsEl = document.getElementById('rows');
  bindSort(rowsEl);
  // 全选框在 .bulkbar 里、行内勾选在 #rows 里，监听挂在共同父级上
  document.querySelector('.card.panel').addEventListener('change', onPickChange);

  await loadAdmin();
}

async function loadAdmin() {
  try {
    const [data, settings] = await Promise.all([api('/api/monitors'), api('/api/settings')]);
    adminData = { monitors: data.monitors || [], settings };
  } catch (e) {
    if (e.status === 401) return navigate('/login', true);
    document.getElementById('rows').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
    return;
  }

  const list = adminData.monitors;
  const sub = document.getElementById('adminSub');
  if (sub) {
    const cf = list.filter((m) => m.trigger === 'cf').length;
    const cron = list.length - cf;
    sub.textContent = `${list.length} 个监控 · CF 定时 ${cf} · cron-job.org ${cron}`;
  }

  const rows = document.getElementById('rows');
  rows.innerHTML = list.length
    ? list.map((m) => adminRow(m)).join('')
    : `<div class="empty"><div class="big">${ICON.radar}</div>还没有监控项，点右上角「新增监控」开始</div>`;
  updateBulk();
}

function adminRow(m) {
  const last = m.last;
  const state = !m.enabled
    ? ['muted', '已暂停']
    : !last
      ? ['muted', '待检查']
      : last.ok
        ? ['ok', '正常']
        : ['bad', '异常'];

  const badge =
    m.trigger === 'cf'
      ? '<span class="badge cf">' + ICON.bolt + ' CF 定时</span>'
      : m.trigger === 'external'
        ? '<span class="badge">' + ICON.link + ' 直连 cron-job.org</span>'
        : '<span class="badge cron">' + ICON.clock + ' cron-job.org</span>';
  const missing = m.jobMissing && m.trigger !== 'cf' ? '<span class="badge warn">远端任务已消失</span>' : '';
  const directNote =
    m.trigger === 'external'
      ? '<div class="row-sub" style="color:var(--muted)">由 cron-job.org 直接检查目标站，本站不记录结果</div>'
      : '';
  const retryNote = m.retryCount ? ` · 失败重试 ${m.retryCount} 次 / ${m.retryInterval}s` : '';
  const toDirect = m.imported && m.trigger !== 'external' ? `<button class="btn sm" data-action="direct" data-id="${m.id}">改回直连</button>` : '';

  return `<div class="row" data-id="${m.id}">
    <span class="grip" title="拖动调整顺序" aria-hidden="true">⠿</span>
    <input type="checkbox" class="pick" data-id="${m.id}" aria-label="选择监控">
    <div class="row-main">
      <div class="row-title">${esc(m.name)} ${badge} ${missing}</div>
      <div class="row-sub">${esc(m.url)}</div>
      <div class="row-sub" style="font-family:var(--font)">${esc(m.cronText || cronText(m.cron))} · 超时 ${m.timeout}s · 期望 ${esc(m.expectStatus)}${retryNote}</div>
      ${directNote}
    </div>
    <div style="text-align:right;min-width:96px">
      <span class="pill ${state[0]}"><i></i>${state[1]}</span>
      <div style="color:var(--muted);font-size:11.5px;margin-top:5px">${last ? fmtAgo(last.ts) : '未检查'}</div>
    </div>
    <div class="row-actions">
      ${missing ? `<button class="btn sm" data-action="rebuild" data-id="${m.id}">重建任务</button>` : ''}
      ${toDirect}
      <button class="btn sm" data-action="test" data-id="${m.id}" title="立即检查一次；结果异常会触发告警">测试</button>
      <button class="btn sm" data-action="edit" data-id="${m.id}">编辑</button>
      <button class="btn sm" data-action="toggle" data-id="${m.id}">${m.enabled ? '暂停' : '启用'}</button>
      <button class="btn sm danger" data-action="delete" data-id="${m.id}">删除</button>
    </div>
  </div>`;
}

/* ---------------- 拖拽排序 ---------------- */

let dragState = null;

async function endDrag(e) {
  if (!dragState) return;
  if (e && e.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;

  const { row, container, startIds } = dragState;
  dragState = null;
  row.classList.remove('dragging');
  document.body.classList.remove('sorting');

  const ids = [...container.querySelectorAll('.row[data-id]')].map((r) => Number(r.dataset.id));
  if (ids.join(',') === startIds.join(',')) return;

  try {
    await api('/api/monitors/reorder', { method: 'POST', body: { ids } });
    toast('顺序已保存');
    const pos = new Map(ids.map((id, i) => [id, i]));
    adminData.monitors.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
  } catch (err) {
    toast('保存顺序失败：' + err.message, 'bad');
    await loadAdmin();
  }
}

// 拖出列表外松手也要收尾，所以 pointerup 挂在 document 上（模块级只挂一次）
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

function bindSort(container) {
  container.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip) return;
    const row = grip.closest('.row[data-id]');
    if (!row) return;
    e.preventDefault();
    dragState = {
      row,
      container,
      pointerId: e.pointerId,
      startIds: [...container.querySelectorAll('.row[data-id]')].map((r) => Number(r.dataset.id)),
    };
    row.classList.add('dragging');
    document.body.classList.add('sorting');
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {}
  });

  container.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const rows = [...container.querySelectorAll('.row[data-id]')];
    const cur = rows.indexOf(dragState.row);
    if (cur < 0) return;
    for (let i = 0; i < rows.length; i++) {
      if (i === cur) continue;
      const r = rows[i].getBoundingClientRect();
      if (e.clientY < r.top || e.clientY > r.bottom) continue;
      if (i > cur) container.insertBefore(dragState.row, rows[i].nextSibling);
      else container.insertBefore(dragState.row, rows[i]);
      break;
    }
  });
}

/* ---------------- 批量选择 ---------------- */

function updateBulk() {
  const picks = [...document.querySelectorAll('.pick')];
  const picked = picks.filter((x) => x.checked);
  const bar = document.getElementById('bulkbar');
  const cnt = document.getElementById('pickCount');
  const btn = document.querySelector('[data-action=batchDelete]');
  const allBox = document.getElementById('pickAll');

  if (bar) bar.hidden = picks.length === 0;
  if (cnt) cnt.textContent = `已选 ${picked.length} 项`;
  if (btn) btn.disabled = picked.length === 0;
  if (allBox) {
    allBox.checked = picks.length > 0 && picked.length === picks.length;
    allBox.indeterminate = picked.length > 0 && picked.length < picks.length;
  }
}

function onPickChange(e) {
  const t = e.target;
  if (t.id === 'pickAll') {
    document.querySelectorAll('.pick').forEach((x) => {
      x.checked = t.checked;
    });
  } else if (!t.classList.contains('pick')) {
    return;
  }
  updateBulk();
}

/* ---------------- 弹窗基础设施 ---------------- */

function openModal(inner, { wide = false } = {}) {
  closeModal();
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.id = 'overlay';
  ov.innerHTML = `<div class="modal" ${wide ? 'style="width:min(680px,100%)"' : ''}>${inner}</div>`;
  ov.addEventListener('mousedown', (e) => {
    if (e.target === ov) closeModal();
  });
  document.body.appendChild(ov);
  document.body.style.overflow = 'hidden';
  return ov;
}

function closeModal() {
  const ov = document.getElementById('overlay');
  if (ov) ov.remove();
  document.body.style.overflow = '';
}

function confirmBox(title, text, okText = '确定', danger = true) {
  return new Promise((resolve) => {
    const ov = openModal(`
      <div class="modal-head"><h3>${esc(title)}</h3></div>
      <div class="modal-body"><p style="margin:0;color:var(--muted);font-size:13.5px;line-height:1.6">${esc(text)}</p></div>
      <div class="modal-foot">
        <button class="btn ghost" data-act="no">取消</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" data-act="yes">${esc(okText)}</button>
      </div>`);
    ov.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      closeModal();
      resolve(act === 'yes');
    });
  });
}

/* ---------------- 监控项表单 ---------------- */

const CRON_PRESETS = [
  ['* * * * *', '每分钟'],
  ['*/5 * * * *', '5 分钟'],
  ['*/10 * * * *', '10 分钟'],
  ['*/30 * * * *', '30 分钟'],
  ['0 * * * *', '每小时'],
  ['0 0 * * *', '每天 0 点'],
];

const TIMEZONES = ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'UTC', 'Europe/London', 'America/New_York'];

function monitorForm(m) {
  const isEdit = Boolean(m);
  const v = m || {
    name: '',
    url: '',
    method: 'GET',
    trigger: 'cronjob',
    cron: '*/5 * * * *',
    timezone: 'Asia/Shanghai',
    timeout: 15,
    expectStatus: '2xx',
    keyword: '',
    retryCount: 0,
    retryInterval: 3,
    alert: true,
    enabled: true,
  };

  const ov = openModal(`
    <div class="modal-head"><h3>${isEdit ? '编辑监控' : '新增监控'}</h3></div>
    <div class="modal-body">
      <form id="monForm" class="form">
        <div class="field">
          <label>名称</label>
          <input name="name" value="${esc(v.name)}" placeholder="例如：主站首页" required maxlength="100" />
        </div>
        <div class="field">
          <label>目标地址</label>
          <input name="url" value="${esc(v.url)}" placeholder="https://example.com" required />
          <div class="hint">只支持 http / https</div>
        </div>

        <div class="field">
          <label>触发方式</label>
          <div class="seg">
            <label>
              <input type="radio" name="trigger" value="cronjob" ${v.trigger === 'cronjob' || !v.trigger ? 'checked' : ''} />
              <span class="dotmark"></span>
              <div><b>cron-job.org 定时</b><span>任意 cron 表达式，外部调度器每分钟检查</span></div>
            </label>
            <label>
              <input type="radio" name="trigger" value="cf" ${v.trigger === 'cf' ? 'checked' : ''} />
              <span class="dotmark"></span>
              <div><b>Cloudflare 定时</b><span>Worker 内置 Cron，不依赖第三方，免费额度内</span></div>
            </label>
            ${isEdit && v.trigger === 'external' ? `<label>
              <input type="radio" name="trigger" value="external" checked />
              <span class="dotmark"></span>
              <div><b>直连（不改远端）</b><span>cron-job.org 直接检查目标站，本站不记录结果</span></div>
            </label>` : ''}
          </div>
          <div class="hint">从「直连」切到上面两种会改写远端任务地址，改回直连可以还原。</div>
        </div>

        <div class="field">
          <label>执行频率</label>
          <input name="cron" value="${esc(v.cron)}" placeholder="*/5 * * * *" required />
          <div class="chips">
            ${CRON_PRESETS.map(([c, t]) => `<button type="button" class="chip" data-cron="${c}">${t}</button>`).join('')}
          </div>
          <div class="hint" id="cronHint">${esc(cronText(v.cron))}</div>
        </div>

        <div class="field">
          <label>时区</label>
          <select name="timezone">
            ${TIMEZONES.map((t) => `<option ${t === v.timezone ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>

        <div class="grid2">
          <div class="field">
            <label>请求方法</label>
            <select name="method">
              ${['GET', 'HEAD', 'POST']
                .map((x) => `<option value="${x}" ${(v.method || 'GET') === x ? 'selected' : ''}>${x}</option>`)
                .join('')}
            </select>
            <div class="hint">HEAD 只取响应头，适合省流量的健康检查</div>
          </div>
          <div class="field">
            <label>超时（秒）</label>
            <input name="timeout" type="number" min="5" max="60" value="${v.timeout}" />
          </div>
        </div>

        <div class="grid2">
          <div class="field">
            <label>失败重试次数</label>
            <input name="retryCount" type="number" min="0" max="5" value="${v.retryCount ?? 0}" />
            <div class="hint">0 表示不重试，最多 5 次</div>
          </div>
          <div class="field">
            <label>重试间隔（秒）</label>
            <input name="retryInterval" type="number" min="1" max="30" value="${v.retryInterval ?? 3}" />
            <div class="hint">两次尝试之间等待多久</div>
          </div>
        </div>

        <div class="grid2">
          <div class="field">
            <label>期望状态码</label>
            <input name="expectStatus" value="${esc(v.expectStatus)}" placeholder="2xx / 200 / 200-299" />
          </div>
          <div class="field">
            <label>关键字（可选）</label>
            <input name="keyword" value="${esc(v.keyword)}" placeholder="响应里必须包含的文字" />
          </div>
        </div>

        <div class="switch">
          <div class="txt"><b>异常时发送 Telegram 通知</b><span>正常转失败时推一条，恢复时再推一条，故障持续期间不重复</span></div>
          <label class="toggle"><input type="checkbox" name="alert" ${v.alert ? 'checked' : ''} /><span class="track"></span></label>
        </div>
        <div class="switch">
          <div class="txt"><b>启用</b><span>关闭后停止调度，但保留历史记录</span></div>
          <label class="toggle"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''} /><span class="track"></span></label>
        </div>
      </form>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-act="cancel">取消</button>
      <button class="btn primary" data-act="save">${isEdit ? '保存' : '创建'}</button>
    </div>`);

  const form = ov.querySelector('#monForm');
  const cronInput = form.querySelector('[name=cron]');
  const hint = ov.querySelector('#cronHint');

  const syncHint = () => {
    hint.textContent = cronText(cronInput.value);
    const isCf = form.querySelector('[name=trigger]:checked').value === 'cf';
    hint.textContent += isCf ? ' · 由 Cloudflare 每分钟 tick 派发' : '';
  };
  cronInput.addEventListener('input', syncHint);
  form.querySelectorAll('[name=trigger]').forEach((r) => r.addEventListener('change', syncHint));

  ov.querySelectorAll('[data-cron]').forEach((b) =>
    b.addEventListener('click', () => {
      cronInput.value = b.dataset.cron;
      syncHint();
    }),
  );

  ov.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'cancel') closeModal();
    if (act !== 'save') return;

    const btn = e.target.closest('[data-act=save]');
    const body = {
      name: form.querySelector('[name=name]').value.trim(),
      url: form.querySelector('[name=url]').value.trim(),
      method: form.querySelector('[name=method]').value,
      trigger: form.querySelector('[name=trigger]:checked').value,
      cron: form.querySelector('[name=cron]').value.trim(),
      timezone: form.querySelector('[name=timezone]').value,
      timeout: Number(form.querySelector('[name=timeout]').value),
      expectStatus: form.querySelector('[name=expectStatus]').value.trim(),
      keyword: form.querySelector('[name=keyword]').value.trim(),
      retryCount: Number(form.querySelector('[name=retryCount]').value) || 0,
      retryInterval: Number(form.querySelector('[name=retryInterval]').value) || 3,
      alert: form.querySelector('[name=alert]').checked,
      enabled: form.querySelector('[name=enabled]').checked,
    };
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const res = isEdit
        ? await api(`/api/monitors/${m.id}`, { method: 'PUT', body })
        : await api('/api/monitors', { method: 'POST', body });
      closeModal();
      toast(isEdit ? '已保存' : '已创建');
      if (res?.warning) toast(res.warning, 'warn');
      await loadAdmin();
    } catch (ex) {
      btn.disabled = false;
      btn.textContent = isEdit ? '保存' : '创建';
      toast(ex.message, 'bad');
    }
  });
}

/* ---------------- 设置 ---------------- */

async function openSettings() {
  const s = await api('/api/settings').catch(() => ({
    showUrl: true,
    cronApi: false,
    telegram: { chatId: '', configured: false, pushEnabled: true, tokenSet: false, tokenHint: '', tokenFromEnv: false },
  }));
  const tg = s.telegram || {};

  const ov = openModal(`
    <div class="modal-head"><h3>设置</h3></div>
    <div class="modal-body">
      <div class="switch">
        <div class="txt"><b>在状态页显示目标域名</b><span>关闭后公开页面只显示名称和状态，不暴露监控地址</span></div>
        <label class="toggle"><input type="checkbox" id="showUrl" ${s.showUrl ? 'checked' : ''} /><span class="track"></span></label>
      </div>

      <div class="section-title">Telegram 通知</div>

      <div class="field">
        <label for="tgToken">Bot Token</label>
        <input id="tgToken" type="password" autocomplete="off" spellcheck="false"
          placeholder="${tg.tokenSet ? '已配置，留空表示不修改' : '123456789:AA…（找 @BotFather 要）'}" />
        <div class="hint" id="tgTokenHint">${tg.tokenSet ? `当前：${esc(tg.tokenHint)}${tg.tokenFromEnv ? '（来自环境变量）' : ''}` : '还没有配置'}</div>
      </div>

      <div class="field" style="margin-top:12px">
        <label for="tgChat">Chat ID</label>
        <input id="tgChat" value="${esc(tg.chatId || '')}" placeholder="例如 123456789" />
        <div class="hint">先给机器人发一条消息，再用 @userinfobot 查自己的 ID；群聊 ID 是负数</div>
      </div>

      <div class="switch" style="margin-top:6px">
        <div class="txt"><b>启用推送</b><span>关闭后不再发告警，配置保留</span></div>
        <label class="toggle"><input type="checkbox" id="tgPush" ${tg.pushEnabled !== false ? 'checked' : ''} /><span class="track"></span></label>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:2px">
        <button class="btn" data-act="tgSave">保存 Telegram 设置</button>
        <button class="btn ghost" data-act="tgTest">发送测试消息</button>
        ${tg.tokenSet && !tg.tokenFromEnv ? '<button class="btn danger sm" data-act="tgClear">清除 Token</button>' : ''}
      </div>

      <div class="section-title">运行信息</div>
      <div class="kv" style="display:grid;gap:8px">
        <div>cron-job.org 接口：<b>${s.cronApi ? '已配置' : '未配置 API key'}</b></div>
        <div>签名密钥：<b>${s.secretNextSet ? '已预置新密钥（待切换）' : '正常'}</b></div>
        ${
          s.secretNextSet
            ? '<div><button class="btn sm" data-act="rebuildAll">重建全部远端任务（换用新 key）</button><div class="hint" style="margin-top:6px">换完后把 SESSION_SECRET 改成同一个新值，确认登录正常，再删掉 SESSION_SECRET_NEXT</div></div>'
            : ''
        }
        <div>CF 定时：Worker 每分钟 tick，按各监控的 cron 命中执行</div>
        <div>清理策略：每天 04:00 清理，每个监控只保留最近 50 条检查记录</div>
        <div>自动同步：每天 03:00 核对 cron-job.org 上的任务是否还存在</div>
        <div style="margin-top:4px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <a class="btn sm ghost" href="/api/export" download="cron-job-export.json">导出配置 JSON</a>
          <button class="btn sm ghost" data-act="import">导入配置 JSON</button>
          <input type="file" id="importFile" accept=".json,application/json" hidden />
          <span class="hint">不含 Bot Token 和任何密钥</span>
        </div>
      </div>
    </div>
    <div class="modal-foot"><button class="btn primary" data-act="ok">完成</button></div>`);

  const $ = (id) => ov.querySelector(`#${id}`);

  // 导入配置：选文件 → 确认 → POST /api/import（名称+地址去重，不覆盖现有项）
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      toast('不是合法的 JSON 文件', 'bad');
      return;
    }
    const list = Array.isArray(data?.monitors) ? data.monitors : Array.isArray(data) ? data : null;
    if (!list || !list.length) {
      toast('文件里没有 monitors 数组', 'bad');
      return;
    }

    const willRun = list.filter((m) => m?.enabled !== false).length;
    const ok = await confirmBox(
      '导入配置',
      `将导入 ${list.length} 个监控，其中 ${willRun} 个会立即开始调度，其余保持暂停。` +
        `名称和地址都相同的会被跳过；远端任务一次最多建 ${5} 个，剩下的在列表里点「重建」即可。`,
      '导入',
      false,
    );
    if (!ok) {
      openSettings();
      return;
    }

    try {
      const r = await api('/api/import', { method: 'POST', body: data });
      closeModal();
      const bits = [`新建 ${r.created} 个`, `跳过 ${r.skipped} 个`];
      if (r.jobs) bits.push(`建远端任务 ${r.jobs} 个`);
      if (r.needsJob) bits.push(`${r.needsJob} 个待重建`);
      toast(`导入完成：${bits.join('，')}`, r.failed?.length ? 'warn' : 'ok');
      if (r.failed?.length) {
        toast(`${r.failed.length} 个没导入：${r.failed[0].name} — ${r.failed[0].error}`, 'bad');
      }
      await loadAdmin();
    } catch (err) {
      toast(err.message, 'bad');
      openSettings();
    }
  });

  $('showUrl').addEventListener('change', async () => {
    const box = $('showUrl');
    try {
      await api('/api/settings', { method: 'POST', body: { showUrl: box.checked } });
      adminData.settings.showUrl = box.checked;
      toast(box.checked ? '状态页将显示域名' : '状态页已隐藏域名');
    } catch (e) {
      box.checked = !box.checked;
      toast(e.message, 'bad');
    }
  });

  ov.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;

    if (act === 'ok') return closeModal();

    if (act === 'import') {
      const input = $('importFile');
      input.value = '';
      input.click();
      return;
    }

    if (act === 'tgSave') {
      const btn = e.target.closest('[data-act=tgSave]');
      btn.disabled = true;
      btn.textContent = '保存中…';
      try {
        const res = await api('/api/settings', {
          method: 'POST',
          body: {
            tgChatId: $('tgChat').value.trim(),
            tgBotToken: $('tgToken').value.trim(),
            tgPushEnabled: $('tgPush').checked,
          },
        });
        $('tgToken').value = '';
        const t = res.telegram || {};
        $('tgTokenHint').textContent = t.tokenSet
          ? `当前：${t.tokenHint}${t.tokenFromEnv ? '（来自环境变量）' : ''}`
          : '还没有配置';
        $('tgToken').placeholder = t.tokenSet ? '已配置，留空表示不修改' : '123456789:AA…（找 @BotFather 要）';
        toast('Telegram 设置已保存');
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
        btn.textContent = '保存 Telegram 设置';
      }
      return;
    }

    if (act === 'tgTest') {
      const btn = e.target.closest('[data-act=tgTest]');
      btn.disabled = true;
      btn.textContent = '发送中…';
      try {
        await api('/api/settings/test-telegram', { method: 'POST' });
        toast('测试消息已发送，去 Telegram 看看');
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
        btn.textContent = '发送测试消息';
      }
      return;
    }

    if (act === 'rebuildAll') {
      const btn = e.target.closest('[data-act=rebuildAll]');
      btn.disabled = true;
      btn.textContent = '重建中…';
      try {
        const r = await api('/api/cron/rebuild-all', { method: 'POST' });
        const left = r.remaining || 0;
        if (r.failed?.length) toast(`${r.rebuilt} 个已换新 key，${r.failed.length} 个失败`, 'bad');
        else if (left) toast(`${r.rebuilt} 个已换新 key，还有 ${left} 个：再点一次继续`, 'warn');
        else toast(`${r.rebuilt} 个远端任务已换用新 key`);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
        btn.textContent = '重建全部远端任务（换用新 key）';
      }
      return;
    }

    if (act === 'tgClear') {
      const ok = await confirmBox('清除 Token', '清除后 Telegram 推送会停止，直到重新填写。', '清除');
      if (!ok) return;
      try {
        await api('/api/settings', { method: 'POST', body: { clearToken: true } });
        toast('已清除');
      } catch (err) {
        toast(err.message, 'bad');
      }
      return openSettings();
    }
  });
}

/* ---------------- 同步面板 ---------------- */

async function runSync() {
  const btn = document.querySelector('[data-action=sync]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '同步中…';
  }
  try {
    const { report } = await api('/api/cron/sync', { method: 'POST' });
    renderSyncReport(report);
    await loadAdmin();
    toast(`同步完成：远端 ${report.remoteJobs} 个任务`);
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '同步 cron-job.org';
    }
  }
}

function renderSyncReport(r) {
  const box = document.getElementById('syncResult');
  if (!box) return;

  const group = (label, items, render) =>
    items.length
      ? `<div class="sync-group"><div class="glabel">${label} · ${items.length}</div>${items.map(render).join('')}</div>`
      : '';

  const html = `
    <div class="card sync-panel">
      <h4>同步结果</h4>
      <div class="kv">
        <span>本地 <b>${r.total}</b></span>
        <span>远端 <b>${r.remoteJobs}</b></span>
        <span>一致 <b>${r.ok}</b></span>
        <span>CF 定时 <b>${r.cf}</b></span>
      </div>
      ${group('远端已删除', r.missing, (x) => `<div class="sync-item"><span class="grow">${esc(x.name)} <code>#${x.jobId}</code></span><button class="btn sm" data-action="rebuild" data-id="${x.id}">重建任务</button></div>`)}
      ${group('状态不一致', r.disabled, (x) => `<div class="sync-item"><span class="grow">${esc(x.name)}</span><code>${esc(x.reason)}</code></div>`)}
      ${group('本站孤儿任务（可删除）', r.orphan, (x) => `<div class="sync-item"><span class="grow">${esc(x.title || x.url)} <code>#${x.jobId}</code></span><button class="btn sm danger" data-action="dropJob" data-job="${x.jobId}">删除远端</button></div>`)}
      ${group('外部任务（可纳管）', r.external, (x) => `<div class="sync-item"><span class="grow">${esc(x.title || x.url)} <code>${esc(x.cron)}</code></span><button class="btn sm" data-action="import" data-job="${x.jobId}">仅纳管</button><button class="btn sm ghost" data-action="takeover" data-job="${x.jobId}">接管并统计</button></div>`)}
      ${!r.missing.length && !r.disabled.length && !r.orphan.length && !r.external.length ? '<div class="sync-group"><div class="sync-item">一切一致，没有需要处理的项目 ✅</div></div>' : ''}
      <div class="hint" style="color:var(--muted);font-size:11.5px;margin-top:10px">
        「仅纳管」不动远端任务，cron-job.org 仍直接打目标站，本站看不到结果；<br />
        「接管并统计」会把该任务的 URL 改成本站 /api/hit（原地址会记在监控项里，可随时改回直连）。
      </div>
    </div>`;
  box.innerHTML = html;
}

/* ---------------- 动作分发 ---------------- */

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const id = Number(el.dataset.id);

  if (action === 'theme') return toggleTheme();

  if (action === 'logout') {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    return navigate('/');
  }

  if (action === 'new') return monitorForm(null);
  if (action === 'settings') return openSettings();
  if (action === 'sync') return runSync();

  const m = adminData.monitors.find((x) => x.id === id);

  if (action === 'edit' && m) return monitorForm(m);

  if (action === 'test' && m) {
    el.disabled = true;
    el.textContent = '测试中…';
    try {
      const res = await api(`/api/monitors/${m.id}/test`, { method: 'POST' });
      const r = res.result;
      toast(r.ok ? `正常 · HTTP ${r.status} · ${r.duration}ms` : `异常 · ${r.error || `HTTP ${r.status}`}`, r.ok ? 'ok' : 'bad');
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    } finally {
      el.disabled = false;
      el.textContent = '测试';
    }
    return;
  }

  if (action === 'toggle' && m) {
    try {
      const res = await api(`/api/monitors/${m.id}/toggle`, { method: 'POST' });
      if (res.warning) toast(res.warning, 'warn');
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    }
    return;
  }

  if (action === 'delete' && m) {
    const ok = await confirmBox(
      '删除监控',
      m.trigger === 'external'
        ? `确定删除「${m.name}」？只会解除纳管并清掉本站记录，cron-job.org 上的任务 #${m.jobId ?? '—'} 保留不动。`
        : `确定删除「${m.name}」？历史检查记录会一并清除，cron-job.org 上的任务也会删掉。`,
      '删除',
    );
    if (!ok) return;
    try {
      const res = await api(`/api/monitors/${m.id}`, { method: 'DELETE' });
      if (res.warning) toast(res.warning, 'warn');
      toast(res.note || '已删除');
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    }
    return;
  }

  if (action === 'batchDelete') {
    const ids = [...document.querySelectorAll('.pick:checked')].map((x) => Number(x.dataset.id));
    if (!ids.length) return;
    const picked = adminData.monitors.filter((m) => ids.includes(m.id));
    const ext = picked.filter((m) => m.trigger === 'external').length;
    const remote = picked.filter((m) => m.trigger !== 'external' && m.jobId).length;
    const lines = [`确定删除选中的 ${ids.length} 个监控？`];
    if (ext) lines.push(`其中 ${ext} 个是直连，只解除纳管，cron-job.org 上的任务保留。`);
    if (remote) lines.push(`${remote} 个远端任务会被删掉（消耗 ${remote} 次 cron-job.org API 配额）。`);
    lines.push('历史检查记录会一并清除。');
    const ok = await confirmBox('批量删除', lines.join(''), '删除');
    if (!ok) return;
    try {
      const res = await api('/api/monitors/batch-delete', { method: 'POST', body: { ids } });
      if (res.warnings?.length) toast(res.warnings.join('；'), 'warn');
      else toast(`已删除 ${res.deleted} 个监控`);
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    }
    return;
  }

  if (action === 'rebuild') {
    el.disabled = true;
    el.textContent = '重建中…';
    try {
      await api(`/api/monitors/${id}/rebuild`, { method: 'POST' });
      toast('任务已重建');
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    } finally {
      el.disabled = false;
      el.textContent = '重建任务';
    }
    return;
  }

  if (action === 'dropJob') {
    const jobId = Number(el.dataset.job);
    const ok = await confirmBox('删除远端任务', `确定从 cron-job.org 删除任务 #${jobId}？此操作不可撤销。`, '删除');
    if (!ok) return;
    try {
      await api(`/api/cron/jobs/${jobId}`, { method: 'DELETE' });
      toast('远端任务已删除');
      await runSync();
    } catch (ex) {
      toast(ex.message, 'bad');
    }
    return;
  }

  if (action === 'import' || action === 'takeover') {
    const jobId = Number(el.dataset.job);
    const takeover = action === 'takeover';
    if (takeover) {
      const ok = await confirmBox(
        '接管任务',
        `会把 cron-job.org 上任务 #${jobId} 的地址改成经本站 /api/hit 检查，这样才能记录统计。原地址会保存在监控项里，之后可以「改回直连」。`,
        '接管',
      );
      if (!ok) return;
    }
    el.disabled = true;
    el.textContent = takeover ? '接管中…' : '纳管中…';
    try {
      const res = await api('/api/cron/import', { method: 'POST', body: { jobId, takeover } });
      toast(takeover ? '已接管' : '已纳管');
      if (res.warning) toast(res.warning, 'warn');
      await runSync();
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
      el.disabled = false;
      el.textContent = takeover ? '接管并统计' : '仅纳管';
    }
  }

  if (action === 'direct' && m) {
    const ok = await confirmBox(
      '改回直连',
      `会把 cron-job.org 上的任务地址还原成 ${m.url}，之后本站不再记录这个站的检查结果。`,
      '改回直连',
    );
    if (!ok) return;
    el.disabled = true;
    try {
      await api(`/api/monitors/${m.id}/direct`, { method: 'POST' });
      toast('已改回直连');
      await loadAdmin();
    } catch (ex) {
      toast(ex.message, 'bad');
    } finally {
      el.disabled = false;
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

/* ---------------- 启动 ---------------- */

route();
