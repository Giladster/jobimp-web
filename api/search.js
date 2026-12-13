// Job search for one user. POST { op, ... }.
// search: the search agent reads the words, we show saved jobs at once and ask LinkedIn (Apify) only if
// nobody pulled this search in the last 24 hours. status: the app asks every few seconds until the pull is done.
// open / applied: what the user did with a result (saved, so the main Agent knows too).
// saved: saved searches. They are listed but never run until the "scheduled_search" switch is turned on in admin.
const { q, err } = require('./_lib/db');
const A = require('./_lib/auth');
const S = require('./_lib/search');
const O = require('./_lib/obs');
const C = require('./_lib/credits');
const { hasKey } = require('./_lib/ai');
const { norm } = require('./_lib/sync');
const F = require('./_lib/features');

const SN = src => S.SITES[src]?.name || src;
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) : s; };
const dayLabel = tz => new Date().toLocaleDateString('en-US', { timeZone: tz || 'Asia/Jerusalem', month: 'short', day: 'numeric' });
const todayIso = tz => new Date().toLocaleDateString('en-CA', { timeZone: tz || 'Asia/Jerusalem' });

// For sorting and filters in the app: "Over 100 applicants" -> 101, "25 applicants" -> 25, unknown -> null.
const appsN = a => { const m = String(a || '').match(/\d[\d,]*/); if (!m) return null; const n = +m[0].replace(/,/g, ''); return /over|more|\+/i.test(a) ? n + 1 : n; };
// "Tel Aviv-Yafo, Tel Aviv District, Israel" -> "Tel Aviv"
const cityOf = v => String(v || '').split(',')[0].replace(/-Yafo$|\s+District$|\s*\(.*\)$/i, '').trim();
async function results(user, picks) {
  if (!picks?.length) return [];
  const ids = picks.map(p => +p.id);
  const [{ rows: ls }, { rows: acts }, { rows: mine }] = await Promise.all([
    q(`select id, src, title, co, loc, posted, url, apply_url, co_site, co_logo, applicants, min_years, remote, facts,
      (coalesce(loc, '') || ' ' || coalesce(emp_type, '') || ' ' || left(coalesce(descr, ''), 4000)) ~* 'hybrid|היברידי|משולב' as hybrid from listings where id = any($1::bigint[])`, [ids]),
    q(`select listing_id, kind from listing_actions where user_id=$1 and listing_id = any($2::bigint[])`, [user.id, ids]),
    q(`select co, role, status from jobs where user_id=$1 and not removed`, [user.id]),
  ]);
  const by = new Map(ls.map(l => [+l.id, l]));
  const did = (id, k) => acts.some(a => +a.listing_id === id && a.kind === k);
  const out = [], seen = new Map();
  for (const p of picks) {
    const l = by.get(+p.id); if (!l) continue;
    // The same job on two sites = one card with a link to each site.
    const k = norm(l.co) + '|' + norm(l.title);
    const twin = seen.get(k);
    if (twin) { if (!twin.also.some(a => a.src === l.src) && twin.src !== l.src) twin.also.push({ src: l.src, name: SN(l.src), url: l.url, id: +l.id }); twin.applied ||= did(+l.id, 'applied'); continue; }
    // Top 3 requirements for the row: years first, then the first must-haves.
    const must = (l.facts?.must || []).filter(m => l.min_years == null || !/\byears?\b|שנ(ה|ים|ות)/i.test(m)).map(m => String(m).length > 70 ? String(m).slice(0, 68).trim() + '…' : String(m));
    const reqs = l.facts ? [l.min_years != null ? `${l.min_years}+ years experience` : 'Years not stated', ...must].slice(0, 3) : [];
    const n = norm(l.co), had = mine.find(j => norm(j.co) === n && j.status !== 'saved');
    const r = { id: +l.id, src: l.src, srcName: SN(l.src), title: l.title, co: l.co, loc: l.loc || '', posted: l.posted, url: l.url, apply: l.apply_url, site: l.co_site, logo: l.co_logo,
      applicants: l.applicants, apps: appsN(l.applicants), years: l.min_years, remote: l.remote, hybrid: !l.remote && !!l.hybrid,
      city: cityOf(l.facts?.city || l.loc), reqs, why: p.why || '', close: !!p.close, opened: did(+l.id, 'opened'), applied: did(+l.id, 'applied'), also: [],
      appliedCo: !did(+l.id, 'applied') && had ? `You applied to ${l.co} before` : '' };
    seen.set(k, r); out.push(r);
  }
  // Gilad: LinkedIn jobs first (good fits, then close ones); the agent's order stays inside each group.
  const li = r => r.src === 'linkedin' || r.also.some(a => a.src === 'linkedin');
  return out.map((r, i) => [r, i]).sort((a, b) => (a[0].close - b[0].close) || (li(b[0]) - li(a[0])) || (a[1] - b[1])).map(x => x[0]);
}

async function rank(user, s) {
  const t0 = Date.now();
  const keys = s.run_keys?.length ? s.run_keys : [s.run_key].filter(Boolean);
  const c = await S.candidates(s.filters, s.words, s.window_days, keys);
  const cap = s.filters?._cap;
  const all = c.rows.length ? await S.check(user.id, s.words, c.rows, cap === undefined ? undefined : cap) : [];
  // Gilad: most results come from LinkedIn (about 70%), the other sites fill the rest; a short side is filled by the other.
  const src = new Map(c.rows.map(r => [+r.id, r.src]));
  const lim = cap == null ? S.RESULTS : cap || all.length;
  const li = all.filter(p => src.get(+p.id) === 'linkedin'), other = all.filter(p => src.get(+p.id) !== 'linkedin');
  const nOther = Math.min(other.length, Math.max(lim - li.length, Math.ceil(lim * 0.3)));
  const picks = [...li.slice(0, lim - nOther), ...other.slice(0, nOther)];
  await q(`update searches set results=$2, n=$3, rank_ms=$4, filters = filters || $5 where id=$1`,
    [s.id, JSON.stringify(picks), picks.length, Date.now() - t0, JSON.stringify({ _candidates: c.rows.length, _how: c.how, _db_ms: c.ms })]);
  return picks;
}

module.exports = A.handle(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const user = await A.requireUser(req);
  const b = await A.body(req);
  await F.need('page_alerts', user.id); // admin Features tab: Found page off = no job search
  await S.init();

  if (b.op === 'search') {
    const words = clip(b.words, 500).trim();
    if (words.length < 2) throw err(400, 'Type what job you are looking for.');
    if (!hasKey()) throw err(503, 'The AI key is not set yet.');
    await C.need(user.id);
    const t0 = Date.now();
    const windowDays = S.WINDOWS[b.window] || S.WINDOWS.week;
    const cap = String(b.cap) in S.CAPS ? S.CAPS[String(b.cap)] : 20;
    const p = await S.plan(user.id, words);
    // Filters the user set before searching (Gilad, 2026-12-12) go to the sites too. A city or years typed in the words still count.
    const f = b.f || {}, CITY_OK = /^[\p{L} .'-]{2,40}$/u;
    if (f.fy === '01') p.max_years = Math.min(p.max_years ?? 1, 1);
    if (f.fy === '23') p.max_years = Math.min(p.max_years ?? 3, 3);
    if (typeof f.fc === 'string' && CITY_OK.test(f.fc) && !p.city) p.city = f.fc;
    if (f.fr && !f.fh) p.remote_only = true;
    const wt = [f.fr && 2, f.fh && 3].filter(Boolean).join(',');
    const lv = f.fy === '4' ? '4' : null;
    let pulls = [], note = '';
    if (S.has('APIFY_TOKEN')) {
      pulls = await S.startPulls({ en: p.linkedin_keywords || words, he: p.hebrew_keywords || '', city: p.city || '', terms: (p.title_words || []).slice(0, 3), years: p.max_years ?? null, wt, lv }, windowDays, null, cap, user.id);
      const bad = [...new Set(pulls.filter(x => x.error).map(x => S.SITES[x.src].name))];
      if (bad.length) note = `${bad.join(' and ')} ${bad.length > 1 ? 'are' : 'is'} not answering right now. Showing saved jobs from ${bad.length > 1 ? 'them' : 'it'}.`;
    } else note = 'Job sites are not connected yet. Showing saved jobs.';
    const keys = pulls.filter(x => x.key).map(x => x.key), running = pulls.some(x => x.status === 'running' || x.status === 'saving');
    const { rows: [s] } = await q(`insert into searches (user_id, words, filters, run_key, run_keys, pulled, status, window_days) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [user.id, words, JSON.stringify({ ...p, _window: windowDays, _cap: cap }), keys[0] || null, keys, pulls.some(x => x.started), running ? 'pulling' : 'done', windowDays]);
    // While sites are still running, rank once at the end (the app shows the list once, already sorted).
    const picks = running ? [] : await rank(user, s);
    const ms = Date.now() - t0;
    await q(`update searches set ms=$2 where id=$1`, [s.id, ms]);
    return res.status(200).json({ id: +s.id, plan: p, pulling: s.status === 'pulling', note, results: await results(user, picks) });
  }

  if (b.op === 'status' || b.op === 'stop') {
    const { rows: [s] } = await q(`select * from searches where id=$1 and user_id=$2`, [+b.id, user.id]);
    if (!s) throw err(404, 'No such search.');
    if (s.status !== 'pulling') return res.status(200).json({ id: +s.id, pulling: false, results: await results(user, s.results) });
    const keys = s.run_keys?.length ? s.run_keys : [s.run_key].filter(Boolean);
    if (b.op === 'stop') await Promise.all(keys.map(k => S.stopPull(k).catch(() => null)));
    const sts = await Promise.all(keys.map(k => S.checkPull(k).then(x => ({ k, ...x })).catch(e => ({ k, status: 'error', error: e.message }))));
    const name = x => S.SITES[x.k.split('|')[0]]?.name;
    const waiting = [...new Set(sts.filter(x => x.status === 'running' || x.status === 'saving').map(name))];
    const finished = sts.filter(x => x.status === 'done' || x.status === 'stopped').length;
    const failed = [...new Set(sts.filter(x => x.status === 'failed' || x.status === 'error').map(name))];
    // Each finished site: read and embed its new jobs (a part per request). The list is ranked once, when all sites are in.
    let left = 0;
    if (finished) {
      // A failing AI or vector service must not hide the jobs: log it and show them by title.
      await S.enrich(40).catch(e => O.log('error', 'search', `Reading new jobs failed: ${e.message}`));
      if (hasKey()) left = (await q(`select count(*)::int n from listings where enriched_at is null or (not embedded and $1)`, [S.isVec() && S.has('VOYAGE_API_KEY') && S.embedOk()])).rows[0].n;
    }
    let picks = s.results;
    if (!waiting.length && !left) {
      picks = await rank(user, s);
      await q(`update searches set status='done', ranked_n=$2 where id=$1`, [s.id, finished]);
      return res.status(200).json({ id: +s.id, pulling: false, failed, stopped: b.op === 'stop', results: await results(user, picks) });
    }
    const done = [...new Set(sts.filter(x => x.status === 'done' || x.status === 'stopped').map(name))].filter(n => !waiting.includes(n));
    return res.status(200).json({ id: +s.id, pulling: true, stage: waiting.length ? 'sites' : 'reading', sites: waiting, done, left, failed, results: [] });
  }

  if (b.op === 'open' || b.op === 'applied' || b.op === 'not_applied') {
    const { rows: [l] } = await q(`select * from listings where id=$1`, [+b.id]);
    if (!l) throw err(404, 'No such job.');
    if (b.op === 'open') {
      await q(`insert into listing_actions (user_id, listing_id, kind) values ($1,$2,'opened') on conflict do nothing`, [user.id, l.id]);
      return res.status(200).json({ ok: true });
    }
    if (b.op === 'not_applied') {
      await q(`insert into listing_actions (user_id, listing_id, kind) values ($1,$2,'not_applied') on conflict (user_id, listing_id, kind) do update set at=now()`, [user.id, l.id]);
      return res.status(200).json({ ok: true });
    }
    // Applied: one job card in My jobs, with an "Applied" step. Gmail later adds the company's emails to the same card.
    await q(`insert into listing_actions (user_id, listing_id, kind) values ($1,$2,'applied') on conflict do nothing`, [user.id, l.id]);
    const { rows: mine } = await q(`select * from jobs where user_id=$1 and not removed`, [user.id]);
    const n = norm(l.co);
    let j = mine.find(x => norm(x.co) === n && (norm(x.role) === norm(l.title) || !x.role || x.status === 'saved'));
    const step = [dayLabel(user.tz), 'Applied via JobImp search', { s: 'you', id: '', t: 'applied' }];
    if (j) {
      const tl = [step, ...(j.tl || [])].slice(0, 60);
      await q(`update jobs set status = case when status in ('saved') then 'applied' else status end, applied=coalesce(applied, $2), link=coalesce(link, $3), tl=$4, updated_at=now() where id=$1`,
        [j.id, todayIso(user.tz), l.apply_url || l.url, JSON.stringify(tl)]);
    } else {
      const { rows } = await q(`insert into jobs (user_id, co, role, src, status, applied, link, tl) values ($1,$2,$3,$4,'applied',$5,$6,$7) returning id`,
        [user.id, l.co, l.title, SN(l.src), todayIso(user.tz), l.apply_url || l.url, JSON.stringify([step])]);
      j = rows[0];
    }
    O.log('info', 'search', `Applied from search: ${l.co}, ${l.title}`);
    return res.status(200).json({ ok: true, jobId: j.id });
  }

  if (b.op === 'recent') {
    const { rows } = await q(`select id, at, words, n from searches where user_id=$1 order by id desc limit 8`, [user.id]);
    return res.status(200).json({ rows });
  }

  if (b.op === 'saved') {
    const on = await F.on('scheduled_search', user.id);
    if (b.add) {
      const words = clip(b.add, 500).trim(); if (words.length < 2) throw err(400, 'Nothing to save.');
      await q(`insert into saved_searches (user_id, words, every, enabled) values ($1,$2,$3,false)`, [user.id, words, ['daily', 'weekly'].includes(b.every) ? b.every : 'daily']);
    }
    if (b.remove) await q(`delete from saved_searches where id=$1 and user_id=$2`, [+b.remove, user.id]);
    const { rows } = await q(`select id, words, every, enabled, created_at from saved_searches where user_id=$1 order by id desc`, [user.id]);
    return res.status(200).json({ rows, allowed: on });
  }

  throw err(400, 'Unknown request.');
});
