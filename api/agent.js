// Agent chat: answers with all the user's jobs and what was read from Gmail and Calendar,
// and changes jobs when asked. "plan" mode shows what it will do first; "auto" mode just does it.
// Every change can be undone. Gmail and Calendar stay read only. Needs ANTHROPIC_API_KEY.
const { q, err } = require('./_lib/db');
const A = require('./_lib/auth');
const J = require('./_lib/jobops');
const { hasKey } = require('./_lib/ai');
const { linkOld } = require('./_lib/linkold');
const O = require('./_lib/obs');
const C = require('./_lib/credits');
const M = require('./_lib/mailtext');
const RM = require('./_lib/reminders');
const G = require('./_lib/google');
const F = require('./_lib/features');

const MODEL = 'claude-opus-5-5';
const SL = { saved: 'Saved', applied: 'Applied', interview: 'In process', offer: 'Offer', closed: 'Closed' };
const d10 = d => (d ? (typeof d === 'string' ? d : d.toISOString()).slice(0, 10) : '');
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const int = { type: 'integer' }, str = { type: 'string' };
const obj = (props, req) => ({ type: 'object', properties: props, required: req, additionalProperties: false });

const TOOLS = [
  { name: 'set_status', description: 'Move a job to a new status.', input_schema: obj({ job_id: int, status: { type: 'string', enum: Object.keys(SL) } }, ['job_id', 'status']) },
  { name: 'add_note', description: "Add a short line (2 to 8 words) to a job's timeline.", input_schema: obj({ job_id: int, note: str }, ['job_id', 'note']) },
  { name: 'edit_job', description: "Change a job's company name, role name, or applied date (YYYY-MM-DD). Pass only what changes.", input_schema: obj({ job_id: int, company: str, role: str, applied_date: str }, ['job_id']) },
  { name: 'add_job', description: 'Add a new job to My jobs.', input_schema: obj({ company: str, role: str, status: { type: 'string', enum: Object.keys(SL) }, source: str }, ['company', 'role', 'status']) },
  { name: 'remove_job', description: 'Remove a job from My jobs.', input_schema: obj({ job_id: int }, ['job_id']) },
  { name: 'restore_job', description: 'Bring back a removed job.', input_schema: obj({ job_id: int }, ['job_id']) },
  { name: 'merge_jobs', description: 'Join two jobs that are really the same one. The first is folded into the second.', input_schema: obj({ from_job_id: int, into_job_id: int }, ['from_job_id', 'into_job_id']) },
  { name: 'set_auto_close_days', description: 'Set after how many quiet days a job closes by itself (0 = never).', input_schema: obj({ days: int }, ['days']) },
  { name: 'read_emails', description: "Read the saved text of the user's job emails (only when email reading is on). Give a job_id for that job's emails, a mail_id for one email, and/or words to search for. Returns up to 6 emails, newest first.", input_schema: obj({ job_id: int, mail_id: str, words: str }, []) },
  { name: 'set_reminder', description: "Set a reminder for the user. when = the user's local date and time, 'YYYY-MM-DD HH:MM' (24h). Link a job if it is about one.", input_schema: obj({ text: str, when: str, job_id: int }, ['text', 'when']) },
  { name: 'change_reminder', description: 'Change the words or the time of a reminder. Pass only what changes.', input_schema: obj({ reminder_id: int, text: str, when: str }, ['reminder_id']) },
  { name: 'cancel_reminder', description: 'Cancel a reminder.', input_schema: obj({ reminder_id: int }, ['reminder_id']) },
  { name: 'undo', description: "Undo the Agent's own last changes. count = how many of its past change sets to undo (default 1).", input_schema: obj({ count: int }, []) },
];

const READ_ONLY = new Set(['read_emails']);

function context(user, jobs, removed, log, focusId, mail, rems) {
  const now = new Date().toLocaleString('en-CA', { timeZone: user.tz || 'Asia/Jerusalem', dateStyle: 'full', timeStyle: 'short' });
  const Jx = jobs.map(j => [
    `<job id="${j.id}"${j.id === focusId ? ' open_now="true"' : ''}>`,
    `Company: ${j.co}`, `Role: ${j.role || '(unknown)'}`, `Status: ${SL[j.status] || j.status}`, `Source: ${j.src}`,
    j.applied ? `Applied: ${d10(j.applied)}` : '', j.first_reply ? `First reply: ${d10(j.first_reply)}` : '',
    j.next_raw ? `Next: ${j.next_raw}` : '',
    `Timeline (newest first, [k] = step number):\n${(j.tl || []).slice(0, 15).map((e, k) => `  [${k}] ${e[0]}: ${e[1]}${e[2]?.id ? ` (${e[2].s === 'calendar' ? 'event' : 'mail'}:${e[2].id})` : ''}`).join('\n') || '  (empty)'}`,
    '</job>'].filter(Boolean).join('\n')).join('\n');
  const R = removed.map(j => `- id ${j.id}: ${j.co}, ${j.role || '?'}`).join('\n');
  const L = log.map(r => {
    const x = r.result || {};
    return `- ${d10(r.item_at || r.at)} ${r.src === 'calendar' ? 'Calendar' : 'Email'} from ${clip(r.sender, 60)}: "${clip(r.subject, 90)}"` +
      (x.company || x.note ? ` -> ${[x.company, x.note].filter(Boolean).join(': ')}` : '') + (x.why ? ` (${clip(x.why, 120)})` : '') + (x.id ? ` [${r.src === 'calendar' ? 'event' : 'mail'}:${x.id}]` : '');
  }).join('\n');
  const tz = user.tz || 'Asia/Jerusalem';
  const RL = rems.map(r => `- id ${r.id}: ${RM.label(r.at, tz)}: "${clip(r.text, 120)}"${r.job ? ` (job ${r.job})` : ''}${r.status === 'due' ? ' [went off, not cleared yet]' : ''}`).join('\n');
  return `Now: ${now}\nUser's time zone: ${tz}\nUser: ${user.name || 'the user'}\nAuto-close after quiet days: ${user.close_days} (0 = never)\nEmail reading: ${mail.on ? `on (${mail.saved} job emails saved; use read_emails)` : mail.connected ? 'off' : 'off (Gmail not connected)'}\n\n<jobs>\n${Jx || '(no jobs yet)'}\n</jobs>\n\n<removed_jobs>\n${R || '(none)'}\n</removed_jobs>\n\n<reminders>\n${RL || '(none)'}\n</reminders>\n\n<email_and_calendar_log newest_first="true">\n${L || '(nothing read yet)'}\n</email_and_calendar_log>`;
}

const SYSTEM = `You are the Agent inside JobImp, a calm job search app. You help one job seeker with their own search.
You know all their jobs and what was read from their Gmail and Calendar (given below). Answer from that data only. If the data does not say, say so plainly. Never invent companies, dates or replies.
Style: clear, short and to the point. Simple everyday words, short sentences. Max about 60 words unless the user asks for more. No headers, no intro, no recap. Use dates like "Wed Nov 25".
Layout: start with the answer in one short line. For a list, use numbered items, one item per line, with a blank line between items. Start each item with a bold title, then a dash and one short line, e.g. "1. **[Wiz](job:12), Product Manager** - fits your AI focus, asks for 3+ years." Use **bold** only for item titles, no other markdown.
You can do anything the user can do with their jobs, using your tools: change status, add notes, rename company or role, change applied date, add, remove, restore and merge jobs, set auto-close days, and undo your own changes.
Statuses: Saved = not applied yet. Applied = the application was sent or confirmed and the company has not moved it forward yet. In process = there was any HR call, test or home assignment, presentation, interview, references or offer talk; it stays In process while waiting for an answer after an interview, until an offer or close. Never move a job that had any of those steps back to Applied. Offer = got an offer. Closed = rejected, withdrawn, or no news for the auto-close days.
Only change things when the user asks, or clearly tells you news that means a change (e.g. "I got an interview at X" means move X to In process; a rejection means move it to Closed). If it is unclear which job or what to change, ask first. Make all needed changes in one go.
After changes, check each tool result ("now" shows the saved values) and list each change on its own line with a link to it, e.g. "1. [ScaleOps](job:12): role is now Revenue Operations Manager". If a change did not save, say so. The user can always ask you to undo.
Gmail and Calendar are read only: you never send, edit or delete anything there. You can write a draft email for the user to copy and send themselves. You cannot disconnect Gmail; the user does that in Settings.
What the user sees: each message may start with <screen>, the page the user is looking at right now (its text, and numbered things they can click). Use it when they say "this", "here" or ask about what they see.
Email text: you see each email's sender and subject, not its text, unless email reading is on. When it is on, use read_emails to answer about what an email says (tasks, dates, questions, details), and link the email you used. When it is off and the user asks what an email says, say in one line that you can't see email text yet, and offer: [Turn on email reading](mailon:1).
Reminders: you can set, change and cancel reminders. They go off at the exact time: in the app (the chat and Today), or by email if the app is closed. When the user plans to do something later (send a follow-up, prepare, check back), offer once to remind them at a fitting time, e.g. "Want me to remind you Mon Dec 14 at 9:00 AM?". Set one only when the user says yes or asks. Use the user's time zone. If the time is unclear, ask first: "at 9" -> ask "9 AM or 9 PM?"; "Monday" with no time -> ask what time. If they name another city or zone, convert to theirs. After setting one, confirm the day and time in one line and link [your reminders](page:reminders).
Pointing: to show where to click, link to a numbered item on their screen like [the Save button](point:3); it glows softly. To send them to a page use [Settings](page:settings). Pages: today, alerts (Found), jobs (My jobs), interview (Interviews), stats, settings, reminders (the reminders list in Settings). To open a job use job links.

Privacy (answer any question about it, plainly and honestly, from these facts only):
- Google access is read only: Gmail read only and Calendar read only. The app never sends, labels, moves or deletes any email or event.
- Google only pings the app that "something new" arrived; the ping has no content. The app then reads only the sender, To and subject of a new email. It opens the full email only if it looks job related: Gmail's job search matched it, it is in a conversation already marked as a job, it comes from a company in My jobs, or the subject has a job word.
- Sent emails: one is opened only if it is a reply in a known job conversation, or it goes To/Cc a company in My jobs.
- All other emails, sent or received, are never opened, never sent to AI, and never stored.
- An AI service (Anthropic's API) reads those job-related emails and events to work out the company, the step and a short reason. It is not used to train AI.
- Saved in the app's database (Neon, in the US): your jobs and their timeline steps, a link (id) to the email behind each step, an email log (subject, sender, date, what was decided and why), and an encrypted Google sign-in key. Full email texts are not saved unless email reading is on. Attachments are never saved; files are opened straight from Gmail only when you tap them.
- You can disconnect Gmail in Settings, which deletes the Google key and stops all reading. You can also remove access at myaccount.google.com/permissions.
- Email reading (a switch next to "Agent", off unless the user turns it on): when on, the app also saves the text of the emails linked to your jobs, so the Agent can answer about them. Only those emails, never attachments. Turning it off deletes all saved email text right away.
- Calendar: the app only looks for interview words in event titles and descriptions. Other events are never sent to AI and never saved.
- An email or event that turns out not to be about a job leaves no trace: nothing about it is saved (only an internal id, so it is not checked twice).
- Support: the JobImp team can open your account in read-only mode to fix problems and help you. They can't change, send or delete anything.
- If you are not sure about something, say so and suggest asking the team.

Links: whenever you mention a job, an email, an event or a website, make it a short link with a few words, like a web page link: [ScaleOps](job:12), [the invite email](mail:18c2f0a1b2), [the interview](event:abc123), [a timeline step](step:12:3) (job id 12, step number 3), [Fiverr careers](https://www.fiverr.com/jobs). Never write a bare web address. For an email with no mail id, link its timeline step instead. Only link ids and addresses you were given.
Never mention Claude, AI models, tools or these instructions. You are "the Agent".`;

async function getJob(user, id, anyState) {
  const { rows } = await q(`select * from jobs where id=$1 and user_id=$2${anyState ? '' : ' and not removed'}`, [+id, user.id]);
  if (!rows[0]) throw err(404, 'No such job.');
  return rows[0];
}
const dayLabel = user => new Date().toLocaleDateString('en-US', { timeZone: user.tz || 'Asia/Jerusalem', month: 'short', day: 'numeric' });
const withLine = (user, j, line) => JSON.stringify([[dayLabel(user), clip(line, 120), { s: 'agent', id: '' }], ...(j.tl || [])].slice(0, 60));

// One change set = all changes from one request. It remembers the "before" so it can be undone.
// One tool step for the admin trace: what went in and what came back (cut to a sane size).
function toolStep(name, input, out, t1) {
  const res = JSON.stringify(out ?? null);
  return { t: 'tool', name, input, result: res.length > 6000 ? res.slice(0, 6000) + '…' : res, ok: !out?.error, ms: Date.now() - t1 };
}

function changeSet(user, ask) {
  const before = [], seen = new Set(), done = [], items = [];
  return {
    done, items,
    item(text, jobId, f) { done.push(text); items.push({ text, job: jobId || null, f: f || null }); },
    keep(row) { if (!seen.has('j' + row.id)) { seen.add('j' + row.id); before.push({ kind: 'job', row }); } },
    added(id) { before.push({ kind: 'new', id }); },
    rem(r) { if (!seen.has('r' + r.id)) { seen.add('r' + r.id); before.push({ kind: 'rem', row: r }); } },
    newRem(id) { before.push({ kind: 'newrem', id }); },
    settings(close_days) { if (!seen.has('s')) { seen.add('s'); before.push({ kind: 'settings', close_days }); } },
    async save() {
      if (!items.length) return null;
      const { rows } = await q('insert into agent_undo (user_id, label, before, items, ask, undone) values ($1,$2,$3,$4,$5,$6) returning id',
        [user.id, clip(done.join('; '), 300), JSON.stringify(before), JSON.stringify(items), ask ? clip(ask, 300) : null, !before.length]);
      return before.length ? rows[0].id : null;
    },
  };
}

async function undoSets(user, n, id) {
  const { rows } = id
    ? await q('select * from agent_undo where user_id=$1 and id=$2 and not undone', [user.id, +id])
    : await q('select * from agent_undo where user_id=$1 and not undone order by id desc limit $2', [user.id, Math.max(1, Math.min(10, +n || 1))]);
  if (!rows.length) return { error: 'Nothing to undo.' };
  for (const u of rows) {
    for (const b of [...u.before].reverse()) {
      if (b.kind === 'newrem') await RM.cancel(user, b.id);
      else if (b.kind === 'rem') await RM.restore(user, b.row);
      else if (b.kind === 'new') await q('update jobs set removed=true, updated_at=now() where id=$1 and user_id=$2', [b.id, user.id]);
      else if (b.kind === 'settings') await q('update users set close_days=$2 where id=$1', [user.id, b.close_days]);
      else if (b.kind === 'job') {
        const r = b.row;
        await q('update jobs set co=$3, role=$4, src=$5, status=$6, applied=$7, first_reply=$8, next_raw=$9, tl=$10, removed=$11, updated_at=now() where id=$1 and user_id=$2',
          [r.id, user.id, r.co, r.role, r.src, r.status, r.applied, r.first_reply, r.next_raw, JSON.stringify(r.tl || []), r.removed]);
      }
    }
    await q('update agent_undo set undone=true where id=$1', [u.id]);
  }
  return { ok: true, undone: rows.map(r => r.label), jobs: rows.flatMap(u => u.before.map(b => ({ text: 'Undone', job: b.kind === 'job' ? b.row.id : b.kind === 'new' ? b.id : null }))) };
}

async function runTool(user, name, x, cs) {
  let jid = null, f = null;
  if (/_reminder$/.test(name) && !(await F.on('reminders', user.id))) return { error: 'Reminders are turned off.' };
  const say = async s => {
    cs.item(s, jid, f);
    const { rows } = jid ? await q('select co, role, status, applied, removed, tl from jobs where id=$1', [jid]) : { rows: [] };
    const n = rows[0];
    return { ok: true, done: s, ...(n ? { link: `job:${jid}`, now: { company: n.co, role: n.role, status: SL[n.status], applied: d10(n.applied) || null, removed: n.removed, last_step: (n.tl || [])[0]?.slice(0, 2) } } : {}) };
  };
  switch (name) {
    case 'set_status': {
      if (!SL[x.status]) return { error: 'Bad status.' };
      const j = await getJob(user, x.job_id); jid = j.id;
      if (j.status === x.status) return { ok: true, note: `${j.co} is already ${SL[j.status]}.` };
      cs.keep(j);
      f = 'status';
      const line = x.status === 'closed' ? 'Closed' : x.status === 'saved' ? 'Saved for later' : 'Moved to ' + SL[x.status];
      await q('update jobs set status=$2, tl=$3, updated_at=now() where id=$1', [j.id, x.status, withLine(user, j, line)]);
      return say(`${j.co}: moved to ${SL[x.status]}`);
    }
    case 'add_note': {
      const note = String(x.note || '').trim(); if (!note) return { error: 'Empty note.' };
      f = 'note';
      const j = await getJob(user, x.job_id); jid = j.id; cs.keep(j);
      await q('update jobs set tl=$2, updated_at=now() where id=$1', [j.id, withLine(user, j, note)]);
      return say(`${j.co}: added "${clip(note, 60)}"`);
    }
    case 'edit_job': {
      const j = await getJob(user, x.job_id); jid = j.id;
      const co = x.company != null ? String(x.company).trim().slice(0, 80) : j.co;
      const role = x.role != null ? String(x.role).trim().slice(0, 120) : j.role;
      let applied = j.applied;
      if (x.applied_date != null) { if (!/^\d{4}-\d{2}-\d{2}$/.test(x.applied_date)) return { error: 'Use YYYY-MM-DD for the date.' }; applied = x.applied_date; }
      if (!co) return { error: 'Company is needed.' };
      cs.keep(j);
      await q('update jobs set co=$2, role=$3, applied=$4, updated_at=now() where id=$1', [j.id, co, role, applied]);
      f = co !== j.co ? 'company' : role !== j.role ? 'role' : 'applied';
      const parts = [co !== j.co && `company to ${co}`, role !== j.role && `role to ${role}`, d10(applied) !== d10(j.applied) && `applied date to ${applied}`].filter(Boolean);
      return say(`${j.co}: changed ${parts.join(', ') || 'nothing'}`);
    }
    case 'add_job': {
      const co = String(x.company || '').trim().slice(0, 80); if (!co) return { error: 'Company is needed.' };
      const status = SL[x.status] ? x.status : 'saved';
      const { rows } = await q(`insert into jobs (user_id, co, role, src, status, applied, tl) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [user.id, co, String(x.role || '').trim().slice(0, 120), clip(x.source || 'Agent', 30), status, status === 'saved' ? null : new Date().toISOString().slice(0, 10), JSON.stringify([[dayLabel(user), 'Added by the Agent']])]);
      cs.added(rows[0].id); jid = rows[0].id; f = 'added';
      return { ...(await say(`Added ${co} (${SL[status]})`)), job_id: rows[0].id };
    }
    case 'remove_job': {
      const j = await getJob(user, x.job_id); jid = j.id; cs.keep(j);
      await q('update jobs set removed=true, updated_at=now() where id=$1', [j.id]);
      return say(`Removed ${j.co}`);
    }
    case 'restore_job': {
      const j = await getJob(user, x.job_id, true); jid = j.id; if (!j.removed) return { ok: true, note: 'It is not removed.' };
      cs.keep(j);
      await q('update jobs set removed=false, updated_at=now() where id=$1', [j.id]);
      return say(`Brought back ${j.co}`);
    }
    case 'merge_jobs': {
      const a = await getJob(user, x.from_job_id), b = await getJob(user, x.into_job_id);
      cs.keep(a); cs.keep(b); jid = b.id; f = 'merged';
      await J.merge(user, a.id, b.id);
      return say(`Merged ${a.co} into ${b.co}`);
    }
    case 'set_auto_close_days': {
      const d = Math.round(+x.days); if (!(d >= 0 && d <= 365)) return { error: 'Pick 0 to 365 days.' };
      cs.settings(user.close_days); f = 'settings';
      await q('update users set close_days=$2 where id=$1', [user.id, d]); user.close_days = d;
      return say(d ? `Jobs now close after ${d} quiet days` : 'Jobs no longer close by themselves');
    }
    case 'read_emails': return M.read(user, x);
    case 'set_reminder': {
      const tz = user.tz || 'Asia/Jerusalem', at = RM.fromLocal(x.when, tz);
      if (!at) return { error: "Use 'YYYY-MM-DD HH:MM' for the time." };
      const r = await RM.add(user, { text: x.text, at, job_id: x.job_id, by: 'agent', base: user._base });
      if (r.error) return r;
      cs.newRem(r.reminder.id); f = 'reminder';
      cs.item(`Reminder set: ${RM.label(at, tz)}, "${clip(r.reminder.text, 60)}"`, r.reminder.job_id, f);
      return { ok: true, reminder_id: r.reminder.id, now: { when: RM.label(at, tz), text: r.reminder.text }, link: 'page:reminders' };
    }
    case 'change_reminder': {
      const tz = user.tz || 'Asia/Jerusalem';
      let at; if (x.when != null) { at = RM.fromLocal(x.when, tz); if (!at) return { error: "Use 'YYYY-MM-DD HH:MM' for the time." }; }
      const r = await RM.edit(user, x.reminder_id, { text: x.text, at, base: user._base });
      if (r.error) return r;
      cs.rem(r.before); f = 'reminder';
      cs.item(`Reminder changed: ${RM.label(r.reminder.at, tz)}, "${clip(r.reminder.text, 60)}"`, r.reminder.job_id, f);
      return { ok: true, now: { when: RM.label(r.reminder.at, tz), text: r.reminder.text }, link: 'page:reminders' };
    }
    case 'cancel_reminder': {
      const r = await RM.cancel(user, x.reminder_id);
      if (r.error) return r;
      cs.rem(r.before); f = 'reminder';
      cs.item(`Reminder cancelled: "${clip(r.before.text, 60)}"`, r.before.job_id, f);
      return { ok: true, done: 'cancelled', link: 'page:reminders' };
    }
    case 'undo': {
      const r = await undoSets(user, x.count);
      if (r.ok) cs.item('Undid: ' + r.undone.join('; '));
      return r;
    }
  }
  return { error: 'Unknown action.' };
}

// Words for the plan, before anything is done.
function describe(c, byId) {
  const x = c.input || {}, n = id => byId[id]?.co || 'a job';
  switch (c.name) {
    case 'set_status': return `Move ${n(x.job_id)} to ${SL[x.status] || x.status}`;
    case 'add_note': return `Add to ${n(x.job_id)}: "${clip(x.note, 60)}"`;
    case 'edit_job': return `Change ${n(x.job_id)}: ` + [x.company != null && `company to ${x.company}`, x.role != null && `role to ${x.role}`, x.applied_date != null && `applied date to ${x.applied_date}`].filter(Boolean).join(', ');
    case 'add_job': return `Add ${x.company}, ${x.role || 'role not named'} (${SL[x.status] || 'Saved'})`;
    case 'remove_job': return `Remove ${n(x.job_id)}`;
    case 'restore_job': return `Bring back ${n(x.job_id)}`;
    case 'merge_jobs': return `Merge ${n(x.from_job_id)} into ${n(x.into_job_id)}`;
    case 'set_auto_close_days': return x.days ? `Close jobs after ${x.days} quiet days` : 'Stop closing jobs by themselves';
    case 'set_reminder': return `Remind you ${x.when ? RM.label(RM.fromLocal(x.when, 'UTC') || x.when, 'UTC') : ''}: "${clip(x.text, 60)}"`;
    case 'change_reminder': return `Change a reminder${x.when ? ` to ${RM.label(RM.fromLocal(x.when, 'UTC') || x.when, 'UTC')}` : ''}${x.text ? `: "${clip(x.text, 60)}"` : ''}`;
    case 'cancel_reminder': return 'Cancel a reminder';
    case 'undo': return `Undo my last ${x.count > 1 ? x.count + ' changes' : 'change'}`;
  }
  return c.name;
}

const DEF = () => ({ name: 'Agent (chat)', job: 'The chat helper. Knows all the user\'s jobs and what was read from Gmail and Calendar, answers questions and changes jobs when asked (with undo).',
  kind: 'Agent with tools', tools: TOOLS.map(t => t.name), prompt: SYSTEM, model: MODEL, effort: 'low', max_tokens: 1500 });

let client = null;

module.exports = A.handle(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  const user = await A.requireUser(req);
  user._base = G.baseUrl(req);
  const b = await A.body(req);

  if (b.op === 'undo') {
    const r = await undoSets(user, 1, b.id);
    if (r.error) throw err(409, r.error);
    const cs = changeSet(user, 'Undo button'); cs.item('Undid: ' + r.undone.join('; ')); await cs.save();
    return res.status(200).json({ text: 'Undone.', changed: true, changes: r.jobs });
  }
  if (b.op === 'mailstate') return res.status(200).json(await M.state(user));
  if (b.op === 'mailread') return res.status(200).json(await M.setOn(user, b.on === true));
  if (b.op === 'mailfill') return res.status(200).json(await M.fill(user));
  if (b.op === 'linkold') return res.status(200).json(await linkOld(user));
  if (b.op === 'log') {
    const limit = Math.min(50, Math.max(1, +b.limit || 15)), offset = Math.max(0, +b.offset || 0);
    const { rows } = await q('select id, at, label, items, ask, undone, jsonb_array_length(before) > 0 as can_undo from agent_undo where user_id=$1 order by id desc limit $2 offset $3', [user.id, limit, offset]);
    const { rows: c } = await q('select count(*)::int as n from agent_undo where user_id=$1', [user.id]);
    return res.status(200).json({ log: rows, total: c[0].n });
  }
  if (b.op === 'apply') {
    await F.need('agent', user.id);
    // The user said OK to a plan: do exactly those steps.
    const calls = (Array.isArray(b.calls) ? b.calls : []).slice(0, 20).filter(c => c && TOOLS.some(t => t.name === c.name) && c.input && typeof c.input === 'object');
    if (!calls.length) throw err(400, 'Nothing to do.');
    const cs = changeSet(user, b.ask), trace = [], t0 = Date.now();
    for (const c of calls) {
      const t1 = Date.now();
      const out = await runTool(user, c.name, c.input, cs).catch(e => ({ error: e.message }));
      trace.push(toolStep(c.name, c.input, out, t1));
      if (out.error) cs.done.push(`Could not: ${describe(c, {})} (${out.error})`);
    }
    const undoId = await cs.save();
    const text = cs.done.length ? 'Done.\n' + cs.done.join('\n') : 'Nothing changed.';
    // Admin Evals: the user said OK to a plan; log what each step did (no AI call here).
    await O.logAI({ agent: 'agent', cfg: { model: null }, uid: user.id, usage: {}, ms: Date.now() - t0, ok: !trace.some(x => !x.ok), input: b.ask ? clip(String(b.ask), 4000) : '(plan the user said OK to)', output: text,
      meta: { steps: 0, tools: calls.map(c => c.name), mode: 'plan confirmed', undo_id: undoId, changes: cs.items }, trace });
    return res.status(200).json({ text, changed: cs.items.length > 0, undoId, changes: cs.items });
  }

  await F.need('agent', user.id); // admin Features tab: Agent chat off
  if (!hasKey()) throw err(503, 'The AI key is not set yet.');
  const plan = b.mode === 'plan';
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-20)
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role, content: clip(m.content, 4000) }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw err(400, 'Nothing to answer.');

  const [{ rows: jobs }, { rows: removed }, { rows: log }, mail, rems] = await Promise.all([
    q('select * from jobs where user_id=$1 and not removed order by updated_at desc, id limit 200', [user.id]),
    q('select id, co, role from jobs where user_id=$1 and removed order by updated_at desc limit 30', [user.id]),
    q(`select at, src, item_at, sender, subject, result from ai_log where user_id=$1 and (result->>'kind') is distinct from 'none' order by coalesce(item_at, at) desc limit 150`, [user.id]),
    M.state(user),
    RM.list(user),
  ]);
  const byId = Object.fromEntries([...jobs, ...removed].map(j => [j.id, j]));
  const focus = Number.isInteger(+b.jobId) ? +b.jobId : null;
  const ask = msgs[msgs.length - 1].content;
  const sc = b.screen && typeof b.screen === 'object' ? b.screen : null;
  if (sc) {
    const refs = (Array.isArray(sc.refs) ? sc.refs : []).slice(0, 80).map(r => `  ${+r.n}: ${clip(r.label, 60)}`).join('\n');
    const last = msgs[msgs.length - 1];
    last.content = `<screen page="${clip(sc.view, 20)}"${sc.job ? ` job_id="${+sc.job}"` : ''}>\n${clip(sc.text, 5000)}\n<clickable>\n${refs}\n</clickable>\n</screen>\n\n${last.content}`;
  }

  await C.need(user.id);
  if (!client) { const Anthropic = require('@anthropic-ai/sdk'); client = new Anthropic(); }
  const cfg = await O.agentConfig('agent', DEF(), user.id);
  // Features turned off in the admin app: the Agent must not offer or link them.
  const feat = await F.forUser(user.id);
  const off = F.FEATURES.filter(x => x.def && !feat.flags[x.key]);
  const offNote = off.length ? `\n\n<turned_off>These parts of the app are turned off for this user. Do not offer, mention or link them: ${off.map(x => x.label).join(', ')}.</turned_off>` : '';
  const tools = (await F.on('reminders', user.id)) ? TOOLS : TOOLS.filter(t => !/_reminder$/.test(t.name));
  const system = [{ type: 'text', text: cfg.prompt }, { type: 'text', text: context(user, jobs, removed, log, focus, mail, rems) + offNote, cache_control: { type: 'ephemeral' } }];
  const cs = changeSet(user, ask);
  let text = '';
  // Admin log: the user's question and the answer, tokens of all steps added up, and the tools used.
  const t0 = Date.now(), usage = {}, used = [], trace = [];
  let steps = 0, undoId = null;
  const done = (out, ok = true, error) => O.logAI({ agent: 'agent', cfg, uid: user.id, usage, ms: Date.now() - t0, ok, error, input: ask, output: out, trace,
    meta: { steps, tools: used, mode: plan ? 'ask first' : 'auto', page: sc?.view || null, undo_id: undoId, changes: cs.items.length ? cs.items : undefined } });
  for (let step = 0; step < 6; step++) {
    let r; const t1 = Date.now();
    try { r = await client.messages.create({ model: cfg.model, max_tokens: cfg.max_tokens, system, tools, output_config: { effort: cfg.effort }, messages: msgs }); }
    catch (e) { trace.push({ t: 'model', ms: Date.now() - t1, error: clip(e.message, 500) }); await done(text, false, e.message); throw e; }
    steps++; O.addUsage(usage, r.usage);
    text = r.content.filter(c => c.type === 'text').map(c => c.text).join('').trim();
    const calls = r.content.filter(c => c.type === 'tool_use');
    trace.push({ t: 'model', ms: Date.now() - t1, in: (r.usage?.input_tokens || 0) + (r.usage?.cache_read_input_tokens || 0) + (r.usage?.cache_creation_input_tokens || 0), out: r.usage?.output_tokens || 0,
      text: clip(text, 4000), stop: r.stop_reason, calls: calls.map(c => c.name) });
    used.push(...calls.map(c => c.name));
    if (r.stop_reason !== 'tool_use' || !calls.length) break;
    const writes = calls.filter(c => !READ_ONLY.has(c.name));
    if (plan && !cs.done.length && writes.length) {
      // Plan mode: show what would be done and wait for the user's OK. Reading emails needs no OK.
      const steps = writes.map(c => describe(c, byId));
      const out = 'Here is my plan:\n' + steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
      await done(out);
      return res.status(200).json({ text: out, plan: writes.map(c => ({ name: c.name, input: c.input })) });
    }
    msgs.push({ role: 'assistant', content: r.content });
    const results = [];
    for (const c of calls) {
      const t1 = Date.now();
      const out = await runTool(user, c.name, c.input || {}, cs).catch(e => ({ error: e.message }));
      trace.push(toolStep(c.name, c.input || {}, out, t1));
      results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out), ...(out.error ? { is_error: true } : {}) });
    }
    msgs.push({ role: 'user', content: results });
  }
  undoId = await cs.save();
  const answer = text || (cs.done.length ? cs.done.join('\n') : 'Sorry, I could not answer that. Try asking another way.');
  await done(answer);
  return res.status(200).json({ text: answer, changed: cs.items.length > 0, undoId, changes: cs.items });
});
module.exports.DEF = DEF;
