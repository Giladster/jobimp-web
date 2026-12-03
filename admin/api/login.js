// Admin sign in / out. GET says if you are signed in. Password = the JobImp app password (checked by the app).
// Or "Sign in with Google": ?google=1 goes to the JobImp app, which sends back a short pass (?sso=...).
const L = require('./_lib');

const tries = new Map(); // ip -> {n, t}: slow down guessing

module.exports = L.handle(async (req, res) => {
  if (req.method === 'GET') {
    // Back from "Sign in with Google" (through the JobImp app): stay signed in for good.
    if (req.query?.sso) {
      const uid = L.readPass(req.query.sso);
      if (uid) { L.setLogin(res, 3650); await L.log('info', `Admin: signed in with Google (${uid})`); }
      res.statusCode = 302; res.setHeader('Location', uid ? '/' : '/?login=failed'); return res.end();
    }
    if (req.query?.google) { res.statusCode = 302; res.setHeader('Location', `${L.SSO()}/api/admin-sso?back=${encodeURIComponent('https://' + String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0].trim())}`); return res.end(); }
    return res.status(200).json({ ok: L.signedIn(req), ready: !!process.env.ADMIN_SSO_SECRET, google: !!process.env.ADMIN_SSO_SECRET, code: process.env.APP_BRANCH || process.env.VERCEL_GIT_COMMIT_REF || '' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const b = await L.body(req);
  if (b.logout) { L.clearLogin(res); return res.status(200).json({ ok: true }); }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const t = tries.get(ip) || { n: 0, t: 0 };
  if (t.n >= 5 && Date.now() - t.t < 10 * 60e3) return res.status(429).json({ error: 'Too many tries. Wait 10 minutes.' });
  if (!(await L.checkAppPassword(String(b.password || '')))) {
    tries.set(ip, { n: t.n + 1, t: Date.now() });
    await L.log('warn', 'Admin: wrong password', { ip });
    await new Promise(r => setTimeout(r, 800));
    return res.status(401).json({ error: 'Wrong password.' });
  }
  tries.delete(ip);
  L.setLogin(res, b.remember ? 3650 : 1);
  await L.log('info', 'Admin: signed in', { ip });
  return res.status(200).json({ ok: true });
});
