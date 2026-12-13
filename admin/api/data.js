// Admin app data. Every request: POST { op, ... }. Admin login required.
const L = require('./_lib');
const { q, err } = L;

// Pages and features for the Features tab. Keep in step with api/_lib/features.js in the main app.
// def = what users get when there is no row yet.
const FEATURES = [
  { key: 'page_today', label: 'Today', group: 'Pages', def: true },
  { key: 'page_alerts', label: 'Found (job search)', group: 'Pages', def: true },
  { key: 'page_jobs', label: 'My jobs', group: 'Pages', def: true },
  { key: 'page_interview', label: 'Interviews (recording)', group: 'Pages', def: true },
  { key: 'page_stats', label: 'Stats', group: 'Pages', def: true },
  { key: 'agent', label: 'Agent chat', group: 'Features', def: true },
  { key: 'reminders', label: 'Reminders', group: 'Features', def: true },
  { key: 'voice', label: 'Voice input (mic)', group: 'Features', def: true },
  { key: 'scheduled_search', label: 'Scheduled search', group: 'Features', def: false },
];

const TZ = `'Asia/Jerusalem'`;
const TODAY = `(now() at time zone ${TZ})::date`;
const DAY = col => `(${col} at time zone ${TZ})::date`;
// Cost of one AI call in dollars, from the prices table (editable in Settings).
const COST = `((c.input_tokens * coalesce(p.input, 0) + c.output_tokens * coalesce(p.output, 0) + c.cache_read * coalesce(p.cache_read, 0) + c.cache_write * coalesce(p.cache_write, 0)) / 1e6)`;
const PJ = `left join prices p on p.model = c.model`;
// Credits (Gilad, 2026-12-12): monthly cap per user ($5 default, null = default). Spent this month = AI + job-site pulls the user started.
const CAP_DEFAULT = 5;
const MONTH = `(date_trunc('month', now() at time zone ${TZ}) at time zone ${TZ})`;
const SPENT = uid => `((select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.user_id = ${uid} and c.at >= ${MONTH}) + (select coalesce(sum(usd), 0) from spend s where s.user_id = ${uid} and s.at >= ${MONTH}))`;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const LEVELS = ['debug', 'info', 'warn', 'error'];
const int = (v, d, lo, hi) => { v = Number.isFinite(+v) ? Math.round(+v) : d; return Math.min(hi, Math.max(lo, v)); };
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

// Which job search an AI call belongs to: the same user's search that started just before it (within 15 minutes).
const SID = `(select s.id from searches s where s.user_id = c.user_id and s.at <= c.at + interval '10 seconds' and s.at > c.at - interval '15 minutes' order by s.at desc limit 1)`;
const SITE = { linkedin: 'LinkedIn', drushim: 'Drushim', alljobs: 'AllJobs' };
const jparse = v => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };

// One job search, step by step: the search agent reads the words, each site's pull, the job reader, the search agent's check, the results.
async function searchTrace(first) {
  const { rows: [s] } = await q(`select * from searches where id = $1`, [first.sid]);
  const [{ rows: calls }, { rows: runs }] = await Promise.all([
    q(`select c.id, c.at, c.agent, c.model, c.ms, c.ok, c.error, c.input, c.output, c.meta, c.input_tokens, c.output_tokens, c.cache_read, ${COST} as cost
      from ai_calls c ${PJ} where c.user_id = $1 and c.agent in ('search_agent', 'job_reader') and ${SID} = $2 order by c.id`, [s.user_id, s.id]),
    q(`select key, source, status, items, cost_usd, error, started_at, done_at, actor, s, window_days, cap, covered_from from search_runs where key = any($1::text[])`, [s.run_keys || []]),
  ]);
  const steps = [];
  for (const c of calls) {
    const out = jparse(c.output);
    const title = c.agent === 'job_reader' ? `Job reader: read ${c.meta?.jobs || ''} new job posts`
      : c.meta?.step === 'check' ? `Search agent: checked and ordered ${c.meta?.jobs || ''} jobs` : 'Search agent: understood the search';
    steps.push({ t: 'model', at: c.at, title, ms: c.ms, in: (c.input_tokens || 0) + (c.cache_read || 0), out: c.output_tokens, cost: c.cost, model: c.model, ok: c.ok, error: c.error,
      sent: c.input, result: c.meta?.step === 'check' && out?.picks ? `${out.picks.length} job${out.picks.length === 1 ? '' : 's'} kept\n\n` + JSON.stringify(out.picks, null, 2) : out });
  }
  for (const x of runs) {
    const src = x.source || x.key.split('|')[0], name = SITE[src] || src;
    const old = new Date(x.started_at) < new Date(new Date(s.at).getTime() - 60e3);
    const t = old ? `${name}: no new pull (used jobs pulled ${new Date(x.started_at).toISOString().slice(0, 16).replace('T', ' ')} UTC)`
      : x.status === 'done' ? `${name}: got ${x.items ?? 0} jobs` : `${name}: ${x.status}`;
    steps.push({ t: 'tool', at: old ? s.at : x.started_at, title: t, name, ok: !['failed', 'error'].includes(x.status),
      ms: x.done_at ? new Date(x.done_at) - new Date(x.started_at) : null,
      input: { search: x.s || x.key, window_days: x.window_days, cap: x.cap, scraper: x.actor },
      result: JSON.stringify({ status: x.status, jobs: x.items, cost_usd: x.cost_usd, error: x.error || undefined, finished: x.done_at }) });
  }
  steps.sort((a, b) => new Date(a.at) - new Date(b.at));
  const picks = Array.isArray(s.results) ? s.results : [];
  const { rows: ls } = picks.length ? await q(`select id, src, title, co from listings where id = any($1::bigint[])`, [picks.map(p => +p.id)]) : { rows: [] };
  const by = new Map(ls.map(l => [+l.id, l]));
  const shown = picks.map((p, i) => { const l = by.get(+p.id); return `${i + 1}. ${l ? `${l.title} | ${l.co} (${SITE[l.src] || l.src})` : `job ${p.id} (deleted)`}${p.why ? `\n   ${p.why}` : ''}`; }).join('\n');
  steps.push({ t: 'tool', title: `Results: ${picks.length} job${picks.length === 1 ? '' : 's'} shown`, name: 'results', ok: s.status !== 'error',
    input: { found_in_database: s.filters?._candidates, ranking: s.filters?._how, cap: s.filters?._cap, window_days: s.window_days }, result: shown || '(no jobs)' });
  const cost = calls.reduce((a, c) => a + (+c.cost || 0), 0) + runs.filter(x => new Date(x.started_at) >= new Date(new Date(s.at).getTime() - 60e3)).reduce((a, x) => a + (+x.cost_usd || 0), 0);
  const end = Math.max(...calls.map(c => new Date(c.at).getTime() + (c.ms || 0)), ...runs.map(x => x.done_at ? new Date(x.done_at).getTime() : 0), new Date(s.at).getTime() + (s.ms || 0));
  return { id: +s.id, words: s.words, at: s.at, status: s.status, filters: s.filters, n: picks.length, steps, cost, ms: end - Math.min(new Date(s.at).getTime(), ...calls.map(c => new Date(c.at).getTime())),
    tokens_in: calls.reduce((a, c) => a + (c.input_tokens || 0) + (c.cache_read || 0), 0), tokens_out: calls.reduce((a, c) => a + (c.output_tokens || 0), 0), any_error: calls.some(c => !c.ok) || runs.some(x => ['failed', 'error'].includes(x.status)) };
}

// Where the app gets its data. "planned" = not built yet (job search is being planned in another thread).
const SOURCES = [
  { key: 'google_signin', name: 'Google sign-in', what: 'Signs users in and gives read-only Gmail + Calendar access', status: 'live' },
  { key: 'gmail', name: 'Gmail API (read only)', what: 'Reads email envelopes, then job emails only', status: 'live' },
  { key: 'calendar', name: 'Google Calendar API (read only)', what: 'Reads interview invites', status: 'live' },
  { key: 'gmail_push', name: 'Gmail push (Google Pub/Sub)', what: 'Google pings the app when a new email arrives (no content)', status: 'live', incoming: true },
  { key: 'calendar_push', name: 'Calendar push', what: 'Google pings the app when an event changes', status: 'live', incoming: true },
  { key: 'claude', name: 'Claude API (Anthropic)', what: 'All AI parts: Agent chat, email reader, steps builder, search agent, job reader', status: 'live' },
  { key: 'db', name: 'Database (Neon Postgres)', what: 'Users, jobs, logs', status: 'live' },
  { key: 'apify', name: 'Job sites via Apify', what: 'LinkedIn, Drushim, AllJobs public job pages (no user login). Runs only when a user searches. Health per site: Job search page', status: 'live' },
  { key: 'voyage', name: 'Voyage AI (embeddings)', what: 'Turns jobs and searches into vectors for the meaning search', status: 'live' },
  { key: 'greenhouse', name: 'Greenhouse / Lever / Ashby / Comeet', what: 'Company career pages (free job APIs)', status: 'planned' },
];

const qi = s => '"' + String(s).replace(/"/g, '""') + '"';
// Only real vector columns from the database catalog can be read (no free table names).
async function vecTable(b) {
  const { rows } = await q(`select n.nspname as schema, c.relname as tbl, a.attname as col from pg_attribute a join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace join pg_type t on t.oid = a.atttypid
    where t.typname in ('vector', 'halfvec') and c.relkind = 'r' and not a.attisdropped and n.nspname = $1 and c.relname = $2 and a.attname = $3`, [str(b.schema, 100), str(b.tbl, 100), str(b.col, 100)]);
  if (!rows[0]) throw err(404, 'No such vector column.');
  let label = null;
  if (b.label) {
    const ok = (await q(`select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3`, [rows[0].schema, rows[0].tbl, str(b.label, 100)])).rows[0];
    if (ok) label = str(b.label, 100);
  }
  return { ...rows[0], label };
}

// Dev database copy (Neon branch "dev"). Only the dev admin may reset it, and never a main/default branch.
const NEON = 'https://console.neon.tech/api/v2';
const NEON_PROJECT = process.env.NEON_PROJECT_ID || 'cool-hat-98082407';
const NEON_DEV = process.env.NEON_DEV_BRANCH_ID || 'br-solitary-heart-bcbyjzvt';
async function neon(path, method, body) {
  const key = (process.env.NEON_API_KEY || '').trim();
  if (!key) throw err(503, 'NEON_API_KEY is not set in this admin yet.');
  const r = await fetch(NEON + path, { method: method || 'GET', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw err(502, 'Neon: ' + (d.message || r.status));
  return d;
}
async function devBranch() {
  if ((process.env.APP_BRANCH || '') === 'main') throw err(403, 'Only the dev admin can do this.');
  const { branch } = await neon(`/projects/${NEON_PROJECT}/branches/${NEON_DEV}`);
  if (!branch || branch.default || branch.primary || branch.name !== 'dev' || !branch.parent_id) throw err(403, 'This is not the dev copy. Stopped.');
  return branch;
}

const OPS = {
  /* ---------- Dev database copy ---------- */
  async dev_db() {
    if ((process.env.APP_BRANCH || '') === 'main') return { show: false };
    if (!process.env.NEON_API_KEY) return { show: true, ready: false };
    const b = await devBranch();
    return { show: true, ready: true, copied_at: b.last_reset_at || b.created_at };
  },
  async dev_db_reset() {
    const b = await devBranch();
    await neon(`/projects/${NEON_PROJECT}/branches/${b.id}/restore`, 'POST', { source_branch_id: b.parent_id });
    await L.log('info', 'Dev database copied from live').catch(() => {});
    return { ok: true };
  },

  /* ---------- Overview ---------- */
  async overview() {
    const { rows: [n] } = await q(`select
      (select count(*) from users) users,
      (select count(*) from users where created_at > now() - interval '7 days') new7,
      (select count(*) from users where last_seen > now() - interval '1 day') active1,
      (select count(*) from users where last_seen > now() - interval '7 days') active7,
      (select count(*) from users where refresh_enc is not null) gmail,
      (select count(*) from jobs where not removed) jobs,
      (select count(*) from ai_calls where agent = 'agent' and at > now() - interval '7 days') questions7,
      (select count(*) from ai_log where at > now() - interval '7 days') reads7,
      (select count(*) from app_logs where level = 'error' and at > now() - interval '1 day') errors1,
      (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.at > now() - interval '7 days') cost7,
      (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.at > now() - interval '30 days') cost30`);
    const { rows: days } = await q(`with d as (select generate_series(${TODAY} - 29, ${TODAY}, '1 day')::date as day)
      select d.day,
        (select count(*) from users u where ${DAY('u.created_at')} = d.day) signups,
        (select count(*) from user_days x where x.day = d.day) active,
        (select count(*) from ai_calls c where c.agent = 'agent' and ${DAY('c.at')} = d.day) questions,
        (select count(*) from ai_log l where ${DAY('l.at')} = d.day) reads,
        (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where ${DAY('c.at')} = d.day) cost
      from d order by d.day`);
    const { rows: byAgent } = await q(`select c.agent, coalesce(s.name, c.agent) as name, count(*) calls, coalesce(sum(${COST}), 0) cost
      from ai_calls c ${PJ} left join agent_settings s on s.agent = c.agent where c.at > now() - interval '30 days' group by 1, 2 order by cost desc`);
    return { n, days, byAgent };
  },

  /* ---------- Funnel ---------- */
  async funnel(b) {
    const days = int(b.days, 0, 0, 3650);
    const { rows: [f] } = await q(`with u as (select * from users where $1 = 0 or created_at > now() - make_interval(days => $1))
      select count(*) signed,
        count(*) filter (where refresh_enc is not null) gmail,
        count(*) filter (where exists (select 1 from jobs j where j.user_id = u.id)) job,
        count(*) filter (where exists (select 1 from ai_calls c where c.user_id = u.id and c.agent = 'agent') or exists (select 1 from agent_undo a where a.user_id = u.id)) agent,
        count(*) filter (where created_at < now() - interval '7 days') old7,
        count(*) filter (where exists (select 1 from user_days d where d.user_id = u.id and d.day >= ${DAY('u.created_at')} + 7)) back7
      from u`, [days]);
    return { f, days };
  },

  /* ---------- Agents ---------- */
  async agents(b) {
    const days = int(b.days, 7, 1, 365);
    const [{ rows: agents }, { rows: stats }, { rows: versions }, { rows: models }] = await Promise.all([
      q(`select s.*, v.model, v.effort, v.max_tokens, v.prompt, v.note, v.from_code, v.created_at as v_at,
          (select max(id) from agent_versions x where x.agent = s.agent and x.from_code) as code_latest
        from agent_settings s left join agent_versions v on v.id = s.version_id order by array_position(array['agent','email_reader','steps'], s.agent), s.agent`),
      q(`select c.agent, count(*) calls, count(distinct c.user_id) users, sum(c.input_tokens) tin, sum(c.output_tokens) tout,
          sum(c.cache_read) cread, sum(c.cache_write) cwrite, coalesce(sum(${COST}), 0) cost, avg(c.ms)::int ms, count(*) filter (where not c.ok) errors
        from ai_calls c ${PJ} where c.at > now() - make_interval(days => $1) group by c.agent`, [days]),
      q(`select id, agent, model, effort, max_tokens, note, by, from_code, created_at, length(prompt) as len from agent_versions order by id desc limit 500`),
      q(`select model from prices order by input desc`),
    ]);
    return { agents, stats, versions, models: models.map(m => m.model), days };
  },
  async version(b) {
    const { rows } = await q(`select * from agent_versions where id = $1`, [int(b.id, 0, 0, 1e9)]);
    if (!rows[0]) throw err(404, 'No such version.');
    return { version: rows[0] };
  },
  async save_version(b) {
    const agent = str(b.agent, 50), prompt = str(b.prompt, 100000), model = str(b.model, 80), effort = str(b.effort, 10);
    if (!(await q(`select 1 from agent_settings where agent = $1`, [agent])).rows[0]) throw err(404, 'No such agent.');
    if (!prompt.trim()) throw err(400, 'The prompt is empty.');
    if (!/^claude-[a-z0-9.-]+$/.test(model)) throw err(400, 'Pick a model.');
    if (!EFFORTS.includes(effort)) throw err(400, 'Pick an effort.');
    const max = int(b.max_tokens, 4000, 100, 64000);
    const { rows } = await q(`insert into agent_versions (agent, prompt, model, effort, max_tokens, note, by) values ($1,$2,$3,$4,$5,$6,'admin') returning id`,
      [agent, prompt, model, effort, max, str(b.note, 300) || 'Edited in admin']);
    if (b.live) await q(`update agent_settings set version_id = $2, updated_at = now() where agent = $1`, [agent, rows[0].id]);
    await L.log('info', `Admin: saved ${agent} version ${rows[0].id}${b.live ? ' (now live)' : ''}`);
    return { id: rows[0].id };
  },
  async set_live(b) {
    const id = int(b.id, 0, 0, 1e9);
    const { rows } = await q(`update agent_settings s set version_id = v.id, updated_at = now() from agent_versions v where v.id = $1 and s.agent = v.agent returning s.agent`, [id]);
    if (!rows[0]) throw err(404, 'No such version.');
    await L.log('info', `Admin: ${rows[0].agent} version ${id} is now live`);
    return { ok: true };
  },
  async agent_meta(b) {
    await q(`update agent_settings set name = $2, job = $3, updated_at = now() where agent = $1`, [str(b.agent, 50), str(b.name, 100), str(b.job, 1000)]);
    return { ok: true };
  },
  // Try a prompt before saving it. Uses this project's own ANTHROPIC_API_KEY.
  async test_prompt(b) {
    if (!process.env.ANTHROPIC_API_KEY) throw err(503, 'ANTHROPIC_API_KEY is not set in this Vercel project yet.');
    const model = str(b.model, 80), effort = EFFORTS.includes(b.effort) ? b.effort : 'low';
    if (!/^claude-[a-z0-9.-]+$/.test(model)) throw err(400, 'Pick a model.');
    const input = str(b.input, 50000);
    if (!input.trim()) throw err(400, 'Write a test message.');
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic();
    const t0 = Date.now();
    let r, ok = true, error = null;
    try {
      r = await client.messages.create({ model, max_tokens: int(b.max_tokens, 4000, 100, 32000), system: str(b.prompt, 100000), output_config: { effort }, messages: [{ role: 'user', content: input }] });
    } catch (e) { ok = false; error = e.message; }
    const ms = Date.now() - t0, u = r?.usage || {};
    const text = r ? r.content.filter(c => c.type === 'text').map(c => c.text).join('').trim() : '';
    await q(`insert into ai_calls (agent, model, input_tokens, output_tokens, cache_read, cache_write, ms, ok, error, input, output, meta) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      ['test:' + str(b.agent, 40), model, u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0, ms, ok, error, input.slice(0, 20000), text.slice(0, 20000), JSON.stringify({ admin: true, effort })]);
    if (!ok) throw err(502, 'Claude error: ' + error);
    const { rows: [p] } = await q(`select * from prices where model = $1`, [model]);
    const cost = p ? ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output + (u.cache_read_input_tokens || 0) * p.cache_read + (u.cache_creation_input_tokens || 0) * p.cache_write) / 1e6 : null;
    return { text, usage: u, ms, cost, stop: r.stop_reason };
  },
  /* ---------- Evals: every AI request step by step, auto flags, good/bad ratings ---------- */
  async evals(b) {
    const days = int(b.days, 7, 1, 365), limit = int(b.limit, 50, 1, 200), offset = int(b.offset, 0, 0, 1e7);
    let user = str(b.user, 200).trim();
    if (user.includes('@')) user = (await q(`select id from users where lower(google_email) = lower($1)`, [user])).rows[0]?.id || '-none-';
    const FLAGS = ['', 'flagged', 'error', 'slow', 'reask', 'undo', 'bad', 'good', 'unrated'];
    const flag = FLAGS.includes(b.flag) ? b.flag : '';
    // A job search = one row: the search agent's calls and the job reader's calls during that search are its steps.
    const base = `with c0 as (
        select c.id, c.at, c.user_id, u.google_email as email, c.agent, c.model, c.ms, c.ok, c.error, c.input, c.meta, c.rating, c.trace, ${COST} as cost,
          case when c.agent in ('search_agent', 'job_reader') then ${SID} end as sid
        from ai_calls c ${PJ} left join users u on u.id = c.user_id
        where c.at > now() - make_interval(days => $1) and ($3 = '' or c.user_id = $3)),
      g as (select c0.*, case when sid is not null then 's' || sid else 'c' || id end as gk, case when sid is not null then 'search' else agent end as label from c0),
      a as (select gk, min(id) as fid, count(*) as ncalls, sum(cost) as tcost, bool_or(not ok) as anyerr, bool_or(agent = $2) as has_agent,
          (extract(epoch from max(at + make_interval(secs => coalesce(ms, 0) / 1000.0)) - min(at)) * 1000)::int as tms from g group by gk),
      b as (select g.id, g.at, g.user_id, g.email, g.label as agent, g.model, a.tms as ms, g.meta, g.rating, a.tcost as cost, g.sid,
          case when g.sid is not null then (select words from searches where id = g.sid) else g.input end as input,
          case when g.sid is not null then a.ncalls + coalesce((select array_length(run_keys, 1) from searches where id = g.sid), 0) + 1 else coalesce(jsonb_array_length(g.trace), 0) end as nsteps,
          a.anyerr as f_error, a.tms > case when g.sid is not null then 180000 else 20000 end as f_slow,
          (g.agent = 'agent' and exists (select 1 from ai_calls n where n.user_id = g.user_id and n.agent = 'agent' and n.id > g.id
            and n.at < g.at + interval '2 minutes' and coalesce(n.meta->>'mode', '') <> 'plan confirmed')) as f_reask,
          exists (select 1 from agent_undo x where x.id = case when g.meta->>'undo_id' ~ '^[0-9]+$' then (g.meta->>'undo_id')::int end
            and x.undone and jsonb_array_length(x.before) > 0) as f_undo
        from g join a on a.fid = g.id where ($2 = '' or g.label = $2 or a.has_agent))`;
    const args = [days, str(b.agent, 50), user];
    const where = { '': 'true', flagged: '(f_error or f_slow or f_reask or f_undo or rating = -1)', error: 'f_error', slow: 'f_slow', reask: 'f_reask', undo: 'f_undo',
      bad: 'rating = -1', good: 'rating = 1', unrated: 'rating is null' }[flag];
    const [{ rows }, { rows: [sum] }, { rows: agents }] = await Promise.all([
      q(`${base} select * from b where ${where} order by id desc limit $4 offset $5`, [...args, limit, offset]),
      q(`${base} select count(*) n, count(*) filter (where f_error or f_slow or f_reask or f_undo or rating = -1) flagged, count(*) filter (where f_error) errors,
          count(*) filter (where f_slow) slow, count(*) filter (where f_reask) reask, count(*) filter (where f_undo) undo,
          count(*) filter (where rating = 1) good, count(*) filter (where rating = -1) bad from b`, args),
      q(`select distinct agent from ai_calls where at > now() - interval '90 days' order by 1`),
    ]);
    return { rows: rows.map(r => ({ ...r, input: r.input ? r.input.replace(/^<screen[\s\S]*?<\/screen>\s*/, '').slice(0, 300) : '' })), sum, agents: ['search', ...agents.map(a => a.agent)] };
  },
  async eval_trace(b) {
    const id = int(b.id, 0, 0, 9e15);
    const { rows: [r] } = await q(`select c.*, u.google_email as email, ${COST} as cost, case when c.agent in ('search_agent', 'job_reader') then ${SID} end as sid
      from ai_calls c ${PJ} left join users u on u.id = c.user_id where c.id = $1`, [id]);
    if (!r) throw err(404, 'Not found.');
    if (r.sid) return { row: r, search: await searchTrace(r) };
    const undoId = /^[0-9]+$/.test(r.meta?.undo_id ?? '') ? +r.meta.undo_id : null;
    const undo = undoId ? (await q(`select id, at, label, items, undone, jsonb_array_length(before) > 0 as can_undo from agent_undo where id = $1`, [undoId])).rows[0] || null : null;
    const next = r.agent === 'agent' ? (await q(`select id, at, input from ai_calls where user_id = $1 and agent = 'agent' and id > $2 and at < $3::timestamptz + interval '2 minutes' order by id limit 1`, [r.user_id, r.id, r.at])).rows[0] || null : null;
    return { row: r, undo, next };
  },
  async eval_rate(b) {
    const id = int(b.id, 0, 0, 9e15), rating = [1, -1].includes(+b.rating) ? +b.rating : null;
    await q(`update ai_calls set rating = $2, rating_note = nullif($3, ''), rated_at = now() where id = $1`, [id, rating, str(b.note, 2000).trim()]);
    await L.log('info', `Admin: rated AI call ${id} ${rating === 1 ? 'good' : rating === -1 ? 'bad' : '(cleared)'}`);
    return { ok: true };
  },

  async ai_calls(b) {
    const limit = int(b.limit, 50, 1, 200), offset = int(b.offset, 0, 0, 1e7);
    const { rows } = await q(`select c.id, c.at, c.user_id, u.google_email as email, c.agent, c.model, c.version_id, c.ab, c.input_tokens, c.output_tokens, c.cache_read, c.cache_write,
        ${COST} as cost, c.ms, c.ok, c.error, c.input, c.output, c.meta
      from ai_calls c ${PJ} left join users u on u.id = c.user_id
      where ($1 = '' or c.agent = $1) and ($2 = '' or c.user_id = $2) and (not $3 or not c.ok)
      order by c.id desc limit $4 offset $5`, [str(b.agent, 50), str(b.user, 100), !!b.errors, limit, offset]);
    return { rows };
  },

  /* ---------- Users ---------- */
  async users(b) {
    const s = str(b.search, 100).trim().toLowerCase(), like = s ? `%${s.replace(/[\\%_]/g, m => '\\' + m)}%` : '';
    const limit = int(b.limit, 50, 1, 200), offset = int(b.offset, 0, 0, 1e7);
    const where = `($1 = '' or lower(coalesce(u.google_email, '')) like $1 or lower(u.name) like $1 or lower(u.id) like $1)`;
    const [{ rows }, { rows: [t] }] = await Promise.all([
      q(`select u.id, u.name, u.google_email as email, u.created_at, u.last_seen, u.disabled, (u.refresh_enc is not null) as gmail,
          (select count(*) from jobs j where j.user_id = u.id and not j.removed) jobs,
          (select count(*) from ai_calls c where c.user_id = u.id and c.agent = 'agent') questions,
          (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.user_id = u.id) cost,
          ${SPENT('u.id')} month_spent, coalesce(u.credit_cap, ${CAP_DEFAULT}) cap
        from users u where ${where} order by u.created_at desc limit $2 offset $3`, [like, limit, offset]),
      q(`select count(*) n from users u where ${where}`, [like]),
    ]);
    return { rows, total: t.n };
  },
  // Usage per user: Agent questions (prompts) and AI cost ("credits used") today, last 7 and 30 days, plus a 30-day line.
  async usage(b) {
    const START = `(date_trunc('day', now() at time zone ${TZ}) at time zone ${TZ})`;
    const { rows } = await q(`select u.id, u.name, u.google_email as email, u.last_seen, u.created_at, u.disabled,
        count(c.id) filter (where c.agent = 'agent' and c.at >= ${START}) p_day,
        count(c.id) filter (where c.agent = 'agent' and c.at > now() - interval '7 days') p_week,
        count(c.id) filter (where c.agent = 'agent' and c.at > now() - interval '30 days') p_month,
        coalesce(sum(${COST}) filter (where c.at >= ${START}), 0) c_day,
        coalesce(sum(${COST}) filter (where c.at > now() - interval '7 days'), 0) c_week,
        coalesce(sum(${COST}) filter (where c.at > now() - interval '30 days'), 0) c_month,
        coalesce(sum(c.input_tokens + c.cache_read + c.cache_write + c.output_tokens) filter (where c.at > now() - interval '30 days'), 0) t_month,
        coalesce(sum(${COST}), 0) c_all
      from users u left join ai_calls c on c.user_id = u.id ${PJ}
      group by u.id order by ${b.sort === 'prompts' ? 'p_month' : 'c_month'} desc, u.last_seen desc nulls last limit 500`);
    const { rows: daily } = await q(`select c.user_id, ${DAY('c.at')} as day, count(*) filter (where c.agent = 'agent') prompts, coalesce(sum(${COST}), 0) cost
      from ai_calls c ${PJ} where c.user_id is not null and c.at > now() - interval '30 days' group by 1, 2`);
    return { rows, daily };
  },

  async user(b) {
    const id = str(b.id, 100);
    const { rows: [u] } = await q(`select id, name, google_email as email, google_sub is not null as google, (refresh_enc is not null) as gmail, tz, created_at, last_seen, last_sync,
        gmail_watch_exp, cal_exp, import_state, close_days, disabled, admin_note, credit_cap, coalesce(credit_cap, ${CAP_DEFAULT}) cap,
        ${SPENT('users.id')} month_spent,
        (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.user_id = users.id and c.at >= ${MONTH}) month_ai,
        (select count(*) from user_days d where d.user_id = users.id) days_active
      from users where id = $1`, [id]);
    if (!u) throw err(404, 'No such user.');
    const [{ rows: jobs }, { rows: [c] }] = await Promise.all([
      q(`select id, co, role, status, src, applied, removed, updated_at, jsonb_array_length(tl) as steps from jobs where user_id = $1 order by removed, updated_at desc limit 300`, [id]),
      q(`select (select count(*) from ai_calls where user_id = $1 and agent = 'agent') questions,
          (select count(*) from ai_log where user_id = $1) reads,
          (select coalesce(sum(${COST}), 0) from ai_calls c ${PJ} where c.user_id = $1) cost,
          (select count(*) from app_logs where user_id = $1 and level = 'error') errors`, [id]),
    ]);
    return { user: u, jobs, counts: c };
  },
  // "View as user": a 10-minute pass for the main app (read only there). Every view is saved; only admins see the list.
  async view_as(b, req) {
    const id = str(b.id, 100);
    const { rows: [u] } = await q(`select id from users where id = $1`, [id]);
    if (!u) throw err(404, 'No such user.');
    const secret = process.env.ADMIN_SSO_SECRET;
    if (!secret) throw err(503, 'ADMIN_SSO_SECRET is not set in this project yet.');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
    await q(`insert into admin_views (user_id, ip) values ($1, $2)`, [id, ip]);
    const exp = String(Date.now() + 10 * 60e3), uB = Buffer.from(id, 'utf8').toString('base64url');
    const sig = require('crypto').createHmac('sha256', secret).update('view-as:' + exp + '.' + uB).digest('base64url');
    return { url: `${L.MAIN()}/api/view-as?t=${exp}.${uB}.${sig}` };
  },
  async user_update(b) {
    const id = str(b.id, 100);
    // Credit cap: empty = default ($5). Otherwise dollars, 0 to 10,000.
    const cap = b.credit_cap === '' || b.credit_cap == null || !Number.isFinite(+b.credit_cap) ? null : Math.min(10000, Math.max(0, Math.round(+b.credit_cap * 100) / 100));
    const { rowCount } = await q(`update users set name = $2, close_days = $3, disabled = $4, admin_note = $5, credit_cap = $6 where id = $1`,
      [id, str(b.name, 100), int(b.close_days, 16, 0, 365), !!b.disabled, str(b.admin_note, 2000), cap]);
    if (!rowCount) throw err(404, 'No such user.');
    await L.log('info', `Admin: updated user ${id}${b.disabled ? ' (paused)' : ''}`);
    return { ok: true };
  },
  async user_items(b) {
    const id = str(b.id, 100), limit = int(b.limit, 30, 1, 100), offset = int(b.offset, 0, 0, 1e7);
    const k = b.kind, days = int(b.days, 0, 0, 3650);
    // Timeframe: only rows from the last N days (0 = everything kept).
    const W = (a = '') => (days ? ` and ${a}at > now() - interval '${days} days'` : '');
    if (k === 'chats') return { rows: (await q(`select c.id, c.at, c.input, c.output, c.input_tokens, c.output_tokens, c.cache_read, ${COST} as cost, c.ms, c.ok, c.error, c.meta, c.model from ai_calls c ${PJ} where c.user_id = $1 and c.agent = 'agent'${W('c.')} order by c.id desc limit $2 offset $3`, [id, limit, offset])).rows };
    if (k === 'emails') return { rows: (await q(`select id, at, src, item_at, sender, subject, result from ai_log where user_id = $1${W()} order by id desc limit $2 offset $3`, [id, limit, offset])).rows };
    if (k === 'ai') return { rows: (await q(`select c.id, c.at, c.agent, c.model, c.input, c.output, c.input_tokens, c.output_tokens, ${COST} as cost, c.ms, c.ok, c.error from ai_calls c ${PJ} where c.user_id = $1${W('c.')} order by c.id desc limit $2 offset $3`, [id, limit, offset])).rows };
    if (k === 'logs') return { rows: (await q(`select id, at, level, source, msg, meta from app_logs where user_id = $1${W()} order by id desc limit $2 offset $3`, [id, limit, offset])).rows };
    if (k === 'views') return { rows: (await q(`select id, at, ip from admin_views where user_id = $1${W()} order by id desc limit $2 offset $3`, [id, limit, offset])).rows };
    if (k === 'undo') return { rows: (await q(`select id, at, label, ask, undone from agent_undo where user_id = $1${W()} order by id desc limit $2 offset $3`, [id, limit, offset])).rows };
    throw err(400, 'Unknown list.');
  },

  /* ---------- Logs ---------- */
  async logs(b) {
    const min = Math.max(0, LEVELS.indexOf(b.level || 'info'));
    const limit = int(b.limit, 100, 1, 300), before = int(b.before, 0, 0, 9e15);
    let user = str(b.user, 200).trim();
    if (user.includes('@')) user = (await q(`select id from users where lower(google_email) = lower($1)`, [user])).rows[0]?.id || '-none-';
    const text = str(b.text, 200).trim();
    const { rows } = await q(`select l.id, l.at, l.level, l.source, l.user_id, u.google_email as email, l.msg, l.meta from app_logs l left join users u on u.id = l.user_id
      where l.level = any($1) and ($2 = '' or l.source = $2) and ($3 = '' or l.user_id = $3) and ($4 = '' or l.msg ilike '%' || $4 || '%') and ($5 = 0 or l.id < $5)
      order by l.id desc limit $6`, [LEVELS.slice(min), str(b.source, 50), user, text, before, limit]);
    const { rows: src } = await q(`select distinct source from app_logs where at > now() - interval '30 days' order by 1`);
    return { rows, sources: src.map(r => r.source) };
  },

  /* ---------- Data sources ---------- */
  async sources() {
    const { rows } = await q(`select source, sum(n) n, sum(errors) errors, case when sum(n) > 0 then (sum(ms) / sum(n))::int end ms, max(day) last_day
      from api_calls where day > ${TODAY} - 7 group by source`);
    const { rows: daily } = await q(`select day, source, sum(n) n, sum(errors) errors from api_calls where day > ${TODAY} - 14 group by 1, 2 order by 1`);
    const by = Object.fromEntries(rows.map(r => [r.source, r]));
    return { sources: SOURCES.map(s => ({ ...s, ...(by[s.key] || {}) })), daily };
  },

  /* ---------- Job search: every search (words -> the agent's filters -> results), LinkedIn pulls and their cost ---------- */
  async searches(b) {
    const has = (await q(`select to_regclass('public.searches') is not null as ok`)).rows[0].ok;
    if (!has) return { ready: false };
    const limit = int(b.limit, 50, 1, 200);
    const { rows: [n] } = await q(`select
      (select count(*) from searches where at > now() - interval '7 days') searches7,
      (select count(*) from searches where pulled and at > now() - interval '7 days') pulls7,
      (select coalesce(sum(cost_usd), 0) from search_runs where started_at > now() - interval '30 days') apify30,
      (select coalesce(sum(items), 0) from search_runs where started_at > now() - interval '30 days') pulled30,
      (select count(*) from listings) jobs, (select count(*) from listings where embedded) embedded,
      (select avg(ms)::int from searches where at > now() - interval '7 days') ms7,
      (select avg((filters->>'_db_ms')::int)::int from searches where at > now() - interval '7 days') dbms7,
      (select count(*) from listing_actions where kind = 'applied' and at > now() - interval '30 days') applied30,
      (select count(*) from pg_indexes where indexdef ilike '%hnsw%' and tablename in ('listings', 'listing_chunks')) hnsw`);
    const { rows } = await q(`select s.id, s.at, s.words, s.filters, s.pulled, s.status, s.n, s.ms, s.rank_ms, u.google_email as email, u.name,
        (select string_agg(l.title || ' · ' || l.co, ' | ' order by x.ord) from jsonb_array_elements(coalesce(s.results, '[]')) with ordinality x(e, ord) join listings l on l.id = (x.e->>'id')::bigint where x.ord <= 3) top
      from searches s left join users u on u.id = s.user_id order by s.id desc limit $1`, [limit]);
    const { rows: runs } = await q(`select key, source, actor, words, location, status, items, cost_usd, window_days, started_at, done_at, error from search_runs order by started_at desc limit 40`);
    const hasH = (await q(`select to_regclass('public.source_health') is not null as ok`)).rows[0].ok;
    const health = hasH ? (await q(`select * from source_health order by source, actor`)).rows : [];
    const { rows: bySite } = await q(`select src, count(*) n, max(first_seen) last from listings group by src`);
    return { ready: true, n, rows, runs, health, bySite };
  },

  /* ---------- Gmail & Calendar ---------- */
  async google() {
    const { rows: users } = await q(`select u.id, u.name, u.google_email as email, u.last_sync, u.gmail_watch_exp, u.cal_exp, u.import_state, u.created_at,
        (select count(*) from ai_log l where l.user_id = u.id and l.at > now() - interval '7 days' and l.src <> 'calendar') emails7,
        (select count(*) from ai_log l where l.user_id = u.id and l.at > now() - interval '7 days' and l.src = 'calendar') events7,
        (select count(*) from ai_log l where l.user_id = u.id and l.at > now() - interval '7 days' and coalesce(l.result->>'did', '') not like 'Skipped%') used7
      from users u where u.refresh_enc is not null order by u.last_sync desc nulls last limit 500`);
    const { rows: outcome } = await q(`select case
        when result->>'did' like 'Skipped: not about%' then 'Not about a job'
        when result->>'did' like 'Skipped%' then 'Skipped (other reason)'
        when result->>'did' like '%new job added%' then 'New job added'
        when result->>'did' like '%moved to%' then 'Status changed'
        when result->>'did' like '%added "%' then 'Added to a timeline'
        when result->>'did' like '%already up to date%' then 'Already up to date'
        else 'Other' end as k, count(*) n
      from ai_log where at > now() - interval '7 days' group by 1 order by 2 desc`);
    const { rows: daily } = await q(`with d as (select generate_series(${TODAY} - 13, ${TODAY}, '1 day')::date as day)
      select d.day, (select count(*) from ai_log l where ${DAY('l.at')} = d.day and l.src <> 'calendar') emails, (select count(*) from ai_log l where ${DAY('l.at')} = d.day and l.src = 'calendar') events from d order by d.day`);
    const { rows: calls } = await q(`select source, sum(n) n, sum(errors) errors from api_calls where day > ${TODAY} - 7 and source in ('gmail','calendar','gmail_push','calendar_push','google_signin') group by 1`);
    const { rows: errs } = await q(`select l.at, l.source, l.msg, u.google_email as email from app_logs l left join users u on u.id = l.user_id
      where l.source in ('gmail','calendar','google','sync','cron') and l.level in ('warn','error') order by l.id desc limit 30`);
    return { users, outcome, daily, calls, errors: errs };
  },

  /* ---------- A/B tests ---------- */
  async abtests() {
    const { rows: tests } = await q(`select t.*, coalesce(s.name, t.agent) as agent_name, v.note as b_note, v.model as b_model from ab_tests t
      left join agent_settings s on s.agent = t.agent left join agent_versions v on v.id = t.b_version_id order by t.id desc`);
    const { rows: res } = await q(`select split_part(c.ab, ':', 1)::int as test, split_part(c.ab, ':', 2) as variant, count(*) calls, count(distinct c.user_id) users,
        avg(c.input_tokens + c.cache_read + c.cache_write)::int tin, avg(c.output_tokens)::int tout, avg(${COST}) cost, avg(c.ms)::int ms,
        count(*) filter (where not c.ok) errors, avg((c.meta->>'steps')::int) steps
      from ai_calls c ${PJ} where c.ab is not null group by 1, 2`);
    return { tests, results: res };
  },
  async ab_create(b) {
    const v = (await q(`select id, agent from agent_versions where id = $1`, [int(b.b_version_id, 0, 0, 1e9)])).rows[0];
    if (!v) throw err(400, 'Pick the B version.');
    const live = (await q(`select version_id from agent_settings where agent = $1`, [v.agent])).rows[0];
    if (live?.version_id === v.id) throw err(400, 'B is already the live version. Pick a different one.');
    await q(`update ab_tests set status = 'stopped', ended_at = now() where agent = $1 and status = 'running'`, [v.agent]);
    const { rows } = await q(`insert into ab_tests (name, agent, b_version_id, percent, note) values ($1,$2,$3,$4,$5) returning id`,
      [str(b.name, 100) || 'Test', v.agent, v.id, int(b.percent, 50, 1, 99), str(b.note, 500)]);
    await L.log('info', `Admin: started A/B test ${rows[0].id} on ${v.agent}`);
    return { id: rows[0].id };
  },
  async ab_stop(b) {
    await q(`update ab_tests set status = 'stopped', ended_at = now() where id = $1 and status = 'running'`, [int(b.id, 0, 0, 1e9)]);
    return { ok: true };
  },
  async ab_make_live(b) {
    const t = (await q(`select * from ab_tests where id = $1`, [int(b.id, 0, 0, 1e9)])).rows[0];
    if (!t) throw err(404, 'No such test.');
    await q(`update agent_settings set version_id = $2, updated_at = now() where agent = $1`, [t.agent, t.b_version_id]);
    await q(`update ab_tests set status = 'stopped', ended_at = coalesce(ended_at, now()) where id = $1`, [t.id]);
    await L.log('info', `Admin: A/B test ${t.id} winner B is now live on ${t.agent}`);
    return { ok: true };
  },

  /* ---------- Features tab: pages and features users can see, plus other switches ---------- */
  async flags() {
    const rows = (await q(`select * from flags order by key`)).rows, by = Object.fromEntries(rows.map(r => [r.key, r]));
    const features = FEATURES.map(f => { const r = by[f.key]; return { ...f, enabled: r ? r.enabled : f.def, percent: r ? r.percent : 100, updated_at: r?.updated_at || null }; });
    return { features, rows: rows.filter(r => !FEATURES.some(f => f.key === r.key)) };
  },
  async flag_save(b) {
    const key = str(b.key, 60).trim();
    if (!/^[a-z0-9_.-]+$/i.test(key)) throw err(400, 'Name: letters, numbers, _ . - only.');
    await q(`insert into flags (key, enabled, percent, note) values ($1,$2,$3,$4) on conflict (key) do update set enabled = $2, percent = $3, note = $4, updated_at = now()`,
      [key, !!b.enabled, int(b.percent, 100, 0, 100), str(b.note, 500)]);
    await L.log('info', `Admin: switch ${key} ${b.enabled ? 'on' : 'off'} (${int(b.percent, 100, 0, 100)}%)`);
    return { ok: true };
  },
  async flag_delete(b) { await q(`delete from flags where key = $1`, [str(b.key, 60)]); return { ok: true }; },

  /* ---------- Vector DB (pgvector). Finds every vector column by itself, so it works once the search agent adds one. ---------- */
  async vectors() {
    const ext = (await q(`select extversion from pg_extension where extname = 'vector'`)).rows[0]?.extversion || null;
    if (!ext) return { ext, tables: [] };
    const { rows } = await q(`select n.nspname as schema, c.relname as tbl, a.attname as col, format_type(a.atttypid, a.atttypmod) as typ, greatest(c.reltuples, 0)::bigint as est,
        pg_total_relation_size(c.oid) as bytes
      from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace join pg_type t on t.oid = a.atttypid
      where t.typname in ('vector', 'halfvec') and c.relkind = 'r' and not a.attisdropped and n.nspname not in ('pg_catalog', 'information_schema') order by 2, 3`);
    for (const r of rows) {
      r.indexes = (await q(`select indexname, indexdef from pg_indexes where schemaname = $1 and tablename = $2`, [r.schema, r.tbl])).rows;
      r.columns = (await q(`select column_name, data_type from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position`, [r.schema, r.tbl])).rows;
      r.count = (await q(`select count(*) n from ${qi(r.schema)}.${qi(r.tbl)}`)).rows[0].n;
    }
    return { ext, tables: rows };
  },
  async vector_sample(b) {
    const t = await vecTable(b), n = int(b.limit, 300, 10, 1000);
    const label = t.label ? `left(${qi(t.label)}::text, 120)` : `ctid::text`;
    const { rows } = await q(`select ctid::text as row, ${label} as label, ${qi(t.col)}::text as v from ${qi(t.schema)}.${qi(t.tbl)} where ${qi(t.col)} is not null order by random() limit $1`, [n]);
    return { rows: rows.map(r => ({ row: r.row, label: r.label, v: JSON.parse(r.v) })) };
  },
  async vector_near(b) {
    const t = await vecTable(b);
    const label = t.label ? `left(${qi(t.label)}::text, 120)` : `ctid::text`;
    const { rows } = await q(`select ctid::text as row, ${label} as label, ${qi(t.col)} <=> (select ${qi(t.col)} from ${qi(t.schema)}.${qi(t.tbl)} where ctid = $1::tid) as dist
      from ${qi(t.schema)}.${qi(t.tbl)} where ${qi(t.col)} is not null order by dist limit 11`, [str(b.row, 40)]);
    return { rows };
  },

  /* ---------- Prices ---------- */
  async prices() { return { rows: (await q(`select * from prices order by input desc`)).rows }; },
  async price_save(b) {
    const model = str(b.model, 80).trim();
    if (!/^claude-[a-z0-9.-]+$/.test(model)) throw err(400, 'Model id must start with claude-');
    const n = k => { const v = +b[k]; if (!(v >= 0 && v < 1000)) throw err(400, `Bad ${k} price.`); return v; };
    await q(`insert into prices (model, input, output, cache_read, cache_write) values ($1,$2,$3,$4,$5) on conflict (model) do update set input = $2, output = $3, cache_read = $4, cache_write = $5`,
      [model, n('input'), n('output'), n('cache_read'), n('cache_write')]);
    return { ok: true };
  },
  async price_delete(b) { await q(`delete from prices where model = $1`, [str(b.model, 80)]); return { ok: true }; },
};

module.exports = L.handle(async (req, res) => {
  if (!L.signedIn(req)) throw err(401, 'Please sign in.');
  if (req.method !== 'POST') throw err(405, 'Use POST');
  const b = await L.body(req);
  const fn = Object.prototype.hasOwnProperty.call(OPS, b.op) ? OPS[b.op] : null;
  if (!fn) throw err(400, 'Unknown request.');
  return res.status(200).json(await fn(b, req));
});
