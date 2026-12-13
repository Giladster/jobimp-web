// Reminders: list, add, change, cancel, clear. The open app also says "I'm here" (alive) so we know
// not to email. Google Cloud Tasks calls op "fire" at the exact time (with the server secret).
const { err } = require('./_lib/db');
const A = require('./_lib/auth');
const G = require('./_lib/google');
const R = require('./_lib/reminders');
const F = require('./_lib/features');

module.exports = A.handle(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const b = await A.body(req);
  if (b.op === 'fire') {
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!A.checkSecret(auth)) return res.status(403).json({ error: 'Not allowed' });
    return res.status(200).json(await R.fire(b.id));
  }
  const user = await A.requireUser(req);
  const base = G.baseUrl(req);
  const out = r => { if (r.error) throw err(400, r.error); return r; };
  // Admin Features tab: reminders off = an empty list and no new ones.
  const remOn = await F.on('reminders', user.id);
  if (!remOn && (b.op === 'list' || b.op === 'alive')) { if (b.op === 'alive') await R.alive(user); return res.status(200).json({ reminders: [], tz: user.tz, off: true }); }
  if (!remOn) throw err(403, 'This feature is turned off.');
  if (b.op === 'list' || b.op === 'alive') { if (b.op === 'alive' || b.alive) await R.alive(user); return res.status(200).json({ reminders: await R.list(user), tz: user.tz }); }
  if (b.op === 'add') {
    const at = b.local ? R.fromLocal(b.local, user.tz || 'Asia/Jerusalem') : new Date(b.at);
    out(await R.add(user, { text: b.text, at, job_id: b.job, by: 'you', base }));
  } else if (b.op === 'cancel') out(await R.cancel(user, b.id));
  else if (b.op === 'clear') await R.clear(user, b.id);
  else if (b.op === 'seen') await R.seen(user, b.id);
  else throw err(400, 'Unknown action.');
  return res.status(200).json({ reminders: await R.list(user) });
});
