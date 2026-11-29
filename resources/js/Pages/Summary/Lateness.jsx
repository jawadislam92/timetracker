import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download, Loader2 } from "lucide-react";
import Avatar from "@/Components/Avatar";
import { Panel, Segmented } from "./widgets";

/* Late arrivals: who clocked in late, how often and by how much. Same rule as
   the attendance grid's "Late coming": after shift start + grace. Minutes are
   counted from the shift start. Loaded on demand and cached per date range. */

const cache = new Map();

const BUCKETS = [
    { label: "Up to 15 min", test: (m) => m <= 15, color: "#fcd34d" },
    { label: "16–30 min", test: (m) => m > 15 && m <= 30, color: "#fb923c" },
    { label: "31–60 min", test: (m) => m > 30 && m <= 60, color: "#f43f5e" },
    { label: "Over 1 hour", test: (m) => m > 60, color: "#be123c" },
];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function fmtMin(m) {
    if (m === null || m === undefined || Number.isNaN(m)) return "–";
    const r = Math.round(m);
    if (r < 60) return `${r} min`;
    const h = Math.floor(r / 60);
    const rest = r % 60;
    return rest ? `${h} h ${String(rest).padStart(2, "0")} m` : `${h} h`;
}

// Averages keep one decimal (16, 18, 18, 20, 25 -> 19.4 min) so a person who
// lands just past grace is told apart from one who is properly late.
export function fmtAvg(m) {
    if (m === null || m === undefined || Number.isNaN(m)) return "–";
    if (m < 60) return `${(Math.round(m * 10) / 10).toFixed(1)} min`;
    return fmtMin(m);
}

// Late days that land within this many minutes after the grace period.
const NEAR_GRACE = 10;

const avg = (list) =>
    list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;

function prettyDay(iso) {
    const d = new Date(`${iso}T00:00:00`);
    return {
        wd: WEEKDAYS[(d.getDay() + 6) % 7],
        label: d.toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
        }),
    };
}

function useLateness(start, end) {
    const key = `${start}|${end}`;
    const [state, setState] = useState(() =>
        cache.has(key) ? { data: cache.get(key) } : { loading: true },
    );
    useEffect(() => {
        if (cache.has(key)) {
            setState({ data: cache.get(key) });
            return undefined;
        }
        let live = true;
        setState({ loading: true });
        window.axios
            .get(route("summary.lateness"), { params: { start, end } })
            .then((r) => {
                cache.set(key, r.data);
                live && setState({ data: r.data });
            })
            .catch(() => live && setState({ error: true }));
        return () => {
            live = false;
        };
    }, [key]);
    return state;
}

function RatePill({ value }) {
    const cls =
        value >= 30
            ? "bg-rose-500/15 text-rose-300 ring-rose-500/30"
            : value >= 10
              ? "bg-amber-500/10 text-amber-200 ring-amber-500/25"
              : "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30";
    return (
        <span
            className={`inline-flex min-w-[3rem] justify-center rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ring-1 ${cls}`}
        >
            {Math.round(value)}%
        </span>
    );
}

function Stat({ label, value, note }) {
    return (
        <div className="min-w-0 rounded-xl border border-slate-800 bg-slate-950/50 px-3 py-2.5">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
                {label}
            </div>
            <div className="mt-0.5 truncate text-xl font-semibold tabular-nums text-white">
                {value}
            </div>
            {note && (
                <div className="truncate text-[11px] text-slate-400">
                    {note}
                </div>
            )}
        </div>
    );
}

function LateDays({ days }) {
    const starts = [...new Set(days.map((d) => d[3]).filter(Boolean))];
    const graces = [...new Set(days.map((d) => d[5]).filter((g) => g != null))];
    return (
        <div className="space-y-1.5">
            {starts.length > 0 && (
                <p className="text-[11px] text-slate-500">
                    Shift starts {starts.join(" / ")}
                    {graces.length > 0 &&
                        `, grace ${graces.join(" / ")} min`}
                    . Minutes late are counted from the shift start.
                </p>
            )}
            <ul className="flex flex-wrap gap-1.5">
                {days.map(([date, minutes, clockIn, shiftStart, manual]) => {
                    const d = prettyDay(date);
                    const b =
                        BUCKETS.find((x) => x.test(minutes)) ?? BUCKETS[0];
                    return (
                        <li
                            key={date}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1 text-xs text-slate-300"
                            title={
                                manual
                                    ? "Marked Late coming by hand"
                                    : `Shift starts ${shiftStart ?? "–"}, first clock-in ${clockIn ?? "–"}`
                            }
                        >
                            <span
                                className="h-2 w-2 rounded-full"
                                style={{ background: b.color }}
                                aria-hidden="true"
                            />
                            <span className="text-slate-500">{d.wd}</span>
                            <span>{d.label}</span>
                            {clockIn && (
                                <span className="tabular-nums text-slate-400">
                                    in {clockIn}
                                </span>
                            )}
                            <span className="font-semibold tabular-nums text-slate-100">
                                {manual && !clockIn
                                    ? "marked"
                                    : `+${fmtMin(minutes)}`}
                            </span>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

export default function Lateness({ ctx }) {
    const { scopePeople, scope, open, start, end, canExportLateness } = ctx;
    const { data, loading, error } = useLateness(start, end);
    const [order, setOrder] = useState("times");
    const [expanded, setExpanded] = useState(() => new Set());
    const [showAll, setShowAll] = useState(false);

    const model = useMemo(() => {
        if (!data) return null;
        const byId = new Map(data.people.map((p) => [p.id, p]));
        const rows = scopePeople
            .map((u) => ({ u, p: byId.get(u.id) }))
            .filter((r) => r.p && (r.p.working > 0 || r.p.attended > 0))
            .map(({ u, p }) => {
                const mins = p.late_days
                    .filter((d) => !(d[4] && !d[2]))
                    .map((d) => d[1]);
                return {
                    u,
                    p,
                    mins,
                    rate: p.attended ? (p.late / p.attended) * 100 : 0,
                    avg: avg(mins),
                    worst: mins.length ? Math.max(...mins) : null,
                    total: mins.reduce((a, b) => a + b, 0),
                };
            });
        const allMins = rows.flatMap((r) => r.mins);
        const nearGrace = rows.reduce(
            (n, r) =>
                n +
                r.p.late_days.filter(
                    (d) =>
                        !(d[4] && !d[2]) && d[1] - (d[5] ?? 0) <= NEAR_GRACE,
                ).length,
            0,
        );
        const sum = (k) => rows.reduce((a, r) => a + (r.p[k] ?? 0), 0);
        const attended = sum("attended");
        const late = sum("late");
        const worst = rows.reduce(
            (w, r) => (r.worst !== null && (!w || r.worst > w.worst) ? r : w),
            null,
        );
        const buckets = BUCKETS.map((b) => ({
            ...b,
            count: allMins.filter(b.test).length,
        }));
        const weekdays = WEEKDAYS.map((wd) => ({ wd, count: 0 }));
        rows.forEach((r) =>
            r.p.late_days.forEach(
                ([date]) =>
                    weekdays[(new Date(`${date}T00:00:00`).getDay() + 6) % 7]
                        .count++,
            ),
        );
        return {
            rows,
            allMins,
            nearGrace,
            working: sum("working"),
            onTime: sum("on_time"),
            absent: sum("absent"),
            leave: sum("leave"),
            halfDay: sum("half_day"),
            attended,
            late,
            latePeople: rows.filter((r) => r.p.late > 0).length,
            worst,
            buckets,
            weekdays: weekdays.filter((w, i) => i < 6 || w.count > 0),
        };
    }, [data, scopePeople]);

    const sorted = useMemo(() => {
        if (!model) return [];
        const list = [...model.rows];
        const by = {
            times: (a, b) => b.p.late - a.p.late || b.total - a.total,
            minutes: (a, b) => b.total - a.total || b.p.late - a.p.late,
            rate: (a, b) => b.rate - a.rate || b.p.late - a.p.late,
            absent: (a, b) => b.p.absent - a.p.absent || b.p.late - a.p.late,
            name: (a, b) => a.u.name.localeCompare(b.u.name),
        }[order];
        return list.sort(
            (a, b) => by(a, b) || a.u.name.localeCompare(b.u.name),
        );
    }, [model, order]);

    const isPerson = scope.kind === "person";
    const exportHref = route("summary.lateness.export", {
        start,
        end,
        users: scopePeople.map((u) => u.id).join(","),
    });
    const toggle = (id) =>
        setExpanded((s) => {
            const n = new Set(s);
            n.has(id) ? n.delete(id) : n.add(id);
            return n;
        });

    const actions = (
        <>
            {!isPerson && model?.rows.length > 0 && (
                <Segmented
                    label="Sort late arrivals"
                    value={order}
                    onChange={setOrder}
                    options={[
                        ["times", "Most times"],
                        ["minutes", "Most minutes"],
                        ["rate", "Highest %"],
                        ["absent", "Most absent"],
                        ["name", "A–Z"],
                    ]}
                />
            )}
            {canExportLateness && (
                <a
                    href={exportHref}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                    <Download className="h-3.5 w-3.5" /> Export CSV
                </a>
            )}
        </>
    );

    return (
        <Panel
            title="Attendance & late arrivals"
            subtitle="Working days = attended + absent + leave (Sundays and holidays left out). Late = clocked in after shift start plus grace; minutes are counted from the shift start."
            actions={actions}
        >
            {loading && (
                <div className="flex items-center gap-2 py-8 text-sm text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin" /> Working out
                    attendance for this period…
                </div>
            )}
            {error && (
                <p className="py-6 text-sm text-rose-300">
                    Couldn’t load attendance for this period. Reload the page to
                    try again.
                </p>
            )}
            {model && !model.rows.length && (
                <p className="py-6 text-sm text-slate-500">
                    No attendance recorded for{" "}
                    {isPerson ? "this person" : "these people"} in this period.
                </p>
            )}
            {model && model.rows.length > 0 && (
                <div className="space-y-5">
                    <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
                        <Stat
                            label="Working days"
                            value={model.working}
                            note={
                                isPerson
                                    ? "expected at work"
                                    : `person-days · ${model.rows.length} people`
                            }
                        />
                        <Stat
                            label="Attended"
                            value={model.attended}
                            note={`${model.working ? Math.round((model.attended / model.working) * 100) : 0}% of working days${model.halfDay ? ` · ${model.halfDay} half` : ""}`}
                        />
                        <Stat
                            label="On time"
                            value={model.onTime}
                            note={`${model.attended ? Math.round((model.onTime / model.attended) * 100) : 0}% of days attended`}
                        />
                        <Stat
                            label="Absent"
                            value={model.absent}
                            note="working days not in, no leave"
                        />
                        <Stat
                            label="Leave"
                            value={model.leave}
                            note="days on leave"
                        />
                    </div>
                    <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
                        <Stat
                            label="Late arrivals"
                            value={model.late}
                            note={`of ${model.attended} days attended · ${model.attended ? Math.round((model.late / model.attended) * 100) : 0}%`}
                        />
                        {isPerson ? (
                            <Stat
                                label="Least late"
                                value={fmtMin(
                                    model.allMins.length
                                        ? Math.min(...model.allMins)
                                        : null,
                                )}
                                note="smallest late arrival"
                            />
                        ) : (
                            <Stat
                                label="People late"
                                value={model.latePeople}
                                note={`of ${model.rows.length} · at least once`}
                            />
                        )}
                        <Stat
                            label="Average late"
                            value={fmtAvg(avg(model.allMins))}
                            note="per late arrival"
                        />
                        <Stat
                            label="Just past grace"
                            value={model.nearGrace}
                            note={`late by ${NEAR_GRACE} min or less after grace`}
                        />
                        <Stat
                            label="Most late"
                            value={fmtMin(model.worst?.worst)}
                            note={
                                model.worst && !isPerson
                                    ? model.worst.u.name
                                    : model.worst
                                      ? "single day"
                                      : "nobody late"
                            }
                        />
                    </div>

                    {model.allMins.length > 0 && (
                        <div className="grid gap-4 lg:grid-cols-2">
                            <div>
                                <h3 className="mb-2 text-xs font-medium text-slate-400">
                                    How late
                                </h3>
                                <div
                                    className="flex h-3 overflow-hidden rounded-full bg-slate-800"
                                    role="img"
                                    aria-label={model.buckets
                                        .map((b) => `${b.label}: ${b.count}`)
                                        .join(", ")}
                                >
                                    {model.buckets.map(
                                        (b) =>
                                            b.count > 0 && (
                                                <span
                                                    key={b.label}
                                                    style={{
                                                        width: `${(b.count / model.allMins.length) * 100}%`,
                                                        background: b.color,
                                                    }}
                                                />
                                            ),
                                    )}
                                </div>
                                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                                    {model.buckets.map((b) => (
                                        <li
                                            key={b.label}
                                            className="inline-flex items-center gap-1.5"
                                        >
                                            <span
                                                className="h-2 w-2 rounded-full"
                                                style={{ background: b.color }}
                                                aria-hidden="true"
                                            />
                                            {b.label}{" "}
                                            <span className="font-semibold tabular-nums text-slate-200">
                                                {b.count}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                            <div>
                                <h3 className="mb-2 text-xs font-medium text-slate-400">
                                    Late arrivals by weekday
                                </h3>
                                <div className="flex h-20 items-end gap-1.5">
                                    {(() => {
                                        const max = Math.max(
                                            1,
                                            ...model.weekdays.map(
                                                (w) => w.count,
                                            ),
                                        );
                                        return model.weekdays.map((w) => (
                                            <div
                                                key={w.wd}
                                                className="flex min-w-0 flex-1 flex-col items-center gap-1"
                                                title={`${w.wd}: ${w.count} late`}
                                            >
                                                <span className="text-[10px] tabular-nums text-slate-400">
                                                    {w.count || ""}
                                                </span>
                                                <span
                                                    className="w-full rounded-t bg-gradient-to-t from-rose-600/70 to-orange-400/80"
                                                    style={{
                                                        height: `${Math.max(2, (w.count / max) * 36)}px`,
                                                        opacity: w.count
                                                            ? 1
                                                            : 0.25,
                                                    }}
                                                />
                                                <span className="text-[10px] text-slate-500">
                                                    {w.wd}
                                                </span>
                                            </div>
                                        ));
                                    })()}
                                </div>
                            </div>
                        </div>
                    )}

                    {isPerson ? (
                        <div>
                            <h3 className="mb-2 text-xs font-medium text-slate-400">
                                Every late day
                            </h3>
                            {sorted[0]?.p.late_days.length ? (
                                <LateDays days={sorted[0].p.late_days} />
                            ) : (
                                <p className="text-sm text-emerald-300/90">
                                    On time every day in this period.
                                </p>
                            )}
                        </div>
                    ) : (
                        <div className="dark-scroll overflow-x-auto">
                            <table className="w-full min-w-[66rem] text-sm">
                                <thead>
                                    <tr className="border-b border-slate-800 text-left text-[11px] uppercase tracking-wide text-slate-500">
                                        <th className="py-2 pr-2 font-medium">
                                            Person
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Working days
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Attended
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            On time
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Absent
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Leave
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Times late
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Late %
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Grace
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Average late
                                        </th>
                                        <th className="px-2 py-2 text-right font-medium">
                                            Most
                                        </th>
                                        <th className="py-2 pl-2 text-right font-medium">
                                            Total late
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {(showAll
                                        ? sorted
                                        : sorted.slice(0, 15)
                                    ).map((r) => {
                                        const isOpen = expanded.has(r.u.id);
                                        const none = r.p.late === 0;
                                        return [
                                            <tr
                                                key={r.u.id}
                                                className={`border-b border-slate-800/60 ${none ? "text-slate-500" : "text-slate-200"}`}
                                            >
                                                <td className="py-1.5 pr-2">
                                                    <div className="flex min-w-0 items-center gap-2">
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                toggle(r.u.id)
                                                            }
                                                            disabled={none}
                                                            aria-expanded={
                                                                isOpen
                                                            }
                                                            aria-label={`${isOpen ? "Hide" : "Show"} late days for ${r.u.name}`}
                                                            className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-white disabled:invisible"
                                                        >
                                                            {isOpen ? (
                                                                <ChevronDown className="h-4 w-4" />
                                                            ) : (
                                                                <ChevronRight className="h-4 w-4" />
                                                            )}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                open({
                                                                    kind: "person",
                                                                    userId: r.u
                                                                        .id,
                                                                })
                                                            }
                                                            className="flex min-w-0 items-center gap-2 text-left hover:text-white"
                                                        >
                                                            <Avatar
                                                                user={r.u}
                                                                size="sm"
                                                                className="!h-7 !w-7 border-slate-700"
                                                            />
                                                            <span className="min-w-0">
                                                                <span className="block truncate">
                                                                    {r.u.name}
                                                                </span>
                                                                <span className="block truncate text-[11px] text-slate-500">
                                                                    {
                                                                        r.u
                                                                            .department
                                                                    }
                                                                </span>
                                                            </span>
                                                        </button>
                                                    </div>
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums text-slate-400">
                                                    {r.p.working}
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums">
                                                    {r.p.attended}
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums text-emerald-300/90">
                                                    {r.p.on_time || "–"}
                                                </td>
                                                <td
                                                    className={`px-2 py-1.5 text-right tabular-nums ${r.p.absent ? "text-rose-300" : ""}`}
                                                >
                                                    {r.p.absent || "–"}
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums">
                                                    {r.p.leave || "–"}
                                                </td>
                                                <td className="px-2 py-1.5 text-right font-semibold tabular-nums">
                                                    {r.p.late || "–"}
                                                </td>
                                                <td className="px-2 py-1.5 text-right">
                                                    {r.p.attended ? (
                                                        <RatePill
                                                            value={r.rate}
                                                        />
                                                    ) : (
                                                        "–"
                                                    )}
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums">
                                                    <span className="text-slate-500">
                                                        {r.p.grace} min
                                                    </span>
                                                </td>
                                                <td className="px-2 py-1.5 text-right font-semibold tabular-nums">
                                                    {fmtAvg(r.avg)}
                                                </td>
                                                <td className="px-2 py-1.5 text-right tabular-nums">
                                                    {fmtMin(r.worst)}
                                                </td>
                                                <td className="py-1.5 pl-2 text-right tabular-nums">
                                                    {r.total
                                                        ? fmtMin(r.total)
                                                        : "–"}
                                                </td>
                                            </tr>,
                                            isOpen && (
                                                <tr
                                                    key={`${r.u.id}-days`}
                                                    className="border-b border-slate-800/60 bg-slate-950/40"
                                                >
                                                    <td
                                                        colSpan={12}
                                                        className="px-2 py-2.5 pl-9"
                                                    >
                                                        <LateDays
                                                            days={r.p.late_days}
                                                        />
                                                    </td>
                                                </tr>
                                            ),
                                        ];
                                    })}
                                </tbody>
                            </table>
                            {sorted.length > 15 && (
                                <button
                                    type="button"
                                    onClick={() => setShowAll(!showAll)}
                                    className="mt-2 text-xs font-medium text-orange-300 hover:text-orange-200"
                                >
                                    {showAll
                                        ? "Show fewer"
                                        : `Show all ${sorted.length} people`}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            )}
        </Panel>
    );
}
