// Job search for one user. POST { op, ... }.
// search: the search agent reads the words, we show saved jobs at once and ask LinkedIn (Apify) only if
// nobody pulled this search in the last 24 hours. status: the app asks every few seconds until the pull is done.
// open / applied: what the user did with a result (saved, so the main Agent knows too).
// saved: saved searches. They are listed but never run until the "scheduled_search" switch is turned on in admin.
const { q, err } = require('./_lib/db');
const A = require('./_lib/auth');
const S = require('./_lib/search');
const O = require('./_lib/obs');
const { hasKey } = require('./_lib/ai');
const { norm } = require('./_lib/sync');

const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) : s; };
const dayLabel = tz => new Date().toLocaleDateString('en-US', { timeZone: tz || 'Asia/Jerusalem', month: 'short', day: 'numeric' });
const todayIso = tz => new Date().toLocaleDateString('en-CA', { timeZone: tz || 'Asia/Jerusalem' });

async function results(user, picks) {
  if (!picks?.length) return [];
  const ids = picks.map(p => +p.id);
  const [{ rows: ls }, { rows: acts }, { rows: mine }] = await Promise.all([
    q(`select id, title, co, loc, posted, url, apply_url, co_site, co_logo, applicants, min_years, remote from listings where id = any($1::bigint[])`, [ids]),
    q(`select listing_id, kind from listing_actions where user_id=$1 and listing_id = any($2::bigint[])`, [user.id, ids]),
    q(`select co, role, status from jobs where user_id=$1 and not removed`, [user.id]),
  ]);
  const by = new Map(ls.map(l => [+l.id, l]));
  const did = (id, k) => acts.some(a => +a.listing_id === id && a.kind === k);
  return picks.map(p => {
    const l = by.get(+p.id); if (!l) return null;
    const n = norm(l.co), had = mine.find(j => norm(j.co) === n && j.status !== 'saved');
    return { id: +l.id, title: l.title, co: l.co, loc: l.loc || '', posted: l.posted, url: l.url, apply: l.apply_url, site: l.co_site, logo: l.co_logo,
      applicants: l.applicants, years: l.min_years, remote: l.remote, why: p.why || '', opened: did(+l.id, 'opened'), applied: did(+l.id, 'applied'),
      appliedCo: !did(+l.id, 'applied') && had ? `You applied to ${l.co} before` : '' };
  }).filter(Boolean);
}

async function rank(user, s) {
  const t0 = Date.now();
  const c = await S.candidates(s.filters, s.words);
  const picks = c.rows.length ? await S.check(user.id, s.words, c.rows) : [];
  await q(`update searches set results=$2, n=$3, rank_ms=$4, filters = filters || $5 where id=$1`,
    [s.id, JSON.stringify(picks), picks.length, Date.now() - t0, JSON.stringify({ _candidates: c.rows.length, _how: c.how, _db_ms: c.ms })]);
  return picks;
}

module.exports = A.handle(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const user = await A.requireUser(req);
  const b = await A.body(req);
  await S.init();

  if (b.op === 'search') {
    const words = clip(b.words, 500).trim();
    if (words.length < 2) throw err(400, 'Type what job you are looking for.');
    if (!hasKey()) throw err(503, 'The AI key is not set yet.');
    const t0 = Date.now();
    const p = await S.plan(user.id, words);
    let pull = { key: null, started: false, status: 'off' }, note = '';
    if (S.has('APIFY_TOKEN')) {
      try { pull = await S.startPull(p.linkedin_keywords || words, p.city ? `${p.city}, Israel` : 'Israel'); }
      catch (e) { note = 'LinkedIn is not answering right now. Showing saved jobs.'; }
    } else note = 'LinkedIn search is not connected yet. Showing saved jobs.';
    const { rows: [s] } = await q(`insert into searches (user_id, words, filters, run_key, pulled, status) values ($1,$2,$3,$4,$5,$6) returning *`,
      [user.id, words, JSON.stringify(p), pull.key, pull.started, pull.status === 'running' || pull.status === 'saving' ? 'pulling' : 'done']);
    const picks = await rank(user, s);
    const ms = Date.now() - t0;
    await q(`update searches set ms=$2 where id=$1`, [s.id, ms]);
    return res.status(200).json({ id: +s.id, plan: p, pulling: s.status === 'pulling', note, results: await results(user, picks) });
  }

  if (b.op === 'status') {
    const { rows: [s] } = await q(`select * from searches where id=$1 and user_id=$2`, [+b.id, user.id]);
    if (!s) throw err(404, 'No such search.');
    if (s.status !== 'pulling') return res.status(200).json({ id: +s.id, pulling: false, results: await results(user, s.results) });
    const st = await S.checkPull(s.run_key).catch(e => ({ status: 'error', error: e.message }));
    if (st.status === 'running' || st.status === 'saving') return res.status(200).json({ id: +s.id, pulling: true, stage: 'linkedin', results: await results(user, s.results) });
    if (st.status === 'done') {
      // Read and embed the new jobs, a part per request. When none are left, rank again.
      await S.enrich(40);
      const { rows: [left] } = await q(`select count(*)::int n from listings where enriched_at is null or (not embedded and $1)`, [S.isVec() && S.has('VOYAGE_API_KEY')]);
      if (left.n > 0 && hasKey()) return res.status(200).json({ id: +s.id, pulling: true, stage: 'reading', left: left.n, results: await results(user, s.results) });
    }
    const picks = await rank(user, s);
    await q(`update searches set status='done' where id=$1`, [s.id]);
    return res.status(200).json({ id: +s.id, pulling: false, failed: st.status === 'failed' || st.status === 'error', results: await results(user, picks) });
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
      const { rows } = await q(`insert into jobs (user_id, co, role, src, status, applied, link, tl) values ($1,$2,$3,'LinkedIn','applied',$4,$5,$6) returning id`,
        [user.id, l.co, l.title, todayIso(user.tz), l.apply_url || l.url, JSON.stringify([step])]);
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
    const on = !!(await O.flagsFor(user.id)).scheduled_search;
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
