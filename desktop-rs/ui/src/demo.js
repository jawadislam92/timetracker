// Development only: made-up data for working on the design in a browser.
// Not included in the built app.
const handlers = {};
export const on = (n, f) => { (handlers[n] ||= new Set()).add(f); return () => handlers[n].delete(f); };
const emit = (n, p) => handlers[n]?.forEach((f) => f(p));

const q = new URLSearchParams(location.search);
const AVAILABLE = { null: ['clock_in'], clock_out: ['clock_in'], clock_in: ['break_start', 'clock_out'], break_end: ['break_start', 'clock_out'], break_start: ['break_end'] };
let action = q.get('clock') || 'clock_in';
let session = null;
let signedIn = !q.has('login');
let prefs = { theme: q.get('theme') || 'cinematic', idleNotifications: true };
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const clients = ['Aurora Dental', 'Bright Realty', 'Cedar & Pine Furniture', 'Daily Mentor', 'Harbor Logistics', 'Northfield Stables', 'Pixel Foundry']
  .map((name, i) => ({ id: i + 1, name, work_type: i % 3 === 2 ? 'fixed' : 'tracker_manual', upwork_profile_name: i % 2 ? 'Profile B' : 'Profile A', upwork_profile_id: 1 }));
const today = [
  { id: 1, client_id: 2, client_name: 'Bright Realty', work_type: 'tracker', task_note: 'Homepage fixes', started_at: ago(5), total_seconds: 5520 },
  { id: 2, client_id: 4, client_name: 'Daily Mentor', work_type: 'manual', task_note: 'Sales dashboard', started_at: ago(3), total_seconds: 2700 },
  { id: 3, client_id: 2, client_name: 'Bright Realty', work_type: 'tracker', task_note: 'Contact form', started_at: ago(2), total_seconds: 1860 },
];
const status = () => ({ running: !!session, paused: !!session?.pause_reason, session: session && { ...session }, online: !q.has('offline'), pending: { screenshots: q.has('offline') ? 3 : 0, activity: 0, heartbeats: 0, stops: 0 }, settings: { screenshots_per_hour: 6, auto_pause_minutes: 5 } });
const changed = () => { emit('tracker:changed', status()); return status(); };
setInterval(() => { if (session && !session.pause_reason) { session.total_seconds += 1; emit('tracker:tick', session.total_seconds); } }, 1000);

const answers = {
  'auth:state': () => ({ user: { id: 3, name: 'Sana Malik' }, hasToken: signedIn, apiBaseUrl: 'https://timetracker.sparkingasia.com', hostname: 'PC-VA-7' }),
  'auth:saved': () => null,
  'auth:login': (a) => { if (a.password === 'wrong') throw new Error('Incorrect email or password.'); signedIn = true; return { id: 3, name: 'Sana Malik' }; },
  'auth:logout': () => { session = null; signedIn = false; },
  'prefs:get': () => prefs,
  'prefs:set': (a) => (prefs = { ...prefs, ...a }),
  'startup:get': () => false,
  'startup:set': (a) => a,
  'app:version': () => '1.0.0',
  'meta:clients': () => clients,
  'meta:today': () => today,
  'meta:week': () => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((weekday, i) => ({ date: `d${i}`, weekday, total_seconds: [0, 27000, 25200, 30600, 21600, 28800, 10080][i], is_today: i === 6 })),
  'meta:recent': () => [2, 4, 1, 6].map((id) => ({ client_id: id, client_name: clients[id - 1].name, last_work_type: 'tracker', last_task_note: 'Continued work' })),
  'clock:status': () => ({ last_action: action, available: AVAILABLE[action] }),
  'clock:act': (a) => { action = a; if (a === 'break_start' && session) session.pause_reason = 'break'; if (a === 'clock_out') session = null; changed(); return { last_action: a, available: AVAILABLE[a] }; },
  'tracker:status': status,
  'tracker:start': (a) => { session = { id: 99, ...a, started_at: ago(0), total_seconds: 0, pause_reason: null, activity_percent: 82 }; return changed(); },
  'tracker:stop': () => { if (session) today.push({ ...session, id: Math.random(), client_name: clients.find((c) => c.id === session.client_id)?.name }); session = null; emit('tracker:stopped', {}); return changed(); },
  'tracker:note': (a) => { session.task_note = a; return changed(); },
  'tracker:resume': () => { session.pause_reason = null; return changed(); },
};
export const call = async (name, args) => { await new Promise((r) => setTimeout(r, 120)); return answers[name]?.(args) ?? null; };
window.demo = { emit, idle: () => { session.pause_reason = 'idle'; changed(); } };
