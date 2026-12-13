// Credits (Gilad, 2026-12-12): each user may spend up to a monthly cap ($5 by default; the admin sets it per user in Admin > Users).
// Spend = AI cost (ai_calls x prices) + job-site pulls the user started (spend table, Apify cost). Month = calendar month, Israel time.
const { q } = require('./db');

const DEFAULT_CAP = 5;
const MONTH = `date_trunc('month', now() at time zone 'Asia/Jerusalem') at time zone 'Asia/Jerusalem'`;
const COST = `((c.input_tokens * coalesce(p.input, 0) + c.output_tokens * coalesce(p.output, 0) + c.cache_read * coalesce(p.cache_read, 0) + c.cache_write * coalesce(p.cache_write, 0)) / 1e6)`;

async function status(uid) {
  const { rows: [r] } = await q(`select coalesce(u.credit_cap, $2) cap,
      (select coalesce(sum(${COST}), 0) from ai_calls c left join prices p on p.model = c.model where c.user_id = u.id and c.at >= ${MONTH}) ai,
      (select coalesce(sum(usd), 0) from spend where user_id = u.id and at >= ${MONTH}) jobs
    from users u where u.id = $1`, [uid, DEFAULT_CAP]);
  if (!r) return null;
  const cap = +r.cap, used = +r.ai + +r.jobs, r2 = n => Math.round(n * 100) / 100;
  return { cap: r2(cap), used: r2(used), ai: r2(+r.ai), jobs: r2(+r.jobs), left: r2(Math.max(0, cap - used)), out: used >= cap };
}

// Throws 402 { code: 'no_credits' } when the user is out of credits. The app shows the "needs credits" card on it.
async function need(uid) {
  if (!uid) return;
  let s; try { s = await status(uid); } catch (e) { console.error('credits check failed', e.message); return; } // a failed check never blocks
  if (s?.out) throw Object.assign(new Error('This action needs credits. You used all your credits for this month.'), { status: 402, code: 'no_credits', credits: s });
}
const out = async uid => { try { return !!(await status(uid))?.out; } catch { return false; } };

// Job-site pulls: who started which Apify run, and what it cost once it ended.
const startRun = (runId, uid) => runId && q(`insert into spend (run_id, user_id) values ($1, $2) on conflict (run_id) do nothing`, [runId, uid || null]).catch(() => {});
const endRun = (runId, usd) => runId && usd != null && q(`update spend set usd = $2 where run_id = $1`, [runId, usd]).catch(() => {});
const runUser = async runId => (await q(`select user_id from spend where run_id = $1`, [runId]).catch(() => ({ rows: [] }))).rows[0]?.user_id || null;

module.exports = { DEFAULT_CAP, status, need, out, startRun, endRun, runUser };
