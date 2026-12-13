// Sign in / out. GET tells the app who is signed in and whether Google sign-in is available.
const { q } = require('./_lib/db');
const A = require('./_lib/auth');
const G = require('./_lib/google');
const O = require('./_lib/obs');
const C = require('./_lib/credits');
const F = require('./_lib/features');

module.exports = A.handle(async (req, res) => {
  if (req.method === 'GET') {
    const uid = A.sessionUser(req);
    let user = null;
    const view = A.readView(req);
    if (uid) { const { rows } = await q('select id, name, google_email from users where id=$1', [uid]); user = rows[0] ? { id: rows[0].id, name: rows[0].name } : null; if (view && rows[0]) user.email = rows[0].google_email || ''; }
    // flags = feature switches set in the admin app (on/off, or only some users).
    // viewing = an admin is looking at this account (read only). Only the admin's own browser gets this.
    // hidden = features turned off for users that this admin still sees (with a "Hidden" tag).
    const feat = await F.forUser(user?.id);
    return res.status(200).json({ user, google: G.configured(), flags: feat.flags, hidden: feat.hidden, viewing: !!(view && user), credits: user ? await C.status(user.id).catch(() => null) : null });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const b = await A.body(req);
  if (b.logout) { A.clearSession(res); return res.status(200).json({ ok: true }); }
  if (b.deleteAccount) return deleteAccount(req, res, b);
  const want = process.env.JOBIMP_GILAD_PASSWORD;
  if (!want) return res.status(503).json({ error: 'This account is not set up yet.' });
  const token = typeof b.token === 'string' ? b.token : '';
  const ok = token ? A.same(token, A.legacyToken(want)) : A.same(String(b.password || ''), want);
  if (!ok) O.log('warn', 'login', token ? 'Saved sign-in key did not match' : 'Wrong password for the password account');
  if (!ok) return res.status(401).json({ error: token ? 'Please sign in again.' : 'Wrong password.' });
  await A.ensureGilad();
  const remember = token ? true : !!b.remember;
  A.setSession(res, 'gilad', remember);
  O.setUser('gilad'); O.log('info', 'login', 'Signed in with password');
  // Backup "remember me" key kept in the browser, so a server key change never signs you out.
  return res.status(200).json({ ok: true, token: remember ? A.legacyToken(want) : undefined });
});

// Delete account (Gilad, 2026-12-13): the signed-in user deletes everything about them. Never works in admin "view as".
const USER_TABLES = ['jobs', 'seen', 'ai_log', 'agent_undo', 'reminders', 'mail_text', 'today_items', 'jobs_backup', 'job_threads',
  'searches', 'listing_actions', 'saved_searches', 'ai_calls', 'app_logs', 'api_calls', 'spend', 'user_days', 'admin_views'];
async function deleteAccount(req, res, b) {
  if (A.readView(req)) return res.status(403).json({ error: 'Not allowed while viewing as a user.' });
  const uid = A.realUser(req);
  if (!uid) return res.status(401).json({ error: 'Please sign in.' });
  if (b.confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.' });
  const { rows } = await q('select refresh_enc from users where id=$1', [uid]);
  // Remove JobImp's access to the user's Google account (also stops Gmail/Calendar push). Best effort.
  if (rows[0]?.refresh_enc) {
    try { await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: A.decrypt(rows[0].refresh_enc) }) }); } catch {}
  }
  for (const t of USER_TABLES) { try { await q(`delete from ${t} where user_id=$1`, [uid]); } catch {} }
  await q('delete from users where id=$1', [uid]);
  A.clearSession(res);
  O.log('info', 'login', 'User deleted their account');
  return res.status(200).json({ ok: true });
}
