// Admin app backend: database, admin login, request wrapper.
// Same database as the main app (DATABASE_URL). Only the admin password can get in.
const crypto = require('crypto');
const { Pool } = require('pg');
require('pg').types.setTypeParser(1082, v => v); // dates stay 'YYYY-MM-DD'
require('pg').types.setTypeParser(1700, v => +v); // numeric -> number
require('pg').types.setTypeParser(20, v => +v); // bigint (counts) -> number

const INV = '[\\s\\u00A0\\u200B-\\u200D\\u2028\\u2029\\u2060\\uFEFF]+';
const EDGES = new RegExp(`^${INV}|${INV}$`, 'g');
const clean = s => String(s || '').replace(EDGES, '');
for (const k of ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'ADMIN_SSO_SECRET']) if (process.env[k]) process.env[k] = clean(process.env[k]);

const err = (status, message) => Object.assign(new Error(message), { status });

let pool = null, ready = null;
// Tables the admin app needs. The main app makes the same ones (api/_lib/db.js); both are safe to run again.
const SCHEMA = `
alter table users add column if not exists last_seen timestamptz;
alter table users add column if not exists disabled boolean not null default false;
alter table users add column if not exists admin_note text;
alter table users add column if not exists credit_cap numeric;
create table if not exists spend (run_id text primary key, user_id text, at timestamptz not null default now(), usd numeric);
create table if not exists user_days (user_id text not null, day date not null, primary key (user_id, day));
create table if not exists ai_calls (
  id bigserial primary key, at timestamptz not null default now(), user_id text, agent text not null, model text,
  version_id int, ab text, input_tokens int not null default 0, output_tokens int not null default 0,
  cache_read int not null default 0, cache_write int not null default 0, ms int, ok boolean not null default true,
  error text, input text, output text, meta jsonb
);
create index if not exists ai_calls_at on ai_calls (at desc);
create index if not exists ai_calls_user on ai_calls (user_id, id desc);
alter table ai_calls add column if not exists trace jsonb;
alter table ai_calls add column if not exists rating smallint;
alter table ai_calls add column if not exists rating_note text;
alter table ai_calls add column if not exists rated_at timestamptz;
create table if not exists app_logs (
  id bigserial primary key, at timestamptz not null default now(), level text not null, source text not null,
  user_id text, msg text not null, meta jsonb
);
create index if not exists app_logs_at on app_logs (at desc);
create index if not exists app_logs_user on app_logs (user_id, id desc);
create table if not exists api_calls (
  day date not null, source text not null, user_id text not null default '', n int not null default 0,
  errors int not null default 0, ms bigint not null default 0, primary key (day, source, user_id)
);
create table if not exists agent_settings (
  agent text primary key, name text, job text, kind text, tools jsonb, version_id int, updated_at timestamptz not null default now()
);
create table if not exists agent_versions (
  id serial primary key, agent text not null, prompt text not null, model text not null, effort text not null default 'low',
  max_tokens int not null default 4000, note text, by text, from_code boolean not null default false, code_hash text,
  created_at timestamptz not null default now()
);
create table if not exists ab_tests (
  id serial primary key, name text not null, agent text not null, b_version_id int not null, percent int not null default 50,
  status text not null default 'running', note text, created_at timestamptz not null default now(), ended_at timestamptz
);
create table if not exists admin_views (id bigserial primary key, at timestamptz not null default now(), user_id text not null, ip text);
create index if not exists admin_views_user on admin_views (user_id, id desc);
create table if not exists flags (key text primary key, enabled boolean not null default false, percent int not null default 100, note text, updated_at timestamptz not null default now());
create table if not exists prices (model text primary key, input numeric not null, output numeric not null, cache_read numeric not null, cache_write numeric not null);
insert into prices values ('claude-opus-5-5', 4, 20, 0.2, 5), ('claude-sonnet-5-5', 2, 10, 0.1, 2.5), ('claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125), ('claude-fable-5-2', 8, 40, 0.2, 10) on conflict do nothing;`;

async function q(text, params) {
  if (!process.env.DATABASE_URL) throw err(503, 'DATABASE_URL is not set in this project yet.');
  if (!pool) { pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 10000 }); pool.on('error', () => {}); } // a dropped idle connection (e.g. dev copy reset) must not crash the server
  if (!ready) ready = pool.query(SCHEMA).catch(e => { ready = null; throw e; });
  await ready;
  return pool.query(text, params);
}

/* ---------- admin login: Google (through the JobImp app) or the JobImp app password; signed cookie ---------- */
const COOKIE = 'jobimp_admin';
const sha = s => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(String(a)), sha(String(b)));
// Signing key for the admin cookie. ADMIN_SSO_SECRET is shared with the main app (Google sign-in pass).
function key() { const s = process.env.ADMIN_SSO_SECRET; if (!s) throw err(503, 'ADMIN_SSO_SECRET is not set in this project yet.'); return sha('jobimp-admin:' + s); }
// The pass the main app gives after Google sign-in: "<expires>.<user id>.<signature>", valid 60 seconds.
function readPass(p) {
  const s = process.env.ADMIN_SSO_SECRET; if (!s) return null;
  const parts = String(p || '').split('.'); if (parts.length !== 3) return null;
  const [exp, uid, sig] = parts;
  const want = crypto.createHmac('sha256', s).update('admin-sso:' + exp + '.' + uid).digest('base64url');
  return +exp > Date.now() && same(sig, want) ? uid : null;
}
const MAIN = () => (process.env.MAIN_APP_URL || 'https://jobimp.vercel.app').replace(/\/$/, '');
const SSO = () => (process.env.MAIN_SSO_URL || MAIN()).replace(/\/$/, '');
// Same password as the JobImp app: ask the app itself if it is right.
async function checkAppPassword(pw) {
  const r = await fetch(MAIN() + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) }).catch(() => null);
  if (!r) throw err(502, 'Could not reach the JobImp app to check the password.');
  return r.ok;
}
const sign = v => crypto.createHmac('sha256', key()).update(v).digest('base64url');

function readCookie(req) {
  for (const c of String(req.headers.cookie || '').split(/;\s*/)) { const i = c.indexOf('='); if (i > 0 && c.slice(0, i) === COOKIE) return decodeURIComponent(c.slice(i + 1)); }
  return '';
}
function signedIn(req) {
  const [exp, sig] = readCookie(req).split('.');
  return !!exp && !!sig && +exp > Date.now() && same(sig, sign(exp));
}
function setLogin(res, days) {
  const exp = String(Date.now() + days * 864e5);
  res.setHeader('Set-Cookie', `${COOKIE}=${exp}.${sign(exp)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${days * 86400}`);
}
function clearLogin(res) { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`); }

async function body(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b && typeof b === 'object' ? b : {};
}

async function log(level, msg, meta) {
  await q(`insert into app_logs (level, source, msg, meta) values ($1, 'admin', $2, $3)`, [level, msg, meta ? JSON.stringify(meta) : null]).catch(() => {});
}

function handle(fn) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try { await fn(req, res); }
    catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error: ' + (e.message || e) });
    }
  };
}

module.exports = { MAIN, q, err, same, signedIn, setLogin, clearLogin, body, log, handle, readPass, checkAppPassword, SSO };
