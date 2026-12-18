import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { call, win } from './bridge.js';
import { clockText, shortTime, useLiveMinutes, useLiveSeconds, WORK_TYPES } from './lib.js';

const DAY_GOAL = 8 * 3600;

const PATHS = {
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  minimize: 'M6 12h12',
  maximize: 'M7 7h10v10H7z',
  mini: 'M4 5h16v14H4zM12 12h6v5h-6z',
  expand: 'M14 5h5v5M19 5l-6 6M10 19H5v-5M5 19l6-6',
  stop: 'M8 8h8v8H8z',
  play: 'M9 7l8 5-8 5z',
  close: 'M7 7l10 10M17 7L7 17',
  chevron: 'M7 10l5 5 5-5',
  search: 'M11 5a6 6 0 1 0 0 12a6 6 0 1 0 0-12M16 16l4 4',
  eye: 'M2.5 12C4 7.8 7.7 5 12 5s8 2.8 9.500 7c-1.500 4.200-5.200 7-9.500 7s-8-2.800-9.500-7M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
  eyeOff: 'M3 3l18 18M10.600 6.100A9.600 9.600 0 0 1 12 6c4.300 0 8 2.500 9.500 6a11 11 0 0 1-2.700 3.700M6.300 7.700A10.800 10.800 0 0 0 2.500 12c1.500 3.500 5.200 6 9.500 6a10 10 0 0 0 4.200-.9M10 10.200a3 3 0 0 0 4 4',
};

export function Icon({ name, size = 18 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Sparking Asia's crystal and bolt, simplified to read at 18 pixels. */
function Mark() {
  return (
    <svg className="mark" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2L22 21H2z" fill="#22a55a" />
      <path d="M15.500 5L7 14.500h4.300L9 21.500l8.500-9.500h-4.300z" fill="#ffc53d" />
    </svg>
  );
}

export function TitleBar({ sync, onSettings, onMini }) {
  return (
    <header className="titlebar" data-tauri-drag-region>
      <Mark />
      <span className="app-name" data-tauri-drag-region>SA Track</span>
      <span className="grow" data-tauri-drag-region />
      {sync && <span className={`sync ${sync.tone}`} title={sync.detail}><i />{sync.text}</span>}
      {onMini && <button className="chrome" onClick={onMini} aria-label="Mini timer" title="Mini timer: stays above other windows"><Icon name="mini" /></button>}
      {onSettings && <button className="chrome" onClick={onSettings} aria-label="Settings"><Icon name="settings" /></button>}
      <button className="chrome" onClick={win.minimize} aria-label="Minimize"><Icon name="minimize" size={16} /></button>
      <button className="chrome" onClick={win.toggle} aria-label="Maximize"><Icon name="maximize" size={16} /></button>
      <button className="chrome quit" onClick={win.close} aria-label="Close"><Icon name="close" size={16} /></button>
    </header>
  );
}

// ---- The clock -------------------------------------------------------------

/** One digit. The old one slides out while the new one slides in. */
const Digit = memo(function Digit({ value }) {
  const previous = useRef(value);
  const old = previous.current;
  useEffect(() => { previous.current = value; }, [value]);
  return (
    <span className="digit">
      <span key={value} className={old === value ? '' : 'in'}>{value}</span>
      {old !== value && <span key={`old${old}`} className="out">{old}</span>}
    </span>
  );
});

export function BigClock({ saved }) {
  const text = clockText(saved + useLiveSeconds());
  return (
    <div className="clock" role="timer" aria-label={`Tracked today ${text}`}>
      {[...text].map((c, i) => (c === ':' ? <span key={i} className="colon">:</span> : <Digit key={i} value={c} />))}
    </div>
  );
}

/** Small timer that stays above other windows. Drag it anywhere. */
export function Mini({ saved, title, detail, action, busy, onExpand }) {
  return (
    <main className="mini" data-tauri-drag-region>
      <div className="mini-text" data-tauri-drag-region>
        <BigClock saved={saved} />
        <p className="state" title={detail} data-tauri-drag-region><i /><span>{title}</span></p>
      </div>
      {action && <button className="mini-button" disabled={busy} onClick={action.run} aria-label={action.label} title={action.label}><Icon name={action.icon} size={22} /></button>}
      <button className="chrome" onClick={onExpand} aria-label="Full window" title="Full window"><Icon name="expand" /></button>
    </main>
  );
}

/** What is being worked on. Click to change it while the clock runs. */
export function NoteLine({ note, onSave }) {
  const [text, setText] = useState(note || '');
  const cancelled = useRef(false);
  useEffect(() => setText(note || ''), [note]);
  const done = () => {
    const next = text.trim();
    if (!cancelled.current && next && next !== note) onSave(next); else setText(note || '');
    cancelled.current = false;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') cancelled.current = true;
    if (e.key === 'Escape' || e.key === 'Enter') e.currentTarget.blur();
  };
  return <input className="note-line" value={text} maxLength={1000} aria-label="What you are working on" title="Click to change" onChange={(e) => setText(e.target.value)} onBlur={done} onKeyDown={onKey} />;
}

/** Keeps the taskbar and tray text up to date, once a minute. Draws nothing. */
export function Glance({ saved, state, name, canResume, running }) {
  const total = shortTime(saved + useLiveMinutes());
  const text = { tracking: `${total} · ${name}`, paused: `Paused · ${total} · ${name}`, break: `On break · ${total} today`, ready: `SA Track · ${total} today` }[state];
  useEffect(() => { call('app:glance', { text, resume: canResume, stop: running }).catch(() => {}); }, [text, canResume, running]);
  return null;
}

/** Progress through an eight-hour day, with a mark for each hour. */
export function DayLine({ saved }) {
  const total = saved + useLiveMinutes();
  const left = DAY_GOAL - total;
  return (
    <div className="dayline">
      <div className="dayline-track">
        <div className="dayline-fill" style={{ transform: `scaleX(${Math.min(1, total / DAY_GOAL)})` }} />
        <div className="dayline-head" style={{ transform: `translateX(${Math.min(1, total / DAY_GOAL) * 100}%)` }}><i /></div>
      </div>
      <div className="dayline-hours" aria-hidden="true">{[0, 2, 4, 6, 8].map((h) => <span key={h}>{h}h</span>)}</div>
      <p className="dayline-note">{left > 0 ? `${shortTime(left)} to a full 8-hour day` : `Full day done, ${shortTime(-left)} over`}</p>
    </div>
  );
}

export function SessionTime() { return <span className="num">{clockText(useLiveSeconds())}</span>; }

// ---- Choosing a client -----------------------------------------------------

export function ClientPicker({ clients, value, onChange, disabled }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef(null);
  const list = useRef(null);
  const selected = clients.find((c) => c.id === value);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? clients.filter((c) => `${c.name} ${c.upwork_profile_name || ''}`.toLowerCase().includes(q)) : clients;
  }, [clients, query]);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e) => { if (!root.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useEffect(() => { list.current?.children[active]?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const toggle = () => { setQuery(''); setActive(0); setOpen(!open); };
  const pick = (client) => {
    onChange(client.id);
    setOpen(false);
    root.current?.querySelector('button')?.focus();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') setOpen(false);
    else if (e.key === 'ArrowDown') setActive((i) => Math.min(i + 1, found.length - 1));
    else if (e.key === 'ArrowUp') setActive((i) => Math.max(i - 1, 0));
    else if (e.key === 'Enter') { if (found[active]) pick(found[active]); } else return;
    e.preventDefault();
  };

  return (
    <div className="picker" ref={root}>
      <button type="button" className={`field picker-button ${selected ? '' : 'empty'}`} onClick={toggle} disabled={disabled} aria-haspopup="listbox" aria-expanded={open}>
        <span>{selected ? selected.name : 'Choose a client'}</span>
        <Icon name="chevron" />
      </button>
      {open && (
        <div className="pop" onKeyDown={onKey}>
          <label className="pop-search">
            <Icon name="search" size={16} />
            <input autoFocus value={query} placeholder="Search clients or profiles" onChange={(e) => { setQuery(e.target.value); setActive(0); }} />
          </label>
          <div className="pop-list" role="listbox" ref={list}>
            {found.slice(0, 200).map((c, i) => (
              <button type="button" role="option" aria-selected={c.id === value} key={c.id} className={i === active ? 'on' : ''} onPointerMove={() => setActive(i)} onClick={() => pick(c)}>
                <span>{c.name}</span>
                <small>{c.internal ? 'No client' : c.upwork_profile_name}</small>
              </button>
            ))}
            {!found.length && <p className="quiet">No client matches “{query}”.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Shift, week and today -------------------------------------------------

const SHIFT = {
  clock_in: ['working', 'Clocked in'],
  break_end: ['working', 'Clocked in'],
  break_start: ['break', 'On break'],
  clock_out: ['off', 'Clocked out'],
};
const ACTIONS = { clock_in: 'Clock in', break_start: 'Start break', break_end: 'End break', clock_out: 'Clock out' };

export function Shift({ clock, busy, onAct }) {
  const [sure, setSure] = useState(false);
  const [tone, label] = SHIFT[clock.last_action] || ['off', 'Not started'];
  useEffect(() => {
    if (!sure) return undefined;
    const t = setTimeout(() => setSure(false), 4000);
    return () => clearTimeout(t);
  }, [sure]);

  const press = (type) => {
    // Clocking out closes the day, so it takes a second press.
    if (type === 'clock_out' && !sure) { setSure(true); return; }
    setSure(false);
    onAct(type);
  };
  return (
    <section className="card shift">
      <h2>Shift</h2>
      <p className={`shift-now ${tone}`}><i />{label}</p>
      <div className="shift-actions">
        {(clock.available || []).map((type) => (
          <button type="button" key={type} className={`button ${type === 'clock_out' && sure ? 'danger' : ''}`} disabled={busy} onClick={() => press(type)}>
            {type === 'clock_out' && sure ? 'Press again to clock out' : ACTIONS[type]}
          </button>
        ))}
      </div>
    </section>
  );
}

export function Week({ days }) {
  const live = useLiveMinutes();
  const total = (d) => Number(d.total_seconds || 0) + (d.is_today ? live : 0);
  const top = Math.max(DAY_GOAL, ...days.map(total));
  const sum = days.reduce((n, d) => n + total(d), 0);
  return (
    <section className="card week">
      <h2>Last 7 days <b className="num">{shortTime(sum)}</b></h2>
      <div className="bars">
        {days.map((d) => (
          <div key={d.date} className={d.is_today ? 'bar today' : 'bar'} title={`${d.weekday}: ${shortTime(total(d))}`}>
            <b className="num">{total(d) ? (total(d) / 3600).toFixed(1) : ''}</b>
            <div><i style={{ transform: `scaleY(${total(d) / top})` }} /></div>
            <span>{d.weekday}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function RowTime({ row }) {
  const live = useLiveMinutes();
  return <b className="num">{shortTime(row.saved + (row.live ? live : 0))}</b>;
}

export const Today = memo(function Today({ rows, paused, canSwitch, onSwitch }) {
  return (
    <section className="today">
      <h2>Today</h2>
      {!rows.length && <p className="quiet">Nothing tracked yet. Your work shows up here as you go.</p>}
      {rows.map((row) => {
        const open = canSwitch && !row.live && row.client_id;
        return (
          <button type="button" key={row.key} className={`row ${row.live ? 'live' : ''}`} disabled={!open} onClick={() => onSwitch(row)}>
            <i className="row-dot" />
            <span className="row-name">{row.name}</span>
            <span className="row-note">{row.task_note}</span>
            <span className="row-meta">
              {[WORK_TYPES[row.work_type], row.profile, row.count > 1 && `${row.count} sessions`].filter(Boolean).join(' · ')}
            </span>
            <span className="row-hint">{row.live ? (paused ? 'Paused' : 'Tracking') : 'Continue'}</span>
            <RowTime row={row} />
          </button>
        );
      })}
    </section>
  );
});

export function Notice({ notice, onClose }) {
  return (
    <div className={`notice ${notice ? 'show' : ''} ${notice?.tone || ''}`} role="status">
      <span>{notice?.text}</span>
      <button type="button" onClick={onClose} aria-label="Dismiss" tabIndex={notice ? 0 : -1}><Icon name="close" size={16} /></button>
    </div>
  );
}
