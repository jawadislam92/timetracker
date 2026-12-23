import { useState } from 'react';
import AuthenticatedLayout from '../Layouts/AuthenticatedLayout';
import { Head, usePage, router, Link } from '@inertiajs/react';
import PageHeader from '../Components/Layout/PageHeader';
import PageShell from '../Components/Layout/PageShell';
import { AlertTriangle, Check, X, Inbox } from 'lucide-react';
import { prettyTime, StartsList, STATUS } from './MySchedule';
import ApprovalTabs from '../Components/Approvals/ApprovalTabs';

const card = 'rounded-2xl border border-slate-800 bg-slate-900/60 p-5';

function minutesBetween(a, b) {
    if (!a || !b) return null;
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return (bh * 60 + bm) - (ah * 60 + am);
}

function PendingCard({ r }) {
    const [note, setNote] = useState('');
    const [busy, setBusy] = useState(false);

    const decide = (action) => {
        if (action === 'reject' && !note && !confirm('Reject without a note?')) return;
        setBusy(true);
        router.post(route(`shift-requests.${action}`, r.id), { note: note || null }, {
            preserveScroll: true,
            onFinish: () => setBusy(false),
        });
    };

    const lateBy = r.type === 'day' && r.clock_in ? minutesBetween(r.current_start, r.clock_in) : null;

    return (
        <li className="rounded-xl border border-slate-800 bg-slate-950/40 p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <Link href={route('shift-overrides.index', { user: r.user_id })} className="text-sm font-semibold text-white hover:text-orange-300">
                        {r.person}
                    </Link>
                    <p className="text-xs text-slate-400">
                        {r.type === 'week' ? `New weekly timetable from ${r.date_label}` : `One day: ${r.date_label}`}
                        {r.created_at && ` · sent ${new Date(r.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`}
                    </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                    {r.sent_after_start && (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">Sent after shift start</span>
                    )}
                    {r.previous_month && (
                        <span className="rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-semibold text-red-300">Last month: payroll may have used it</span>
                    )}
                </div>
            </div>

            {r.type === 'week' ? (
                <div className="mt-3 space-y-2">
                    <div>
                        <p className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Now</p>
                        <StartsList starts={r.current_starts} usual={null} />
                    </div>
                    <div>
                        <p className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">Asked for (blank days keep the usual start)</p>
                        <StartsList starts={r.starts} usual={null} />
                    </div>
                </div>
            ) : (
                <div className="mt-3 grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
                    <Fact label="Start now" value={prettyTime(r.current_start) || '—'} />
                    <Fact label="Asked for" value={prettyTime(r.shift_start_time)} strong />
                    <Fact label="Ends" value={r.hours ? endTime(r.shift_start_time, r.hours) : '—'} />
                    <Fact label="Clocked in" value={r.clock_in ? prettyTime(r.clock_in) : 'Not yet'}
                        hint={lateBy !== null && lateBy > (r.grace_minutes || 0) ? `${lateBy} min after the current start` : null} />
                </div>
            )}

            {r.reason && <p className="mt-3 rounded-lg bg-slate-900 px-3 py-2 text-sm text-slate-300">{r.reason}</p>}

            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                <input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note to the employee (optional)"
                    className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-orange-500 focus:outline-none" />
                {r.is_own ? (
                    <p className="text-xs text-slate-400">Your own request: someone else has to decide it.</p>
                ) : (
                    <div className="flex gap-2">
                        <button type="button" disabled={busy} onClick={() => decide('reject')}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 px-4 py-2 text-sm font-semibold text-slate-200 hover:border-red-500/60 hover:text-red-300 disabled:opacity-50">
                            <X className="h-4 w-4" /> Reject
                        </button>
                        <button type="button" disabled={busy} onClick={() => decide('approve')}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50">
                            <Check className="h-4 w-4" /> Approve
                        </button>
                    </div>
                )}
            </div>
        </li>
    );
}

function endTime(start, hours) {
    if (!start) return '—';
    const [h, m] = start.split(':').map(Number);
    const t = (h * 60 + m + Math.round(hours * 60)) % 1440;
    return prettyTime(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`);
}

function Fact({ label, value, strong, hint }) {
    return (
        <div className="rounded-lg bg-slate-900 px-2 py-2">
            <p className="text-[10px] uppercase tracking-wide text-slate-500">{label}</p>
            <p className={`mt-0.5 text-sm tabular-nums ${strong ? 'font-bold text-orange-300' : 'font-semibold text-white'}`}>{value}</p>
            {hint && <p className="mt-0.5 text-[10px] text-amber-300">{hint}</p>}
        </div>
    );
}

export default function ShiftRequests({ auth, available = true, pending = [], decided = [] }) {
    const flash = usePage().props?.flash || {};

    return (
        <AuthenticatedLayout user={auth.user}>
            <Head title="Shift requests" />
            <PageShell>
                <PageHeader
                    title={usePage().props.hourApprovals?.can_review ? 'Approvals' : 'Shift requests'}
                    description="Employees ask for a weekly timetable or a one-day start change. Approving updates attendance, lateness and payroll figures for those days."
                />
                <ApprovalTabs current="shifts" />

                {flash.success && <div className="rounded-xl border border-emerald-700/40 bg-emerald-900/20 px-4 py-3 text-sm text-emerald-300">{flash.success}</div>}
                {flash.error && <div className="rounded-xl border border-red-700/40 bg-red-900/20 px-4 py-3 text-sm text-red-300">{flash.error}</div>}
                {!available && (
                    <div className="flex items-center gap-2 rounded-xl border border-amber-700/40 bg-amber-900/20 px-4 py-3 text-sm text-amber-300">
                        <AlertTriangle className="h-4 w-4" /> Requests switch on after the next database update.
                    </div>
                )}

                <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                    <section className={card}>
                        <h2 className="mb-3 text-sm font-bold text-white">Waiting for a decision ({pending.length})</h2>
                        {pending.length === 0 ? (
                            <div className="flex flex-col items-center gap-2 py-10 text-slate-500">
                                <Inbox className="h-8 w-8" />
                                <p className="text-sm">Nothing waiting.</p>
                            </div>
                        ) : (
                            <ul className="space-y-3">{pending.map((r) => <PendingCard key={r.id} r={r} />)}</ul>
                        )}
                    </section>

                    <section className={card}>
                        <h2 className="mb-3 text-sm font-bold text-white">Decided in the last 30 days</h2>
                        {decided.length === 0 ? (
                            <p className="text-sm text-slate-500">None yet.</p>
                        ) : (
                            <ul className="space-y-2">
                                {decided.map((r) => (
                                    <li key={r.id} className="rounded-xl border border-slate-800 bg-slate-950/40 px-4 py-3">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <p className="text-sm font-semibold text-white">{r.person}</p>
                                            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span>
                                        </div>
                                        <p className="text-xs text-slate-400">
                                            {r.type === 'week' ? `Timetable from ${r.date_label}` : `${r.date_label}: start ${prettyTime(r.shift_start_time)}`}
                                            {r.decided_by ? ` · by ${r.decided_by}` : ''}
                                        </p>
                                        {r.decision_note && <p className="mt-1 text-xs text-slate-300">{r.decision_note}</p>}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>
                </div>
            </PageShell>
        </AuthenticatedLayout>
    );
}
