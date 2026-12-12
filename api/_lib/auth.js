// Sessions (signed cookie), Gilad's password account, and token encryption.
const crypto = require('crypto');
const { q, err } = require('./db');
const O = require('./obs');

const COOKIE = 'jobimp_s';
const sha = s => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(String(a)), sha(String(b)));

// One app secret. CRON_SECRET is the name Vercel uses for cron calls, so we reuse it.
// Before it is set, Gilad's password is the key, so sign-in works from day one.
function secret() {
  const s = process.env.CRON_SECRET || process.env.JOBIMP_GILAD_PASSWORD;
  if (!s) throw err(503, 'The app secret is not set yet.');
  return s;
}
const hmac = (purpose, data) => crypto.createHmac('sha256', sha(purpose + ':' + secret())).update(data).digest('base64url');

function readCookie(req, name) {
  const all = String(req.headers.cookie || '').split(/;\s*/);
  for (const c of all) { const i = c.indexOf('='); if (i > 0 && c.slice(0, i) === name) return decodeURIComponent(c.slice(i + 1)); }
  return '';
}

// The person really signed in on this browser (never the "view as user" account).
function realUser(req) {
  const v = readCookie(req, COOKIE); const i = v.lastIndexOf('.');
  if (i < 1) return null;
  const uid = v.slice(0, i);
  return same(v.slice(i + 1), hmac('session', uid)) ? uid : null;
}
// Admin "view as user" (support): a separate signed cookie, 1 hour, read only. The user is never told.
const VCOOKIE = 'jobimp_view';
function readView(req) {
  if (req._view !== undefined) return req._view;
  let out = null;
  const v = readCookie(req, VCOOKIE); const i = v.lastIndexOf('.');
  if (i > 0 && same(v.slice(i + 1), hmac('view', v.slice(0, i)))) {
    try { const o = JSON.parse(Buffer.from(v.slice(0, i), 'base64url').toString('utf8')); if (o && o.u && +o.e > Date.now()) out = o; } catch {}
  }
  return (req._view = out);
}
function setView(res, uid) {
  const b = Buffer.from(JSON.stringify({ u: uid, e: Date.now() + 3600e3 })).toString('base64url');
  res.setHeader('Set-Cookie', `${VCOOKIE}=${b}.${hmac('view', b)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600`);
}
function clearView(res) { res.setHeader('Set-Cookie', `${VCOOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`); }
function sessionUser(req) { const v = readView(req); return v ? v.u : realUser(req); }

// While viewing as a user, only these POST requests may run. Everything else that changes data is refused.
const VIEW_READ = { '/api/today': ['cleared', 'history'], '/api/agent': ['mailstate', 'log'], '/api/search': ['status', 'recent'] };
// Background jobs the app starts by itself: answered "nothing to do" so nothing runs and no error shows.
const VIEW_QUIET = {
  '/api/today': { seen: { ok: true } },
  '/api/agent': { mailfill: { left: 0 }, linkold: { left: 0, wait: true } },
  '/api/jobs': { tz: { ok: true }, order: { left: 0, wait: true }, sync: { waiting: true } },
  '/api/search': { open: { ok: true } },
};
// Returns true when the request was answered here (blocked or quietly skipped).
async function viewGate(req, res) {
  if (!readView(req)) return false;
  const path = String(req.url || '').split('?')[0].replace(/\.js$/, '').replace(/\/+$/, '');
  if (path === '/api/google') { res.statusCode = 302; res.setHeader('Location', '/'); res.end(); return true; }
  if (req.method === 'GET' || req.method === 'HEAD' || path === '/api/view-as') return false;
  const b = await body(req), op = b.op;
  if (path === '/api/login' && b.logout) { clearView(res); res.status(200).json({ ok: true }); return true; }
  if ((VIEW_READ[path] || []).includes(op)) return false;
  if (path === '/api/search' && op === 'saved' && !b.add && b.remove == null) return false;
  const quiet = VIEW_QUIET[path]?.[op];
  if (quiet) { res.status(200).json(quiet); return true; }
  res.status(403).json({ error: 'Read only: you are viewing this account as admin.' });
  return true;
}

function setSession(res, uid, remember) {
  const val = uid + '.' + hmac('session', uid);
  // "Remember me" = stays signed in until sign out (10 years). Otherwise ends when the browser closes.
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(val)}; Path=/; HttpOnly; Secure; SameSite=Lax${remember ? '; Max-Age=315360000' : ''}`);
}
function clearSession(res) { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`); }

async function requireUser(req) {
  const uid = sessionUser(req);
  if (!uid) throw err(401, 'Please sign in.');
  const { rows } = await q('select * from users where id=$1', [uid]);
  if (!rows[0]) throw err(401, 'Please sign in.');
  O.setUser(uid);
  if (readView(req)) return rows[0]; // admin viewing: no "last seen" or active day for the user
  if (rows[0].disabled) throw err(403, 'This account is paused. Please contact JobImp support.');
  // For the admin app: last visit, and which days the user came (at most one write every 5 minutes).
  if (!rows[0].last_seen || Date.now() - new Date(rows[0].last_seen) > 300e3) {
    await q(`with u as (update users set last_seen=now() where id=$1 returning id) insert into user_days (user_id, day) select id, (now() at time zone 'Asia/Jerusalem')::date from u on conflict do nothing`, [uid]).catch(() => {});
  }
  return rows[0];
}

// Old "remember me" token from before the database (kept so Gilad stays signed in).
const legacyToken = pw => crypto.createHmac('sha256', sha('jobimp-remember:' + pw)).update('gilad.v1').digest('base64url');

// Gilad's account: first sign-in copies his jobs from the Vercel setting into the database.
async function ensureGilad() {
  const { rows } = await q('select id from users where id=$1', ['gilad']);
  if (rows[0]) return;
  let data;
  try { data = JSON.parse(process.env.JOBIMP_GILAD_DATA || ''); } catch { throw err(503, 'This account is not set up yet.'); }
  await q(`insert into users (id, name, synced_from) values ('gilad', 'Gilad', $1) on conflict do nothing`, [data.asOf || null]);
  for (const j of data.jobs || []) {
    await q(`insert into jobs (user_id, co, role, src, status, applied, first_reply, next_raw, tl) values ('gilad',$1,$2,$3,$4,$5,$6,$7,$8)`,
      [j.co, j.role || '', j.src || 'Email', j.status, j.applied || null, j.firstReply || null, j.next || null, JSON.stringify(j.tl || [])]);
  }
}

// Google refresh tokens are stored encrypted (AES-256-GCM).
function encKey() {
  if (!process.env.CRON_SECRET) throw err(503, 'CRON_SECRET is not set yet.');
  return sha('jobimp-enc:' + process.env.CRON_SECRET);
}
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const out = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), out].map(b => b.toString('base64url')).join('.');
}
function decrypt(blob) {
  const [iv, tag, data] = String(blob).split('.').map(s => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

// Signed short-lived values (OAuth state, calendar channel token).
function signValue(obj) { const b = Buffer.from(JSON.stringify(obj)).toString('base64url'); return b + '.' + hmac('value', b); }
function readValue(s) {
  const [b, sig] = String(s || '').split('.');
  if (!b || !sig || !same(sig, hmac('value', b))) return null;
  try { return JSON.parse(Buffer.from(b, 'base64url').toString('utf8')); } catch { return null; }
}

function checkSecret(given) { return !!process.env.CRON_SECRET && same(given || '', process.env.CRON_SECRET); }

async function body(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b && typeof b === 'object' ? b : {};
}

function handle(fn) {
  return (req, res) => O.run(req, async () => {
    res.setHeader('Cache-Control', 'no-store');
    // Save this request's logs just before the reply goes out (the server may stop right after).
    const end = res.end.bind(res);
    res.end = (...a) => { O.flush(res.statusCode).catch(() => {}).finally(() => end(...a)); return res; };
    try { if (!(await viewGate(req, res))) await fn(req, res); }
    catch (e) {
      if (!e.status) { console.error(e); O.log('error', 'api', e.message || String(e), { stack: String(e.stack || '').slice(0, 3000) }); }
      if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong on the server.', ...(e.code ? { code: e.code } : {}), ...(e.credits ? { credits: e.credits } : {}) });
    }
  });
}

module.exports = { sessionUser, realUser, readView, setView, clearView, setSession, clearSession, requireUser, legacyToken, ensureGilad, encrypt, decrypt, signValue, readValue, checkSecret, same, body, handle };
