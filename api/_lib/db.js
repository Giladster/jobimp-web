// Database (Neon Postgres). DATABASE_URL comes from the Vercel + Neon connection.
require('./env');
require('pg').types.setTypeParser(1082, v => v); // dates stay 'YYYY-MM-DD'
const { Pool } = require('pg');

let pool = null, ready = null;

function err(status, message) { return Object.assign(new Error(message), { status }); }

function getPool() {
  const url = process.env.DATABASE_URL;
  if (!url) throw err(503, 'The database is not connected yet.');
  if (!pool) { pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000 }); pool.on('error', () => {}); } // a dropped idle connection (e.g. dev copy reset) must not crash the server
  return pool;
}

const SCHEMA = `
create table if not exists users (
  id text primary key,
  name text not null default '',
  google_sub text unique,
  google_email text,
  refresh_enc text,
  tz text not null default 'Asia/Jerusalem',
  synced_from date,
  import_state jsonb,
  gmail_history text,
  gmail_watch_exp bigint,
  cal_checked timestamptz,
  cal_channel text,
  cal_resource text,
  cal_exp bigint,
  push_base text,
  last_sync timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists users_google_email on users (lower(google_email));
create table if not exists jobs (
  id serial primary key,
  user_id text not null references users(id) on delete cascade,
  co text not null,
  role text not null default '',
  src text not null default 'Email',
  status text not null,
  applied date,
  first_reply date,
  next_raw text,
  tl jsonb not null default '[]',
  removed boolean not null default false,
  updated_at timestamptz not null default now()
);
create index if not exists jobs_user on jobs (user_id);
create table if not exists seen (
  user_id text not null references users(id) on delete cascade,
  src text not null,
  ext_id text not null,
  at timestamptz not null default now(),
  primary key (user_id, src, ext_id)
);
alter table users add column if not exists close_days int not null default 16;
alter table users add column if not exists reread_v int not null default 1;
alter table jobs add column if not exists link text;
alter table jobs add column if not exists contact text;
alter table jobs add column if not exists steps_at timestamptz;
alter table users add column if not exists steps_v int not null default 1;
alter table users add column if not exists board_cols jsonb;
alter table users add column if not exists watch_v int not null default 1;
create table if not exists ai_log (
  id serial primary key,
  user_id text not null references users(id) on delete cascade,
  at timestamptz not null default now(),
  src text not null,
  item_at timestamptz,
  sender text,
  subject text,
  result jsonb
);
create index if not exists ai_log_user on ai_log (user_id, id desc);
create table if not exists agent_undo (
  id serial primary key,
  user_id text not null references users(id) on delete cascade,
  at timestamptz not null default now(),
  label text not null,
  before jsonb not null,
  undone boolean not null default false
);
create index if not exists agent_undo_user on agent_undo (user_id, id desc);
alter table agent_undo add column if not exists items jsonb;
alter table agent_undo add column if not exists ask text;
alter table users add column if not exists mail_read boolean;
alter table users add column if not exists alive_at timestamptz;
create table if not exists reminders (
  id serial primary key,
  user_id text not null references users(id) on delete cascade,
  at timestamptz not null,
  text text not null,
  job_id int,
  by text not null default 'you',
  status text not null default 'scheduled',
  task text,
  base text,
  seen_at timestamptz,
  fired_at timestamptz,
  emailed_at timestamptz,
  cleared_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists reminders_user on reminders (user_id, status, at);
create table if not exists mail_text (
  user_id text not null references users(id) on delete cascade,
  id text not null,
  job_id int,
  at timestamptz,
  sender text,
  subject text,
  body text not null default '',
  saved_at timestamptz not null default now(),
  primary key (user_id, id)
);
create table if not exists today_items (
  user_id text not null references users(id) on delete cascade,
  key text not null,
  kind text not null,
  text text not null,
  link text,
  first_seen timestamptz not null default now(),
  cleared_at timestamptz,
  primary key (user_id, key)
);
create table if not exists jobs_backup (
  id serial primary key,
  user_id text not null references users(id) on delete cascade,
  at timestamptz not null default now(),
  data jsonb not null
);
create table if not exists job_threads (
  user_id text not null references users(id) on delete cascade,
  thread_id text not null,
  primary key (user_id, thread_id)
);
-- Admin app (kept in sync with admin/api/_db.js)
alter table users add column if not exists last_seen timestamptz;
alter table users add column if not exists disabled boolean not null default false;
alter table users add column if not exists admin_note text;
alter table users add column if not exists credit_cap numeric;
create table if not exists spend (run_id text primary key, user_id text, at timestamptz not null default now(), usd numeric);
create index if not exists spend_user on spend (user_id, at);
-- One Gmail/Calendar catch-up per user at a time (two at once made duplicate jobs)
alter table users add column if not exists sync_lock timestamptz;
alter table users add column if not exists sync_again boolean not null default false;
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
create table if not exists flags (key text primary key, enabled boolean not null default false, percent int not null default 100, note text, updated_at timestamptz not null default now());
create table if not exists prices (model text primary key, input numeric not null, output numeric not null, cache_read numeric not null, cache_write numeric not null);
insert into prices values ('claude-opus-5-5', 4, 20, 0.2, 5), ('claude-sonnet-5-5', 2, 10, 0.1, 2.5), ('claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125), ('claude-fable-5-2', 8, 40, 0.2, 10) on conflict do nothing;`;

async function q(text, params) {
  const p = getPool();
  if (!ready) ready = p.query(SCHEMA).catch(e => { ready = null; throw e; });
  await ready;
  return p.query(text, params);
}

module.exports = { q, err };
