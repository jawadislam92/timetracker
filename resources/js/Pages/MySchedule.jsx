import { useMemo, useState } from 'react';
import AuthenticatedLayout from '../Layouts/AuthenticatedLayout';
import { Head, useForm, usePage, router } from '@inertiajs/react';
import PageHeader from '../Components/Layout/PageHeader';
import PageShell from '../Components/Layout/PageShell';
import { CalendarClock, CalendarRange, Clock, Trash2, Info, Send, X } from 'lucide-react';

const DAYS = [
    ['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun'],
];

// "14:00" -> "2:00 PM"
export function prettyTime(hhmm) {
    if (!hhmm) return null;
    const [h, m] = hhmm.split(':').map(Number);
    const period = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function prettyHours(hours) {
    if (hours === null || hours === undefined || hours === '') return null;
    const n = Number(hours);
    if (Number.isNaN(n)) return null;
    const h = Math.floor(n);
    const mins = Math.round((n - h) * 60);
    return mins ? `${h}h ${mins}m` : `${h}h`;
}

function addDays(ymd, n) {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

const SOURCE = {
    usual: { label: 'Usual', cls: 'bg-slate-800 text-slate-400' },
    week: { label: 'Timetable', cls: 'bg-sky-500/15 text-sky-300' },
    day: { label: 'Day change', cls: 'bg-orange-500/15 text-orange-300' },
};

export const STATUS = {
    pending: { label: 'Waiting for approval', cls: 'bg-amber-500/15 text-amber-300' },
    approved: { label: 'Approved', cls: 'bg-emerald-500/15 text-emerald-300' },
    rejected: { label: 'Rejected', cls: 'bg-red-500/15 text-red-300' },
    cancelled: { label: 'Cancelled', cls: 'bg-slate-800 text-slate-400' },
};

const inputClass =
    'w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2.5 text-sm text-white placeholder-slate-500 focus:border-orange-500 focus:ring-2 focus:ring-orange-500/30 focus:outline-none';
const card = 'rounded-2xl border border-slate-800 bg-slate-900/60 p-5';

export function StartsList({ starts, usual, compareTo }) {
    return (
        <div className="grid grid-cols-7 gap-1.5 text-center">
            {DAYS.map(([key, label]) => {
                const v = starts?.[key];
                const changed = compareTo && (v || usual) !== (compareTo[key] || usual);
                return (
                    <div key={key} className={`rounded-lg px-1 py-2 ${v ? 'bg-sky-500/10' : 'bg-slate-950/40'} ${changed ? 'ring-1 ring-orange-400/60' : ''}`}>
                        <p className="text-[10px] uppercase tracking-wide text-slate-500">{label}</p>
                        <p className={`mt-0.5 text-xs font-semibold tabular-nums ${v ? 'text-white' : 'text-slate-500'}`}>
                            {v ? prettyTime(v) : 'Usual'}
                        </p>
                    </div>
                );
            })}
        </div>
    );
}

export default function MySchedule({
    auth, subject = null, requests = [], isSelf = true, canManage = false, canEditDirect = false,
    canRequest = false, people = [], available = true, daysBack = 7,
}) {
    const flash = usePage().props?.flash || {};
    const today = subject?.today || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
    const direct = canEditDirect;
    const minDate = direct ? undefined : addDays(today, -daysBack);
    const usual = subject?.standing?.start_time;
    const current = subject?.timetables?.find((t) => t.is_current && !t.is_empty);
    const [mode, setMode] = useState('week');

    const emptyStarts = useMemo(() => Object.fromEntries(DAYS.map(([k]) => [k, current?.starts?.[k] || ''])), [current]);

    const weekForm = useForm({ user_id: subject?.id, type: 'week', date: today, effective_from: today, starts: emptyStarts, reason: '' });
    const dayForm = useForm({ user_id: subject?.id, type: 'day', date: today, shift_start_time: usual || '', shift_hours: '', reason: '' });

    const submitWeek = (e) => {
        e.preventDefault();
        const starts = Object.fromEntries(Object.entries(weekForm.data.starts).map(([k, v]) => [k, v || null]));
        weekForm.transform((d) => ({ ...d, starts, date: d.effective_from }));
        weekForm.post(direct ? route('shift-timetables.store') : route('shift-requests.store'), {
            preserveScroll: true,
            onSuccess: () => weekForm.setData('reason', ''),
        });
    };

    const submitDay = (e) => {
        e.preventDefault();
        dayForm.transform((d) => ({ ...d, shift_hours: d.shift_hours === '' ? null : d.shift_hours }));
        dayForm.post(direct ? route('shift-overrides.store') : route('shift-requests.store'), {
            preserveScroll: true,
            onSuccess: () => dayForm.setData('reason', ''),
        });
    };

    const removeDay = (id) => {
        if (!confirm('Remove this day change? The timetable or usual start applies again.')) return;
        router.delete(route('shift-overrides.destroy', id), { preserveScroll: true });
    };

    const endTimetable = () => {
        const from = prompt('End the timetable from which date? (YYYY-MM-DD). The usual start applies from that day.', today);
        if (!from) return;
        const starts = Object.fromEntries(DAYS.map(([k]) => [k, null]));
        router.post(route('shift-timetables.store'), { user_id: subject.id, effective_from: from, starts, reason: 'Timetable ended' }, { preserveScroll: true });
    };

    const cancelRequest = (id) => {
        if (!confirm('Withdraw this request?')) return;
        router.post(route('shift-requests.cancel', id), {}, { preserveScroll: true });
    };

    const pickPerson = (id) => router.get(route('shift-overrides.index'), id ? { user: id } : {}, { preserveScroll: true });

    const title = isSelf ? 'My Schedule' : `${subject?.name ?? 'Schedule'}'s schedule`;
    const prevMonth = (d) => d && d.slice(0, 7) < today.slice(0, 7);

    return (
        <AuthenticatedLayout user={auth.user}>
            <Head title={title} />

            <PageShell>
                <div className="flex flex-wrap items-end justify-between gap-3">
                    <PageHeader
                        title={title}
                        description={direct && !isSelf
                            ? 'Changes you make here apply straight away, with no approval step.'
                            : 'Your start time for each day. If your classes move your start, ask for a weekly timetable or a one-day change.'}
                    />
                    {canManage && (
                        <label className="flex w-full items-center gap-2 text-xs text-slate-400 sm:w-auto">
                            <span className="shrink-0">Person</span>
                            <select
                                value={isSelf ? '' : subject?.id ?? ''}
                                onChange={(e) => pickPerson(e.target.value)}
                                className={`${inputClass} sm:w-64`}
                            >
                                <option value="">{auth.user.is_owner ? 'Choose a person…' : 'Me'}</option>
                                {people.filter((p) => p.id !== auth.user.id).map((p) => (
                                    <option key={p.id} value={p.id}>{p.name}</option>
                                ))}
                            </select>
                        </label>
                    )}
                </div>

                {flash.success && (
                    <div className="rounded-xl border border-emerald-700/40 bg-emerald-900/20 px-4 py-3 text-sm text-emerald-300">{flash.success}</div>
                )}
                {flash.error && (
                    <div className="rounded-xl border border-red-700/40 bg-red-900/20 px-4 py-3 text-sm text-red-300">{flash.error}</div>
                )}
                {!available && (
                    <div className="rounded-xl border border-amber-700/40 bg-amber-900/20 px-4 py-3 text-sm text-amber-300">
                        Timetables and requests switch on after the next database update. One-day changes by HR still work.
                    </div>
                )}

                {!subject ? (
                    <div className={card}><p className="text-sm text-slate-400">Choose a person to see and change their schedule.</p></div>
                ) : (
                    <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                        <div className="space-y-4">
                            {/* The next 7 days, as attendance will judge them */}
                            <section className={card}>
                                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                                    <h2 className="flex items-center gap-2 text-sm font-bold text-white">
                                        <Clock className="h-4 w-4 text-orange-400" /> Next 7 days
                                    </h2>
                                    <p className="text-xs text-slate-400">
                                        Usual start {prettyTime(usual) || 'not set'}
                                        {subject.standing.hours ? ` · ${prettyHours(subject.standing.hours)} a day` : ''}
                                        {` · ${subject.standing.grace_minutes} min grace`}
                                    </p>
                                </div>
                                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                                    {subject.week.map((d) => (
                                        <div key={d.date} className="rounded-xl border border-slate-800 bg-slate-950/40 p-3">
                                            <p className="text-xs text-slate-500">{d.day} · {d.label}</p>
                                            <p className="mt-1 text-sm font-semibold tabular-nums text-white">{prettyTime(d.start) || '—'}</p>
                                            <p className="text-xs tabular-nums text-slate-400">{d.end ? `to ${prettyTime(d.end)}` : ''}</p>
                                            <span className={`mt-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${SOURCE[d.source].cls}`}>
                                                {SOURCE[d.source].label}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                                <p className="mt-3 flex items-start gap-2 text-xs text-slate-400">
                                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                    Only the start moves. Daily hours stay the same, so the expected clock-out moves with it.
                                    A day change beats the timetable, and the timetable beats the usual start.
                                </p>
                            </section>

                            {/* Weekly timetables */}
                            <section className={card}>
                                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                    <h2 className="flex items-center gap-2 text-sm font-bold text-white">
                                        <CalendarRange className="h-4 w-4 text-sky-400" /> Weekly timetable
                                    </h2>
                                    {direct && current && (
                                        <button type="button" onClick={endTimetable} className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-red-500/50 hover:text-red-300">
                                            End timetable
                                        </button>
                                    )}
                                </div>
                                {subject.timetables.length === 0 ? (
                                    <p className="text-sm text-slate-500">No timetable. The usual start applies every day.</p>
                                ) : (
                                    <div className="space-y-3">
                                        {subject.timetables.map((t) => (
                                            <div key={t.id}>
                                                <p className="mb-1.5 text-xs text-slate-400">
                                                    {t.is_current ? 'In force since' : 'Starts'} {t.effective_label}
                                                    {t.is_empty ? ' · ends the timetable (usual start)' : ''}
                                                    {t.reason ? ` · ${t.reason}` : ''}
                                                </p>
                                                {!t.is_empty && <StartsList starts={t.starts} usual={usual} />}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </section>

                            {/* Upcoming one-day changes */}
                            <section className={card}>
                                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold text-white">
                                    <CalendarClock className="h-4 w-4 text-orange-400" /> Upcoming day changes
                                </h2>
                                {subject.overrides.length === 0 ? (
                                    <p className="text-sm text-slate-500">None.</p>
                                ) : (
                                    <ul className="space-y-2">
                                        {subject.overrides.map((o) => (
                                            <li key={o.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/40 px-4 py-3">
                                                <div className="min-w-0">
                                                    <p className="text-sm font-semibold text-white">{o.date_label}</p>
                                                    <p className="text-xs text-slate-400">
                                                        Starts {prettyTime(o.shift_start_time) || 'as usual'}
                                                        {o.shift_hours ? ` · ${prettyHours(o.shift_hours)}` : ''}
                                                        {o.reason ? ` · ${o.reason}` : ''}
                                                    </p>
                                                </div>
                                                {direct && (
                                                    <button type="button" onClick={() => removeDay(o.id)} title="Remove"
                                                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-red-500/10 hover:text-red-400">
                                                        <Trash2 className="h-4 w-4" />
                                                    </button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </section>
                        </div>

                        <div className="space-y-4">
                            {(direct || canRequest) && available && (
                                <section className={card}>
                                    <h2 className="mb-1 flex items-center gap-2 text-sm font-bold text-white">
                                        <Send className="h-4 w-4 text-orange-400" />
                                        {direct ? 'Change the schedule' : 'Ask for a change'}
                                    </h2>
                                    <p className="mb-4 text-xs text-slate-400">
                                        {direct
                                            ? 'Saved straight away and recorded in the audit history.'
                                            : `Your manager or HR approves it. Until then the day is judged on the current time. You can ask for up to ${daysBack} days back.`}
                                    </p>

                                    <div className="mb-4 inline-flex rounded-xl border border-slate-700 p-1 text-xs">
                                        {[['week', 'Weekly timetable'], ['day', 'One day']].map(([k, l]) => (
                                            <button key={k} type="button" onClick={() => setMode(k)}
                                                className={`rounded-lg px-3 py-1.5 font-semibold ${mode === k ? 'bg-orange-500 text-white' : 'text-slate-400 hover:text-white'}`}>
                                                {l}
                                            </button>
                                        ))}
                                    </div>

                                    {mode === 'week' ? (
                                        <form onSubmit={submitWeek} className="space-y-4">
                                            <div>
                                                <label className="mb-1.5 block text-xs font-medium text-slate-400">From</label>
                                                <input type="date" min={minDate} value={weekForm.data.effective_from} required
                                                    onChange={(e) => weekForm.setData('effective_from', e.target.value)} className={inputClass} />
                                                {(weekForm.errors.date || weekForm.errors.effective_from) && (
                                                    <p className="mt-1 text-xs text-red-400">{weekForm.errors.date || weekForm.errors.effective_from}</p>
                                                )}
                                                {prevMonth(weekForm.data.effective_from) && (
                                                    <p className="mt-1 text-xs text-amber-300">This reaches into last month, which payroll may already have used.</p>
                                                )}
                                            </div>
                                            <div>
                                                <p className="mb-1.5 text-xs font-medium text-slate-400">Start time each day (leave blank for the usual {prettyTime(usual) || 'start'})</p>
                                                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                                                    {DAYS.map(([key, label]) => (
                                                        <label key={key} className="block">
                                                            <span className="mb-1 block text-[11px] text-slate-500">{label}</span>
                                                            <div className="flex gap-1">
                                                                <input type="time" value={weekForm.data.starts[key] || ''}
                                                                    onChange={(e) => weekForm.setData('starts', { ...weekForm.data.starts, [key]: e.target.value })}
                                                                    className={`${inputClass} px-2`} />
                                                                {weekForm.data.starts[key] && (
                                                                    <button type="button" title="Use usual start" onClick={() => weekForm.setData('starts', { ...weekForm.data.starts, [key]: '' })}
                                                                        className="shrink-0 rounded-lg px-1 text-slate-500 hover:text-white"><X className="h-3.5 w-3.5" /></button>
                                                                )}
                                                            </div>
                                                        </label>
                                                    ))}
                                                </div>
                                                {weekForm.errors.starts && <p className="mt-1 text-xs text-red-400">{weekForm.errors.starts}</p>}
                                            </div>
                                            <ReasonField form={weekForm} required={!direct} placeholder="e.g. Spring semester classes" />
                                            <SubmitButton processing={weekForm.processing} label={direct ? 'Save timetable' : 'Send request'} />
                                        </form>
                                    ) : (
                                        <form onSubmit={submitDay} className="space-y-4">
                                            <div className="grid gap-3 sm:grid-cols-2">
                                                <div>
                                                    <label className="mb-1.5 block text-xs font-medium text-slate-400">Date</label>
                                                    <input type="date" min={minDate} value={dayForm.data.date} required
                                                        onChange={(e) => dayForm.setData('date', e.target.value)} className={inputClass} />
                                                    {dayForm.errors.date && <p className="mt-1 text-xs text-red-400">{dayForm.errors.date}</p>}
                                                </div>
                                                <div>
                                                    <label className="mb-1.5 block text-xs font-medium text-slate-400">Start time</label>
                                                    <input type="time" value={dayForm.data.shift_start_time} required={!direct}
                                                        onChange={(e) => dayForm.setData('shift_start_time', e.target.value)} className={inputClass} />
                                                    {dayForm.errors.shift_start_time && <p className="mt-1 text-xs text-red-400">{dayForm.errors.shift_start_time}</p>}
                                                </div>
                                                {direct && (
                                                    <div>
                                                        <label className="mb-1.5 block text-xs font-medium text-slate-400">Length (optional)</label>
                                                        <input type="number" min="0.5" max="16" step="0.5" placeholder={subject.standing.hours ?? 'e.g. 8'}
                                                            value={dayForm.data.shift_hours} onChange={(e) => dayForm.setData('shift_hours', e.target.value)} className={inputClass} />
                                                        {dayForm.errors.shift_hours && <p className="mt-1 text-xs text-red-400">{dayForm.errors.shift_hours}</p>}
                                                    </div>
                                                )}
                                            </div>
                                            {prevMonth(dayForm.data.date) && (
                                                <p className="text-xs text-amber-300">This day is in last month, which payroll may already have used.</p>
                                            )}
                                            <ReasonField form={dayForm} required={!direct} placeholder="e.g. Exam ran until 1 PM" />
                                            <SubmitButton processing={dayForm.processing} label={direct ? 'Save day' : 'Send request'} />
                                        </form>
                                    )}
                                </section>
                            )}

                            {isSelf && requests.length > 0 && (
                                <section className={card}>
                                    <h2 className="mb-3 text-sm font-bold text-white">My requests</h2>
                                    <ul className="space-y-2">
                                        {requests.map((r) => (
                                            <li key={r.id} className="rounded-xl border border-slate-800 bg-slate-950/40 px-4 py-3">
                                                <div className="flex flex-wrap items-center justify-between gap-2">
                                                    <p className="text-sm font-semibold text-white">
                                                        {r.type === 'week' ? `Timetable from ${r.date_label}` : `${r.date_label}: start ${prettyTime(r.shift_start_time)}`}
                                                    </p>
                                                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                                                </div>
                                                {r.type === 'week' && <div className="mt-2"><StartsList starts={r.starts} usual={usual} /></div>}
                                                {r.reason && <p className="mt-1.5 text-xs text-slate-400">{r.reason}</p>}
                                                {r.decision_note && <p className="mt-1 text-xs text-slate-300">{r.decided_by ? `${r.decided_by}: ` : ''}{r.decision_note}</p>}
                                                {r.status === 'pending' && (
                                                    <button type="button" onClick={() => cancelRequest(r.id)} className="mt-2 text-xs text-slate-400 underline hover:text-red-300">
                                                        Withdraw
                                                    </button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            )}
                        </div>
                    </div>
                )}
            </PageShell>
        </AuthenticatedLayout>
    );
}

function ReasonField({ form, required, placeholder }) {
    return (
        <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-400">Reason{required ? '' : ' (optional)'}</label>
            <input type="text" maxLength={required ? 500 : 255} required={required} placeholder={placeholder}
                value={form.data.reason} onChange={(e) => form.setData('reason', e.target.value)} className={inputClass} />
            {form.errors.reason && <p className="mt-1 text-xs text-red-400">{form.errors.reason}</p>}
        </div>
    );
}

function SubmitButton({ processing, label }) {
    return (
        <div className="flex justify-end">
            <button type="submit" disabled={processing}
                className="rounded-xl bg-gradient-to-r from-orange-500 to-amber-500 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:from-orange-400 hover:to-amber-400 disabled:opacity-60">
                {processing ? 'Saving…' : label}
            </button>
        </div>
    );
}
