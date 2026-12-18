import { useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';

const pad = (n) => String(n).padStart(2, '0');

export function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

export function shortTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return s > 0 && m === 0 ? '<1m' : `${m}m`;
}

// The running seconds live outside React state. Only the few components that
// show time re-render each second; the rest of the screen stays still.
let seconds = 0;
const watchers = new Set();
export const liveClock = {
  get: () => seconds,
  set(next) {
    if (next === seconds) return;
    seconds = next;
    watchers.forEach((fn) => fn());
  },
};
const subscribe = (fn) => { watchers.add(fn); return () => watchers.delete(fn); };
export const useLiveSeconds = () => useSyncExternalStore(subscribe, () => seconds);
/** Same, but only re-renders once a minute. */
export const useLiveMinutes = () => useSyncExternalStore(subscribe, () => seconds - (seconds % 60));

/** Cross-fade to the next screen instead of snapping to it. */
export function crossFade(update) {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!document.startViewTransition || still || document.hidden) return update();
  return document.startViewTransition(() => flushSync(update));
}

export function setTheme(theme) {
  document.documentElement.dataset.theme = theme || 'cinematic';
}

// ---- Clients and work types ------------------------------------------------

export const WORK_TYPES = {
  tracker: 'Tracker',
  manual: 'Manual',
  fixed: 'Fixed',
  outside_of_upwork: 'Outside Upwork',
  office_work: 'Office work',
  test_task: 'Test task',
  upwork_bidding: 'Upwork bidding',
};

/** Work without a client. Negative ids can never clash with a real client. */
export const INTERNAL = [
  { id: -1, name: 'Office Work', work_type: 'office_work', internal: true },
  { id: -2, name: 'Test Task', work_type: 'test_task', internal: true },
  { id: -3, name: 'Upwork Bidding', work_type: 'upwork_bidding', internal: true },
];

/** The kinds of entry a client allows. Upwork clients choose Tracker or Manual. */
export function workTypesFor(client) {
  if (!client) return [];
  return client.work_type in WORK_TYPES && !['tracker', 'manual'].includes(client.work_type)
    ? [client.work_type]
    : ['tracker', 'manual'];
}

/** Which client a saved session belongs to, including internal work. */
export function clientOf(session, clients) {
  if (!session) return null;
  if (session.client_id) return clients.find((c) => c.id === session.client_id) || null;
  return INTERNAL.find((c) => c.work_type === session.work_type) || null;
}

/**
 * Sessions stopped on this PC keep their own total until the server confirms
 * them, so stopping while offline never makes the day's total drop.
 */
export function withUnconfirmed(sessions, stopped) {
  const confirmed = new Set(sessions.filter((s) => s.status === 'stopped').map((s) => s.id));
  const own = stopped.filter((s) => !confirmed.has(s.id));
  const ids = new Set(own.map((s) => s.id));
  return [...sessions.filter((s) => !ids.has(s.id)), ...own.map((s) => ({ ...sessions.find((x) => x.id === s.id), ...s }))];
}

/**
 * Today's sessions as one row per client, newest first, so switching back and
 * forth adds up instead of making a long repeating list.
 */
export function todayRows(sessions, live, clients) {
  const all = sessions.filter((s) => s.id !== live?.id);
  if (live) all.push({ ...sessions.find((s) => s.id === live.id), ...live, live: true });
  const rows = new Map();
  for (const s of all) {
    const key = s.client_id ? `c${s.client_id}` : `w${s.work_type || ''}`;
    const at = Date.parse(s.started_at) || 0;
    const row = rows.get(key) || { key, saved: 0, count: 0, at: -1, live: false };
    row.count += 1;
    if (s.live) row.live = true; else row.saved += Number(s.total_seconds || 0);
    if (at >= row.at) {
      const client = clientOf(s, clients);
      Object.assign(row, {
        at,
        client_id: s.client_id || client?.id || null,
        name: s.client_name || client?.name || s.task_note || 'Other work',
        profile: s.upwork_profile_name || client?.upwork_profile_name,
        work_type: s.work_type,
        task_note: s.task_note,
      });
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.live - a.live || b.at - a.at);
}
