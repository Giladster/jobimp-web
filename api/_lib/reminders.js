// Reminders: the user (or the Agent, when asked) sets them. Each one fires at its exact time:
// - app open: the app's own timer shows it on the dot (in the chat and on Today);
// - app closed: a Google Cloud Tasks timer calls /api/reminders at that time and we send an email.
// The daily run is a safety net for anything a timer missed. No AI is used to deliver them.
const { q } = require('./db');
const O = require('./obs');

const QUEUE = () => process.env.TASKS_QUEUE || ''; // e.g. projects/jobimp/locations/us-east4/queues/reminders
const MAX_TASK_AHEAD = 29 * 864e5; // Cloud Tasks takes timers up to 30 days ahead; the daily run adds later ones
const ALIVE_MS = 45e3; // the open app says "I'm here" every 30 seconds

/* ---------- time: the user's own time zone ---------- */
function offsetMin(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).map(x => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - date.getTime()) / 60000;
}
// "2026-12-14 09:00" in the user's zone -> a real moment. Returns null if it can't be read.
function fromLocal(s, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(String(s || '').trim());
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let t = guess - offsetMin(new Date(guess), tz) * 60000;
  const o2 = offsetMin(new Date(t), tz); t = guess - o2 * 60000;
  return isNaN(t) ? null : new Date(t);
}
const label = (d, tz) => new Date(d).toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/* ---------- Google Cloud Tasks (exact-time timers) ---------- */
async function gcpToken() {
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  if (!r.ok) throw new Error('No Google Cloud token');
  return (await r.json()).access_token;
}
async function schedule(r) {
  if (!QUEUE() || !r.base || !process.env.CRON_SECRET) return null;
  if (+new Date(r.at) - Date.now() > MAX_TASK_AHEAD) return null;
  try {
    const tok = await gcpToken();
    const res = await fetch(`https://cloudtasks.googleapis.com/v2/${QUEUE()}/tasks`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: { scheduleTime: new Date(Math.max(Date.now(), +new Date(r.at))).toISOString(), httpRequest: {
        httpMethod: 'POST', url: `${r.base}/api/reminders`,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CRON_SECRET },
        body: Buffer.from(JSON.stringify({ op: 'fire', id: r.id })).toString('base64') } } }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) { O.log('warn', 'reminders', `Cloud Tasks ${res.status}: ${d.error?.message || ''}`, null, r.user_id); return null; }
    await q('update reminders set task=$2 where id=$1', [r.id, d.name]);
    return d.name;
  } catch (e) { O.log('warn', 'reminders', `Could not set the timer: ${e.message}`, null, r.user_id); return null; }
}
async function unschedule(task) {
  if (!task) return;
  try { const tok = await gcpToken(); await fetch(`https://cloudtasks.googleapis.com/v2/${task}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } }); } catch { /* it just fires and finds nothing to do */ }
}

/* ---------- email (Resend), only when the app is closed ---------- */
const escH = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function email(user, r, co) {
  const key = process.env.RESEND_API_KEY, to = user.google_email;
  if (!key || !to) return false;
  const when = label(r.at, user.tz || 'Asia/Jerusalem');
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:#0F0F11;color:#EDEDEF;padding:28px;border-radius:14px;max-width:480px">
    <div style="font-size:13px;color:#9a9aa3;margin-bottom:6px">JobImp reminder · ${escH(when)}</div>
    <div style="font-size:19px;line-height:1.45;margin-bottom:${co ? 6 : 20}px">${escH(r.text)}</div>
    ${co ? `<div style="font-size:14px;color:#9a9aa3;margin-bottom:20px">${escH(co)}</div>` : ''}
    <a href="${escH(r.base || '')}" style="display:inline-block;background:#B4BCFF;color:#0F0F11;text-decoration:none;padding:9px 18px;border-radius:99px;font-size:14px">Open JobImp</a></div>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM || 'JobImp <onboarding@resend.dev>', to: [to], subject: `Reminder: ${String(r.text).slice(0, 80)}`, html, text: `${r.text}${co ? `\n${co}` : ''}\n\n${when}\n${r.base || ''}` }),
  });
  if (!res.ok) { const d = await res.json().catch(() => ({})); O.log('warn', 'reminders', `Email not sent (${res.status}): ${d.message || ''}`, null, user.id); return false; }
  return true;
}

/* ---------- the list ---------- */
const row = r => ({ id: r.id, at: r.at, text: r.text, job: r.job_id, co: r.co || null, by: r.by, status: r.status, seen: !!r.seen_at });
async function list(user) {
  const { rows } = await q(`select r.*, j.co from reminders r left join jobs j on j.id=r.job_id where r.user_id=$1 and r.status in ('scheduled','due') order by r.at`, [user.id]);
  return rows.map(row);
}
async function get(user, id) {
  const { rows } = await q('select * from reminders where id=$1 and user_id=$2', [+id, user.id]);
  return rows[0] || null;
}
async function jobOk(user, jobId) {
  if (!jobId) return null;
  const { rows } = await q('select id from jobs where id=$1 and user_id=$2', [+jobId, user.id]);
  return rows[0] ? rows[0].id : null;
}
function checkAt(at) {
  const d = at instanceof Date ? at : new Date(at);
  if (isNaN(d)) return { error: 'I could not read that time.' };
  if (+d < Date.now() - 60e3) return { error: 'That time has already passed.' };
  if (+d > Date.now() + 2 * 365 * 864e5) return { error: 'That is too far ahead.' };
  return { at: d };
}

async function add(user, { text, at, job_id, by, base }) {
  text = String(text || '').trim().slice(0, 200); if (!text) return { error: 'What should I remind you about?' };
  const c = checkAt(at); if (c.error) return c;
  const { rows: count } = await q(`select count(*)::int as n from reminders where user_id=$1 and status='scheduled'`, [user.id]);
  if (count[0].n >= 200) return { error: 'You have too many reminders. Cancel some first.' };
  const { rows } = await q(`insert into reminders (user_id, at, text, job_id, by, base) values ($1,$2,$3,$4,$5,$6) returning *`,
    [user.id, c.at, text, await jobOk(user, job_id), by === 'agent' ? 'agent' : 'you', base || null]);
  await schedule(rows[0]);
  return { ok: true, reminder: rows[0] };
}

async function edit(user, id, { text, at, base }) {
  const r = await get(user, id); if (!r || !['scheduled', 'due'].includes(r.status)) return { error: 'No such reminder.' };
  const nt = text != null ? String(text).trim().slice(0, 200) : r.text; if (!nt) return { error: 'The reminder needs some words.' };
  let nat = r.at;
  if (at != null) { const c = checkAt(at); if (c.error) return c; nat = c.at; }
  const moved = +new Date(nat) !== +new Date(r.at);
  await q(`update reminders set text=$2, at=$3, status=case when $4 then 'scheduled' else status end, seen_at=case when $4 then null else seen_at end,
    fired_at=case when $4 then null else fired_at end, emailed_at=case when $4 then null else emailed_at end, task=case when $4 then null else task end, base=coalesce(base,$5) where id=$1`,
    [r.id, nt, nat, moved, base || null]);
  if (moved) { await unschedule(r.task); await schedule(await get(user, r.id)); }
  return { ok: true, before: r, reminder: await get(user, r.id) };
}

async function cancel(user, id) {
  const r = await get(user, id); if (!r || !['scheduled', 'due'].includes(r.status)) return { error: 'No such reminder.' };
  await q(`update reminders set status='cancelled' where id=$1`, [r.id]);
  await unschedule(r.task);
  return { ok: true, before: r };
}

// Put a reminder back the way it was (for undo).
async function restore(user, before) {
  await q(`update reminders set at=$3, text=$4, job_id=$5, status=$6, seen_at=$7, fired_at=$8, emailed_at=$9, task=null where id=$1 and user_id=$2`,
    [before.id, user.id, before.at, before.text, before.job_id, before.status, before.seen_at, before.fired_at, before.emailed_at]);
  const r = await get(user, before.id);
  if (r && r.status === 'scheduled') await schedule(r);
}

async function clear(user, id) {
  await q(`update reminders set status='cleared', cleared_at=now() where id=$1 and user_id=$2 and status in ('scheduled','due')`, [+id, user.id]);
  return { ok: true };
}

// The open app showed it: it is due now and needs no email.
async function seen(user, id) {
  const { rows } = await q(`update reminders set status='due', seen_at=coalesce(seen_at, now()), fired_at=coalesce(fired_at, now()) where id=$1 and user_id=$2 and status in ('scheduled','due') and at <= now() + interval '5 seconds' returning task`, [+id, user.id]);
  return { ok: !!rows[0] };
}

async function alive(user) { await q('update users set alive_at=now() where id=$1', [user.id]); }

// A timer went off (or the daily safety net found a missed one).
async function fire(id) {
  const { rows } = await q(`update reminders set status='due', fired_at=now() where id=$1 and status='scheduled' and at <= now() + interval '5 seconds' returning *`, [+id]);
  const r = rows[0]; if (!r) return { ok: true, skipped: true };
  const { rows: u } = await q('select * from users where id=$1', [r.user_id]);
  const user = u[0]; if (!user) return { ok: true };
  if (!(await require('./features').on('reminders', user.id))) return { ok: true, off: true }; // turned off in admin Features
  const open = user.alive_at && Date.now() - new Date(user.alive_at) < ALIVE_MS;
  if (open || r.seen_at) return { ok: true, open: true };
  const co = r.job_id ? (await q('select co, role from jobs where id=$1', [r.job_id])).rows[0] : null;
  const sent = await email(user, r, co ? [co.co, co.role].filter(Boolean).join(' · ') : '').catch(e => { O.log('warn', 'reminders', `Email failed: ${e.message}`, null, user.id); return false; });
  if (sent) await q('update reminders set emailed_at=now() where id=$1', [r.id]);
  O.log('info', 'reminders', `Reminder fired${sent ? ', email sent' : ''}`, { id: r.id }, user.id);
  return { ok: true, emailed: sent };
}

// Daily safety net: fire missed ones, and set timers for ones that are now within 30 days.
async function catchUp() {
  const { rows: late } = await q(`select id from reminders where status='scheduled' and at < now() - interval '2 minutes' limit 200`);
  for (const r of late) await fire(r.id).catch(() => null);
  const { rows: later } = await q(`select * from reminders where status='scheduled' and task is null and at < now() + interval '29 days' and base is not null limit 500`);
  for (const r of later) await schedule(r);
  return { fired: late.length, timers: later.length };
}

module.exports = { fromLocal, label, list, get, add, edit, cancel, restore, clear, seen, alive, fire, catchUp };
