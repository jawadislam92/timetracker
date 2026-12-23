import { useMemo, useState } from 'react';
import { Head, Link, router, usePage } from '@inertiajs/react';
import { Check, ChevronDown, ChevronRight, CornerUpLeft, Inbox } from 'lucide-react';
import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import PageShell from '@/Components/Layout/PageShell';
import PageHeader from '@/Components/Layout/PageHeader';
import Avatar from '@/Components/Avatar';
import ApprovalTabs from '@/Components/Approvals/ApprovalTabs';

const fmt = (h) => {
    const mins = Math.round(h * 60);
    const hh = Math.floor(mins / 60);
    const mm = mins % 60;
    return mm ? `${hh}h ${String(mm).padStart(2, '0')}m` : `${hh}h`;
};

const VIEW_LABEL = { mine: 'Needs you', all: 'Everyone waiting' };

/* A note box used for sending back a day or a single entry. */
function SendBack({ label, onSend, onCancel, busy }) {
    const [note, setNote] = useState('');
    return (
        <form
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
            onSubmit={(e) => {
                e.preventDefault();
                if (note.trim()) onSend(note.trim());
            }}
        >
            <input
                autoFocus
                value={note}
                maxLength={500}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What needs fixing? They see this note."
                aria-label={label}
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white placeholder-slate-500 focus:border-orange-500 focus:outline-none"
            />
            <div className="flex gap-2">
                <button type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-sm text-slate-400 hover:text-white">Cancel</button>
                <button type="submit" disabled={busy || !note.trim()} className="rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-40">
                    Send back
                </button>
            </div>
        </form>
    );
}

function DayRow({ g, busy, decide }) {
    const [open, setOpen] = useState(false);
    const [sendingBack, setSendingBack] = useState(null); // 'day' | entry id
    const ids = g.entries.map((e) => e.id);
    const internal = Math.round((g.total - g.billable) * 100) / 100;

    return (
        <li className="border-b border-slate-800/80 last:border-0">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
                <button
                    type="button"
                    onClick={() => setOpen(!open)}
                    aria-expanded={open}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                    {open ? <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" /> : <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" />}
                    <Avatar user={g.user} size="sm" className="border-slate-700" />
                    <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-white">{g.user.name}</span>
                        <span className="block truncate text-xs text-slate-500">
                            {g.entries.length} {g.entries.length === 1 ? 'entry' : 'entries'}
                            {g.via_hr && (g.user.lead ? ` · lead: ${g.user.lead}` : ' · no team lead')}
                        </span>
                    </span>
                </button>

                <div className="flex items-center gap-3">
                    {g.escalated ? (
                        <span className="text-xs font-medium text-rose-300">Handed to HR</span>
                    ) : g.overdue ? (
                        <span className="text-xs font-medium text-amber-300">Waiting a while</span>
                    ) : null}
                    <span className="text-right">
                        <span className="block text-sm font-semibold tabular-nums text-white">{fmt(g.total)}</span>
                        <span className="block text-[11px] tabular-nums text-slate-500">
                            {g.billable > 0 && `${fmt(g.billable)} billable`}
                            {g.billable > 0 && internal > 0 && ' · '}
                            {internal > 0 && `${fmt(internal)} internal`}
                        </span>
                    </span>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => setSendingBack(sendingBack === 'day' ? null : 'day')}
                        className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
                        title="Send this day back with a note"
                    >
                        <CornerUpLeft className="h-4 w-4" />
                        <span className="hidden sm:inline">Send back</span>
                    </button>
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => decide('approve', ids)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                        <Check className="h-4 w-4" /> Approve
                    </button>
                </div>
            </div>

            {sendingBack === 'day' && (
                <div className="pb-3 pl-11">
                    <SendBack label={`Note for ${g.user.name}, ${g.date_label}`} busy={busy} onCancel={() => setSendingBack(null)} onSend={(note) => decide('reject', ids, note, () => setSendingBack(null))} />
                </div>
            )}

            {open && (
                <div className="mb-3 ml-11 overflow-x-auto rounded-lg border border-slate-800">
                    <table className="w-full min-w-[36rem] text-sm">
                        <tbody className="divide-y divide-slate-800">
                            {g.entries.map((e) => (
                                <tr key={e.id} className="align-top">
                                    <td className="w-40 px-3 py-2">
                                        <span className={`text-xs font-medium ${e.billable ? 'text-orange-300' : 'text-sky-300'}`}>{e.type_label}</span>
                                        {(e.client || e.tracker) && <span className="block truncate text-xs text-slate-500">{e.client || e.tracker}</span>}
                                    </td>
                                    <td className="px-3 py-2 text-slate-300">
                                        <p className="whitespace-pre-line break-words">{e.description}</p>
                                        {sendingBack === e.id && (
                                            <div className="mt-2">
                                                <SendBack label="Note for this entry" busy={busy} onCancel={() => setSendingBack(null)} onSend={(note) => decide('reject', [e.id], note, () => setSendingBack(null))} />
                                            </div>
                                        )}
                                    </td>
                                    <td className="w-20 px-3 py-2 text-right tabular-nums text-white">{fmt(e.hours)}</td>
                                    <td className="w-28 px-3 py-2 text-right">
                                        {g.entries.length > 1 && sendingBack !== e.id && (
                                            <button type="button" onClick={() => setSendingBack(e.id)} className="text-xs text-slate-500 hover:text-rose-300">
                                                Send back this
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </li>
    );
}

export default function HourApprovals({ auth, view, views = [], groups = [], truncated = false, recent = [] }) {
    const flash = usePage().props?.flash || {};
    const [busy, setBusy] = useState(false);
    const [showRecent, setShowRecent] = useState(false);

    // Oldest day first, grouped under a date heading.
    const byDate = useMemo(() => {
        const m = new Map();
        groups.forEach((g) => {
            if (!m.has(g.date)) m.set(g.date, { label: g.date_label, rows: [] });
            m.get(g.date).rows.push(g);
        });
        return [...m.entries()];
    }, [groups]);

    const allIds = useMemo(() => groups.flatMap((g) => g.entries.map((e) => e.id)), [groups]);
    const people = useMemo(() => new Set(groups.map((g) => g.user.id)).size, [groups]);
    const totalHours = useMemo(() => groups.reduce((s, g) => s + g.total, 0), [groups]);

    // Each entry's version as shown, so the server can refuse anything edited since.
    const versions = useMemo(() => Object.fromEntries(groups.flatMap((g) => g.entries.map((e) => [e.id, e.v]))), [groups]);

    const decide = (action, ids, note = null, done = null) => {
        setBusy(true);
        const seen = Object.fromEntries(ids.map((id) => [id, versions[id]]));
        router.post(route(`hour-approvals.${action}`), { ids, note, seen }, {
            preserveScroll: true,
            onSuccess: () => done && done(),
            onFinish: () => setBusy(false),
        });
    };

    const approveAll = () => {
        if (!confirm(`Approve ${fmt(totalHours)} across ${groups.length} ${groups.length === 1 ? 'day' : 'days'} for ${people} ${people === 1 ? 'person' : 'people'}?`)) return;
        decide('approve', allIds);
    };

    return (
        <AuthenticatedLayout user={auth.user}>
            <Head title="Approvals · Hours" />
            <PageShell>
                <PageHeader
                    title="Approvals"
                    description="Check your team's logged hours, one line per person per day. Approving changes nothing else; sending back asks them to fix it."
                />
                <ApprovalTabs current="hours" />

                {flash.success && <div className="rounded-lg border border-emerald-700/40 bg-emerald-900/20 px-4 py-2.5 text-sm text-emerald-300">{flash.success}</div>}
                {flash.error && <div className="rounded-lg border border-red-700/40 bg-red-900/20 px-4 py-2.5 text-sm text-red-300">{flash.error}</div>}

                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-4">
                        {views.length > 1 && (
                            <div role="group" aria-label="Show" className="inline-flex rounded-lg border border-slate-700 bg-slate-950/60 p-0.5">
                                {views.map((v) => (
                                    <Link
                                        key={v}
                                        href={route('hour-approvals.index', { view: v })}
                                        preserveScroll
                                        aria-pressed={view === v}
                                        className={`rounded-md px-3 py-1 text-sm font-medium ${view === v ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                                    >
                                        {VIEW_LABEL[v]}
                                    </Link>
                                ))}
                            </div>
                        )}
                        {groups.length > 0 && (
                            <p className="text-sm text-slate-400">
                                <span className="font-semibold tabular-nums text-white">{fmt(totalHours)}</span> waiting from {people} {people === 1 ? 'person' : 'people'}
                            </p>
                        )}
                    </div>
                    {groups.length > 1 && (
                        <button type="button" disabled={busy} onClick={approveAll} className="rounded-lg border border-emerald-600/60 px-3 py-1.5 text-sm font-semibold text-emerald-300 hover:bg-emerald-600/10 disabled:opacity-40">
                            Approve all shown
                        </button>
                    )}
                </div>

                {groups.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 py-20 text-slate-500">
                        <Inbox className="h-8 w-8" />
                        <p className="text-sm">All caught up. Nothing is waiting for you.</p>
                    </div>
                ) : (
                    <div className="space-y-6">
                        {byDate.map(([date, d]) => (
                            <section key={date}>
                                <h2 className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">{d.label}</h2>
                                <ul>{d.rows.map((g) => <DayRow key={g.key} g={g} busy={busy} decide={decide} />)}</ul>
                            </section>
                        ))}
                        {truncated && <p className="text-xs text-slate-500">Showing the oldest 600 entries. The rest appear as you clear these.</p>}
                    </div>
                )}

                {recent.length > 0 && (
                    <section className="border-t border-slate-800 pt-4">
                        <button type="button" onClick={() => setShowRecent(!showRecent)} className="inline-flex items-center gap-1 text-sm text-slate-400 hover:text-white" aria-expanded={showRecent}>
                            {showRecent ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                            Decided by you in the last 7 days ({recent.length})
                        </button>
                        {showRecent && (
                            <ul className="mt-2 divide-y divide-slate-800/80">
                                {recent.map((r) => (
                                    <li key={r.key} className="flex flex-wrap items-baseline gap-x-3 py-2 text-sm">
                                        <span className="text-slate-200">{r.person}</span>
                                        <span className="text-slate-500">{r.date_label}</span>
                                        <span className="tabular-nums text-slate-400">{fmt(r.hours)}</span>
                                        <span className={r.status === 'approved' ? 'text-emerald-300' : 'text-rose-300'}>{r.status === 'approved' ? 'Approved' : 'Sent back'}</span>
                                        {r.note && <span className="text-slate-500">“{r.note}”</span>}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>
                )}
            </PageShell>
        </AuthenticatedLayout>
    );
}
