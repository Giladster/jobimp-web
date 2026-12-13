// Observability for the admin app: every AI call, app logs, outside calls (Google, Claude),
// prompts + models the admin can edit, A/B tests and feature switches.
// Nothing here may break the app: every write is "best effort".
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { q } = require('./db');

const als = new AsyncLocalStorage();
const ctx = () => als.getStore();
const clip = (s, n) => { s = s == null ? '' : String(s); return s.length > n ? s.slice(0, n) + ' …' : s; };

// One request = one context. Logs and counters are kept here and saved once, just before the reply goes out.
function run(req, fn) {
  const c = { path: String(req.url || '').split('?')[0], method: req.method, t0: Date.now(), uid: null, logs: [], calls: new Map() };
  return als.run(c, fn);
}
function setUser(uid) { const c = ctx(); if (c && !c.uid) c.uid = uid; }

// level: debug | info | warn | error. source: api, gmail, calendar, google, agent, cron, ...
function log(level, source, msg, meta, uid) {
  const row = [level, source, clip(msg, 1000), meta ? JSON.stringify(meta).slice(0, 8000) : null, uid || ctx()?.uid || null];
  const c = ctx();
  if (c) c.logs.push(row); else writeLogs([row]);
}

// Outside services: how many calls, how many failed, how long they took (per day, per user).
function count(source, uid, ok, ms) {
  const c = ctx(); if (!c) return;
  const k = source + '|' + (uid || '');
  const v = c.calls.get(k) || { n: 0, e: 0, ms: 0 };
  v.n++; if (!ok) v.e++; v.ms += Math.max(0, Math.round(ms || 0));
  c.calls.set(k, v);
}

async function writeLogs(rows) {
  if (!rows.length) return;
  await q(`insert into app_logs (level, source, msg, meta, user_id) select * from unnest($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::text[])`,
    [0, 1, 2, 3, 4].map(k => rows.map(r => r[k]))).catch(e => console.error('log write failed', e.message));
}

async function flush(status) {
  const c = ctx(); if (!c || c.flushed) return; c.flushed = true;
  const ms = Date.now() - c.t0;
  const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : (c.method === 'GET' && c.path === '/api/jobs') ? 'debug' : 'info';
  c.logs.push([level, 'api', `${c.method} ${c.path} ${status}`, JSON.stringify({ ms, status }), c.uid]);
  const calls = [...c.calls.entries()];
  await Promise.all([
    writeLogs(c.logs),
    calls.length ? q(`insert into api_calls (day, source, user_id, n, errors, ms) select current_date, s, u, n, e, m from unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::bigint[]) as x(s, u, n, e, m)
      on conflict (day, source, user_id) do update set n = api_calls.n + excluded.n, errors = api_calls.errors + excluded.errors, ms = api_calls.ms + excluded.ms`,
      [calls.map(([k]) => k.split('|')[0]), calls.map(([k]) => k.split('|')[1]), calls.map(([, v]) => v.n), calls.map(([, v]) => v.e), calls.map(([, v]) => v.ms)]).catch(e => console.error('count write failed', e.message)) : null,
  ]);
}

/* ---------- agents: prompt, model and settings come from the admin app; the code holds the defaults ---------- */
let cache = null, cacheAt = 0;
const registered = new Set();
const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const bucket = (uid, testId) => parseInt(crypto.createHash('sha256').update(`${uid}:${testId}`).digest('hex').slice(0, 8), 16) % 100;

// Makes sure the code's default is saved as a version. If the live version came from the code,
// a newer code default becomes live. A version written in the admin app stays live until changed there.
async function register(key, def) {
  if (registered.has(key)) return;
  const h = hash(JSON.stringify([def.prompt, def.model, def.effort, def.max_tokens]));
  await q(`insert into agent_settings (agent, name, job, kind, tools) values ($1,$2,$3,$4,$5)
    on conflict (agent) do update set kind=excluded.kind, tools=excluded.tools`, [key, def.name, def.job, def.kind, JSON.stringify(def.tools || [])]);
  let { rows } = await q(`select id from agent_versions where agent=$1 and from_code and code_hash=$2 order by id desc limit 1`, [key, h]);
  if (!rows[0]) {
    ({ rows } = await q(`insert into agent_versions (agent, prompt, model, effort, max_tokens, note, by, from_code, code_hash) values ($1,$2,$3,$4,$5,'Default from the code','code',true,$6) returning id`,
      [key, def.prompt, def.model, def.effort, def.max_tokens, h]));
    await q(`update agent_settings s set version_id=$2, updated_at=now() where agent=$1 and (version_id is null or exists (select 1 from agent_versions v where v.id=s.version_id and v.from_code))`, [key, rows[0].id]);
  }
  await q(`update agent_settings set version_id=$2 where agent=$1 and version_id is null`, [key, rows[0].id]);
  registered.add(key); cacheAt = 0;
}

async function load() {
  if (cache && Date.now() - cacheAt < 30e3) return cache;
  const [{ rows: s }, { rows: t }, { rows: f }] = await Promise.all([
    q(`select s.agent, v.id, v.prompt, v.model, v.effort, v.max_tokens from agent_settings s join agent_versions v on v.id=s.version_id`),
    q(`select t.id, t.agent, t.percent, v.id as vid, v.prompt, v.model, v.effort, v.max_tokens from ab_tests t join agent_versions v on v.id=t.b_version_id where t.status='running'`),
    q(`select key, enabled, percent from flags`),
  ]);
  cache = { live: Object.fromEntries(s.map(r => [r.agent, r])), tests: t, flags: f }; cacheAt = Date.now();
  return cache;
}

// What an agent should run with right now, for this user (A/B test aware). Falls back to the code if anything fails.
async function agentConfig(key, def, uid) {
  const base = { prompt: def.prompt, model: def.model, effort: def.effort, max_tokens: def.max_tokens, version_id: null, ab: null };
  try {
    await register(key, def);
    const c = await load();
    const live = c.live[key];
    let pick = live ? { prompt: live.prompt, model: live.model, effort: live.effort, max_tokens: live.max_tokens, version_id: live.id, ab: null } : base;
    const test = c.tests.find(x => x.agent === key);
    if (test && uid) {
      if (bucket(uid, test.id) < test.percent) pick = { prompt: test.prompt, model: test.model, effort: test.effort, max_tokens: test.max_tokens, version_id: test.vid, ab: `${test.id}:B` };
      else pick.ab = `${test.id}:A`;
    }
    return pick;
  } catch (e) { console.error('agent config failed', e.message); return base; }
}

// Feature switches for one user: on/off plus "only X% of users".
async function flagsFor(uid) {
  try {
    const c = await load();
    const defs = Object.fromEntries(require('./features').FEATURES.map(f => [f.key, f.def]));
    return { ...defs, ...Object.fromEntries(c.flags.map(f => [f.key, !!f.enabled && (f.percent >= 100 || (!!uid && bucket(uid, 'flag:' + f.key) < f.percent))])) };
  } catch { return Object.fromEntries(require('./features').FEATURES.map(f => [f.key, f.def])); }
}

// One row per AI call (or per Agent question: all its steps added up).
// trace (optional): the request step by step, for the admin Evals page. Each step is
// { t: 'model', ms, in, out, cache, text, stop } or { t: 'tool', name, input, result, ok, ms }.
async function logAI({ agent, cfg, uid, usage, ms, ok = true, error, input, output, meta, trace }) {
  const u = usage || {};
  count('claude', uid, ok, ms);
  const tr = Array.isArray(trace) && trace.length ? JSON.stringify(trace.slice(0, 60)) : null;
  await q(`insert into ai_calls (user_id, agent, model, version_id, ab, input_tokens, output_tokens, cache_read, cache_write, ms, ok, error, input, output, meta, trace)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [uid || ctx()?.uid || null, agent, cfg?.model || null, cfg?.version_id || null, cfg?.ab || null, u.input_tokens || 0, u.output_tokens || 0,
      u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0, Math.round(ms || 0), ok, error ? clip(error, 1000) : null,
      clip(input, 20000), clip(output, 20000), meta ? JSON.stringify(meta) : null, tr]).catch(e => console.error('ai log failed', e.message));
  if (!ok) log('error', agent, `AI call failed: ${clip(error, 300)}`, { model: cfg?.model }, uid);
}
const addUsage = (a, b) => { for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) a[k] = (a[k] || 0) + (b?.[k] || 0); return a; };

module.exports = { run, setUser, log, count, flush, agentConfig, flagsFor, logAI, addUsage, clip };
