// "Read my job emails": only when the user turns it on. Saves the text of the emails linked to
// their jobs, so the Agent can answer about what is in them. Turning it off deletes all saved text.
// Gmail stays read only: only GET calls.
const { q } = require('./db');
const G = require('./google');

const MAX_BODY = 20000;
const limited = e => e && (e.status === 429 || e.limited);

// Every Gmail email linked to a step of one of the user's jobs (newest jobs first).
async function linked(user, jobId) {
  const { rows } = await q(`select j.id as job_id, e->2->>'id' as id from jobs j, jsonb_array_elements(j.tl) e
    where j.user_id=$1 and not j.removed ${jobId ? 'and j.id=$2' : ''} and e->2->>'s'='gmail' and coalesce(e->2->>'id','') not in ('','-')
    order by j.updated_at desc`, jobId ? [user.id, +jobId] : [user.id]);
  const seen = new Set();
  return rows.filter(r => !seen.has(r.id) && seen.add(r.id));
}

async function state(user) {
  const { rows } = await q('select count(*)::int as n from mail_text where user_id=$1', [user.id]);
  return { on: user.mail_read === true ? true : user.mail_read === false ? false : null, saved: rows[0].n, connected: !!user.refresh_enc };
}

async function setOn(user, on) {
  await q('update users set mail_read=$2 where id=$1', [user.id, !!on]);
  user.mail_read = !!on;
  if (!on) await q('delete from mail_text where user_id=$1', [user.id]);
  return state(user);
}

async function saveOne(user, id, jobId) {
  const m = await G.getMessage(user, id);
  await q(`insert into mail_text (user_id, id, job_id, at, sender, subject, body) values ($1,$2,$3,$4,$5,$6,$7)
    on conflict (user_id, id) do update set job_id=excluded.job_id, body=excluded.body, saved_at=now()`,
    [user.id, id, jobId || null, m.at, String(m.from).slice(0, 200), String(m.subject).slice(0, 300), String(m.text || '').slice(0, MAX_BODY)]);
  return true;
}

// Save the text of emails not saved yet, a small batch per call. Returns how many are left.
async function fill(user, n = 8, jobId) {
  if (user.mail_read !== true || !user.refresh_enc) return { left: 0 };
  const all = await linked(user, jobId);
  const { rows } = await q('select id from mail_text where user_id=$1', [user.id]);
  const have = new Set(rows.map(r => r.id));
  const todo = all.filter(r => !have.has(r.id));
  let wait = false, done = 0;
  await Promise.all(todo.slice(0, n).map(async r => {
    try { await saveOne(user, r.id, r.job_id); done++; }
    catch (e) {
      if (limited(e)) { wait = true; return; }
      // Gone or unreadable: save an empty row so it is not tried again.
      await q(`insert into mail_text (user_id, id, job_id, body) values ($1,$2,$3,'') on conflict do nothing`, [user.id, r.id, r.job_id]);
    }
  }));
  return { left: Math.max(0, todo.length - done), wait };
}

// For the Agent: saved emails of one job, one email, or ones with some words.
async function read(user, x) {
  if (user.mail_read !== true) return { error: 'Email reading is off. The user can turn it on.', off: true };
  if (x.mail_id) {
    const id = String(x.mail_id).replace(/^mail:/, '');
    if (!/^[\w-]{1,64}$/.test(id)) return { error: 'Bad email id.' };
    const { rows } = await q('select 1 from mail_text where user_id=$1 and id=$2', [user.id, id]);
    if (!rows[0]) {
      // Only emails linked to the user's jobs.
      const link = (await linked(user)).find(r => r.id === id);
      if (!link) return { error: 'That email is not linked to any of your jobs.' };
      await saveOne(user, id, link.job_id).catch(() => null);
    }
  } else if (x.job_id) await fill(user, 10, x.job_id).catch(() => null);
  const words = String(x.words || '').trim().slice(0, 80);
  const where = ['user_id=$1', "body <> ''"], args = [user.id];
  if (x.mail_id) { args.push(String(x.mail_id).replace(/^mail:/, '')); where.push(`id=$${args.length}`); }
  if (x.job_id) { args.push(+x.job_id); where.push(`job_id=$${args.length}`); }
  if (words) { args.push(`%${words.replace(/[%_\\]/g, ' ')}%`); where.push(`(body ilike $${args.length} or subject ilike $${args.length})`); }
  const { rows } = await q(`select id, job_id, at, sender, subject, body from mail_text where ${where.join(' and ')} order by at desc nulls last limit 6`, args);
  if (!rows.length) return { ok: true, emails: [], note: 'No saved email matches.' };
  return { ok: true, emails: rows.map(r => ({ mail: `mail:${r.id}`, job_id: r.job_id, date: r.at ? r.at.toISOString().slice(0, 10) : null, from: r.sender, subject: r.subject, text: r.body.slice(0, 3500) })) };
}

module.exports = { state, setOn, fill, read };
