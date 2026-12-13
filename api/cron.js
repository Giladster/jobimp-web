// Daily: renew the Gmail and Calendar "watch" (they expire after 7 days) and catch up on anything missed.
const { q } = require('./_lib/db');
const A = require('./_lib/auth');
const S = require('./_lib/sync');
const O = require('./_lib/obs');

module.exports = A.handle(async (req, res) => {
  const auth = String(req.headers.authorization || '');
  if (!A.checkSecret(auth.replace(/^Bearer\s+/i, ''))) return res.status(403).json({ error: 'Not allowed' });
  const { rows } = await q('select * from users where refresh_enc is not null and import_state is null');
  const soon = Date.now() + 2 * 864e5, report = [];
  for (const u of rows) {
    try {
      let w = null;
      if ((u.gmail_watch_exp || 0) < soon || (u.push_base && (u.cal_exp || 0) < soon)) w = await S.startWatches(u, u.push_base);
      const n = await S.catchUp(u);
      report.push({ user: u.id, renewed: w, updates: n });
    } catch (e) { report.push({ user: u.id, error: e.message }); O.log('error', 'cron', `Daily renew failed: ${e.message}`, null, u.id); }
  }
  // Reminders: safety net for any timer that did not go off, and timers for ones now within 30 days.
  report.push({ reminders: await require('./_lib/reminders').catchUp().catch(e => ({ error: e.message })) });
  await q(`delete from ai_log where at < now() - interval '60 days'`).catch(() => {});
  // Privacy: emails that were not about a job leave no trace (older rows from before this rule).
  await q(`delete from ai_log where result->>'did' = 'Skipped: not about a job application'`).catch(() => {});
  // Admin data: logs 30 days, AI calls 90 days (rated ones are kept for evals), outside-call counts 1 year.
  await q(`delete from app_logs where at < now() - interval '30 days'`).catch(() => {});
  await q(`delete from ai_calls where at < now() - interval '90 days' and rating is null`).catch(() => {});
  await q(`delete from api_calls where day < current_date - 365`).catch(() => {});
  // Job search: jobs not seen for 30 days are deleted.
  const jobsDeleted = await require('./_lib/search').cleanup().catch(e => { O.log('error', 'cron', `Job cleanup failed: ${e.message}`); return null; });
  report.push({ jobsDeleted });
  O.log('info', 'cron', `Daily run: ${report.length} users`, { report });
  return res.status(200).json({ ok: true, report });
});
