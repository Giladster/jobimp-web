// Admin sign in / out. GET says if you are signed in.
const L = require('./_lib');

const tries = new Map(); // ip -> {n, t}: slow down guessing

module.exports = L.handle(async (req, res) => {
  if (req.method === 'GET') return res.status(200).json({ ok: L.signedIn(req), ready: !!process.env.ADMIN_PASSWORD });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const b = await L.body(req);
  if (b.logout) { L.clearLogin(res); return res.status(200).json({ ok: true }); }
  if (!process.env.ADMIN_PASSWORD) return res.status(503).json({ error: 'ADMIN_PASSWORD is not set in Vercel yet.' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const t = tries.get(ip) || { n: 0, t: 0 };
  if (t.n >= 5 && Date.now() - t.t < 10 * 60e3) return res.status(429).json({ error: 'Too many tries. Wait 10 minutes.' });
  if (!L.same(String(b.password || ''), process.env.ADMIN_PASSWORD)) {
    tries.set(ip, { n: t.n + 1, t: Date.now() });
    await L.log('warn', 'Admin: wrong password', { ip });
    await new Promise(r => setTimeout(r, 800));
    return res.status(401).json({ error: 'Wrong password.' });
  }
  tries.delete(ip);
  L.setLogin(res, b.remember ? 30 : 1);
  await L.log('info', 'Admin: signed in', { ip });
  return res.status(200).json({ ok: true });
});
