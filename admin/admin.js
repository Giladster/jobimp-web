// JobImp Admin: one page app. Data comes from /api/data (admin login needed).
'use strict';
const $ = s => document.querySelector(s);
const app = $('#app');
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => (+n || 0).toLocaleString('en-US');
const big = n => { n = +n || 0; return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'K' : num(n); };
const money = n => { n = +n || 0; return n === 0 ? '$0' : n < 0.01 ? '$' + n.toFixed(4) : n < 10 ? '$' + n.toFixed(2) : '$' + Math.round(n).toLocaleString('en-US'); };
const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '–');
const TZ = 'Asia/Jerusalem';
const dt = d => d ? new Date(d).toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–';
const day = d => d ? new Date(d + (String(d).length === 10 ? 'T12:00:00Z' : '')).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' }) : '–';
function ago(d) {
  if (!d) return 'never';
  const s = (Date.now() - new Date(d)) / 1000;
  if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + 'm ago'; if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
const pill = (t, k) => `<span class="pill ${k || ''}">${esc(t)}</span>`;
const ms = v => v == null ? '–' : v >= 1000 ? (v / 1000).toFixed(1) + 's' : v + 'ms';

function toast(msg, bad) {
  const t = document.createElement('div'); t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), bad ? 5000 : 2200);
}

async function api(op, data) {
  const r = await fetch('/api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...(data || {}) }) });
  const d = await r.json().catch(() => ({ error: 'Bad answer from the server.' }));
  if (r.status === 401) { showLogin(); throw new Error('signed out'); }
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}

/* ---------- tiny bar chart (one series, hover shows the value) ---------- */
function bars(values, labels, fmt) {
  const max = Math.max(...values, 0) || 1, n = values.length, w = 100 / n, gap = Math.min(0.6, w * 0.25);
  const rects = values.map((v, i) => {
    const h = v ? Math.max(1.5, (v / max) * 100) : 0;
    return `<rect x="${i * w + gap / 2}" y="${100 - h}" width="${w - gap}" height="${h}" rx="0.6" fill="var(--accent)" opacity="${v ? 0.9 : 0}"/>` +
      `<rect x="${i * w}" y="0" width="${w}" height="100" fill="transparent" data-i="${i}"/>`;
  }).join('');
  const id = 'c' + Math.random().toString(36).slice(2);
  setTimeout(() => {
    const el = document.getElementById(id); if (!el) return;
    const tip = el.querySelector('.tip');
    el.querySelectorAll('rect[data-i]').forEach(r => {
      r.addEventListener('mouseenter', () => {
        const i = +r.dataset.i, box = el.getBoundingClientRect(), rb = r.getBoundingClientRect();
        tip.innerHTML = `${esc(labels[i])}: <b>${esc(fmt(values[i]))}</b>`;
        tip.style.left = (rb.left - box.left + rb.width / 2) + 'px'; tip.style.top = (100 - (values[i] / max) * 100) * 1.2 - 4 + 'px'; tip.style.display = 'block';
      });
      r.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    });
  });
  return `<div class="chart" id="${id}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img">${rects}<line x1="0" y1="100" x2="100" y2="100" stroke="var(--line)" stroke-width="0.5" vector-effect="non-scaling-stroke"/></svg>
    <div class="tip"></div><div class="axis"><span>${esc(labels[0] || '')}</span><span>${esc(labels[labels.length - 1] || '')}</span></div></div>`;
}
/* Horizontal funnel: one shape per step, height = share of sign-ups. Hover shows details. */
function funnelViz(steps, f) {
  const n = steps.length, W = 1000, H = 220, mid = H / 2, sw = W / n, minH = 6;
  const base = i => (i === 4 ? f.old7 : f.signed);
  const hOf = v => (f.signed ? Math.max(minH, (v / f.signed) * H) : minH);
  const hs = steps.map(([, v]) => hOf(v));
  const shapes = steps.map(([, v], i) => {
    const x0 = i * sw + (i ? 2 : 0), x1 = (i + 1) * sw - (i < n - 1 ? 2 : 0), h0 = hs[i], h1 = i < n - 1 ? hs[i + 1] : hs[i];
    const op = (1 - i * 0.14).toFixed(2);
    return `<path d="M${x0},${mid - h0 / 2} L${x1},${mid - h1 / 2} L${x1},${mid + h1 / 2} L${x0},${mid + h0 / 2} Z" fill="var(--accent)" opacity="${op}" data-i="${i}" class="fseg"/>`;
  }).join('');
  const id = 'f' + Math.random().toString(36).slice(2);
  setTimeout(() => {
    const el = document.getElementById(id); if (!el) return;
    const tip = el.querySelector('.ftip');
    el.querySelectorAll('[data-i]').forEach(r => {
      const i = +r.dataset.i, [t, v, s] = steps[i];
      const show = e => {
        const prev = i ? steps[i - 1][1] : null, box = el.getBoundingClientRect();
        el.querySelectorAll('.fseg').forEach(p => p.classList.toggle('dimmed', +p.dataset.i !== i));
        tip.innerHTML = `<b>${esc(t)}</b><div class="dim">${esc(s)}</div>
          <div class="frow"><span>Users</span><b>${num(v)}</b></div>
          ${i ? `<div class="frow"><span>${i === 4 ? 'Of users 7+ days old' : 'Of all sign-ups'}</span><b>${pct(v, base(i))}</b></div>` : ''}
          ${i && i < 4 ? `<div class="frow"><span>From step before</span><b>${pct(v, prev)}</b></div><div class="frow"><span>Dropped here</span><b>${num(Math.max(0, prev - v))}</b></div>` : ''}`;
        tip.style.display = 'block';
        const x = Math.min(Math.max(e.clientX - box.left, 90), box.width - 90);
        tip.style.left = x + 'px'; tip.style.top = (e.clientY - box.top - 14) + 'px';
      };
      r.addEventListener('mousemove', show);
      r.addEventListener('mouseleave', () => { tip.style.display = 'none'; el.querySelectorAll('.fseg').forEach(p => p.classList.remove('dimmed')); });
    });
  });
  const cols = steps.map(([t, v], i) => `<div data-i="${i}"><div class="fname">${esc(t)}</div><div class="fnum">${num(v)}</div><div class="faint">${i ? pct(v, base(i)) : '100%'}</div></div>`).join('');
  return `<div class="fwrap"><div class="ffunnel" id="${id}"><div class="fcols">${cols}</div>
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="User funnel">${shapes}</svg><div class="ftip"></div></div></div>`;
}
const chartCard = (title, total, values, labels, fmt) => `<div class="card"><div class="row"><b class="grow">${esc(title)}</b><span class="dim">${esc(total)}</span></div><div style="margin-top:12px">${bars(values, labels, fmt)}</div></div>`;

/* ---------- login ---------- */
function showLogin(msg) {
  app.innerHTML = `<form class="login" id="lf"><h1>JobImp Admin</h1>
    <a class="gbtn" href="/api/login?google=1">Sign in with Google</a>
    <div class="faint" style="text-align:center;font-size:12px">or your JobImp app password</div>
    <input type="password" id="pw" placeholder="JobImp password" autocomplete="current-password">
    <label style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" id="rem" checked> Stay signed in</label>
    <button class="primary">Sign in</button><div class="err" id="lerr">${esc(msg || '')}</div></form>`;
  $('#lf').onsubmit = async e => {
    e.preventDefault();
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value, remember: $('#rem').checked }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { $('#lerr').textContent = d.error || 'Could not sign in.'; return; }
    shell(); route();
  };
}

/* ---------- layout + routing ---------- */
const PAGES = [
  ['overview', 'Overview'], ['funnel', 'User funnel'], ['agents', 'Agents'], ['ai', 'AI calls'], ['evals', 'Evals'], ['users', 'Users'], ['usage', 'Usage'], ['logs', 'App logs'],
  ['search', 'Job search'], ['sources', 'Data sources'], ['google', 'Gmail & Calendar'], ['vectors', 'Vector DB'], ['ab', 'A/B tests'], ['features', 'Features'], ['settings', 'Settings'],
];
let timer = null, CODE = '';
function shell() {
  app.innerHTML = `<div class="shell"><nav><div class="brand">JobImp <span>Admin</span></div>${CODE === 'main' ? '<span class="pill good envtag">LIVE</span>' : '<span class="pill warn envtag">DEV</span>'}
    ${PAGES.map(([k, t]) => `<a href="#${k}" data-k="${k}">${t}</a>`).join('')}
    <a href="#" class="out" id="out">Sign out</a></nav><main id="main"></main></div>`;
  $('#out').onclick = async e => { e.preventDefault(); await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"logout":true}' }); showLogin(); };
}
async function route() {
  if (timer) { clearInterval(timer); timer = null; }
  const [page, arg] = (location.hash.slice(1) || 'overview').split('/');
  const nav = page === 'user' ? 'users' : page === 'eval' ? 'evals' : page;
  document.querySelectorAll('nav a[data-k]').forEach(a => a.classList.toggle('on', a.dataset.k === nav));
  const main = $('#main'); if (!main) return;
  main.innerHTML = '<p class="dim">Loading…</p>';
  try { await (VIEWS[page] || VIEWS.overview)(main, arg ? decodeURIComponent(arg) : ''); }
  catch (e) { if (e.message !== 'signed out') main.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
window.addEventListener('hashchange', route);

const EVST = { agent: '', flag: '', days: 7, user: '' };
const AGENT_NAMES = { search: 'Job search', agent: 'Agent (chat)', email_reader: 'Email reader', steps: 'Steps builder', job_reader: 'Job reader', search_agent: 'Search agent' };
const flagPills = r => [r.f_error && pill('error', 'bad'), r.f_slow && pill('slow', 'warn'), r.f_reask && pill('asked again', 'warn'), r.f_undo && pill('undone', 'bad')].filter(Boolean).join(' ');
const head = (title, sub) => `<h1>${esc(title)}</h1><p class="sub">${sub || ''}</p>`;

const VIEWS = {
  /* ---------- Overview ---------- */
  async overview(m) {
    const { n, days, byAgent } = await api('overview');
    const L = days.map(d => day(d.day));
    const sum = k => days.reduce((a, d) => a + (+d[k] || 0), 0);
    m.innerHTML = head('Overview', 'The whole app at a glance. Days are Israel time.') + `
      <div class="tiles">
        ${tile('Users', num(n.users), `+${num(n.new7)} this week`)}
        ${tile('Active today', num(n.active1), `${num(n.active7)} this week`)}
        ${tile('Gmail connected', num(n.gmail), pct(n.gmail, n.users) + ' of users')}
        ${tile('Jobs tracked', num(n.jobs), 'all users')}
        ${tile('Agent questions', num(n.questions7), 'last 7 days')}
        ${tile('Emails + events read', num(n.reads7), 'last 7 days')}
        ${tile('AI cost', money(n.cost7), `${money(n.cost30)} last 30 days`)}
        ${tile('Errors', num(n.errors1), 'last 24 hours', n.errors1 ? '#logs' : '')}
      </div>
      <h2>Last 30 days</h2>
      <div class="grid2">
        ${chartCard('New users', num(sum('signups')), days.map(d => +d.signups), L, num)}
        ${chartCard('Active users', 'per day', days.map(d => +d.active), L, num)}
        ${chartCard('Agent questions', num(sum('questions')), days.map(d => +d.questions), L, num)}
        ${chartCard('AI cost', money(sum('cost')), days.map(d => +d.cost), L, money)}
      </div>
      <h2>AI cost by agent, last 30 days</h2>
      ${table(['Agent', 'Calls', 'Cost'], byAgent.map(a => [esc(a.name), num(a.calls), money(a.cost)]), 'No AI calls yet.')}`;
  },

  /* ---------- Funnel ---------- */
  async funnel(m, arg) {
    const days = +arg || 0;
    const { f } = await api('funnel', { days });
    const steps = [
      ['Signed up', f.signed, 'Made an account'], ['Connected Gmail', f.gmail, 'Gave read-only Gmail + Calendar'], ['First job found', f.job, 'Has at least one job in My jobs'],
      ['Used the Agent', f.agent, 'Asked the Agent at least once'], ['Came back after 7+ days', f.back7, `Of ${num(f.old7)} users who joined 7+ days ago`],
    ];
    m.innerHTML = head('User funnel', 'Where users drop off, from sign-up to coming back.') + `
      <div class="row" style="margin-bottom:16px">${[[0, 'All time'], [90, 'Joined last 90 days'], [30, 'Last 30 days'], [7, 'Last 7 days']].map(([d, t]) => `<button class="${d === days ? 'primary' : ''}" onclick="location.hash='funnel/${d}'">${t}</button>`).join('')}</div>
      <div class="card">${funnelViz(steps, f)}</div>
      <p class="faint">Hover a step for details. Size = share of all sign-ups. "Came back" counts users who opened the app on day 7 or later after joining (tracked from now on).</p>`;
  },

  /* ---------- Agents ---------- */
  async agents(m, arg) {
    const days = +arg || 7;
    const d = await api('agents', { days });
    const st = Object.fromEntries(d.stats.map(s => [s.agent, s]));
    if (!d.agents.length) { m.innerHTML = head('Agents') + '<div class="card empty">No agents yet. They appear here the first time the app uses each one (open the app and ask the Agent once).</div>'; return; }
    m.innerHTML = head('Agents', 'Every AI part of the app: its job, model, prompt and use. Edit and save to change it live (no code change needed).') +
      `<div class="row" style="margin-bottom:14px"><span class="dim">Use in the last</span>${[1, 7, 30, 90].map(x => `<button class="${x === days ? 'primary' : ''}" onclick="location.hash='agents/${x}'">${x === 1 ? '24 hours' : x + ' days'}</button>`).join('')}</div>` +
      d.agents.map(a => agentCard(a, st[a.agent] || {}, st['test:' + a.agent], d.versions.filter(v => v.agent === a.agent), d.models)).join('');
    d.agents.forEach(a => wireAgent(a, d.models));
  },

  /* ---------- AI calls ---------- */
  /* ---------- Evals: traces, flags, ratings ---------- */
  async evals(m) {
    const st = EVST;
    m.innerHTML = head('Evals', 'Every AI request step by step: what was asked, each action and its result, and the answer. Problem requests are flagged automatically. Rate answers good or bad.') + `
      <div class="tiles" id="etiles"></div>
      <div class="row" style="margin:18px 0 12px">
        <select id="ea"><option value="">All agents</option></select>
        <select id="ef">${[['', 'All requests'], ['flagged', 'Flagged (any problem)'], ['error', 'Errors'], ['slow', 'Slow (over 20s)'], ['reask', 'Asked again within 2 min'], ['undo', 'User pressed Undo'], ['bad', 'Rated bad'], ['good', 'Rated good'], ['unrated', 'Not rated']].map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
        <select id="ed">${[[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days']].map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
        <input id="eu" placeholder="User email or id" style="width:190px">
        <button id="ego">Show</button></div>
      <div class="tablewrap"><table><thead><tr><th>When</th><th>User</th><th>Agent</th><th>Question / input</th><th>Steps</th><th>Time</th><th>Cost</th><th>Flags</th><th>Rating</th></tr></thead><tbody id="rows"></tbody></table></div>
      <div style="margin-top:12px"><button id="more">Load more</button></div>`;
    $('#ef').value = st.flag; $('#ed').value = String(st.days); $('#eu').value = st.user;
    let off = 0;
    const load = async reset => {
      if (reset) { off = 0; $('#rows').innerHTML = ''; }
      const { rows, sum, agents } = await api('evals', { agent: st.agent, flag: st.flag, days: st.days, user: st.user, offset: off, limit: 50 });
      if (reset) {
        if ($('#ea').options.length === 1) { $('#ea').insertAdjacentHTML('beforeend', agents.map(a => `<option value="${esc(a)}">${esc(AGENT_NAMES[a] || a)}</option>`).join('')); $('#ea').value = st.agent; }
        const t = (k, v, f, s) => `<a href="#evals" class="tile" data-f="${f}"><div class="k">${k}</div><div class="v">${num(v)}</div>${s ? `<div class="s">${s}</div>` : ''}</a>`;
        $('#etiles').innerHTML = t('Requests', sum.n, '') + t('Flagged', sum.flagged, 'flagged', pct(sum.flagged, sum.n) + ' of requests') + t('Errors', sum.errors, 'error') + t('Slow', sum.slow, 'slow', 'over 20 seconds')
          + t('Asked again', sum.reask, 'reask', 'within 2 minutes') + t('Undone', sum.undo, 'undo', 'user pressed Undo') + t('Rated good', sum.good, 'good') + t('Rated bad', sum.bad, 'bad');
      }
      off += rows.length;
      $('#rows').insertAdjacentHTML('beforeend', rows.map(r => `<tr class="click" data-id="${r.id}"><td style="white-space:nowrap">${dt(r.at)}</td>
        <td>${r.user_id ? esc(r.email || r.user_id) : '<span class="faint">admin</span>'}</td><td style="white-space:nowrap">${esc(AGENT_NAMES[r.agent] || r.agent)}${r.meta?.mode === 'plan confirmed' ? ' ' + pill('plan OK', 'accent') : ''}</td>
        <td>${esc(r.input || '–')}</td><td>${r.nsteps || '–'}</td><td>${ms(r.ms)}</td><td>${money(r.cost)}</td><td>${flagPills(r)}</td><td>${r.rating === 1 ? pill('good', 'good') : r.rating === -1 ? pill('bad', 'bad') : ''}</td></tr>`).join(''));
      $('#more').hidden = rows.length < 50;
      if (!off) $('#rows').innerHTML = '<tr><td colspan="9" class="empty">Nothing here.</td></tr>';
    };
    const go = () => { st.agent = $('#ea').value; st.flag = $('#ef').value; st.days = +$('#ed').value; st.user = $('#eu').value.trim(); load(true); };
    $('#etiles').onclick = e => { const a = e.target.closest('[data-f]'); if (!a) return; e.preventDefault(); $('#ef').value = a.dataset.f; go(); };
    $('#rows').onclick = e => { const tr = e.target.closest('tr.click'); if (tr) location.hash = 'eval/' + tr.dataset.id; };
    $('#ego').onclick = go; $('#ea').onchange = go; $('#ef').onchange = go; $('#ed').onchange = go;
    $('#eu').onkeydown = e => { if (e.key === 'Enter') go(); };
    $('#more').onclick = () => load(false);
    await load(true);
  },

  async eval(m, id) {
    const { row: r, undo, next, search: sr } = await api('eval_trace', { id });
    const q0 = sr ? sr.words : (r.input || '').replace(/^<screen[\s\S]*?<\/screen>\s*/, '');
    const tr = sr ? sr.steps : Array.isArray(r.trace) ? r.trace : [];
    const pretty = v => { try { return JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v, null, 2); } catch { return String(v ?? ''); } };
    let n = 0;
    const stepHtml = x => {
      n++;
      const io = (a, b) => `<div class="grid2"><div><span class="dim">Sent</span><div class="pre">${esc(pretty(a))}</div></div><div><span class="dim">Result</span><div class="pre">${esc(pretty(b))}</div></div></div>`;
      if (x.t === 'model') return `<div class="tstep"><div class="tnum">${n}</div><div class="grow"><div class="row"><b>${esc(x.title || `Claude ${x.calls?.length ? 'decided to act' : 'answered'}`)}</b>${x.error || x.ok === false ? pill('failed', 'bad') : ''}<span class="faint grow" style="text-align:right">${x.model ? esc(x.model.replace('claude-', '')) + ' · ' : ''}${big(x.in)} in · ${big(x.out)} out${x.cost != null ? ' · ' + money(x.cost) : ''} · ${ms(x.ms)}</span></div>
        ${x.error ? `<p class="err">${esc(x.error)}</p>` : ''}${x.text ? `<div class="pre">${esc(x.text)}</div>` : ''}${x.sent != null ? io(x.sent, x.result ?? '') : ''}${x.calls?.length ? `<div class="dim" style="margin-top:6px">Next: ${x.calls.map(c => esc(c)).join(', ')}</div>` : ''}</div></div>`;
      if (x.title) return `<div class="tstep"><div class="tnum act">${n}</div><div class="grow"><div class="row"><b>${esc(x.title)}</b>${x.ok ? '' : pill('failed', 'bad')}<span class="faint grow" style="text-align:right">${x.ms != null ? ms(x.ms) : ''}</span></div>${io(x.input, x.result)}</div></div>`;
      return `<div class="tstep"><div class="tnum act">${n}</div><div class="grow"><div class="row"><b>Action: ${esc(x.name)}</b>${x.ok ? pill('worked', 'good') : pill('failed', 'bad')}<span class="faint grow" style="text-align:right">${ms(x.ms)}</span></div>
        <div class="grid2"><div><span class="dim">Sent</span><div class="pre">${esc(pretty(x.input))}</div></div><div><span class="dim">Result</span><div class="pre">${esc(pretty(x.result))}</div></div></div></div></div>`;
    };
    const changes = r.meta?.changes || undo?.items || [];
    m.innerHTML = `<p><a href="#evals">← Evals</a></p>` + head(q0.length > 120 ? q0.slice(0, 120) + '…' : q0 || '(no input)',
      `${esc(sr ? 'Job search' : AGENT_NAMES[r.agent] || r.agent)} · ${r.user_id ? `<a href="#user/${encodeURIComponent(r.user_id)}">${esc(r.email || r.user_id)}</a>` : 'admin'} · ${dt(sr ? sr.at : r.at)}`) + (sr ? `
      <div class="tiles">${tile('Time', ms(sr.ms), 'from search to results')}${tile('Cost', money(sr.cost), 'AI + job sites')}${tile('Tokens', `${big(sr.tokens_in)} / ${big(sr.tokens_out)}`, 'in / out')}${tile('Results', num(sr.n))}${tile('Steps', num(tr.length))}</div>
      <div class="row" style="margin-top:12px">${flagPills({ f_error: sr.any_error, f_slow: sr.ms > 180000 }) || '<span class="faint">No problems found automatically.</span>'}</div>` : `
      <div class="tiles">${tile('Time', ms(r.ms))}${tile('Cost', money(r.cost))}${tile('Tokens', `${big(r.input_tokens + r.cache_read)} / ${big(r.output_tokens)}`, 'in / out')}${tile('Model', (r.model || '–').replace('claude-', ''), r.meta?.mode || '')}${tile('Steps', num(tr.length || 1))}</div>
      <div class="row" style="margin-top:12px">${flagPills({ f_error: !r.ok, f_slow: (r.ms || 0) > 20000, f_reask: !!next, f_undo: !!(undo && undo.undone && undo.can_undo) }) || '<span class="faint">No problems found automatically.</span>'}</div>`) + `
      <h2>Your rating</h2>
      <div class="card"><div class="row"><button data-r="1" class="${r.rating === 1 ? 'primary' : ''}">👍 Good</button><button data-r="-1" class="${r.rating === -1 ? 'primary' : ''}">👎 Bad</button>${r.rating ? '<button data-r="0" class="link">Clear</button>' : ''}<span class="faint">${r.rated_at ? 'rated ' + dt(r.rated_at) : ''}</span></div>
        <label style="margin-top:10px">Note (what was wrong, what it should have done)<textarea id="enote" rows="2">${esc(r.rating_note || '')}</textarea></label></div>
      ${r.error ? `<h2>Error</h2><p class="err">${esc(r.error)}</p>` : ''}
      <h2>${tr.length ? 'Steps' : 'What went in'}</h2>
      ${tr.length ? `<div class="card">${(q0 ? `<div class="tstep"><div class="tnum">Q</div><div class="grow"><b>Asked</b><div class="pre">${esc(q0)}</div></div></div>` : '') + tr.map(stepHtml).join('')}</div>` : `<div class="pre">${esc(r.input || '–')}</div>`}
      ${sr ? '' : `<h2>${r.agent === 'agent' ? 'Final answer' : 'What came out'}</h2><div class="pre">${esc(r.output || '–')}</div>`}
      ${changes.length ? `<h2>What changed</h2><div class="card">${changes.map(c => `<div>• ${esc(c.text || JSON.stringify(c))}</div>`).join('')}${undo ? `<p class="faint" style="margin:8px 0 0">${undo.undone && undo.can_undo ? 'The user pressed Undo on this.' : 'Not undone.'}</p>` : ''}</div>` : ''}
      ${next ? `<h2>Asked next (within 2 min)</h2><p><a href="#eval/${next.id}">${esc((next.input || '').replace(/^<screen[\s\S]*?<\/screen>\s*/, '').slice(0, 200))}</a> <span class="faint">${dt(next.at)}</span></p>` : ''}`;
    m.querySelectorAll('[data-r]').forEach(b => b.onclick = async () => {
      try { await api('eval_rate', { id: r.id, rating: +b.dataset.r, note: $('#enote').value }); toast('Saved'); route(); } catch (e) { toast(e.message, true); }
    });
    $('#enote').onblur = async () => { if (($('#enote').value || '') !== (r.rating_note || '')) { try { await api('eval_rate', { id: r.id, rating: r.rating || 0, note: $('#enote').value }); r.rating_note = $('#enote').value; toast('Note saved'); } catch (e) { toast(e.message, true); } } };
  },

  async ai(m, arg) {
    const st = { agent: arg || '', user: '', errors: false, offset: 0 };
    const { agents } = await api('agents', { days: 1 });
    m.innerHTML = head('AI calls', 'Every call to Claude: who, which agent, tokens, cost, time, and what went in and out. Email texts are never stored, only sender and subject.') + `
      <div class="row" style="margin-bottom:12px">
        <select id="fa"><option value="">All agents</option>${agents.map(a => `<option value="${esc(a.agent)}">${esc(a.name || a.agent)}</option>`).join('')}${agents.map(a => `<option value="test:${esc(a.agent)}">Admin tests: ${esc(a.name || a.agent)}</option>`).join('')}</select>
        <input id="fu" placeholder="User id" style="width:160px">
        <label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="fe"> Errors only</label>
        <button id="fgo">Show</button></div>
      <div class="tablewrap"><table><thead><tr><th>When</th><th>Agent</th><th>User</th><th>Model</th><th>In</th><th>Out</th><th>Cache read</th><th>Cost</th><th>Time</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
      <div style="margin-top:12px"><button id="more">Load more</button></div>`;
    $('#fa').value = st.agent;
    const load = async (reset) => {
      if (reset) { st.offset = 0; $('#rows').innerHTML = ''; }
      const { rows } = await api('ai_calls', { agent: st.agent, user: st.user, errors: st.errors, offset: st.offset, limit: 50 });
      st.offset += rows.length;
      $('#rows').insertAdjacentHTML('beforeend', rows.map(r => `<tr class="click" data-id="${r.id}"><td>${dt(r.at)}</td><td>${esc(r.agent)}${r.ab ? ' ' + pill('A/B ' + r.ab, 'accent') : ''}</td>
        <td>${r.user_id ? `<a href="#user/${encodeURIComponent(r.user_id)}" onclick="event.stopPropagation()">${esc(r.email || r.user_id)}</a>` : '<span class="faint">admin</span>'}</td>
        <td class="mono">${esc((r.model || '').replace('claude-', ''))}</td><td>${big(r.input_tokens)}</td><td>${big(r.output_tokens)}</td><td>${big(r.cache_read)}</td><td>${money(r.cost)}</td><td>${ms(r.ms)}</td>
        <td>${r.ok ? '' : pill('error', 'bad')}</td></tr><tr hidden data-for="${r.id}"><td colspan="10">${r.error ? `<p class="err">${esc(r.error)}</p>` : ''}
        <div class="grid2"><div><span class="dim">In</span><div class="pre">${esc(r.input || '–')}</div></div><div><span class="dim">Out</span><div class="pre">${esc(r.output || '–')}</div></div></div>
        ${r.meta ? `<div class="faint mono" style="margin-top:6px">${esc(JSON.stringify(r.meta))}${r.version_id ? ' · version ' + r.version_id : ''}</div>` : ''}</td></tr>`).join(''));
      $('#more').hidden = rows.length < 50;
      if (!st.offset) $('#rows').innerHTML = '<tr><td colspan="10" class="empty">No AI calls yet.</td></tr>';
    };
    $('#rows').onclick = e => { const tr = e.target.closest('tr.click'); if (tr) { const x = $(`tr[data-for="${tr.dataset.id}"]`); x.hidden = !x.hidden; } };
    $('#fgo').onclick = () => { st.agent = $('#fa').value; st.user = $('#fu').value.trim(); st.errors = $('#fe').checked; load(true); };
    $('#more').onclick = () => load(false);
    await load(true);
  },

  /* ---------- Users ---------- */
  async users(m) {
    m.innerHTML = head('Users', 'Search by email, name or id. Tap a user to see their chats, emails read, logs and jobs.') + `
      <div class="row" style="margin-bottom:12px"><input id="us" class="grow" placeholder="Search email or name…" style="max-width:360px"><span class="dim" id="ut"></span></div>
      <div class="tablewrap"><table><thead><tr><th>Email</th><th>Name</th><th>Joined</th><th>Last seen</th><th>Gmail</th><th>Jobs</th><th>Agent questions</th><th>AI cost</th><th>This month / cap</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
      <div style="margin-top:12px"><button id="more" hidden>Load more</button></div>`;
    let off = 0, q = '', t = null;
    const load = async reset => {
      if (reset) { off = 0; $('#rows').innerHTML = ''; }
      const { rows, total } = await api('users', { search: q, offset: off, limit: 50 });
      off += rows.length; $('#ut').textContent = `${num(total)} users`;
      $('#rows').insertAdjacentHTML('beforeend', rows.map(u => `<tr class="click" onclick="location.hash='user/${encodeURIComponent(u.id)}'"><td>${esc(u.email || '–')}</td><td>${esc(u.name)}</td><td>${day(u.created_at)}</td><td>${ago(u.last_seen)}</td>
        <td>${u.gmail ? pill('connected', 'good') : pill('no')}</td><td>${num(u.jobs)}</td><td>${num(u.questions)}</td><td>${money(u.cost)}</td><td>${+u.month_spent >= +u.cap ? pill(`${money(u.month_spent)} / ${money(u.cap)}`, 'bad') : `${money(u.month_spent)} / ${money(u.cap)}`}</td><td>${u.disabled ? pill('paused', 'bad') : ''}</td></tr>`).join(''));
      if (!off) $('#rows').innerHTML = '<tr><td colspan="10" class="empty">No users found.</td></tr>';
      $('#more').hidden = off >= total;
    };
    $('#us').oninput = e => { clearTimeout(t); t = setTimeout(() => { q = e.target.value.trim(); load(true); }, 250); };
    $('#more').onclick = () => load(false);
    await load(true); $('#us').focus();
  },

  /* ---------- Usage per user ---------- */
  async usage(m, arg) {
    const sort = arg === 'prompts' ? 'prompts' : 'cost';
    const { rows, daily } = await api('usage', { sort });
    const days = []; for (let i = 29; i >= 0; i--) { const d = new Date(Date.now() - i * 864e5); days.push(d.toLocaleDateString('en-CA', { timeZone: TZ })); }
    const by = {}; daily.forEach(d => { (by[d.user_id] ||= {})[String(d.day).slice(0, 10)] = d; });
    const tot = k => rows.reduce((a, r) => a + (+r[k] || 0), 0);
    m.innerHTML = head('Usage', 'Each user\'s card: Agent questions (prompts) and AI credits used ($ of AI cost, all AI parts together). Today = Israel day.') + `
      <div class="tiles">${tile('Prompts today', num(tot('p_day')))}${tile('Prompts 7 days', num(tot('p_week')))}${tile('Prompts 30 days', num(tot('p_month')))}${tile('Credits used 30 days', money(tot('c_month')), money(tot('c_week')) + ' last 7 days')}</div>
      <div class="row" style="margin:16px 0 12px"><input id="uf" placeholder="Filter by email or name…" style="width:260px"><span class="grow"></span><span class="dim">Sort by</span>
        <button class="${sort === 'cost' ? 'primary' : ''}" onclick="location.hash='usage/cost'">Credits used</button><button class="${sort === 'prompts' ? 'primary' : ''}" onclick="location.hash='usage/prompts'">Prompts</button></div>
      <div class="ucards" id="uc">${rows.map(r => `<a class="card ucard" href="#user/${encodeURIComponent(r.id)}" data-s="${esc((r.email || '') + ' ' + r.name).toLowerCase()}">
        <div class="row"><b class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.email || r.name)}</b>${r.disabled ? pill('paused', 'bad') : ''}</div>
        <div class="faint" style="font-size:11px">${esc(r.name)} · seen ${ago(r.last_seen)}</div>
        <table class="utable"><tr><th></th><th>Today</th><th>7 days</th><th>30 days</th></tr>
          <tr><td class="dim">Prompts</td><td>${num(r.p_day)}</td><td>${num(r.p_week)}</td><td>${num(r.p_month)}</td></tr>
          <tr><td class="dim">Credits</td><td>${money(r.c_day)}</td><td>${money(r.c_week)}</td><td>${money(r.c_month)}</td></tr></table>
        <div style="margin-top:8px">${bars(days.map(d => +(by[r.id]?.[d]?.prompts || 0)), days.map(day), v => num(v) + ' prompts')}</div>
        <div class="faint" style="font-size:11px">${big(r.t_month)} tokens in 30 days · ${money(r.c_all)} all time</div></a>`).join('') || '<div class="card empty">No users yet.</div>'}</div>`;
    $('#uf').oninput = e => { const t = e.target.value.trim().toLowerCase(); document.querySelectorAll('.ucard').forEach(c => { c.hidden = t && !c.dataset.s.includes(t); }); };
  },

  async user(m, id) {
    const { user: u, jobs, counts } = await api('user', { id });
    const st = u.import_state ? 'importing' : u.gmail ? 'connected' : 'not connected';
    m.innerHTML = `<p><a href="#users">← Users</a></p>` + head(u.email || u.name || u.id, `${esc(u.name)} · id <span class="mono">${esc(u.id)}</span> · joined ${dt(u.created_at)}${u.disabled ? ' · ' + pill('paused', 'bad') : ''}`) + `
      <div class="row" style="margin:-4px 0 16px"><button class="primary" id="viewas">View as user</button><span class="faint">Opens their app in a new tab, read only, for 1 hour. They are not told. Saved under "Admin views".</span></div>
      <div class="tiles">${tile('Last seen', ago(u.last_seen), dt(u.last_seen))}${tile('Days active', num(u.days_active))}${tile('Jobs', num(jobs.filter(j => !j.removed).length), `${jobs.filter(j => j.removed).length} removed`)}
        ${tile('Agent questions', num(counts.questions))}${tile('Emails + events read', num(counts.reads))}${tile('AI cost', money(counts.cost), 'all time')}
        ${tile('Credits this month', `${money(u.month_spent)} / ${money(u.cap)}`, +u.month_spent >= +u.cap ? 'out of credits' : `AI ${money(u.month_ai)} · job sites ${money(u.month_spent - u.month_ai)}`)}
        ${tile('Gmail', st, u.last_sync ? 'last sync ' + ago(u.last_sync) : '')}${tile('Errors', num(counts.errors))}</div>
      <h2>Edit</h2>
      <div class="card"><div class="form">
        <label>Name<input id="en" value="${esc(u.name)}"></label>
        <label>Auto-close after quiet days<input id="ec" type="number" min="0" max="365" value="${u.close_days}"></label>
        <label>Monthly credit cap ($)<input id="ecap" type="number" min="0" max="10000" step="0.5" placeholder="5 (default)" value="${u.credit_cap == null ? '' : +u.credit_cap}"></label>
        <label>Account<select id="ed"><option value="0">Active</option><option value="1" ${u.disabled ? 'selected' : ''}>Paused (can't use the app)</option></select></label>
      </div><label>Admin note (only you see this)<textarea id="eo" rows="2">${esc(u.admin_note || '')}</textarea></label>
      <div class="row" style="margin-top:10px"><button class="primary" id="es">Save</button>
        <span class="faint">${live('Instant Gmail updates', u.gmail_watch_exp)} · ${live('Instant Calendar updates', u.cal_exp)} · Time zone ${esc(u.tz)}</span></div></div>
      <div class="tabs" id="tabs">${[['chats', 'Agent chats'], ['emails', 'Emails read'], ['ai', 'All AI calls'], ['undo', 'Agent changes'], ['logs', 'Logs'], ['jobs', 'Jobs'], ['views', 'Admin views']].map(([k, t], i) => `<button data-k="${k}" class="${i ? '' : 'on'}">${t}</button>`).join('')}</div>
      <div id="tab"></div>`;
    $('#viewas').onclick = async () => {
      const w = window.open('about:blank', '_blank'); // open now, so the browser does not block it
      try { const { url } = await api('view_as', { id: u.id }); if (w) w.location = url; else location.href = url; }
      catch (e) { if (w) w.close(); toast(e.message, true); }
    };
    $('#es').onclick = async () => {
      try { await api('user_update', { id: u.id, name: $('#en').value, close_days: +$('#ec').value, disabled: $('#ed').value === '1', admin_note: $('#eo').value, credit_cap: $('#ecap').value }); toast('Saved'); }
      catch (e) { toast(e.message, true); }
    };
    let tabDays = 0, tabK = 'chats';
    const show = async k => {
      document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.k === k));
      const box = $('#tab');
      if (k === 'jobs') { box.innerHTML = table(['Company', 'Role', 'Status', 'Source', 'Applied', 'Steps', 'Updated'], jobs.map(j => [esc(j.co) + (j.removed ? ' ' + pill('removed') : ''), esc(j.role), esc(j.status), esc(j.src), j.applied ? day(j.applied) : '–', num(j.steps), dt(j.updated_at)]), 'No jobs.'); return; }
      box.innerHTML = '<p class="dim">Loading…</p>';
      tabK = k; let off = 0;
      const range = `<div class="row" style="margin-bottom:12px">${[[1, '24 hours'], [7, '7 days'], [30, '30 days'], [0, 'All']].map(([d, t]) => `<button data-days="${d}" class="${d === tabDays ? 'primary' : ''}">${t}</button>`).join('')}</div>`;
      const more = async () => {
        const { rows } = await api('user_items', { id: u.id, kind: k, offset: off, limit: 30, days: tabDays });
        off += rows.length;
        const html = rows.map(r => itemHtml(k, r)).join('');
        if (off === rows.length) {
          box.innerHTML = range + (k === 'chats' || k === 'ai' ? '<div id="list"></div>' : `<div class="tablewrap"><table><tbody id="list"></tbody></table></div>`);
          box.querySelectorAll('[data-days]').forEach(b => { b.onclick = () => { tabDays = +b.dataset.days; show(tabK); }; });
        }
        $('#list').insertAdjacentHTML('beforeend', html);
        if (!off) $('#list').innerHTML = `<div class="empty">Nothing ${tabDays === 1 ? 'in the last 24 hours' : tabDays ? `in the last ${tabDays} days` : 'yet'}.</div>`;
        const old = $('#tmore'); if (old) old.remove();
        if (rows.length === 30) { box.insertAdjacentHTML('beforeend', '<div style="margin-top:12px"><button id="tmore">Load more</button></div>'); $('#tmore').onclick = more; }
      };
      await more();
    };
    $('#tabs').onclick = e => { const b = e.target.closest('button'); if (b) show(b.dataset.k); };
    await show('chats');
  },

  /* ---------- Logs ---------- */
  async logs(m) {
    m.innerHTML = head('App logs', 'Everything the app does: requests, sign-ins, Gmail and Calendar reads, errors, admin changes. Kept 30 days.') + `
      <div class="row" style="margin-bottom:12px">
        <select id="ll"><option value="debug">All (incl. app polling)</option><option value="info" selected>Info and up</option><option value="warn">Warnings and errors</option><option value="error">Errors only</option></select>
        <select id="ls"><option value="">All sources</option></select>
        <input id="lu" placeholder="User id or email" style="width:180px"><input id="lt" placeholder="Text…" style="width:160px">
        <button id="lgo">Show</button><label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="lauto"> Live (every 10s)</label></div>
      <div class="tablewrap"><table><thead><tr><th>When</th><th>Level</th><th>Source</th><th>User</th><th>Message</th></tr></thead><tbody id="rows"></tbody></table></div>
      <div style="margin-top:12px"><button id="more">Load older</button></div>`;
    let last = 0, srcDone = false;
    const filt = () => ({ level: $('#ll').value, source: $('#ls').value, user: $('#lu').value.trim(), text: $('#lt').value.trim() });
    const load = async reset => {
      if (reset) { last = 0; $('#rows').innerHTML = ''; }
      const { rows, sources } = await api('logs', { ...filt(), before: last, limit: 100 });
      if (!srcDone) { $('#ls').insertAdjacentHTML('beforeend', sources.map(s => `<option>${esc(s)}</option>`).join('')); srcDone = true; }
      if (rows.length) last = rows[rows.length - 1].id;
      $('#rows').insertAdjacentHTML('beforeend', rows.map(logRow).join(''));
      if (!$('#rows').children.length) $('#rows').innerHTML = '<tr><td colspan="5" class="empty">No logs.</td></tr>';
      $('#more').hidden = rows.length < 100;
    };
    $('#rows').onclick = e => { const tr = e.target.closest('tr.click'); if (tr) { const x = tr.nextElementSibling; if (x && x.dataset.meta) x.hidden = !x.hidden; } };
    $('#lgo').onclick = () => load(true);
    $('#more').onclick = () => load(false);
    $('#lauto').onchange = e => { if (timer) clearInterval(timer); timer = e.target.checked ? setInterval(() => load(true), 10000) : null; };
    await load(true);
  },

  /* ---------- Data sources ---------- */
  async sources(m) {
    const { sources } = await api('sources');
    m.innerHTML = head('Data sources', 'Every outside service the app talks to, with calls in the last 7 days. Job sites show up here once the search agent is built.') +
      table(['Source', 'What for', 'Status', 'Calls (7d)', 'Errors', 'Avg time'], sources.map(s => [`<b>${esc(s.name)}</b>${s.incoming ? ' <span class="faint">(calls us)</span>' : ''}`, `<span class="dim">${esc(s.what)}</span>`,
        s.status === 'live' ? pill('live', 'good') : pill('planned'), s.key === 'db' ? '<span class="faint">–</span>' : num(s.n), s.errors ? `<span class="lv-error">${num(s.errors)} (${pct(s.errors, s.n)})</span>` : (s.n ? '0' : '–'), ms(s.ms)]));
  },

  /* ---------- Job search ---------- */
  async search(m) {
    const d = await api('searches', { limit: 60 });
    const intro = 'Each search: the user\'s words, the filters the search agent chose, and the top results. Job sites (LinkedIn, Drushim, AllJobs) are asked through Apify only when a user searches, and only for the days not saved yet.';
    if (!d.ready) { m.innerHTML = head('Job search', intro) + '<div class="card empty">No searches yet. The tables are made on the first search.</div>'; return; }
    const n = d.n;
    const f = x => { x = x || {}; return [x.linkedin_keywords, x.city || 'Israel', x.max_years != null ? `≤ ${x.max_years} yrs` : '', x.remote_only ? 'remote' : '', x.posted_days ? `${x.posted_days}d` : '']
      .filter(Boolean).map(t => pill(t)).join(' ') + (x.meaning ? `<div class="faint">meaning: ${esc(x.meaning)}</div>` : '') + (x._candidates != null ? `<div class="faint">${num(x._candidates)} candidates · ${esc(x._how || '')} · db ${ms(x._db_ms)}</div>` : ''); };
    m.innerHTML = head('Job search', intro) + `
      <div class="tiles">${tile('Searches', num(n.searches7), 'last 7 days')}${tile('LinkedIn pulls', num(n.pulls7), 'last 7 days')}${tile('Apify cost', money(n.apify30), `${num(n.pulled30)} jobs · 30d`)}
        ${tile('Saved jobs', num(n.jobs), `${num(n.embedded)} with vectors`)}${tile('HNSW', +n.hnsw ? 'on' : 'off', `avg search ${ms(n.ms7)} · db ${ms(n.dbms7)}`, '#vectors')}${tile('Applied from search', num(n.applied30), 'last 30 days')}</div>
      <h2>Searches</h2>
      ${table(['When', 'User', 'Words', 'Agent\'s filters', 'LinkedIn', 'Results', 'Time', 'Top results'], d.rows.map(r => [dt(r.at), esc(r.email || r.name || ''), `<b>${esc(r.words)}</b>`, f(r.filters),
        r.pulled ? pill(r.status === 'pulling' ? 'pulling' : 'pulled', r.status === 'pulling' ? 'warn' : 'good') : '<span class="faint">saved jobs</span>', num(r.n), ms(r.ms), `<span class="dim">${esc(r.top || '')}</span>`]), 'No searches yet.')}
      <h2>Job sites health</h2>
      <p class="faint">Each site has a main scraper and a backup. After 2 failures in a day, the backup is used by itself.</p>
      ${table(['Site', 'Scraper', 'Health', 'Last OK', 'Last error', 'Runs', 'Jobs saved'], [['linkedin', 'LinkedIn', ['curious_coder~linkedin-jobs-scraper', 'valig~linkedin-jobs-scraper']], ['drushim', 'Drushim', ['memo23~drushim-scraper', 'unfenced-group~drushim-scraper']], ['alljobs', 'AllJobs', ['memo23~alljobs-scraper', 'unfenced-group~alljobs-co-il-scraper']]].flatMap(([k, name, actors]) => actors.map((a, i) => {
        const h = d.health.find(x => x.source === k && x.actor === a) || {}, bad = h.fails >= 2 && Date.now() - new Date(h.fail_at) < 864e5, warn = h.fails > 0;
        return [i ? '' : `<b>${name}</b> <span class="faint">${num(d.bySite.find(x => x.src === k)?.n)} jobs</span>`, `<span class="mono">${esc(a)}</span> ${i ? '<span class="faint">backup</span>' : '<span class="faint">main</span>'}`,
          !h.runs && !h.fail_at ? '<span class="faint">not used yet</span>' : bad ? pill('down', 'bad') : warn ? pill(`${h.fails} fail`, 'warn') : pill('OK', 'good'),
          ago(h.ok_at), h.last_error ? `<span class="dim">${esc(h.last_error)}</span> <span class="faint">${ago(h.fail_at)}</span>` : '–', num(h.runs), num(h.jobs)];
      })))}
      <h2>Pulls (Apify)</h2>
      ${table(['Started', 'Site', 'Search', 'Window', 'Status', 'Jobs', 'Cost', 'Took'], d.runs.map(r => [dt(r.started_at), esc(r.source || 'linkedin'), esc(r.words), r.window_days != null ? `${(+r.window_days).toFixed(1)}d` : '–', pill(r.status, r.status === 'done' ? 'good' : r.status === 'failed' ? 'bad' : 'warn') + (r.error ? ` <span class="faint">${esc(r.error)}</span>` : ''),
        num(r.items), money(r.cost_usd), r.done_at ? ms(new Date(r.done_at) - new Date(r.started_at)) : '–']), 'No pulls yet.')}`;
  },

  /* ---------- Gmail & Calendar ---------- */
  async google(m) {
    const d = await api('google');
    const c = Object.fromEntries(d.calls.map(x => [x.source, x]));
    const L = d.daily.map(x => day(x.day));
    const exp = v => { if (!v) return pill('none', 'bad'); const left = (+v - Date.now()) / 864e5; return left < 0 ? pill('expired', 'bad') : left < 2 ? pill(Math.round(left * 24) + 'h left', 'warn') : `<span class="dim">${Math.round(left)}d left</span>`; };
    m.innerHTML = head('Gmail & Calendar', 'How the app reads users\' Gmail and Calendar (read only). Watches must stay fresh or new emails stop coming in; the daily job renews them.') + `
      <div class="tiles">${tile('Connected users', num(d.users.length))}${tile('Gmail API calls', num(c.gmail?.n), `${num(c.gmail?.errors)} errors · 7d`)}${tile('Calendar API calls', num(c.calendar?.n), `${num(c.calendar?.errors)} errors · 7d`)}
        ${tile('New-email pings', num(c.gmail_push?.n), 'from Google · 7d')}${tile('Calendar pings', num(c.calendar_push?.n), '7d')}</div>
      <h2>What the app does with each email</h2>
      <div class="card dim">1. Google pings the app that something new arrived (no content).<br>2. The app reads only From, To and Subject.<br>3. It opens the full email only if it looks job related: Gmail's job search matched, a known job conversation, a My jobs company, or a job word in the subject.<br>4. Claude reads those and decides company, step and why. The body is never stored; the email log keeps sender, subject and the decision.</div>
      <div class="grid2" style="margin-top:12px">
        ${chartCard('Emails read by AI, 14 days', num(d.daily.reduce((a, x) => a + +x.emails, 0)), d.daily.map(x => +x.emails), L, num)}
        <div class="card"><b>What the email reader decided (7 days)</b>${d.outcome.length ? `<table style="margin-top:8px">${d.outcome.map(o => `<tr><td>${esc(o.k)}</td><td style="text-align:right">${num(o.n)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing read yet.</div>'}</div>
      </div>
      <h2>Connected users</h2>
      ${table(['User', 'Last sync', 'Gmail watch', 'Calendar watch', 'Emails (7d)', 'Events (7d)', 'Job updates (7d)', 'First import'], d.users.map(u => [
        `<a href="#user/${encodeURIComponent(u.id)}">${esc(u.email || u.name)}</a>`, ago(u.last_sync), exp(u.gmail_watch_exp), exp(u.cal_exp), num(u.emails7), num(u.events7), num(u.used7),
        u.import_state ? pill('running', 'warn') : pill('done', 'good')]), 'No users connected Gmail yet.')}
      <h2>Recent Google problems</h2>
      ${table(['When', 'Source', 'User', 'Message'], d.errors.map(e => [dt(e.at), esc(e.source), esc(e.email || ''), esc(e.msg)]), 'No problems. 🎉')}`;
  },

  /* ---------- Vector DB ---------- */
  async vectors(m) {
    const { ext, tables } = await api('vectors');
    const intro = 'The vector database holds job texts as numbers ("embeddings") so the search agent can find jobs by meaning. This page finds every vector column by itself.';
    if (!ext || !tables.length) {
      m.innerHTML = head('Vector DB', intro) + `<div class="card empty">${ext ? 'pgvector is on, but there are no vector columns yet.' : 'Not built yet. It comes with the search agent (pgvector in the same database).'}<br>When it exists, you'll see here: how many items, size, index type, a map of the items, and the nearest items to any item.</div>`;
      return;
    }
    m.innerHTML = head('Vector DB', intro + ` pgvector ${esc(ext)}.`) +
      table(['Table', 'Column', 'Type', 'Items', 'Size', 'Index', ''], tables.map((t, i) => [esc(t.tbl), esc(t.col), `<span class="mono">${esc(t.typ)}</span>`, num(t.count), big(t.bytes / 1024) + ' KB',
        t.indexes.filter(x => x.indexdef.includes(t.col)).map(x => pill(/hnsw/i.test(x.indexdef) ? 'HNSW' : /ivfflat/i.test(x.indexdef) ? 'IVF' : 'other', /hnsw/i.test(x.indexdef) ? 'good' : '')).join(' ') || pill('no index', 'warn'),
        `<button data-i="${i}">Open</button>`])) + '<div id="vbox"></div>';
    m.querySelector('.tablewrap').onclick = e => { const b = e.target.closest('button[data-i]'); if (b) openVectors(tables[+b.dataset.i]); };
    openVectors(tables[0]);
  },

  /* ---------- A/B tests ---------- */
  async ab(m) {
    const [{ tests, results }, ag] = await Promise.all([api('abtests'), api('agents', { days: 1 })]);
    const live = Object.fromEntries(ag.agents.map(a => [a.agent, a.version_id]));
    m.innerHTML = head('A/B tests', 'Try a new prompt or model on some users. A = the live version, B = the version you pick. Each user always gets the same side.') + `
      <div class="card"><b>New test</b><div class="form">
        <label>Name<input id="an" placeholder="e.g. Shorter Agent answers"></label>
        <label>Agent<select id="aa">${ag.agents.map(a => `<option value="${esc(a.agent)}">${esc(a.name || a.agent)}</option>`).join('')}</select></label>
        <label>B version<select id="av"></select></label>
        <label>Users on B<select id="ap">${[10, 20, 50, 80].map(p => `<option value="${p}" ${p === 50 ? 'selected' : ''}>${p}%</option>`).join('')}</select></label>
      </div><label>What are you testing? (note)<input id="ao"></label>
      <div class="row" style="margin-top:10px"><button class="primary" id="ago">Start test</button><span class="faint">Make the B version first on the Agents page ("Save, not live"). One running test per agent.</span></div></div>
      <h2>Tests</h2><div id="tests">${tests.length ? tests.map(t => abCard(t, results.filter(r => r.test === t.id), live)).join('') : '<div class="card empty">No tests yet.</div>'}</div>`;
    const fill = () => {
      const a = $('#aa').value;
      $('#av').innerHTML = ag.versions.filter(v => v.agent === a && v.id !== live[a]).map(v => `<option value="${v.id}">#${v.id} · ${esc(v.model.replace('claude-', ''))} · ${esc(v.note || '')}</option>`).join('') || '<option value="">No other versions yet</option>';
    };
    $('#aa').onchange = fill; fill();
    $('#ago').onclick = async () => {
      try { await api('ab_create', { name: $('#an').value, b_version_id: +$('#av').value, percent: +$('#ap').value, note: $('#ao').value }); toast('Test started'); route(); }
      catch (e) { toast(e.message, true); }
    };
    $('#tests').onclick = async e => {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      if (b.dataset.act === 'live' && !confirm('Make B the live version for all users and stop the test?')) return;
      try { await api(b.dataset.act === 'stop' ? 'ab_stop' : 'ab_make_live', { id: +b.dataset.id }); toast('Done'); route(); } catch (err) { toast(err.message, true); }
    };
  },

  /* ---------- Features: turn pages and features on/off for users (admins always see all) ---------- */
  async features(m) {
    const { features, rows } = await api('flags');
    const grp = g => features.filter(f => f.group === g).map(featRow).join('');
    m.innerHTML = head('Features', 'Turn pages and features on or off for users. Off = it disappears from the app and the backend blocks it. You (admin) still see everything, marked "Hidden". Changes reach users within about 30 seconds.') + `
      ${['Pages', 'Features'].map(g => `<h3 style="margin:18px 0 8px">${g}</h3><div class="tablewrap"><table style="table-layout:fixed"><thead><tr><th style="width:38%">Name</th><th style="width:14%">On</th><th style="width:16%">Users</th><th>Status</th></tr></thead><tbody class="frows">${grp(g)}</tbody></table></div>`).join('')}
      <h3 style="margin:26px 0 4px">Other switches</h3><p class="dim" style="margin:0 0 8px">For tech tests. A switch only works if the code reads it.</p>
      <div class="tablewrap"><table><thead><tr><th>Name</th><th>On</th><th>Users</th><th>Note</th><th></th></tr></thead><tbody id="rows">
      ${rows.map(f => flagRow(f)).join('')}${flagRow({ key: '', enabled: false, percent: 100, note: '' }, true)}</tbody></table></div>`;
    m.querySelectorAll('.frows').forEach(tb => tb.onchange = async e => {
      const tr = e.target.closest('tr'); if (!tr) return;
      const on = tr.querySelector('[name=on]').checked, p = +tr.querySelector('[name=p]').value;
      try { await api('flag_save', { key: tr.dataset.key, enabled: on, percent: p, note: '' }); toast(`${tr.dataset.label}: ${on ? (p < 100 ? `on for ${p}%` : 'on') : 'off'}`); route(); } catch (err) { toast(err.message, true); route(); }
    });
    $('#rows').onclick = async e => {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      const tr = b.closest('tr'), v = s => tr.querySelector(s);
      try {
        if (b.dataset.act === 'del') { if (!confirm('Delete this switch?')) return; await api('flag_delete', { key: tr.dataset.key }); }
        else await api('flag_save', { key: v('[name=k]').value, enabled: v('[name=on]').checked, percent: +v('[name=p]').value, note: v('[name=n]').value });
        toast('Saved'); route();
      } catch (err) { toast(err.message, true); }
    };
  },
  flags(m) { return VIEWS.features(m); },

  /* ---------- Settings ---------- */
  async settings(m) {
    const { rows } = await api('prices');
    m.innerHTML = head('Settings', 'Model prices in $ per 1M tokens, used to work out AI cost. Check anthropic.com/pricing when prices change.') + `
      <div class="tablewrap"><table><thead><tr><th>Model</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th></th></tr></thead><tbody id="rows">
      ${[...rows, { model: '', input: '', output: '', cache_read: '', cache_write: '' }].map(p => `<tr data-m="${esc(p.model)}"><td><input name="model" value="${esc(p.model)}" ${p.model ? 'readonly' : 'placeholder="claude-…"'} style="width:190px"></td>
        ${['input', 'output', 'cache_read', 'cache_write'].map(k => `<td><input name="${k}" type="number" step="any" min="0" value="${esc(p[k])}" style="width:90px"></td>`).join('')}
        <td class="row"><button data-act="save">${p.model ? 'Save' : 'Add'}</button>${p.model ? '<button data-act="del" class="link">Delete</button>' : ''}</td></tr>`).join('')}</tbody></table></div>
      <div id="devdb"></div>
      <h2>This admin app</h2><div class="card dim">Its own site, same database as the app. Sign in with Google (your JobImp admin account) or the JobImp app password. Settings live in its Vercel project: ADMIN_SSO_SECRET, DATABASE_URL. Logs kept 30 days, AI calls 90 days.</div>`;
    devDb();
    $('#rows').onclick = async e => {
      const b = e.target.closest('button[data-act]'); if (!b) return;
      const tr = b.closest('tr'), v = k => tr.querySelector(`[name=${k}]`).value;
      try {
        if (b.dataset.act === 'del') { if (!confirm('Delete this price?')) return; await api('price_delete', { model: tr.dataset.m }); }
        else await api('price_save', { model: v('model'), input: v('input'), output: v('output'), cache_read: v('cache_read'), cache_write: v('cache_write') });
        toast('Saved'); route();
      } catch (err) { toast(err.message, true); }
    };
  },
};

/* ---------- dev database copy (dev admin only) ---------- */
async function devDb() {
  const box = $('#devdb'); if (!box) return;
  let d; try { d = await api('dev_db'); } catch (e) { box.innerHTML = `<h2>Dev database</h2><div class="card dim">${esc(e.message)}</div>`; return; }
  if (!d.show) return;
  box.innerHTML = `<h2>Dev database</h2><div class="card">` + (d.ready
    ? `<div class="dim">Dev uses a copy of the live data. Your dev changes stay until you copy again. Last copied: ${esc(dt(d.copied_at))}</div>
       <div class="row" style="margin-top:12px"><button id="devcopy">Copy live to dev now</button></div>`
    : `<div class="dim">To turn on the copy button, add NEON_API_KEY to this admin's settings in Google Cloud.</div>`) + `</div>`;
  const b = $('#devcopy'); if (!b) return;
  b.onclick = async () => {
    if (!confirm('Copy live to dev now? All your dev changes will be replaced by live data.')) return;
    b.disabled = true; b.textContent = 'Copying…';
    try { await api('dev_db_reset'); toast('Dev now matches live'); setTimeout(devDb, 3000); }
    catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Copy live to dev now'; }
  };
}

/* ---------- pieces ---------- */
function tile(k, v, s, href) { return `<${href ? `a href="${href}"` : 'div'} class="tile"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${s ? `<div class="s">${esc(s)}</div>` : ''}</${href ? 'a' : 'div'}>`; }
function table(cols, rows, empty) {
  if (!rows.length) return `<div class="card empty">${esc(empty || 'Nothing here.')}</div>`;
  return `<div class="tablewrap"><table><thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function logRow(r) {
  return `<tr class="click"><td style="white-space:nowrap">${dt(r.at)}</td><td class="lv-${esc(r.level)}">${esc(r.level)}</td><td>${esc(r.source)}</td>
    <td>${r.user_id ? `<a href="#user/${encodeURIComponent(r.user_id)}" onclick="event.stopPropagation()">${esc(r.email || r.user_id)}</a>` : ''}</td><td>${esc(r.msg)}</td></tr>` +
    (r.meta ? `<tr hidden data-meta="1"><td colspan="5"><div class="pre">${esc(JSON.stringify(r.meta, null, 2))}</div></td></tr>` : '');
}
// Google "watch": tells the app the moment a new email or event arrives. Lasts 7 days; the daily job renews it.
const live = (t, exp) => !exp ? `${t}: off` : +exp > Date.now() ? `${t}: on (until ${dt(+exp)}, renews daily)` : `${t}: <span class="lv-error">stopped ${dt(+exp)}</span>`;
function itemHtml(k, r) {
  if (k === 'chats') return `<div class="chat"><div class="row"><span class="faint">${dt(r.at)}</span>${r.ok ? '' : pill('error', 'bad')}<span class="faint grow" style="text-align:right">${big(r.input_tokens + r.cache_read)} in · ${big(r.output_tokens)} out · ${money(r.cost)} · ${ms(r.ms)}${r.meta?.tools?.length ? ' · tools: ' + esc(r.meta.tools.join(', ')) : ''}</span></div>
    <div class="q">${esc(r.input || '')}</div><div class="a">${esc(r.output || r.error || '')}</div></div>`;
  if (k === 'ai') return `<div class="chat"><div class="row"><b>${esc(r.agent)}</b><span class="faint">${dt(r.at)}</span>${r.ok ? '' : pill('error', 'bad')}<span class="faint grow" style="text-align:right">${big(r.input_tokens)} in · ${big(r.output_tokens)} out · ${money(r.cost)} · ${ms(r.ms)}</span></div>
    <details><summary class="dim" style="cursor:pointer;margin-top:4px">In / out</summary><div class="grid2"><div class="pre">${esc(r.input || '')}</div><div class="pre">${esc(r.output || r.error || '')}</div></div></details></div>`;
  if (k === 'emails') { const x = r.result || {}; return `<tr><td style="white-space:nowrap">${dt(r.item_at || r.at)}</td><td>${r.src === 'calendar' ? 'Calendar' : 'Email'}</td><td>${esc(r.sender)}</td><td>${esc(r.subject)}</td><td><b>${esc(x.did || '')}</b><div class="faint">${esc(x.why || '')}</div></td></tr>`; }
  if (k === 'logs') return logRow(r);
  if (k === 'views') return `<tr><td style="white-space:nowrap">${dt(r.at)}</td><td>Opened "View as user"</td><td class="faint mono">${esc(r.ip || '')}</td></tr>`;
  if (k === 'undo') return `<tr><td style="white-space:nowrap">${dt(r.at)}</td><td>${esc(r.ask || '')}</td><td>${esc(r.label)}</td><td>${r.undone ? pill('undone') : ''}</td></tr>`;
  return '';
}

function agentCard(a, s, t, versions, models) {
  const newer = a.code_latest && !a.from_code && a.code_latest > a.version_id;
  const opt = (list, v) => list.map(x => `<option ${x === v ? 'selected' : ''}>${esc(x)}</option>`).join('');
  return `<div class="card agentcard" id="ag-${esc(a.agent)}">
    <div class="row"><h3 class="grow">${esc(a.name || a.agent)}</h3>${pill(a.kind || '', a.kind === 'Agent with tools' ? 'accent' : '')}<span class="pill">live: version ${a.version_id}${a.from_code ? ' (from code)' : ''}</span></div>
    <p class="dim" style="margin:6px 0 0">${esc(a.job || '')}</p>
    ${(a.tools || []).length ? `<div class="row" style="margin-top:8px"><span class="faint">Tools:</span>${a.tools.map(x => pill(x)).join('')}</div>` : ''}
    <div class="kv">
      <div><span>Model</span><b class="mono">${esc(a.model)}</b></div><div><span>Effort · max tokens</span><b>${esc(a.effort)} · ${num(a.max_tokens)}</b></div>
      <div><span>Calls</span><b>${num(s.calls)}</b></div><div><span>Users</span><b>${num(s.users)}</b></div>
      <div><span>Input tokens</span><b>${big(s.tin)}</b></div><div><span>Output tokens</span><b>${big(s.tout)}</b></div>
      <div><span>Cache read / write</span><b>${big(s.cread)} / ${big(s.cwrite)}</b></div><div><span>Cost</span><b>${money(s.cost)}</b></div>
      <div><span>Avg time</span><b>${ms(s.ms)}</b></div><div><span>Errors</span><b class="${s.errors ? 'lv-error' : ''}">${num(s.errors)}${s.calls ? ' (' + pct(s.errors, s.calls) + ')' : ''}</b></div>
    </div>
    ${t ? `<p class="faint" style="margin:8px 0 0">Admin tests: ${num(t.calls)} calls, ${money(t.cost)}</p>` : ''}
    ${newer ? `<div class="note">The code has a newer default prompt (version ${a.code_latest}). Your edited version stays live until you choose. <button class="link" data-act="live" data-id="${a.code_latest}">Use the code's version</button></div>` : ''}
    <div class="row" style="margin-top:12px"><a href="#ai/${esc(a.agent)}">See its calls →</a><span class="grow"></span><button data-act="edit">Edit prompt & model</button><button data-act="meta">Edit name & job</button></div>
    <div data-box="meta" hidden style="margin-top:12px"><div class="form"><label>Name<input name="name" value="${esc(a.name || '')}"></label></div>
      <label>Job<textarea name="job" rows="2" style="font-family:var(--font)">${esc(a.job || '')}</textarea></label><div class="row" style="margin-top:8px"><button class="primary" data-act="savemeta">Save</button></div></div>
    <div data-box="edit" hidden style="margin-top:14px">
      <div class="form"><label>Model<select name="model">${opt(models.includes(a.model) ? models : [a.model, ...models], a.model)}</select></label>
        <label>Effort<select name="effort">${opt(['low', 'medium', 'high', 'xhigh', 'max'], a.effort)}</select></label>
        <label>Max tokens<input name="max" type="number" min="100" max="64000" value="${a.max_tokens}"></label>
        <label>Note<input name="note" placeholder="What changed?"></label></div>
      <label>Prompt (system prompt)${a.agent === 'agent' ? ' · the app adds the user\'s jobs and email log after it' : ''}<textarea name="prompt" rows="18">${esc(a.prompt || '')}</textarea></label>
      <div class="row" style="margin-top:10px"><button class="primary" data-act="save" data-live="1">Save and make live</button><button data-act="save">Save, not live (for an A/B test)</button><span class="grow"></span><span class="faint" data-len></span></div>
      <h2>Versions</h2>
      <div class="tablewrap"><table><thead><tr><th>#</th><th>When</th><th>By</th><th>Model</th><th>Effort</th><th>Note</th><th></th></tr></thead><tbody>
      ${versions.map(v => `<tr><td>${v.id}</td><td>${dt(v.created_at)}</td><td>${esc(v.by || '')}</td><td class="mono">${esc(v.model.replace('claude-', ''))}</td><td>${esc(v.effort)}</td><td>${esc(v.note || '')}</td>
        <td class="row">${v.id === a.version_id ? pill('live', 'good') : `<button class="link" data-act="live" data-id="${v.id}">Make live</button>`}<button class="link" data-act="load" data-id="${v.id}">Open</button></td></tr>`).join('')}
      </tbody></table></div>
    </div></div>`;
}

function wireAgent(a) {
  const el = document.getElementById('ag-' + a.agent);
  const f = n => el.querySelector(`[name=${n}]`);
  const len = () => { const x = el.querySelector('[data-len]'); if (x) x.textContent = `${num(f('prompt').value.length)} characters`; };
  f('prompt').addEventListener('input', len); len();
  el.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    try {
      if (act === 'edit' || act === 'meta') { const box = el.querySelector(`[data-box=${act}]`); box.hidden = !box.hidden; return; }
      if (act === 'savemeta') { await api('agent_meta', { agent: a.agent, name: f('name').value, job: f('job').value }); toast('Saved'); route(); return; }
      if (act === 'save') {
        if (b.dataset.live && !confirm('Make this live for all users now?')) return;
        await api('save_version', { agent: a.agent, prompt: f('prompt').value, model: f('model').value, effort: f('effort').value, max_tokens: +f('max').value, note: f('note').value, live: !!b.dataset.live });
        toast(b.dataset.live ? 'Saved and live (the app picks it up within 30 seconds)' : 'Saved as a new version'); route(); return;
      }
      if (act === 'live') { if (!confirm(`Make version ${b.dataset.id} live for all users?`)) return; await api('set_live', { id: +b.dataset.id }); toast('Live'); route(); return; }
      if (act === 'load') {
        const { version: v } = await api('version', { id: +b.dataset.id });
        f('prompt').value = v.prompt; f('effort').value = v.effort; f('max').value = v.max_tokens;
        if (![...f('model').options].some(o => o.value === v.model)) f('model').insertAdjacentHTML('afterbegin', `<option>${esc(v.model)}</option>`);
        f('model').value = v.model; f('note').value = ''; len(); f('prompt').scrollIntoView({ behavior: 'smooth', block: 'center' }); toast(`Version ${v.id} opened in the editor`); return;
      }
      if (act === 'test') {
        const out = el.querySelector('[data-out]'); b.disabled = true; out.innerHTML = '<p class="dim">Running…</p>';
        try {
          const r = await api('test_prompt', { agent: a.agent, prompt: f('prompt').value, model: f('model').value, effort: f('effort').value, max_tokens: +f('max').value, input: f('tin').value });
          out.innerHTML = `<div class="pre" style="margin-top:10px">${esc(r.text || '(no text)')}</div><p class="faint">${num(r.usage.input_tokens)} in · ${num(r.usage.output_tokens)} out · ${r.cost == null ? '' : money(r.cost) + ' · '}${ms(r.ms)} · ${esc(r.stop)}</p>`;
        } catch (err) { out.innerHTML = `<p class="err">${esc(err.message)}</p>`; } finally { b.disabled = false; }
      }
    } catch (err) { toast(err.message, true); }
  });
}

function abCard(t, res, live) {
  const by = Object.fromEntries(res.map(r => [r.variant, r]));
  const row = k => { const r = by[k] || {}; return [k === 'A' ? 'A · live version' : `B · version ${t.b_version_id}`, num(r.users), num(r.calls), big(r.tin), big(r.tout), money(r.cost), ms(r.ms), r.calls ? pct(r.errors, r.calls) : '–', r.steps ? (+r.steps).toFixed(1) : '–']; };
  const running = t.status === 'running';
  return `<div class="card" style="margin-bottom:12px"><div class="row"><b class="grow">${esc(t.name)}</b>${running ? pill('running', 'good') : pill('stopped')}<span class="dim">${esc(t.agent_name)} · ${t.percent}% on B · since ${day(t.created_at)}</span></div>
    ${t.note ? `<p class="dim" style="margin:6px 0 0">${esc(t.note)}</p>` : ''}
    <div class="tablewrap" style="margin-top:10px"><table><thead><tr><th>Side</th><th>Users</th><th>Calls</th><th>Avg in tokens</th><th>Avg out tokens</th><th>Avg cost</th><th>Avg time</th><th>Errors</th><th>Avg steps</th></tr></thead>
    <tbody>${['A', 'B'].map(k => `<tr>${row(k).map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <div class="row" style="margin-top:10px">${running ? `<button data-act="stop" data-id="${t.id}">Stop</button>` : ''}${live[t.agent] === t.b_version_id ? pill('B is live', 'good') : `<button class="primary" data-act="live" data-id="${t.id}">Make B live for everyone</button>`}</div></div>`;
}

function featRow(f) {
  const st = !f.enabled ? pill('Off: hidden from users', 'bad') : f.percent < 100 ? pill(`On for ${f.percent}% of users`, 'warn') : pill('On for everyone', 'good');
  return `<tr data-key="${esc(f.key)}" data-label="${esc(f.label)}"><td><b>${esc(f.label)}</b></td>
    <td><label class="tg"><input type="checkbox" name="on" ${f.enabled ? 'checked' : ''}><span></span></label></td>
    <td><select name="p">${[100, 80, 50, 20, 10, 5].map(p => `<option value="${p}" ${+f.percent === p ? 'selected' : ''}>${p}%</option>`).join('')}</select></td>
    <td>${st}</td></tr>`;
}

function flagRow(f, isNew) {
  return `<tr data-key="${esc(f.key)}"><td><input name="k" value="${esc(f.key)}" ${isNew ? 'placeholder="new_switch_name"' : 'readonly'} style="width:180px"></td>
    <td><input type="checkbox" name="on" ${f.enabled ? 'checked' : ''}></td>
    <td><select name="p">${[100, 80, 50, 20, 10, 5, 0].map(p => `<option value="${p}" ${+f.percent === p ? 'selected' : ''}>${p}%</option>`).join('')}</select></td>
    <td><input name="n" value="${esc(f.note || '')}" placeholder="What it does" style="width:100%"></td>
    <td class="row"><button data-act="save">${isNew ? 'Add' : 'Save'}</button>${isNew ? '' : '<button class="link" data-act="del">Delete</button>'}</td></tr>`;
}

/* ---------- vector map: a sample of items, flattened to 2D (PCA) so close meanings sit close together ---------- */
function pca2(X) {
  const n = X.length, d = X[0].length, mean = new Array(d).fill(0);
  X.forEach(x => x.forEach((v, j) => { mean[j] += v / n; }));
  const C = X.map(x => x.map((v, j) => v - mean[j]));
  const comps = [];
  for (let k = 0; k < 2; k++) {
    let v = Array.from({ length: d }, () => Math.random() - 0.5);
    for (let it = 0; it < 40; it++) {
      const s = C.map(x => x.reduce((a, xv, j) => a + xv * v[j], 0));
      const w = new Array(d).fill(0); C.forEach((x, i) => x.forEach((xv, j) => { w[j] += xv * s[i]; }));
      comps.forEach(c => { const p = w.reduce((a, wv, j) => a + wv * c[j], 0); c.forEach((cv, j) => { w[j] -= p * cv; }); });
      const norm = Math.hypot(...w) || 1; v = w.map(x => x / norm);
    }
    comps.push(v);
  }
  return C.map(x => comps.map(c => x.reduce((a, xv, j) => a + xv * c[j], 0)));
}
async function openVectors(t) {
  const box = $('#vbox'); if (!box) return;
  const text = t.columns.filter(c => /char|text/.test(c.data_type)).map(c => c.column_name);
  box.innerHTML = `<h2>${esc(t.tbl)}.${esc(t.col)}</h2><div class="row"><label>Label<select id="vl">${text.map(c => `<option>${esc(c)}</option>`).join('') || '<option value="">(row id)</option>'}</select></label>
    <label>Sample<select id="vn"><option>200</option><option selected>400</option><option>800</option></select></label><button id="vgo" style="align-self:flex-end">Draw map</button></div>
    <div class="grid2" style="margin-top:12px"><div class="card"><div class="chart" id="vmap"><p class="dim">Loading…</p></div><p class="faint" style="margin:8px 0 0">Each dot is one item. Close dots = similar meaning. Tap a dot to see its nearest items.</p></div>
    <div class="card" id="vnear"><span class="dim">Nearest items show here.</span></div></div>`;
  const base = { schema: t.schema, tbl: t.tbl, col: t.col };
  const draw = async () => {
    const label = $('#vl').value;
    const { rows } = await api('vector_sample', { ...base, label, limit: +$('#vn').value });
    const map = $('#vmap');
    if (rows.length < 3) { map.innerHTML = '<div class="empty">Not enough items to draw yet.</div>'; return; }
    const P = pca2(rows.map(r => r.v));
    const xs = P.map(p => p[0]), ys = P.map(p => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const sx = x => 3 + ((x - x0) / (x1 - x0 || 1)) * 94, sy = y => 97 - ((y - y0) / (y1 - y0 || 1)) * 94;
    map.innerHTML = `<svg viewBox="0 0 100 100" style="height:360px;width:100%">${P.map((p, i) => `<circle cx="${sx(p[0]).toFixed(2)}" cy="${sy(p[1]).toFixed(2)}" r="0.9" fill="var(--accent)" fill-opacity="0.75" stroke="var(--panel)" stroke-width="0.25" data-i="${i}" style="cursor:pointer"/>`).join('')}</svg><div class="tip"></div>`;
    const tip = map.querySelector('.tip');
    map.querySelectorAll('circle').forEach(c => {
      c.onmouseenter = () => { const b = map.getBoundingClientRect(), r = c.getBoundingClientRect(); tip.textContent = rows[+c.dataset.i].label; tip.style.left = (r.left - b.left + r.width / 2) + 'px'; tip.style.top = (r.top - b.top - 4) + 'px'; tip.style.display = 'block'; };
      c.onmouseleave = () => { tip.style.display = 'none'; };
      c.onclick = async () => {
        map.querySelectorAll('circle').forEach(x => x.setAttribute('r', '0.9')); c.setAttribute('r', '1.8');
        const r = rows[+c.dataset.i];
        const { rows: near } = await api('vector_near', { ...base, label, row: r.row });
        $('#vnear').innerHTML = `<b>Nearest to: ${esc(r.label)}</b><table style="margin-top:8px">${near.slice(1).map(x => `<tr><td>${esc(x.label)}</td><td class="dim" style="text-align:right" title="cosine distance, 0 = same">${(+x.dist).toFixed(3)}</td></tr>`).join('')}</table>`;
      };
    });
  };
  $('#vgo').onclick = () => draw().catch(e => toast(e.message, true));
  await draw().catch(e => { $('#vmap').innerHTML = `<p class="err">${esc(e.message)}</p>`; });
}

/* ---------- start ---------- */
(async () => {
  const r = await fetch('/api/login').then(x => x.json()).catch(() => ({}));
  if (!r.ok) return showLogin(r.ready === false ? 'The admin is not set up in Vercel yet.' : /login=failed/.test(location.search) ? 'Google sign-in did not work. Try again.' : '');
  CODE = r.code || ''; shell(); route();
})();
