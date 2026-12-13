// Features the admin can turn on/off in the admin "Features" tab (stored in the flags table).
// A feature with no row uses its default. Admins (ADMIN_USERS) always get everything, so they can test.
// Keep this list in step with FEATURES in admin/api/data.js.
const { err } = require('./db');

const FEATURES = [
  { key: 'page_today', label: 'Today', group: 'Pages', def: true },
  { key: 'page_alerts', label: 'Found (job search)', group: 'Pages', def: true },
  { key: 'page_jobs', label: 'My jobs', group: 'Pages', def: true },
  { key: 'page_interview', label: 'Interviews (recording)', group: 'Pages', def: true },
  { key: 'page_stats', label: 'Stats', group: 'Pages', def: true },
  { key: 'agent', label: 'Agent chat', group: 'Features', def: true },
  { key: 'reminders', label: 'Reminders', group: 'Features', def: true },
  { key: 'voice', label: 'Voice input (mic)', group: 'Features', def: true },
  { key: 'scheduled_search', label: 'Scheduled search', group: 'Features', def: false },
];

const admins = () => String(process.env.ADMIN_USERS || 'gilad').split(',').map(s => s.trim()).filter(Boolean);
const isAdmin = uid => !!uid && admins().includes(String(uid));

// What one user gets. flags = every switch (on/off); hidden = features that are off for users but shown to this admin.
async function forUser(uid, { asAdmin = true } = {}) {
  const O = require('./obs');
  const flags = await O.flagsFor(uid);
  const hidden = [];
  if (asAdmin && isAdmin(uid)) for (const f of FEATURES) if (!flags[f.key]) { hidden.push(f.key); flags[f.key] = true; }
  return { flags, hidden };
}

// Backend guard: stops a turned-off feature even if someone calls the API by hand.
async function need(key, uid) {
  const { flags } = await forUser(uid);
  if (!flags[key]) throw err(403, 'This feature is turned off.');
}
async function on(key, uid) { return !!(await forUser(uid)).flags[key]; }

module.exports = { FEATURES, isAdmin, forUser, need, on };
