// Admin "view as user" (support and testing). The admin app sends a short pass:
// "<expires>.<user id, base64url>.<signature>" signed with ADMIN_SSO_SECRET, valid 10 minutes.
// This browser then sees that user's app, read only, for 1 hour. The user is never told.
// ?exit=1 ends it and goes back to your own account.
const crypto = require('crypto');
const { q } = require('./_lib/db');
const A = require('./_lib/auth');

const go = (res, to) => { res.statusCode = 302; res.setHeader('Location', to); res.end(); };

module.exports = A.handle(async (req, res) => {
  if (req.query?.exit) { A.clearView(res); return go(res, '/'); }
  const secret = process.env.ADMIN_SSO_SECRET;
  if (!secret) return res.status(503).json({ error: 'ADMIN_SSO_SECRET is not set yet.' });
  const [exp, u, sig] = String(req.query?.t || '').split('.');
  if (!exp || !u || !sig || !(+exp > Date.now())) return res.status(403).send('This link has expired. Open it again from the admin app.');
  const want = crypto.createHmac('sha256', secret).update('view-as:' + exp + '.' + u).digest('base64url');
  if (!A.same(sig, want)) return res.status(403).send('This link is not valid.');
  const uid = Buffer.from(u, 'base64url').toString('utf8');
  const { rows } = await q('select id from users where id=$1', [uid]);
  if (!rows[0]) return res.status(404).send('No such user.');
  A.setView(res, uid);
  return go(res, '/');
});
