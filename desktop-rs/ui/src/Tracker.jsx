import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { call, on } from './bridge.js';
import { clientOf, crossFade, INTERNAL, liveClock, setTheme, todayRows, withUnconfirmed, WORK_TYPES, workTypesFor } from './lib.js';
import { BigClock, ClientPicker, DayLine, Glance, Icon, Mini, NoteLine, Notice, SessionTime, Shift, TitleBar, Today, Week } from './parts.jsx';

const EMPTY = { running: false, paused: false, session: null, online: true, pending: {}, settings: {} };

export default function Tracker({ user, server, onLogout }) {
  const [status, setStatus] = useState(EMPTY);
  const [clients, setClients] = useState(INTERNAL);
  const [loaded, setLoaded] = useState([]);
  const [stopped, setStopped] = useState([]);
  const [week, setWeek] = useState([]);
  const [recent, setRecent] = useState([]);
  const [clock, setClock] = useState(null);
  const [form, setForm] = useState({ client_id: null, work_type: '', task_note: '' });
  const [prefs, setPrefs] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mini, setMini] = useState(false);
  const autoStarted = useRef(false);
  const lastStart = `lastStart:${user?.id}`;

  const { running, paused, session } = status;
  const say = useCallback((text, tone = 'info') => setNotice(text ? { text, tone } : null), []);
  const current = useRef(null);
  const take = useCallback((next) => {
    const last = current.current;
    if (last && last.id !== next.session?.id) {
      const done = { ...last, total_seconds: liveClock.get() };
      setStopped((all) => [...all.filter((s) => s.id !== done.id), done]);
    }
    current.current = next.session;
    liveClock.set(next.session?.total_seconds ?? 0);
    setStatus(next);
  }, []);

  // ---- Mini timer ----

  const showMini = (small) => call('app:mini', small).then(() => setMini(small)).catch((e) => say(e.message, 'error'));
  // Signing out, or being signed out, needs the full window.
  useEffect(() => () => { call('app:mini', false).catch(() => {}); }, []);

  // ---- Loading and staying up to date ----

  const loadClock = useCallback(() => call('clock:status').then(setClock).catch(() => {}), []);
  const loadDay = useCallback(() => Promise.allSettled([
    call('meta:today').then((r) => setLoaded(r || [])),
    call('meta:week').then((r) => setWeek(r || [])),
    call('meta:recent').then((r) => setRecent(r || [])),
  ]), []);
  const loadClients = useCallback(() => call('meta:clients').then((r) => setClients([...INTERNAL, ...(r || [])])), []);

  useEffect(() => {
    call('tracker:status').then(take);
    call('prefs:get').then(setPrefs);
    loadClients().catch((e) => say(`Could not load your clients. ${e.message}`, 'error'));
    loadDay();
    loadClock();
    const refresh = () => { loadClock(); loadDay(); };
    const offs = [
      on('tracker:changed', take),
      on('tracker:tick', liveClock.set),
      on('tracker:stopped', loadDay),
      on('tracker:notice', (n) => say(n.text, n.tone)),
      on('clock:changed', loadClock),
    ];
    window.addEventListener('focus', refresh);
    const timers = [setInterval(loadClock, 60_000), setInterval(loadDay, 300_000)];
    return () => {
      offs.forEach((off) => off());
      window.removeEventListener('focus', refresh);
      timers.forEach(clearInterval);
      liveClock.set(0);
    };
  }, []);

  // Back online after starting offline: fetch what could not be loaded.
  useEffect(() => {
    if (status.online && clients.length === INTERNAL.length) loadClients().catch(() => {});
    if (status.online && !clock) loadClock();
  }, [status.online]);

  useEffect(() => {
    if (!notice || notice.tone === 'error') return undefined;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // "Start" links on the website fill in the form. They never start tracking.
  useEffect(() => {
    const fill = (link) => link && (showMini(false), setForm((f) => {
      const client = clients.find((c) => c.id === link.client_id);
      return { client_id: client?.id ?? f.client_id, work_type: client ? workTypesFor(client)[0] : f.work_type, task_note: link.task_note || f.task_note };
    }));
    if (clients.length > INTERNAL.length) call('app:link').then(fill).catch(() => {});
    return on('deeplink', fill);
  }, [clients]);

  // ---- What can be done right now ----

  const onBreak = clock?.last_action === 'break_start';
  const working = ['clock_in', 'break_end'].includes(clock?.last_action);
  const selected = clients.find((c) => c.id === form.client_id);
  const types = workTypesFor(selected);
  const workType = types.includes(form.work_type) ? form.work_type : types[0];
  const runningClient = clientOf(session, clients);

  const attempt = async (work) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try { await work(); } catch (e) { say(e.message, 'error'); } finally { setBusy(false); }
  };

  const begin = async (client, work_type, task_note) => {
    if (status.running) take(await call('tracker:stop', {}));
    setForm({ client_id: client.id, work_type, task_note });
    take(await call('tracker:start', {
      client_id: client.internal ? null : client.id,
      upwork_profile_id: client.upwork_profile_id || null,
      work_type,
      task_note,
    }));
    try { localStorage.setItem(lastStart, JSON.stringify({ client_id: client.id, work_type, task_note })); } catch { /* not essential */ }
    loadDay();
    loadClock();
  };

  const start = (e) => {
    e.preventDefault();
    const note = form.task_note.trim();
    if (!selected) return say('Choose a client first.', 'warn');
    if (!note) return say('Add a short note about what you are working on.', 'warn');
    return attempt(() => begin(selected, workType, note));
  };

  /** Continue a client from the list or the quick buttons, in one press. */
  const switchTo = (client_id, work_type, task_note) => {
    const client = clients.find((c) => c.id === client_id);
    if (!client) return say('That client is no longer active. Choose another one.', 'warn');
    const allowed = workTypesFor(client);
    return attempt(() => begin(client, allowed.includes(work_type) ? work_type : allowed[0], task_note?.trim() || 'Continued work'));
  };

  const act = (type) => attempt(async () => {
    setClock(await call('clock:act', type));
    if (type === 'break_end' && running) say('Break over. Press Resume when you are ready to continue.', 'info');
  });

  useEffect(() => {
    if (autoStarted.current || !prefs?.autoStartTracking || running || !working || clients.length === INTERNAL.length) return;
    autoStarted.current = true;
    let last = null;
    try { last = JSON.parse(localStorage.getItem(lastStart)); } catch { /* nothing saved */ }
    if (last && clients.some((c) => c.id === last.client_id)) switchTo(last.client_id, last.work_type, last.task_note);
  }, [prefs, clients, working, running]);

  const logout = () => attempt(async () => {
    await call('auth:logout');
    onLogout();
  });

  // ---- Screen ----

  const sessions = useMemo(() => withUnconfirmed(loaded, stopped), [loaded, stopped]);
  const saved = useMemo(() => sessions.reduce((n, s) => (s.id === session?.id ? n : n + Number(s.total_seconds || 0)), 0), [sessions, session?.id]);
  const rows = useMemo(() => todayRows(sessions, session, clients), [sessions, session?.id, session?.task_note, clients]);
  const state = !running ? (onBreak ? 'break' : 'ready') : !paused ? 'tracking' : onBreak ? 'break' : 'paused';
  const heading = { tracking: 'Tracking', paused: session?.pause_reason === 'idle' ? 'Paused while you are away' : 'Paused, press Resume to continue', break: 'On a break', ready: working ? 'Ready when you are' : 'Tracked today' }[state];
  const canSwitch = !busy && working && !(running && onBreak);

  const others = recent.filter((r) => r.client_id !== session?.client_id);

  const waiting = Object.values(status.pending || {}).reduce((a, b) => a + b, 0);
  const sync = !status.online
    ? { tone: 'warn', text: 'Offline', detail: `${waiting} items are saved on this PC and will be sent when you are back online.` }
    : waiting > 3 ? { tone: 'info', text: `Sending ${waiting}`, detail: 'Uploading saved work.' } : { tone: 'good', text: 'Up to date', detail: 'Everything has been sent.' };

  const resume = () => attempt(async () => take(await call('tracker:resume')));
  const stop = () => attempt(async () => take(await call('tracker:stop', {})));
  const name = runningClient?.name || 'Tracking';
  const saveNote = (text) => attempt(async () => {
    take(await call('tracker:note', text));
    setForm((f) => ({ ...f, task_note: text }));
  });
  const glance = <Glance {...{ saved, state, name, running }} canResume={paused && !onBreak} />;

  if (mini) {
    const problem = ['error', 'warn'].includes(notice?.tone) && notice.text;
    const action = !running ? null
      : !paused ? { icon: 'stop', label: 'Stop tracking', run: stop }
        : onBreak ? { icon: 'play', label: 'End break', run: () => act('break_end') } : { icon: 'play', label: 'Resume tracking', run: resume };
    return (
      <div className="app" data-state={state}>
        {glance}
        <Mini {...{ saved, action, busy }} title={problem || (state === 'tracking' ? name : state === 'break' ? 'On a break' : running ? `Paused · ${name}` : 'Not tracking')} detail={problem || session?.task_note} onExpand={() => showMini(false)} />
      </div>
    );
  }

  return (
    <div className="app" data-state={state}>
      {glance}
      <TitleBar sync={sync} onMini={() => showMini(true)} onSettings={() => setSettingsOpen(true)} />
      <main className="board">
        <section className="stage">
          <p className="state"><i />{heading}</p>
          <BigClock saved={saved} />
          <DayLine saved={saved} />

          {running ? (
            <div className="now" key="now">
              <div className="now-text">
                <strong>{name}</strong>
                <NoteLine note={session.task_note} onSave={saveNote} />
                <small>{WORK_TYPES[session.work_type]} · this session <SessionTime /> · activity <span className="num">{session.activity_percent}%</span></small>
              </div>
              {paused && (onBreak
                ? <button className="button primary" disabled={busy} onClick={() => act('break_end')}>End break</button>
                : <button className="button primary" disabled={busy} onClick={resume}>Resume</button>)}
              <button className={paused ? 'button' : 'button primary'} disabled={busy} onClick={stop}>Stop</button>
            </div>
          ) : (
            <form className="now" key="form" onSubmit={start}>
              <ClientPicker clients={clients} value={form.client_id} disabled={busy} onChange={(id) => setForm((f) => ({ ...f, client_id: id, work_type: '' }))} />
              <input className="field note" value={form.task_note} maxLength={1000} placeholder="What are you working on?" aria-label="What are you working on?" onChange={(e) => setForm((f) => ({ ...f, task_note: e.target.value }))} />
              {types.length > 1 && (
                <div className="pills" role="radiogroup" aria-label="Upwork work type">
                  {types.map((t) => <button type="button" role="radio" aria-checked={t === workType} key={t} onClick={() => setForm((f) => ({ ...f, work_type: t }))}>{WORK_TYPES[t]}</button>)}
                </div>
              )}
              {onBreak ? <button type="button" className="button primary" disabled={busy} onClick={() => act('break_end')}>End break</button>
                : working ? <button className="button primary" disabled={busy}>Start tracking</button>
                  : <button type="button" className="button primary" disabled={busy || !clock} onClick={() => act('clock_in')}>Clock in</button>}
            </form>
          )}
        </section>

        <aside className="side">
          <Shift clock={clock || { available: [] }} busy={busy} onAct={act} />
          {week.length > 0 && <Week days={week} />}
        </aside>

        <div className="below">
          {others.length > 0 && (
            <nav className="quick" aria-label={running ? 'Switch client' : 'Quick start'}>
              <h2>{running ? 'Switch to' : 'Quick start'}</h2>
              {others.map((r) => (
                <button type="button" key={r.client_id} className="chip" disabled={!canSwitch} title={working ? r.last_task_note : 'Clock in first'} onClick={() => switchTo(r.client_id, r.last_work_type, r.last_task_note)}>{r.client_name}</button>
              ))}
            </nav>
          )}
          <Today rows={rows} paused={paused} canSwitch={canSwitch} onSwitch={(r) => switchTo(r.client_id, r.work_type, r.task_note)} />
        </div>
      </main>
      <Notice notice={notice} onClose={() => setNotice(null)} />
      <Settings open={settingsOpen} onClose={() => setSettingsOpen(false)} {...{ user, server, prefs, setPrefs, running, busy, logout, say }} team={status.settings} />
    </div>
  );
}

const THEMES = { cinematic: 'Ember', light: 'Daylight', midnight: 'Midnight' };

function Switch({ label, hint, on: value, onChange }) {
  return (
    <button type="button" className="switch" role="switch" aria-checked={!!value} onClick={() => onChange(!value)}>
      <span>{label}{hint && <small>{hint}</small>}</span><i />
    </button>
  );
}

function Settings({ open, onClose, user, server, prefs, setPrefs, team = {}, running, busy, logout, say }) {
  const [startup, setStartup] = useState(false);
  const [version, setVersion] = useState('');
  const [sure, setSure] = useState(false);
  const panel = useRef(null);

  useEffect(() => { call('app:version').then(setVersion).catch(() => {}); }, []);
  useEffect(() => {
    if (!open) { setSure(false); return undefined; }
    call('startup:get').then(setStartup).catch(() => {});
    panel.current?.focus();
    const esc = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);

  if (!prefs) return null;
  const save = (patch) => call('prefs:set', patch).then(setPrefs).catch((e) => say(e.message, 'error'));
  const theme = prefs.theme in THEMES ? prefs.theme : 'cinematic';
  const perHour = team.screenshots_per_hour ?? Math.round(3600 / (team.screenshot_interval_max_seconds || 600));
  const facts = [
    ['Screenshots', team.capture_enabled === false || !perHour ? 'Off' : `${perHour} an hour`],
    ['Pauses when idle', Number(team.auto_pause_minutes) > 0 ? `After ${team.auto_pause_minutes} min` : 'Off'],
    ['Weekly limit', team.weekly_time_limit_hours ? `${team.weekly_time_limit_hours} hours` : 'None'],
    ['Activity level', team.activity_tracking_enabled === false ? 'Off' : 'On'],
    ['Apps and websites', team.app_url_tracking_enabled === false ? 'Off' : 'On'],
  ];

  return (
    <div className={`drawer ${open ? 'open' : ''}`} inert={!open}>
      <div className="scrim" onClick={onClose} />
      <aside ref={panel} tabIndex={-1} aria-label="Settings">
        <header><h1>Settings</h1><button type="button" className="chrome" onClick={onClose} aria-label="Close settings"><Icon name="close" /></button></header>

        <h2>Look</h2>
        <div className="themes">
          {Object.entries(THEMES).map(([id, name]) => (
            <button type="button" key={id} data-theme={id} aria-pressed={theme === id} onClick={() => { crossFade(() => setTheme(id)); save({ theme: id }); }}><i />{name}</button>
          ))}
        </div>

        <h2>This PC</h2>
        <Switch label="Open when Windows starts" on={startup} onChange={(v) => call('startup:set', v).then(setStartup).catch((e) => say(e.message, 'error'))} />
        <Switch label="Start tracking when the app opens" hint="Continues your last client once you are clocked in" on={prefs.autoStartTracking} onChange={(v) => save({ autoStartTracking: v })} />
        <Switch label="Hide to the tray when minimized" on={prefs.minimizeToTray} onChange={(v) => save({ minimizeToTray: v })} />
        <Switch label="Tell me before pausing for inactivity" on={prefs.idleNotifications !== false} onChange={(v) => save({ idleNotifications: v })} />
        <Switch label="Remind me if I forget to track" hint="When you are clocked in and working but the timer is not running" on={prefs.remindToTrack !== false} onChange={(v) => save({ remindToTrack: v })} />
        <Switch label="Tell me when a screenshot is taken" on={prefs.notifyScreenshot ?? team.notify_on_screenshot} onChange={(v) => save({ notifyScreenshot: v })} />

        <h2>Set by your admin</h2>
        <dl>{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>

        <footer>
          <p>{user?.name}<small>{server?.replace(/^https?:\/\//, '')} · version {version}</small></p>
          <button type="button" className="button" onClick={() => call('app:website').catch((e) => say(e.message, 'error'))}>Open website</button>
          <button type="button" className={`button ${sure ? 'danger' : ''}`} disabled={busy} onClick={() => (running && !sure ? setSure(true) : logout())}>{sure ? 'Stop tracking and sign out' : 'Sign out'}</button>
        </footer>
      </aside>
    </div>
  );
}
