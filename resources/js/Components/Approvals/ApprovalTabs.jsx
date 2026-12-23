import { Link, usePage } from '@inertiajs/react';

/**
 * Hours | Shift requests switch shown at the top of both approval pages. It
 * only appears when the person can review both, so a lead who only approves
 * hours (or HR who only handles shifts) never sees an empty tab.
 */
export default function ApprovalTabs({ current }) {
    const { auth, hourApprovals = {}, shiftRequests = {} } = usePage().props;
    const user = auth?.user;
    const canShifts = user?.is_super_admin || user?.permissions?.includes('shift.manage_all');
    if (!hourApprovals.can_review || !canShifts) return null;

    const tabs = [
        { key: 'hours', label: 'Hours', href: route('hour-approvals.index'), count: hourApprovals.to_review },
        { key: 'shifts', label: 'Shift requests', href: route('shift-requests.index'), count: shiftRequests.pending_count },
    ];

    return (
        <nav aria-label="Approvals" className="flex gap-6 border-b border-slate-800">
            {tabs.map((t) => (
                <Link
                    key={t.key}
                    href={t.href}
                    aria-current={current === t.key ? 'page' : undefined}
                    className={`-mb-px inline-flex items-center gap-2 border-b-2 pb-2.5 text-sm font-medium ${current === t.key ? 'border-orange-400 text-white' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
                >
                    {t.label}
                    {t.count > 0 && <span className="rounded-full bg-slate-800 px-1.5 text-[11px] tabular-nums text-slate-300">{t.count}</span>}
                </Link>
            ))}
        </nav>
    );
}
