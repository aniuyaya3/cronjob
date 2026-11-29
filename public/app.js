/* 站点监控前端：纯原生 JS，无构建步骤 */

const state = {
  authed: false,
  view: 'status',
  status: null,
  monitors: [],
  cronApi: false,
  origin: '',
  editing: null,
  timer: null,
  busy: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401) {
    state.authed = false;
    renderAuthBtn();
  }
  if (!res.ok) throw new Error(data?.error || `请求失败 (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = 'toast ' + type), 3600);
}

/* ---------------- 格式化 ---------------- */

function fmtAgo(ts) {
  if (!ts) return '从未';
  const d = Math.max(0, Date.now() - ts);
  if (d < 60e3) return `${Math.floor(d / 1000)} 秒前`;
  if (d < 3600e3) return `${Math.floor(d / 60e3)} 分钟前`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)} 小时前`;
  return `${Math.floor(d / 86400e3)} 天前`;
}

function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtMs(v) {
  if (v === null || v === undefined) return '—';
  return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v} ms`;
}

function fmtPct(v) {
  if (v === null || v === undefined) return '—';
  return `${v.toFixed(v >= 99.95 || v === 100 ? 0 : 2)}%`;
}

function uptimeTone(v) {
  if (v === null || v === undefined) return '';
  if (v >= 99.5) return 'color:var(--green)';
  if (v >= 95) return 'color:var(--amber)';
  return 'color:var(--red)';
}

/* ---------------- 认证按钮 ---------------- */

function renderAuthBtn() {
  const btn = $('#authBtn');
  btn.style.display = 'inline-block';
  if (state.authed) {
    btn.textContent = '退出';
    btn.onclick = async () => {
      await api('/api/logout', { method: 'POST' });
      state.authed = false;
      renderAuthBtn();
      route();
    };
  } else {
    btn.textContent = '登录';
    btn.onclick = () => {
      if (location.hash !== '#/admin') location.hash = '#/admin';
      else route();
    };
  }
}

/* ---------------- 状态页 ---------------- */

function beatClass(b) {
  if (!b.total) return 'blank';
  if (b.ok === b.total) return 'good';
  if (b.ok === 0) return 'bad';
  return 'partial';
}

function renderBeats(beats) {
  if (!beats || !beats.length) return '<div class="beats"></div>';
  return (
    '<div class="beats">' +
    beats
      .map((b) => {
        const d = new Date(b.day * 86400e3);
        const label = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        const tip = b.total
          ? `${label} · ${b.ok}/${b.total} 正常 · 平均 ${fmtMs(b.avgMs)}`
          : `${label} · 无数据`;
        return `<div class="beat ${beatClass(b)}" title="${esc(tip)}"></div>`;
      })
      .join('') +
    '</div>'
  );
}

function renderStatusCard(m) {
  const last = m.last;
  const cls = !m.enabled ? 'paused' : last ? (last.ok ? 'up' : 'down') : 'unknown';
  const dotCls = !m.enabled ? 'unknown' : last ? (last.ok ? 'up' : 'down') : 'unknown';
  const u = m.uptime || {};

  const statusText = !m.enabled
    ? '已暂停'
    : !last
      ? '等待首次检查'
      : last.ok
        ? `正常 · ${fmtMs(last.duration)}`
        : `故障${last.status ? ` · HTTP ${last.status}` : ''}${last.error ? ` · ${last.error}` : ''}`;

  return `
  <div class="card ${cls}">
    <div class="card-head">
      <span class="status-dot ${dotCls}"></span>
      <span class="card-name">${esc(m.name)}</span>
      <span class="card-url" title="${esc(m.url)}">${esc(m.url)}</span>
    </div>
    <div class="card-body">
      <div>
        <div class="big-uptime" style="${uptimeTone(u.h24)}">${fmtPct(u.h24)}<small>24 小时在线率</small></div>
      </div>
      <div>
        ${renderBeats(m.heartbeat)}
        <div class="metrics">
          <span class="metric">7 天 <b style="${uptimeTone(u.d7)}">${fmtPct(u.d7)}</b></span>
          <span class="metric">30 天 <b style="${uptimeTone(u.d30)}">${fmtPct(u.d30)}</b></span>
          <span class="metric">平均响应 <b>${fmtMs(m.avgMs?.h24)}</b></span>
          <span class="metric">24h 检查 <b>${m.total?.h24 ?? 0}</b> 次</span>
        </div>
      </div>
    </div>
    <div class="card-foot">
      <span>${esc(statusText)}</span>
      <span>最近检查 ${fmtAgo(last?.ts)}</span>
      ${last?.ts ? `<span>${fmtClock(last.ts)}</span>` : ''}
    </div>
  </div>`;
}

async function renderStatus() {
  const view = $('#view');
  view.innerHTML = '<div class="loading">加载中…</div>';
  try {
    const data = await api('/api/status');
    state.status = data;
    renderSummary(data.summary);

    if (!data.monitors.length) {
      view.innerHTML = `<div class="empty-state"><div class="big">📡</div>还没有监控项<br/><br/><button onclick="location.hash='#/admin'">去添加</button></div>`;
      return;
    }
    view.innerHTML = `<div class="cards">${data.monitors.map(renderStatusCard).join('')}</div>`;
  } catch (e) {
    view.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
  }
}

function renderSummary(s) {
  if (!s) {
    $('#summary').innerHTML = '';
    return;
  }
  $('#summary').innerHTML = `
    <span class="pill up"><span class="n">${s.up}</span> 正常</span>
    ${s.down ? `<span class="pill down"><span class="n">${s.down}</span> 故障</span>` : ''}
    ${s.paused ? `<span class="pill paused"><span class="n">${s.paused}</span> 暂停</span>` : ''}`;
}

/* ---------------- 登录 ---------------- */

function renderLogin() {
  const view = $('#view');
  view.innerHTML = `
  <div class="login-box">
    <h2>管理员登录</h2>
    <p>登录后可添加、编辑、删除监控项</p>
    <div class="field"><label>用户名</label><input id="lg-user" autocomplete="username" value="admin" /></div>
    <div class="field"><label>密码</label><input id="lg-pass" type="password" autocomplete="current-password" /></div>
    <button class="primary" style="width:100%" id="lg-btn">登录</button>
  </div>`;

  const submit = async () => {
    const btn = $('#lg-btn');
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      await api('/api/login', {
        method: 'POST',
        body: { username: $('#lg-user').value.trim(), password: $('#lg-pass').value },
      });
      state.authed = true;
      renderAuthBtn();
      toast('登录成功', 'ok');
      route();
    } catch (e) {
      toast(e.message, 'error');
      btn.disabled = false;
      btn.textContent = '登录';
    }
  };
  $('#lg-btn').onclick = submit;
  $('#lg-pass').onkeydown = (e) => {
    if (e.key === 'Enter') submit();
  };
  $('#lg-user').onkeydown = (e) => {
    if (e.key === 'Enter') $('#lg-pass').focus();
  };
}

/* ---------------- 管理页 ---------------- */

function renderMonitorRow(m) {
  const s = m.stats || {};
  const last = m.last;
  const stateBadge = !m.enabled
    ? '<span class="badge off">暂停</span>'
    : last
      ? last.ok
        ? '<span class="badge on">正常</span>'
        : '<span class="badge warn">故障</span>'
      : '<span class="badge off">待检查</span>';

  return `
  <tr data-id="${m.id}">
    <td class="name">${esc(m.name)}${m.jobId ? '' : ' <span class="badge warn" title="未在 cron-job.org 创建任务">未调度</span>'}</td>
    <td class="url hide-sm" title="${esc(m.url)}">${esc(m.url)}</td>
    <td class="hide-sm"><code class="cron">${esc(m.cron)}</code>${
      m.cronText && m.cronText !== m.cron ? `<span class="cron-desc">${esc(m.cronText)}</span>` : ''
    }</td>
    <td>${stateBadge}</td>
    <td class="hide-sm">
      <div style="font-size:12px">${fmtAgo(last?.ts)}</div>
      <div style="font-size:11px;color:var(--text-faint)">${last ? (last.ok ? fmtMs(last.duration) : last.status ? 'HTTP ' + last.status : '无响应') : '—'}</div>
    </td>
    <td class="actions">
      <button class="sm ghost" data-act="test">测试</button>
      <button class="sm ghost" data-act="toggle">${m.enabled ? '暂停' : '启用'}</button>
      <button class="sm ghost" data-act="edit">编辑</button>
      <button class="sm danger" data-act="del">删除</button>
    </td>
  </tr>`;
}

async function renderAdmin() {
  const view = $('#view');
  if (!state.authed) return renderLogin();

  view.innerHTML = '<div class="loading">加载中…</div>';
  try {
    const [data, legacy] = await Promise.all([
      api('/api/monitors'),
      api('/api/migrate/legacy').catch(() => null),
    ]);
    state.monitors = data.monitors;
    state.cronApi = data.cronApi;
    state.origin = data.origin;

    const legacyBar =
      legacy && legacy.pending > 0
        ? `<div class="panel" style="margin-top:0;border-color:#3d3418;background:#1d1a10">
             <div class="panel-head" style="margin-bottom:0">
               <span style="font-size:16px">🗂️</span>
               <div>
                 <h2 style="font-size:14px">检测到旧版数据</h2>
                 <div class="hint">urls 表里有 ${legacy.total} 条记录，其中 ${legacy.pending} 条还没迁移${
                   legacy.already ? `（${legacy.already} 条已存在，会跳过）` : ''
                 }</div>
               </div>
               <div class="spacer"></div>
               <button class="primary sm" id="migrateBtn">迁移 ${legacy.pending} 条</button>
             </div>
           </div>`
        : '';

    const rows = data.monitors.map(renderMonitorRow).join('');
    view.innerHTML = `
      ${legacyBar}
      <div class="panel">
        <div class="panel-head">
          <h2>监控项</h2>
          <span class="hint">${data.monitors.length} 个</span>
          <div class="spacer"></div>
          <button class="sm ghost" id="syncBtn" title="核对 cron-job.org 上的任务是否与本地一致（消耗 1 次 API 配额）">同步检查</button>
          <button class="primary sm" id="addBtn">+ 新建监控</button>
        </div>
        ${
          !state.cronApi
            ? `<div class="tip" style="margin-bottom:12px;color:var(--amber)">⚠️ 未配置 CRONJOB_API_KEY，新建的监控不会被自动调度。请在 Worker 里 <code class="cron">wrangler secret put CRONJOB_API_KEY</code></div>`
            : ''
        }
        ${
          data.monitors.length
            ? `<table>
                 <thead><tr>
                   <th>名称</th><th class="hide-sm">地址</th><th class="hide-sm">计划</th>
                   <th>状态</th><th class="hide-sm">最近</th><th style="text-align:right">操作</th>
                 </tr></thead>
                 <tbody>${rows}</tbody>
               </table>`
            : `<div class="empty-state"><div class="big">🛰️</div>还没有监控项，点右上角新建一个</div>`
        }
      </div>`;

    $('#addBtn').onclick = () => openEditor(null);
    $('#syncBtn').onclick = runSync;
    const mb = $('#migrateBtn');
    if (mb) mb.onclick = runMigrate;

    $$('tbody tr').forEach((tr) => {
      const id = Number(tr.dataset.id);
      tr.addEventListener('click', (e) => {
        const act = e.target?.dataset?.act;
        if (!act) return;
        const m = state.monitors.find((x) => x.id === id);
        if (act === 'edit') openEditor(m);
        else if (act === 'del') confirmDelete(m);
        else if (act === 'toggle') toggleMonitor(m);
        else if (act === 'test') testMonitor(m, e.target);
      });
    });
  } catch (e) {
    view.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
  }
}

async function runMigrate() {
  const btn = $('#migrateBtn');
  btn.disabled = true;
  btn.textContent = '迁移中…';
  try {
    const r = await api('/api/migrate/legacy', { method: 'POST' });
    const parts = [`导入 ${r.imported} 条`, `跳过 ${r.skipped} 条`];
    if (r.jobs) parts.push(`建任务 ${r.jobs} 个`);
    if (r.jobErrors?.length) parts.push(`${r.jobErrors.length} 条没建上任务`);
    toast(parts.join('，'), r.warning || r.jobErrors?.length ? 'error' : 'ok');
    if (r.warning) console.warn(r.warning, r.jobErrors);
    renderAdmin();
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = '重试';
  }
}

async function runSync() {
  const btn = $('#syncBtn');
  btn.disabled = true;
  btn.textContent = '检查中…';
  try {
    const { report } = await api('/api/cron/sync', { method: 'POST' });
    const lines = [];
    if (report.ok) lines.push(`${report.ok} 个任务与远端一致`);
    if (report.missing.length) lines.push(`${report.missing.length} 个远端任务丢失：${report.missing.map((x) => x.name).join('、')}`);
    if (report.disabled.length) lines.push(`${report.disabled.length} 个状态不一致：${report.disabled.map((x) => x.name).join('、')}`);
    if (report.orphan.length) lines.push(`远端多出 ${report.orphan.length} 个孤儿任务`);
    toast(lines.join('；') || '一致', report.missing.length || report.disabled.length ? 'error' : 'ok');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '同步检查';
  }
}

async function toggleMonitor(m) {
  try {
    const r = await api(`/api/monitors/${m.id}/toggle`, { method: 'POST' });
    if (r.warning) toast(r.warning, 'error');
    else toast(r.enabled ? '已启用' : '已暂停', 'ok');
    renderAdmin();
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function testMonitor(m, btn) {
  btn.disabled = true;
  btn.textContent = '测试中';
  try {
    const { result } = await api(`/api/monitors/${m.id}/test`, { method: 'POST' });
    toast(
      result.ok ? `正常 · HTTP ${result.status} · ${result.duration} ms` : `失败 · ${result.status ? 'HTTP ' + result.status : result.error} · ${result.duration} ms`,
      result.ok ? 'ok' : 'error',
    );
    renderAdmin();
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = '测试';
  }
}

function confirmDelete(m) {
  if (!confirm(`删除「${m.name}」？\n历史检查记录会一并删除，不可恢复。`)) return;
  (async () => {
    try {
      const r = await api(`/api/monitors/${m.id}`, { method: 'DELETE' });
      if (r.warning) toast(r.warning, 'error');
      else toast('已删除', 'ok');
      renderAdmin();
    } catch (e) {
      toast(e.message, 'error');
    }
  })();
}

/* ---------------- 编辑器 ---------------- */

const PRESETS = [
  ['每分钟', '* * * * *'],
  ['每 5 分钟', '*/5 * * * *'],
  ['每 10 分钟', '*/10 * * * *'],
  ['每 30 分钟', '*/30 * * * *'],
  ['每小时', '0 * * * *'],
  ['每 6 小时', '0 */6 * * *'],
  ['每天 0 点', '0 0 * * *'],
];

function openEditor(m) {
  state.editing = m;
  const isNew = !m;
  const v = m || { name: '', url: '', cron: '*/5 * * * *', timezone: 'Asia/Shanghai', timeout: 15, expectStatus: '2xx', keyword: '', enabled: true, alert: true };

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="modal">
      <h3>${isNew ? '新建监控' : '编辑监控'}</h3>
      <div class="field"><label>名称</label><input id="f-name" placeholder="我的博客" value="${esc(v.name)}" /></div>
      <div class="field"><label>检查地址</label><input id="f-url" placeholder="https://example.com" value="${esc(v.url)}" /></div>
      <div class="field">
        <label>检查频率（cron 表达式，5 段）</label>
        <input id="f-cron" placeholder="*/5 * * * *" value="${esc(v.cron)}" style="font-family:ui-monospace,monospace" />
        <div class="presets">${PRESETS.map(([t, c]) => `<button type="button" data-cron="${esc(c)}">${esc(t)}</button>`).join('')}</div>
        <div class="tip">格式：分 时 日 月 周，例 <code class="cron">*/5 * * * *</code> = 每 5 分钟。<a href="https://crontab.guru" target="_blank" rel="noopener">看不懂？</a></div>
      </div>
      <div class="row2">
        <div class="field"><label>时区</label>
          <select id="f-tz">
            ${['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'UTC', 'Europe/London', 'America/New_York', 'America/Los_Angeles']
              .map((tz) => `<option value="${tz}" ${v.timezone === tz ? 'selected' : ''}>${tz}</option>`)
              .join('')}
          </select>
        </div>
        <div class="field"><label>超时（秒）</label><input id="f-timeout" type="number" min="5" max="60" value="${v.timeout}" /></div>
      </div>
      <div class="row2">
        <div class="field"><label>期望状态码</label><input id="f-expect" placeholder="2xx 或 200,301" value="${esc(v.expectStatus || '2xx')}" /></div>
        <div class="field"><label>内容关键字（可选）</label><input id="f-keyword" placeholder="页面须包含的文字" value="${esc(v.keyword || '')}" /></div>
      </div>
      <div class="row2">
        <div class="field"><label>启用</label>
          <select id="f-enabled"><option value="1" ${v.enabled ? 'selected' : ''}>是</option><option value="0" ${!v.enabled ? 'selected' : ''}>否（暂停）</option></select>
        </div>
        <div class="field"><label>故障时推送 Telegram</label>
          <select id="f-alert"><option value="1" ${v.alert ? 'selected' : ''}>是</option><option value="0" ${!v.alert ? 'selected' : ''}>否</option></select>
        </div>
      </div>
      <div class="modal-foot">
        <button id="f-cancel">取消</button>
        <button class="primary" id="f-save">${isNew ? '创建' : '保存'}</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  $('#f-cancel', overlay).onclick = close;
  $$('.presets button', overlay).forEach((b) => {
    b.onclick = () => ($('#f-cron', overlay).value = b.dataset.cron);
  });

  $('#f-save', overlay).onclick = async () => {
    const btn = $('#f-save', overlay);
    const payload = {
      name: $('#f-name', overlay).value.trim(),
      url: $('#f-url', overlay).value.trim(),
      cron: $('#f-cron', overlay).value.trim(),
      timezone: $('#f-tz', overlay).value,
      timeout: Number($('#f-timeout', overlay).value) || 15,
      expectStatus: $('#f-expect', overlay).value.trim(),
      keyword: $('#f-keyword', overlay).value.trim(),
      enabled: $('#f-enabled', overlay).value === '1',
      alert: $('#f-alert', overlay).value === '1',
    };

    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const r = isNew
        ? await api('/api/monitors', { method: 'POST', body: payload })
        : await api(`/api/monitors/${m.id}`, { method: 'PUT', body: payload });
      close();
      if (r.warning) toast(r.warning, 'error');
      else toast(isNew ? '已创建' : '已保存', 'ok');
      renderAdmin();
    } catch (e) {
      toast(e.message, 'error');
      btn.disabled = false;
      btn.textContent = isNew ? '创建' : '保存';
    }
  };

  setTimeout(() => $('#f-name', overlay)?.focus(), 50);
}

/* ---------------- 路由 ---------------- */

function route() {
  const hash = location.hash || '#/status';
  const tab = hash.startsWith('#/admin') ? 'admin' : 'status';
  state.view = tab;

  $$('#tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));

  clearInterval(state.timer);
  if (tab === 'status') {
    renderStatus();
    state.timer = setInterval(() => {
      if (document.visibilityState === 'visible') renderStatus();
    }, 30000);
  } else {
    renderAdmin();
  }
}

window.addEventListener('hashchange', route);

(async function init() {
  try {
    const s = await api('/api/session');
    state.authed = Boolean(s.authenticated);
  } catch {
    state.authed = false;
  }
  renderAuthBtn();
  route();
})();
