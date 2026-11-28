// Job search: LinkedIn jobs from Apify (only when a user searches, never on a timer), saved in our database,
// read once by AI (years, must-haves, advantages), turned into vectors (Voyage AI, pgvector + HNSW),
// then ranked by meaning and checked one by one by the search agent.
// Sources: LinkedIn, Drushim, AllJobs (Apify scrapers, main + backup each).
// Needs APIFY_TOKEN, VOYAGE_API_KEY (vectors, optional: without it we match by words), ANTHROPIC_API_KEY.
const { z } = require('zod');
const { q, err } = require('./db');
const O = require('./obs');

const APIFY = 'https://api.apify.com/v2';
const DIM = 1024;                       // voyage-3.5-lite vector size
const FRESH_H = 24;                     // a search pulled less than 24h ago is not pulled again
const PULL_MAX = 100;                   // jobs per Apify run
const RUN_MAX_USD = 0.5;                // hard spend cap per Apify run
const RESULTS = 50;                     // results per search
// Results cap the user picks (jobs asked from each site, and jobs shown). 0 = no cap (still a spend guard per run).
const CAPS = { 10: 10, 20: 20, 50: 50, none: 0 };
const NOCAP_MAX = 1000, NOCAP_USD = 3;
const pullN = cap => (cap == null ? PULL_MAX : cap || NOCAP_MAX);
const pullUsd = cap => (cap === 0 ? NOCAP_USD : RUN_MAX_USD);
const WINDOWS = { day: 1, week: 7, month: 30 };
const clip = (s, n) => { s = s == null ? '' : String(s); return s.length > n ? s.slice(0, n) + '…' : s; };
const has = k => !!String(process.env[k] || '').trim();
const tok = k => String(process.env[k] || '').trim(); // env.js removes invisible characters
const day = v => { const s = String(v || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const link = v => { const s = String(v || '').trim(); return /^https?:\/\/\S+$/i.test(s) ? s.slice(0, 1000) : null; };
const strip = h => String(h || '').replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').trim();
const first = (...v) => v.find(x => x != null && String(x).trim() !== '');

/* ---------- job sites. Each has a main scraper and a backup (Apify actors). After 2 failures in a day the backup is used. ---------- */
// Every scraper returns its own field names; map() turns one item into our job row.
const SITES = {
  linkedin: {
    name: 'LinkedIn',
    actors: [
      { id: 'curious_coder~linkedin-jobs-scraper',
        input: (s, w, n) => ({ keywords: s.en, location: s.city ? `${s.city}, Israel` : 'Israel', datePosted: w <= 1 ? 'past24Hours' : w <= 7 ? 'pastWeek' : 'pastMonth', scrapeCompany: true, limitPerSource: n }) },
      { id: 'valig~linkedin-jobs-scraper',
        input: (s, w, n) => ({ keywords: s.en, location: s.city ? `${s.city}, Israel` : 'Israel', datePosted: w <= 1 ? 'r86400' : w <= 7 ? 'r604800' : 'r2592000', limit: n }) },
    ],
    map: x => {
      const li = link(first(x.link, x.url, x.jobUrl)), apply = link(first(x.applyUrl, x.applyLink));
      return { ext: first(x.id, x.jobId, String(li || '').match(/(\d{8,})/)?.[1]), title: first(x.title, x.jobTitle), co: first(x.companyName, x.company),
        loc: first(x.location), posted: day(first(x.postedAt, x.postedDate, x.publishedAt)), url: li, apply: apply && apply !== li && !/linkedin\.com/i.test(apply) ? apply : null,
        site: link(first(x.companyWebsite)), logo: link(first(x.companyLogo, x.companyLogoUrl)), li: link(x.companyLinkedinUrl), seniority: x.seniorityLevel, emp: x.employmentType,
        remote: x.workRemoteAllowed == null ? (/remote/i.test(JSON.stringify(x.workplaceTypes || '')) || null) : !!x.workRemoteAllowed,
        applicants: x.applicantsCount, descr: first(x.descriptionText, strip(x.descriptionHtml), x.description), years: null };
    },
  },
  drushim: {
    name: 'Drushim',
    actors: [
      { id: 'memo23~drushim-scraper',
        input: (s, w, n) => ({ query: [...orParts(s.he), ...orParts(s.en)].slice(0, 6), fromDate: new Date(Date.now() - w * 86400e3).toISOString(), includeExtendedMatches: false, maxItems: n }) },
      { id: 'unfenced-group~drushim-scraper',
        input: (s, w, n) => ({ searchTerms: [...orParts(s.he), ...orParts(s.en)].slice(0, 6), daysOld: Math.ceil(w), maxResults: n }) },
    ],
    map: x => ({ ext: first(x.jobId, x.jobHash, x.id), title: first(x.title, x.fullTitle), co: first(x.companyName, x.company, x.isConfidential ? 'Confidential' : null),
      loc: first(x.addresses?.[0]?.cityEnglish, x.addresses?.[0]?.city, x.primaryCityEn, x.primaryCity, x.cities?.[0]?.cityEn, Array.isArray(x.regions) ? x.regions[0] : x.region),
      posted: day(first(x.postedDate, x.firstPublishedDate, x.datePosted, x.bumpedDate)), url: link(x.url),
      apply: link(first(x.applyExternalUrl, x.isExternalApply ? x.applyUrl : null)), site: link(x.companyUrl), logo: link(first(x.companyLogoUrl, x.companyLogo)),
      remote: x.isRemote == null ? null : !!x.isRemote, emp: first(x.scope, x.employmentType),
      descr: [first(x.descriptionText, x.description, strip(x.descriptionHtml)), first(x.requirementsText, x.requirements, strip(x.requirementsHtml))].filter(Boolean).join('\n\nRequirements:\n'),
      years: null }),
  },
  alljobs: {
    name: 'AllJobs',
    actors: [
      { id: 'memo23~alljobs-scraper',
        input: (s, w, n) => ({ searchTerms: [...new Map([...orParts(s.he), ...orParts(s.en), ...(s.terms || [])].map(x => [x.toLowerCase().trim(), x.trim()])).values()].slice(0, 5), postedWithinDays: Math.max(1, Math.ceil(w)), maxItems: n }) },
      { id: 'unfenced-group~alljobs-co-il-scraper',
        input: (s, w, n) => ({ searchQuery: orParts(s.he)[0] || orParts(s.en)[0], daysOld: Math.max(1, Math.ceil(w)), maxResults: n }) },
    ],
    map: x => ({ ext: first(x.jobId, x.id), title: x.title, co: first(x.company, x.companyName),
      loc: first(x.locality, x.location, Array.isArray(x.locations) ? x.locations[0] : null, x.region),
      posted: day(first(x.datePosted, x.postedDate)) || (Number.isFinite(+x.ageDays) && x.ageDays !== '' ? new Date(Date.now() - x.ageDays * 86400e3).toISOString().slice(0, 10) : null),
      url: link(x.url), apply: null, site: null, logo: null, remote: /remote|מהבית/i.test(String(first(x.workplaceType, '')) + JSON.stringify(x.jobTypesEn || x.jobTypes || '')) || null,
      emp: first(x.employmentType, x.jobType), descr: [x.description, x.requirements].filter(Boolean).join('\n\nRequirements:\n'),
      years: Number.isFinite(+x.experienceMinYears) && x.experienceMinYears !== null && x.experienceMinYears !== '' ? +x.experienceMinYears : null }),
  },
};
// "AI Solutions Manager OR GTM Engineer" -> ["AI Solutions Manager", "GTM Engineer"] (LinkedIn takes OR as is; other sites take a list).
function orParts(x) { return String(x || '').split(/\s+OR\s+/i).map(v => v.trim()).filter(Boolean); }
const SITE_KEYS = Object.keys(SITES);

/* ---------- tables (kept apart from the main schema, so a vector problem can never break the rest of the app) ---------- */
let ready = null, vec = false;
const SCHEMA = `
create table if not exists listings (
  id bigserial primary key, src text not null, ext_id text not null,
  title text not null, co text not null, loc text, country text not null default 'IL', posted date,
  url text, apply_url text, co_site text, co_logo text, co_li text, seniority text, emp_type text, remote boolean,
  applicants text, descr text, min_years int, facts jsonb, enriched_at timestamptz, embedded boolean not null default false,
  first_seen timestamptz not null default now(), last_seen timestamptz not null default now(), closed boolean not null default false,
  unique (src, ext_id));
create index if not exists listings_posted on listings (country, posted desc);
create table if not exists search_runs (
  key text primary key, words text, location text, run_id text, dataset_id text, status text not null,
  started_at timestamptz not null default now(), done_at timestamptz, items int, cost_usd numeric, error text);
alter table search_runs add column if not exists source text not null default 'linkedin';
alter table search_runs add column if not exists actor text;
alter table search_runs add column if not exists covered_from timestamptz;
alter table search_runs add column if not exists window_days numeric;
alter table search_runs add column if not exists cap int;
alter table listings add column if not exists last_key text;
alter table search_runs add column if not exists s jsonb;
alter table search_runs add column if not exists tried text[];
create table if not exists searches (
  id bigserial primary key, at timestamptz not null default now(), user_id text, words text not null, filters jsonb,
  run_key text, pulled boolean not null default false, status text not null default 'done', results jsonb, n int, ms int, rank_ms int, error text);
alter table searches add column if not exists run_keys text[];
alter table searches add column if not exists window_days int;
alter table searches add column if not exists ranked_n int not null default 0;
create index if not exists searches_at on searches (at desc);
create index if not exists searches_user on searches (user_id, id desc);
create table if not exists source_health (
  source text not null, actor text not null, ok_at timestamptz, fail_at timestamptz, fails int not null default 0, last_error text,
  runs int not null default 0, jobs int not null default 0, primary key (source, actor));
create table if not exists listing_actions (
  user_id text not null, listing_id bigint not null, kind text not null, at timestamptz not null default now(),
  primary key (user_id, listing_id, kind));
create table if not exists saved_searches (
  id bigserial primary key, user_id text not null, words text not null, every text not null default 'daily',
  enabled boolean not null default false, created_at timestamptz not null default now());`;
const VEC = `
create extension if not exists vector;
alter table listings add column if not exists emb vector(${DIM});
create table if not exists listing_chunks (id bigserial primary key, listing_id bigint not null references listings(id) on delete cascade, kind text not null, text text not null, emb vector(${DIM}));
create index if not exists listings_emb_hnsw on listings using hnsw (emb vector_cosine_ops);
create index if not exists listing_chunks_emb_hnsw on listing_chunks using hnsw (emb vector_cosine_ops);
create index if not exists listing_chunks_listing on listing_chunks (listing_id);`;
async function init() {
  if (!ready) ready = (async () => {
    await q(SCHEMA);
    try { await q(VEC); vec = true; } catch (e) { vec = false; O.log('error', 'search', `Vector setup failed: ${e.message}`); }
  })().catch(e => { ready = null; throw e; });
  await ready;
}

/* ---------- Apify (public job pages, no user login) ---------- */
async function apify(path, opt = {}) {
  if (!has('APIFY_TOKEN')) throw err(503, 'Job sites are not set up yet (APIFY_TOKEN).');
  const t0 = Date.now();
  let r, ok = false;
  try {
    r = await fetch(APIFY + path, { ...opt, headers: { Authorization: `Bearer ${tok('APIFY_TOKEN')}`, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
    ok = r.ok;
  } finally { O.count('apify', '', ok, Date.now() - t0); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw err(502, d?.error?.message || `Apify error ${r.status}`);
  return d;
}
const runKey = (src, words, city) => `${src}|${String(words).toLowerCase().replace(/\s+/g, ' ').trim()}|${String(city || 'israel').toLowerCase().trim()}`;

// Main scraper, unless it failed 2+ times in the last day; then the backup.
async function pickActor(src) {
  const list = SITES[src].actors;
  const { rows } = await q(`select actor, fails, fail_at, ok_at from source_health where source=$1`, [src]);
  const bad = a => { const h = rows.find(r => r.actor === a.id); return h && h.fails >= 2 && Date.now() - new Date(h.fail_at) < 86400e3; };
  return list.find(a => !bad(a)) || list[0];
}
async function health(src, actor, ok, error, jobs) {
  await q(`insert into source_health (source, actor, ok_at, fail_at, fails, last_error, runs, jobs) values ($1,$2,${ok ? 'now()' : 'null'},${ok ? 'null' : 'now()'},${ok ? 0 : 1},$3,1,$4)
    on conflict (source, actor) do update set runs = source_health.runs + 1, jobs = source_health.jobs + $4,
      ${ok ? `ok_at = now(), fails = 0` : `fail_at = now(), fails = source_health.fails + 1, last_error = $3`}`, [src, actor, ok ? null : clip(error, 500), jobs || 0]).catch(() => {});
}

// Starts a pull for one site. Asks only for what is missing:
// nothing if the same search covered this window in the last 24 hours, else only the days since the last pull (or the whole window).
async function startPull(src, s, windowDays, cap) {
  const site = SITES[src], key = runKey(src, s.en || s.he, s.city), now = Date.now(), want = now - windowDays * 86400e3;
  const { rows: [old] } = await q(`select * from search_runs where key=$1`, [key]);
  if (old && (old.status === 'running' || old.status === 'saving') && now - new Date(old.started_at) < 10 * 60e3) return { key, started: false, status: 'running' };
  const doneAt = old?.status === 'done' && old.done_at ? +new Date(old.done_at) : 0, from = old?.covered_from ? +new Date(old.covered_from) : Infinity;
  // The last pull was capped lower than now asked (and hit its cap)? Then it does not cover this search.
  const oldCap = old ? pullN(old.cap) : 0, n = pullN(cap);
  const capOk = !old || ((oldCap >= n || (old.items != null && old.items < oldCap)) && old.items !== 0);
  if (doneAt && capOk && now - doneAt < FRESH_H * 3600e3 && from <= want + 3600e3) return { key, started: false, status: 'done' };
  // Covered before? Then only the gap since the last pull.
  const gapDays = doneAt && capOk && from <= want ? (now - doneAt) / 86400e3 + 0.05 : windowDays;
  const pullDays = Math.min(windowDays, gapDays);
  const actor = await pickActor(src);
  let d;
  try { d = await runActor(actor, s, pullDays, cap); }
  catch (e) { await health(src, actor.id, false, e.message); O.log('error', 'apify', `${site.name} pull could not start (${actor.id}): ${e.message}`); throw e; }
  const coveredFrom = doneAt && capOk && from <= want ? from : now - pullDays * 86400e3;
  await q(`insert into search_runs (key, source, actor, words, location, run_id, dataset_id, status, started_at, done_at, items, cost_usd, error, covered_from, window_days)
      values ($1,$2,$3,$4,$5,$6,$7,'running',now(),null,null,null,null,to_timestamp($8 / 1000.0),$9)
    on conflict (key) do update set actor=$3, run_id=$6, dataset_id=$7, status='running', started_at=now(), done_at=null, items=null, cost_usd=null, error=null, covered_from=to_timestamp($8 / 1000.0), window_days=$9`,
    [key, src, actor.id, s.en || s.he, s.city || 'Israel', d.data.id, d.data.defaultDatasetId, coveredFrom, +pullDays.toFixed(2)]);
  await q(`update search_runs set cap=$2, s=$3, tried=$4 where key=$1`, [key, cap ?? null, JSON.stringify(s), [actor.id]]);
  O.log('info', 'apify', `${site.name} pull started: "${s.en}${s.he ? ' / ' + s.he : ''}" ${s.city || 'Israel'}, last ${pullDays.toFixed(1)} days (${actor.id})`, { run: d.data.id });
  return { key, started: true, status: 'running' };
}

const runActor = (actor, s, days, cap) => apify(`/acts/${actor.id}/runs?maxItems=${pullN(cap)}&maxTotalChargeUsd=${pullUsd(cap)}`, { method: 'POST', body: JSON.stringify(actor.input(s, days, pullN(cap))) });

// Starts all sites (one failing site does not stop the others).
async function startPulls(s, windowDays, only, cap) {
  // LinkedIn matches words anywhere in a post, so each title gets its own exact-phrase search ("GTM Engineer"):
  // LinkedIn then ranks posts with that title first, and "A OR B" no longer mixes in unrelated posts.
  const jobs = [];
  for (const src of SITE_KEYS.filter(k => !only || only.includes(k))) {
    if (src === 'linkedin') for (const t of orParts(s.en).slice(0, 3)) jobs.push([src, { ...s, en: `"${t.replace(/"/g, '')}"` }]);
    else jobs.push([src, s]);
  }
  return Promise.all(jobs.map(([src, x]) => startPull(src, x, windowDays, cap).catch(e => ({ key: null, src, error: e.message }))));
}

// Checks a running pull. When it is done, saves its jobs. Safe to call many times.
async function checkPull(key) {
  const { rows: [r] } = await q(`select * from search_runs where key=$1`, [key]);
  if (!r) return { status: 'none' };
  if (r.status !== 'running') return { status: r.status, items: r.items };
  const site = SITES[r.source] || SITES.linkedin;
  const d = (await apify(`/actor-runs/${r.run_id}`)).data;
  const cost = d.usageTotalUsd ?? null;
  if (['READY', 'RUNNING'].includes(d.status)) {
    if (Date.now() - new Date(r.started_at) < 9 * 60e3) return { status: 'running', since: r.started_at };
    await apify(`/actor-runs/${r.run_id}/abort`, { method: 'POST' }).catch(() => {});
  }
  if (d.status !== 'SUCCEEDED') {
    const why = ['READY', 'RUNNING'].includes(d.status) ? 'took too long' : d.status;
    await q(`update search_runs set status='failed', done_at=now(), cost_usd=$2, error=$3 where key=$1`, [key, cost, why]);
    await health(r.source, r.actor, false, why);
    O.log('error', 'apify', `${site.name} pull failed (${why}): "${r.words}" (${r.actor})`, { run: r.run_id });
    return { status: 'failed' };
  }
  // Only one request saves the jobs.
  const { rowCount } = await q(`update search_runs set status='saving' where key=$1 and status='running'`, [key]);
  if (!rowCount) return { status: 'saving' };
  try {
    const items = await apify(`/datasets/${r.dataset_id}/items?clean=true&format=json&limit=${pullN(r.cap) * 2}`);
    const list = Array.isArray(items) ? items : [];
    // The scraper did not accept our search words (e.g. AllJobs: "Nothing to scrape"): try the other scraper of this site right away.
    if (!list.length && /nothing to scrape|provide|no (valid )?(search|input)|invalid input/i.test(d.statusMessage || '')) {
      await health(r.source, r.actor, false, `Did not accept the search: ${clip(d.statusMessage, 200)}`);
      const next = site.actors.find(a => !(r.tried || [r.actor]).includes(a.id));
      if (next && r.s) {
        try {
          const nd = await runActor(next, r.s, +r.window_days || 7, r.cap);
          await q(`update search_runs set actor=$2, run_id=$3, dataset_id=$4, status='running', started_at=now(), tried=array_append(coalesce(tried, '{}'), $2) where key=$1`, [key, next.id, nd.data.id, nd.data.defaultDatasetId]);
          O.log('warn', 'apify', `${site.name}: ${r.actor} did not accept "${r.words}" (${clip(d.statusMessage, 120)}). Trying ${next.id}.`, { run: nd.data.id });
          return { status: 'running', since: new Date() };
        } catch (e) { await health(r.source, next.id, false, e.message); }
      }
    }
    const n = await saveListings(r.source, list, key);
    await q(`update search_runs set status='done', done_at=now(), items=$2, cost_usd=$3 where key=$1`, [key, n, cost]);
    // Items came back but none could be read: the scraper's output changed. Count it as a failure so the backup takes over.
    if (list.length && !n) await health(r.source, r.actor, false, `Got ${list.length} items but could not read any (fields changed?)`);
    else await health(r.source, r.actor, true, null, n);
    O.log('info', 'apify', `${site.name} pull done: "${r.words}", ${n} jobs, $${cost ?? '?'}`, { run: r.run_id });
    return { status: 'done', items: n };
  } catch (e) { await q(`update search_runs set status='running' where key=$1`, [key]); throw e; }
}

// The user pressed Stop: stop the scraper and keep the jobs it found so far.
// Marked "stopped" (not "done"), so the next search asks that site again.
async function stopPull(key) {
  const { rows: [r] } = await q(`select * from search_runs where key=$1`, [key]);
  if (!r || r.status !== 'running') return { status: r?.status || 'none' };
  const { rowCount } = await q(`update search_runs set status='saving' where key=$1 and status='running'`, [key]);
  if (!rowCount) return { status: 'saving' };
  let n = 0, cost = null;
  try {
    const d = (await apify(`/actor-runs/${r.run_id}/abort`, { method: 'POST' })).data;
    cost = d?.usageTotalUsd ?? null;
    const items = await apify(`/datasets/${r.dataset_id}/items?clean=true&format=json&limit=${pullN(r.cap) * 2}`);
    n = await saveListings(r.source, Array.isArray(items) ? items : [], key);
  } catch (e) { O.log('warn', 'apify', `Stop: ${e.message}`, { run: r.run_id }); }
  await q(`update search_runs set status='stopped', done_at=now(), items=$2, cost_usd=$3, error='stopped by user' where key=$1`, [key, n, cost]);
  O.log('info', 'apify', `${SITES[r.source]?.name || r.source} pull stopped by user: "${r.words}", kept ${n} jobs`, { run: r.run_id });
  return { status: 'stopped', items: n };
}

async function saveListings(src, items, key) {
  const site = SITES[src] || SITES.linkedin;
  let n = 0;
  for (const raw of items) {
    let x; try { x = site.map(raw || {}); } catch { continue; }
    const ext = clip(x.ext, 200).trim(), title = clip(x.title, 200).trim(), co = clip(x.co, 120).trim();
    if (!ext || !title || !co) continue;
    await q(`insert into listings (src, ext_id, title, co, loc, posted, url, apply_url, co_site, co_logo, co_li, seniority, emp_type, remote, applicants, descr, min_years, last_key)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      on conflict (src, ext_id) do update set last_seen=now(), closed=false, last_key=coalesce(excluded.last_key, listings.last_key), applicants=excluded.applicants, posted=coalesce(listings.posted, excluded.posted),
        apply_url=coalesce(excluded.apply_url, listings.apply_url), co_site=coalesce(excluded.co_site, listings.co_site)`,
      [src, ext, title, co, clip(x.loc, 160) || null, x.posted || null, x.url, x.apply || null, x.site || null, x.logo || null, x.li || null,
        clip(x.seniority, 60) || null, clip(x.emp, 60) || null, x.remote ?? null, clip(x.applicants, 40) || null, clip(x.descr, 12000), x.years ?? null, key || null]);
    n++;
  }
  return n;
}

/* ---------- AI: read each job once (years, must-haves, advantages, short summary) ---------- */
let client = null;
const claude = () => { if (!client) { const Anthropic = require('@anthropic-ai/sdk'); client = new Anthropic(); } return client; };
const { zodOutputFormat } = (() => { try { return require('@anthropic-ai/sdk/helpers/zod'); } catch { return {}; } })();

const Facts = z.object({ jobs: z.array(z.object({
  id: z.number().int(),
  min_years: z.number().int().nullable(),
  must: z.array(z.string()),
  advantages: z.array(z.string()),
  summary: z.string(),
  city: z.string(),
})) });
const READER = `You read job posts and pull out plain facts. For each job return:
- min_years: the smallest number of years of experience the post asks for (e.g. "3+ years" -> 3, "2-4 years" -> 2). null if it does not say.
- must: the requirements, one short line each (max 10), in English.
- advantages: the "advantage", "nice to have", "bonus" or "preferred" lines, one short line each, in English. [] if none.
- summary: what the job is, in one plain English sentence (max 25 words).
- city: the city of the job in English (e.g. "Tel Aviv"), or "" if unclear.
Return one entry per job, with the same id. Use only what the post says.`;
const READER_DEF = { name: 'Job reader (search)', job: 'Reads each new job post once and pulls out years of experience, must-haves, advantages and a one-line summary.',
  kind: 'Single AI task (no tools)', tools: [], prompt: READER, model: 'claude-haiku-5-5', effort: 'low', max_tokens: 8000 };

async function readJobs(rows) {
  const cfg = await O.agentConfig('job_reader', READER_DEF);
  const input = rows.map(r => `<job id="${r.id}">\nTitle: ${r.title}\nCompany: ${r.co}\nLocation: ${r.loc || ''}\n${clip(r.descr, 5000)}\n</job>`).join('\n\n');
  const t0 = Date.now();
  let r;
  try {
    r = await claude().messages.parse({ model: cfg.model, max_tokens: cfg.max_tokens, system: cfg.prompt,
      output_config: { effort: cfg.effort, format: zodOutputFormat(Facts) }, messages: [{ role: 'user', content: input }] });
  } catch (e) { await O.logAI({ agent: 'job_reader', cfg, ms: Date.now() - t0, ok: false, error: e.message, input: rows.map(x => `${x.id}. ${x.title} | ${x.co}`).join('\n') }); throw e; }
  await O.logAI({ agent: 'job_reader', cfg, usage: r.usage, ms: Date.now() - t0, input: rows.map(x => `${x.id}. ${x.title} | ${x.co}`).join('\n'),
    output: r.parsed_output ? JSON.stringify(r.parsed_output.jobs).slice(0, 20000) : `(no answer: ${r.stop_reason})`, meta: { jobs: rows.length } });
  return r.parsed_output?.jobs || [];
}

/* ---------- vectors (Voyage AI) ---------- */
async function embed(texts, type) {
  if (!texts.length) return [];
  const t0 = Date.now();
  let r, ok = false;
  try {
    r = await fetch('https://api.voyageai.com/v1/embeddings', { method: 'POST', headers: { Authorization: `Bearer ${tok('VOYAGE_API_KEY')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: texts.map(t => clip(t, 6000)), model: 'voyage-3.5-lite', input_type: type, output_dimension: DIM }) });
    ok = r.ok;
  } finally { O.count('voyage', '', ok, Date.now() - t0); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { embedFailAt = Date.now(); O.log('error', 'voyage', `Embedding failed (${r.status}): ${clip(d.detail || d.error || '', 300)}`); throw err(502, 'Vector search failed.'); }
  return d.data.sort((a, b) => a.index - b.index).map(x => x.embedding);
}
// When Voyage fails (e.g. its rate limit), search keeps working by title words and tries vectors again a minute later.
let embedFailAt = 0;
const embedOk = () => Date.now() - embedFailAt > 60e3;
const vtxt = v => '[' + v.map(x => +x.toFixed(6)).join(',') + ']';

// Reads and embeds jobs that are not done yet. A few at a time, so each request stays short.
async function enrich(limit = 40) {
  if (!require('./ai').hasKey()) return 0;
  const { rows } = await q(`select id, title, co, loc, descr from listings where enriched_at is null order by id desc limit $1`, [limit]);
  if (rows.length) {
    const parts = []; for (let i = 0; i < rows.length; i += 10) parts.push(rows.slice(i, i + 10));
    const out = (await Promise.all(parts.map(p => readJobs(p).catch(() => [])))).flat();
    const by = new Map(out.map(f => [f.id, f]));
    for (const r of rows) {
      const f = by.get(+r.id);
      await q(`update listings set facts=$2, min_years=coalesce($3, min_years), enriched_at=now() where id=$1`,
        [r.id, f ? JSON.stringify({ must: f.must.slice(0, 10), advantages: f.advantages.slice(0, 10), summary: f.summary, city: f.city }) : JSON.stringify({}), f?.min_years ?? null]);
    }
  }
  if (!vec || !has('VOYAGE_API_KEY') || !embedOk()) return rows.length;
  const { rows: todo } = await q(`select id, title, co, facts from listings where enriched_at is not null and not embedded order by id desc limit 60`);
  if (!todo.length) return rows.length;
  // Each job is cut into parts, each with its own vector: the job itself, its must-haves, its advantages.
  const chunks = [];
  for (const l of todo) {
    const f = l.facts || {};
    chunks.push({ id: l.id, kind: 'job', text: `${l.title} at ${l.co}. ${f.summary || ''}` });
    if (f.must?.length) chunks.push({ id: l.id, kind: 'must', text: `${l.title}. Requirements: ${f.must.join('; ')}` });
    if (f.advantages?.length) chunks.push({ id: l.id, kind: 'advantages', text: `${l.title}. Advantages: ${f.advantages.join('; ')}` });
  }
  let vs; try { vs = await embed(chunks.map(c => c.text), 'document'); } catch { return rows.length; }
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (c.kind === 'job') await q(`update listings set emb=$2::vector where id=$1`, [c.id, vtxt(vs[i])]);
    await q(`insert into listing_chunks (listing_id, kind, text, emb) values ($1,$2,$3,$4::vector)`, [c.id, c.kind, clip(c.text, 2000), vtxt(vs[i])]);
  }
  await q(`update listings set embedded=true where id = any($1::bigint[])`, [todo.map(l => l.id)]);
  return rows.length + todo.length;
}

/* ---------- the search agent ---------- */
const Plan = z.object({
  linkedin_keywords: z.string(),
  hebrew_keywords: z.string(),
  title_words: z.array(z.string()),
  city: z.string(),
  max_years: z.number().int().nullable(),
  remote_only: z.boolean(),
  posted_days: z.number().int().nullable(),
  meaning: z.string(),
});
const Pick = z.object({ picks: z.array(z.object({ id: z.number().int(), close: z.boolean(), why: z.string() })) });
const SEARCH_PROMPT = `You are the search agent inside JobImp, a job search app for Israel. You do two jobs.

Job 1 (when given <user_search>): turn the user's words (English or Hebrew) into a search plan.
- linkedin_keywords: the job title to type into a job site search, in English, short (e.g. "Product Manager"). Never add years or skills here. If the user names 2 or 3 different roles, join them with " OR " (e.g. "AI Solutions Manager OR GTM Engineer").
- hebrew_keywords: the same job title(s) the way Israeli job sites (Drushim, AllJobs) write them in Hebrew, short, joined with " OR " the same way (e.g. "מנהל מוצר"). "" if there is no common Hebrew title.
- title_words: 2 to 8 title words or variants that a matching job title would contain, English and Hebrew (e.g. ["product manager", "product owner", "מנהל מוצר", "מנהלת מוצר"]).
- city: an Israeli city if the user named one (English, e.g. "Tel Aviv"), else "".
- max_years: if the user can only offer a number of years (e.g. "up to 2 years", "junior", "entry level" = 1, "no experience" = 0), that number; else null.
- remote_only: true only if the user asked for remote.
- posted_days: if the user asked for recent jobs (e.g. "this week" = 7), the days; else null.
- meaning: one English sentence with everything else the user cares about (background, skills, industry, company type), e.g. "jobs that give an advantage to a customer success background". "" if nothing else.

Job 2 (when given <user_search> and <jobs>): check each job against the user's words, in two steps.
Step 1, the title decides. Judge each job by its title alone, against the role(s) the user asked for.
- Good fit (close=false): the title names the same role: same words, or a true synonym or the Hebrew name (e.g. "AI Solutions Lead" or "Head of AI Solutions" for "AI Solutions Manager"; "GTM Engineer" or "Go-To-Market Engineer" for "GTM Engineer").
- Close match (close=true): the title has the same core role but a different level or a neighbor title (e.g. "AI Solutions Architect" or "Solutions Engineer" for "AI Solutions Manager").
- Drop every other title, whatever the post says inside (e.g. for "AI solutions manager": drop "AI Project Manager", "Product Manager", "Product Marketing Manager", "Technical Account Manager").
Step 2, only for jobs kept in step 1: use the post content to order them, best first (the user's other wishes, e.g. "customer success is an advantage"), and drop ones that clearly ask for more years than the user has.
For each kept job write why: a short plain reason (max 12 words) that names the matching fact, e.g. "Asks 1-2 years; customer success is an advantage". For a close match, say what differs.`;
const SEARCH_DEF = { name: 'Search agent', job: 'Turns the user\'s search words into filters and a meaning search, then checks the top jobs one by one and explains why each fits.',
  kind: 'AI task (plan + check)', tools: [], prompt: SEARCH_PROMPT, model: 'claude-opus-5-5', effort: 'low', max_tokens: 6000 };

async function agentCall(uid, label, content, schema, meta) {
  const cfg = await O.agentConfig('search_agent', SEARCH_DEF, uid);
  const t0 = Date.now();
  let r;
  try {
    r = await claude().messages.parse({ model: cfg.model, max_tokens: cfg.max_tokens, system: cfg.prompt,
      output_config: { effort: cfg.effort, format: zodOutputFormat(schema) }, messages: [{ role: 'user', content }] });
  } catch (e) { await O.logAI({ agent: 'search_agent', cfg, uid, ms: Date.now() - t0, ok: false, error: e.message, input: label }); throw e; }
  await O.logAI({ agent: 'search_agent', cfg, uid, usage: r.usage, ms: Date.now() - t0, input: label, output: r.parsed_output ? JSON.stringify(r.parsed_output).slice(0, 20000) : `(no answer: ${r.stop_reason})`, meta });
  if (!r.parsed_output) throw err(502, 'The search agent could not read that. Try other words.');
  return r.parsed_output;
}
const plan = (uid, words) => agentCall(uid, words, `<user_search>${clip(words, 500)}</user_search>\nDo job 1.`, Plan, { step: 'plan' });

// Filters (hard facts) + meaning (vectors, HNSW) -> up to 120 candidates.
async function candidates(p, words, windowDays, keys) {
  const where = [`not l.closed`, `l.country = 'IL'`], args = [];
  const add = v => { args.push(v); return '$' + args.length; };
  if (p.max_years != null) where.push(`(l.min_years is null or l.min_years <= ${add(p.max_years)})`);
  if (p.city) where.push(`(l.loc ilike ${add('%' + p.city + '%')} or l.facts->>'city' ilike ${add('%' + p.city + '%')})`);
  if (p.remote_only) where.push(`l.remote is true`);
  const days = Math.min(windowDays || 30, p.posted_days || 999);
  where.push(`(l.posted is null or l.posted >= current_date - ${add(Math.max(1, Math.ceil(days)))}::int)`);
  const titles = (p.title_words.length ? p.title_words : [p.linkedin_keywords]).map(t => t.toLowerCase().trim()).filter(Boolean);
  const titleHit = `(${titles.map(t => `l.title ilike ${add('%' + t + '%')}`).join(' or ') || 'false'})`;
  const qv = vec && has('VOYAGE_API_KEY') && embedOk() ? (await embed([[words, p.meaning].filter(Boolean).join('. ')], 'query').catch(() => [null]))[0] : null;
  if (qv) {
    const qa = add(vtxt(qv));
    // HNSW finds the nearest parts fast; a matching title gets a small boost.
    const sql = `with near as (
        select c.listing_id, min(c.emb <=> ${qa}::vector) as dist from (select listing_id, emb from listing_chunks order by emb <=> ${qa}::vector limit 600) c group by c.listing_id)
      select l.*, n.dist, ${titleHit} as title_hit from near n join listings l on l.id = n.listing_id
      where ${where.join(' and ')} order by n.dist - case when ${titleHit} then 0.08 else 0 end limit 120`;
    const t0 = Date.now(); const { rows } = await q(sql, args);
    // Jobs not embedded yet still count, by title.
    const { rows: fresh } = await q(`select l.*, null::float as dist, true as title_hit from listings l where not l.embedded and ${titleHit} and ${where.join(' and ')} order by l.posted desc nulls last limit 40`, args.slice(0, args.length - 1));
    return { rows: await withOurs([...rows, ...fresh.filter(f => !rows.some(r => r.id === f.id))], keys, where, titleHit, args.slice(0, args.length - 1)), ms: Date.now() - t0, how: 'vector' };
  }
  const t0 = Date.now();
  const { rows } = await q(`select l.*, null::float as dist, true as title_hit from listings l where ${titleHit} and ${where.join(' and ')} order by l.posted desc nulls last limit 120`, args);
  return { rows: await withOurs(rows, keys, where, titleHit, args), ms: Date.now() - t0, how: 'words' };
}

// The jobs the sites sent for this very search always get checked, first (they matched the site's own search),
// even when their titles use other words or the vector service is down.
async function withOurs(rows, keys, where, titleHit, args) {
  if (!keys?.length) return rows;
  const k = '$' + (args.length + 1);
  const { rows: ours } = await q(`select l.*, null::float as dist, ${titleHit} as title_hit from listings l where l.last_key = any(${k}::text[]) and ${where.join(' and ')} order by l.posted desc nulls last limit 100`, [...args, keys]);
  const mine = new Set(ours.map(o => +o.id));
  return [...rows.filter(r => mine.has(+r.id)), ...ours.filter(o => !rows.some(r => +r.id === +o.id)), ...rows.filter(r => !mine.has(+r.id))];
}

async function check(uid, words, rows, cap) {
  if (!rows.length) return [];
  const max = cap == null ? RESULTS : cap || 60;
  const top = rows.slice(0, Math.max(60, max));
  const list = top.map(l => { const f = l.facts || {}; return `<job id="${l.id}">${l.title} | ${l.co} | ${l.loc || ''}${l.min_years != null ? ` | min ${l.min_years} years` : ''}${f.summary ? `\nSummary: ${f.summary}` : ''}${f.must?.length ? `\nMust: ${f.must.join('; ')}` : ''}${f.advantages?.length ? `\nAdvantages: ${f.advantages.join('; ')}` : ''}${!l.facts ? `\n${clip(l.descr, 600)}` : ''}</job>`; }).join('\n');
  const out = await agentCall(uid, `${words}  (checking ${top.length} jobs)`, `<user_search>${clip(words, 500)}</user_search>\n<jobs>\n${list}\n</jobs>\nDo job 2.`, Pick, { step: 'check', jobs: top.length });
  const ids = new Set(top.map(l => +l.id));
  const ok = out.picks.filter(p => ids.has(p.id)).map(p => ({ ...p, why: String(p.why || '').replace(/^close:\s*/i, '') }));
  return [...ok.filter(p => !p.close).slice(0, max), ...ok.filter(p => p.close).slice(0, max)];
}

module.exports = { embedOk, init, startPulls, checkPull, stopPull, enrich, plan, candidates, check, SITES, SITE_KEYS, WINDOWS, RESULTS, CAPS, has, isVec: () => vec };
