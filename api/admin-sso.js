// "Sign in with Google" for the admin app (its own site). The admin app sends you here;
// if you are signed in to JobImp as an admin, you go back with a short-lived signed pass.
// Not signed in yet: Google sign-in first, then back here. Admins: ADMIN_USERS (user ids), default "gilad".
const crypto = require('crypto');
const { q } = require('./_lib/db');
const A = require('./_lib/auth');
const O = require('./_lib/obs');

const go = (res, to) => { res.statusCode = 302; res.setHeader('Location', to); res.end(); };
// Only our own admin sites (Vercel team gilad19, or Google Cloud Run project jobimp) may receive the pass.
const OK_BACK = /^https:\/\/jobimp-admin(-[a-z0-9-]+)?-gilad19\.vercel\.app$|^https:\/\/jobimp-admin\.vercel\.app$|^https:\/\/jobimp-admin(-dev|-main)?-680726639952\.us-east4\.run\.app$/;

module.exports = A.handle(async (req, res) => {
  const back = String(req.query?.back || '');
  if (!OK_BACK.test(back)) return res.status(400).json({ error: 'Unknown admin site.' });
  const secret = process.env.ADMIN_SSO_SECRET;
  if (!secret) return res.status(503).json({ error: 'ADMIN_SSO_SECRET is not set yet.' });
  const uid = A.sessionUser(req);
  if (!uid) return go(res, '/api/google?start=1&next=' + encodeURIComponent('/api/admin-sso?back=' + encodeURIComponent(back)));
  const admins = String(process.env.ADMIN_USERS || 'gilad').split(',').map(s => s.trim()).filter(Boolean);
  const { rows } = await q('select id, google_email from users where id=$1', [uid]);
  if (!rows[0] || !admins.includes(uid)) {
    O.log('warn', 'admin', 'Admin sign-in refused: not an admin', { email: rows[0]?.google_email || null }, uid);
    return res.status(403).send('This JobImp account is not an admin.');
  }
  const exp = Date.now() + 60e3;
  const body = `${exp}.${uid}`;
  const sig = crypto.createHmac('sha256', secret).update('admin-sso:' + body).digest('base64url');
  O.log('info', 'admin', 'Admin signed in with JobImp / Google', { email: rows[0].google_email || null }, uid);
  return go(res, `${back}/api/login?sso=${encodeURIComponent(body + '.' + sig)}`);
});
