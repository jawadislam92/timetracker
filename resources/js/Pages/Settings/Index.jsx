import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Head, router } from '@inertiajs/react';
import axios from 'axios';
import toast from 'react-hot-toast';
import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import SearchableMultiSelect from '@/Components/Filters/SearchableMultiSelect';
import {
    Activity,
    AlertTriangle,
    Bell,
    Calendar,
    Camera,
    Clock,
    DollarSign,
    Globe,
    Laptop,
    MessageSquare,
    PauseCircle,
    Smartphone,
    Timer,
    Clock3,
    CheckCircle2,
} from 'lucide-react';

const TIMEZONES = [
    'Asia/Karachi', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Dhaka', 'Asia/Riyadh',
    'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago',
    'America/Los_Angeles', 'Australia/Sydney', 'UTC',
];

const CATEGORIES = [
    { key: 'display', label: 'Time zone & format', icon: Clock3, summary: (t) => `${(t.display_timezone || 'Asia/Karachi').split('/').pop()} · ${t.time_format === '24' ? '24h' : '12h'}` },
    { key: 'screenshots', label: 'Screenshots', icon: Camera, summary: (t) => `${t.screenshots_per_hour}/hr` },
    { key: 'activity', label: 'Activity Level tracking', icon: Activity, summary: (t) => (t.activity_tracking_enabled ? 'Yes' : 'No') },
    { key: 'app_url', label: 'App & URL tracking', icon: Globe, summary: (t) => (t.app_url_tracking_enabled ? 'On' : 'Off') },
    { key: 'weekly_limit', label: 'Weekly time limit', icon: Timer, summary: (t) => (t.weekly_time_limit_hours ? `${t.weekly_time_limit_hours}h/wk` : 'No limit') },
    { key: 'auto_pause', label: 'Auto-pause tracking after', icon: PauseCircle, summary: (t) => `${t.auto_pause_minutes} min` },
    { key: 'offline_time', label: 'Allow adding Offline Time', icon: Clock, summary: (t) => (t.allow_offline_time ? 'Yes' : 'No') },
    { key: 'notify_screenshot', label: 'Notify when screenshot is taken', icon: Bell, summary: (t) => (t.notify_on_screenshot ? 'Yes' : 'No') },
    { key: 'needs_attention', label: 'Needs Attention warnings', icon: AlertTriangle, summary: (t) => { const h = (t.attention_hidden_types || []).length; return h ? `${6 - h} of 6 shown` : 'All shown'; } },
    { key: 'hour_approvals', label: 'Hour approvals', icon: CheckCircle2, summary: (t) => (!t.hour_approvals?.available ? 'Needs update' : t.hour_approvals.enabled ? 'On' : 'Off') },
    { key: 'phone_clock', label: 'Clocking from phones', icon: Smartphone, summary: (t) => (!t.phone_clock?.available ? 'Needs update' : t.phone_clock.blocked ? 'Blocked' : 'Allowed') },
    { key: 'attendance_slack', label: 'Attendance Slack alerts', icon: MessageSquare, summary: (t) => [t.slack_clockin_enabled && 'in', t.slack_clockout_enabled && 'out'].filter(Boolean).join(' + ') || 'Off' },
    { key: 'week_starts_on', label: 'Week starts on', icon: Calendar, summary: (t) => (t.week_starts_on === 'sunday' ? 'Sun' : 'Mon') },
    { key: 'currency', label: 'Currency symbol', icon: DollarSign, summary: (t) => t.currency_symbol },
    { key: 'desktop_app', label: 'Employee desktop application settings', icon: Laptop, summary: () => '' },
];

const CATEGORY_OVERRIDE_KEY = {
    screenshots: 'override_screenshots',
    activity: 'override_activity',
    app_url: 'override_app_url',
    weekly_limit: 'override_weekly_limit',
    auto_pause: 'override_auto_pause',
    offline_time: 'override_offline_time',
    notify_screenshot: 'override_notify_screenshot',
    desktop_app: 'override_desktop_app',
    display: 'override_display',
};

function Toggle({ checked, onChange, disabled }) {
    return (
        <button
            type="button"
            onClick={() => !disabled && onChange(!checked)}
            disabled={disabled}
            className={[
                'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition',
                checked ? 'bg-emerald-500' : 'bg-slate-700',
                disabled ? 'opacity-50' : '',
            ].join(' ')}
            aria-pressed={checked}
        >
            <span className={['inline-block h-4 w-4 transform rounded-full bg-white shadow transition', checked ? 'translate-x-6' : 'translate-x-1'].join(' ')} />
        </button>
    );
}

function SectionShell({ title, blurb, children }) {
    return (
        <div className="space-y-5">
            <h2 className="text-xl font-semibold text-slate-100">{title}</h2>
            {blurb && (
                <div className="rounded-lg bg-slate-700 px-4 py-3 text-sm text-slate-100">{blurb}</div>
            )}
            {children}
        </div>
    );
}

// Saves fire in the background — the optimistic local state IS the UI, so
// there's no Inertia visit, no progress bar, and no heavy props reload.
// On a rare failure a hard reload resyncs everything from the server
// (router.reload only refreshes props, which local state ignores).
function resyncAfterFailure() {
    toast.error('Could not save that change — reloading current settings.');
    setTimeout(() => window.location.reload(), 1200);
}

function patchTeam(values) {
    axios.put(route('settings.team.update'), values).catch(resyncAfterFailure);
}

function patchUser(user, category, enabled, values) {
    axios.put(
        route('settings.user.update', { user: user.id }),
        { category, enabled, values: values || {} }
    ).catch(resyncAfterFailure);
}

// The override rows render deep inside each section, but the users list
// lives in page state — this dispatch lets a row flip its toggle in that
// state so the UI shows the save (the axios call never refreshes props).
const OverridesDispatchContext = createContext(() => {});

function ScreenshotsSection({ team, users, setTeam }) {
    const captureOff = !team.capture_enabled || team.screenshots_per_hour === 0;
    return (
        <SectionShell
            title="Screenshots"
            blurb={<>How frequently screenshots will be taken.<br />This number is an average since screenshots are taken at random intervals.</>}
        >
            <div className="flex flex-wrap items-center gap-6 text-sm">
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={!captureOff}
                        onChange={() => {
                            const next = { ...team, capture_enabled: true, screenshots_per_hour: team.screenshots_per_hour || 6 };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    <span>Take</span>
                    <select
                        className="rounded border-slate-700 bg-slate-900 text-sm text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                        value={team.screenshots_per_hour || 6}
                        disabled={captureOff}
                        onChange={(e) => {
                            const next = { ...team, screenshots_per_hour: Number(e.target.value) };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    >
                        {[1, 2, 3, 4, 6, 8, 10, 12, 15, 20, 30].map((n) => (
                            <option key={n} value={n}>{n}</option>
                        ))}
                    </select>
                    <span>screenshots per hour</span>
                    <select
                        className="rounded border-slate-700 bg-slate-900 text-sm text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                        value={team.blur_screenshots ? 'allow' : 'disallow'}
                        disabled={captureOff}
                        onChange={(e) => {
                            const next = { ...team, blur_screenshots: e.target.value === 'allow' };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    >
                        <option value="disallow">Disallow blur</option>
                        <option value="allow">Allow blur</option>
                    </select>
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={captureOff}
                        onChange={() => {
                            const next = { ...team, capture_enabled: false, screenshots_per_hour: 0 };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    <span>Do not take</span>
                </label>
            </div>

            <IndividualSettings
                category="screenshots"
                users={users}
                flagKey="override_screenshots"
                defaultValues={{
                    screenshots_per_hour: team.screenshots_per_hour,
                    blur_screenshots: team.blur_screenshots,
                    capture_enabled: team.capture_enabled,
                }}
                editor={(override, setValues) => {
                    const off = !override.capture_enabled || override.screenshots_per_hour === 0;
                    return (
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={!off}
                                    onChange={() => setValues({
                                        capture_enabled: true,
                                        screenshots_per_hour: override.screenshots_per_hour || team.screenshots_per_hour || 6,
                                        blur_screenshots: override.blur_screenshots ?? team.blur_screenshots,
                                    })}
                                />
                                Take
                                <select
                                    className="rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                                    value={override.screenshots_per_hour || team.screenshots_per_hour || 6}
                                    disabled={off}
                                    onChange={(e) => setValues({
                                        capture_enabled: true,
                                        screenshots_per_hour: Number(e.target.value),
                                        blur_screenshots: override.blur_screenshots ?? team.blur_screenshots,
                                    })}
                                >
                                    {[1, 2, 3, 4, 6, 8, 10, 12, 15, 20, 30].map((n) => (
                                        <option key={n} value={n}>{n}</option>
                                    ))}
                                </select>
                                / hr
                                <select
                                    className="rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                                    value={override.blur_screenshots ? 'allow' : 'disallow'}
                                    disabled={off}
                                    onChange={(e) => setValues({
                                        capture_enabled: true,
                                        screenshots_per_hour: override.screenshots_per_hour || team.screenshots_per_hour || 6,
                                        blur_screenshots: e.target.value === 'allow',
                                    })}
                                >
                                    <option value="disallow">Disallow blur</option>
                                    <option value="allow">Allow blur</option>
                                </select>
                            </label>
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={off}
                                    onChange={() => setValues({
                                        capture_enabled: false,
                                        screenshots_per_hour: 0,
                                        blur_screenshots: override.blur_screenshots ?? team.blur_screenshots,
                                    })}
                                />
                                Do not take
                            </label>
                        </div>
                    );
                }}
            />
        </SectionShell>
    );
}

function BooleanSection({ team, users, setTeam, title, blurb, field, category, label = 'Track', offLabel = 'Do not track' }) {
    return (
        <SectionShell title={title} blurb={blurb}>
            <div className="flex flex-wrap items-center gap-6 text-sm">
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={!!team[field]}
                        onChange={() => {
                            const next = { ...team, [field]: true };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    {label}
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={!team[field]}
                        onChange={() => {
                            const next = { ...team, [field]: false };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    {offLabel}
                </label>
            </div>

            <IndividualSettings
                category={category}
                users={users}
                flagKey={CATEGORY_OVERRIDE_KEY[category]}
                defaultValues={{ [field]: team[field] }}
                editor={(override, setValues) => (
                    <div className="flex flex-wrap items-center gap-4 text-xs">
                        <label className="flex items-center gap-1.5">
                            <input
                                type="radio"
                                checked={!!override[field]}
                                onChange={() => setValues({ [field]: true })}
                            />
                            {label}
                        </label>
                        <label className="flex items-center gap-1.5">
                            <input
                                type="radio"
                                checked={!override[field]}
                                onChange={() => setValues({ [field]: false })}
                            />
                            {offLabel}
                        </label>
                    </div>
                )}
            />
        </SectionShell>
    );
}

function WeeklyLimitSection({ team, users, setTeam }) {
    const limit = team.weekly_time_limit_hours;
    const enabled = limit !== null && limit !== undefined && limit !== '';
    return (
        <SectionShell
            title="Weekly time limit"
            blurb={<>Number of hours your employees are allowed to work. The tracking will stop when the limit is reached.<br />The time zone for the time limit is always UTC.</>}
        >
            <div className="flex flex-wrap items-center gap-6 text-sm">
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={enabled}
                        onChange={() => {
                            const next = { ...team, weekly_time_limit_hours: limit || 40 };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    <span>Limit to</span>
                    <input
                        type="number"
                        min={0}
                        max={168}
                        value={enabled ? limit : 0}
                        disabled={!enabled}
                        onChange={(e) => {
                            const next = { ...team, weekly_time_limit_hours: Number(e.target.value) };
                            setTeam(next);
                            patchTeam(next);
                        }}
                        className="w-20 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                    />
                    <span>hours per week</span>
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={!enabled}
                        onChange={() => {
                            const next = { ...team, weekly_time_limit_hours: null };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    Do not limit
                </label>
            </div>
            <IndividualSettings
                category="weekly_limit"
                users={users}
                flagKey="override_weekly_limit"
                defaultValues={{ weekly_time_limit_hours: team.weekly_time_limit_hours }}
                editor={(override, setValues) => {
                    const en = override.weekly_time_limit_hours !== null && override.weekly_time_limit_hours !== undefined;
                    return (
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={en}
                                    onChange={() => setValues({ weekly_time_limit_hours: override.weekly_time_limit_hours || 40 })}
                                />
                                Limit to
                                <input
                                    type="number"
                                    min={0}
                                    max={168}
                                    value={en ? override.weekly_time_limit_hours : 0}
                                    disabled={!en}
                                    onChange={(e) => setValues({ weekly_time_limit_hours: Number(e.target.value) })}
                                    className="w-16 rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                                />
                                hours/week
                            </label>
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={!en}
                                    onChange={() => setValues({ weekly_time_limit_hours: null })}
                                />
                                Do not limit
                            </label>
                        </div>
                    );
                }}
            />
        </SectionShell>
    );
}

function AutoPauseSection({ team, users, setTeam }) {
    const enabled = team.auto_pause_minutes > 0;
    return (
        <SectionShell
            title="Auto-pause tracking after"
            blurb="Tracking will automatically pause after the specified period of inactivity and will automatically resume when user becomes active again."
        >
            <div className="flex flex-wrap items-center gap-6 text-sm">
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={enabled}
                        onChange={() => {
                            const next = { ...team, auto_pause_minutes: team.auto_pause_minutes || 1 };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    <span>Pause after</span>
                    <input
                        type="number"
                        min={1}
                        max={120}
                        value={enabled ? team.auto_pause_minutes : 1}
                        disabled={!enabled}
                        onChange={(e) => {
                            const next = { ...team, auto_pause_minutes: Number(e.target.value) };
                            setTeam(next);
                            patchTeam(next);
                        }}
                        className="w-20 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                    />
                    <span>minutes of user inactivity</span>
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="radio"
                        checked={!enabled}
                        onChange={() => {
                            const next = { ...team, auto_pause_minutes: 0 };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    Do not pause
                </label>
            </div>
            <IndividualSettings
                category="auto_pause"
                users={users}
                flagKey="override_auto_pause"
                defaultValues={{ auto_pause_minutes: team.auto_pause_minutes }}
                editor={(override, setValues) => {
                    const mins = Number(override.auto_pause_minutes || 0);
                    const en = mins > 0;
                    return (
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={en}
                                    onChange={() => setValues({ auto_pause_minutes: mins || team.auto_pause_minutes || 5 })}
                                />
                                Pause after
                                <input
                                    type="number"
                                    min={1}
                                    max={120}
                                    value={en ? mins : 5}
                                    disabled={!en}
                                    onChange={(e) => setValues({ auto_pause_minutes: Number(e.target.value) })}
                                    className="w-16 rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                                />
                                min idle
                            </label>
                            <label className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={!en}
                                    onChange={() => setValues({ auto_pause_minutes: 0 })}
                                />
                                Do not pause
                            </label>
                        </div>
                    );
                }}
            />
        </SectionShell>
    );
}

function DisplaySection({ team, users, setTeam }) {
    return (
        <SectionShell
            title="Time zone & format"
            blurb="All dates and times shown across the website and desktop app render in this time zone and format. Set this to where your team works (e.g. Asia/Karachi for Pakistan)."
        >
            <div className="flex flex-wrap items-end gap-6 text-sm">
                <label className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-slate-400">Time zone</span>
                    <select
                        className="rounded border-slate-700 bg-slate-900 text-sm text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                        value={team.display_timezone || 'Asia/Karachi'}
                        onChange={(e) => {
                            const next = { ...team, display_timezone: e.target.value };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    >
                        {TIMEZONES.map((tz) => (
                            <option key={tz} value={tz}>{tz}</option>
                        ))}
                    </select>
                </label>
                <label className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-slate-400">Time format</span>
                    <div className="flex items-center gap-4">
                        {[['12', '12-hour (1:30 PM)'], ['24', '24-hour (13:30)']].map(([val, label]) => (
                            <label key={val} className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    checked={(team.time_format || '12') === val}
                                    onChange={() => {
                                        const next = { ...team, time_format: val };
                                        setTeam(next);
                                        patchTeam(next);
                                    }}
                                />
                                {label}
                            </label>
                        ))}
                    </div>
                </label>
            </div>

            <IndividualSettings
                category="display"
                users={users}
                flagKey="override_display"
                defaultValues={{ display_timezone: team.display_timezone || 'Asia/Karachi', time_format: team.time_format || '12' }}
                editor={(override, setValues) => (
                    <div className="flex flex-wrap items-center gap-4 text-xs">
                        <select
                            className="rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                            value={override.display_timezone || team.display_timezone || 'Asia/Karachi'}
                            onChange={(e) => setValues({ display_timezone: e.target.value, time_format: override.time_format || team.time_format || '12' })}
                        >
                            {TIMEZONES.map((tz) => (
                                <option key={tz} value={tz}>{tz}</option>
                            ))}
                        </select>
                        <select
                            className="rounded border-slate-700 bg-slate-900 text-xs text-slate-200 [color-scheme:dark] focus:border-orange-500 focus:ring-orange-500"
                            value={override.time_format || team.time_format || '12'}
                            onChange={(e) => setValues({ display_timezone: override.display_timezone || team.display_timezone || 'Asia/Karachi', time_format: e.target.value })}
                        >
                            <option value="12">12-hour</option>
                            <option value="24">24-hour</option>
                        </select>
                    </div>
                )}
            />
        </SectionShell>
    );
}

function WeekStartsSection({ team, setTeam }) {
    return (
        <SectionShell title="Week starts on" blurb="Used for the Report week ranges and the Attendance grid.">
            <div className="flex items-center gap-6 text-sm">
                {['monday', 'sunday'].map((day) => (
                    <label key={day} className="flex items-center gap-2 capitalize">
                        <input
                            type="radio"
                            checked={team.week_starts_on === day}
                            onChange={() => {
                                const next = { ...team, week_starts_on: day };
                                setTeam(next);
                                patchTeam(next);
                            }}
                        />
                        {day}
                    </label>
                ))}
            </div>
        </SectionShell>
    );
}

function CurrencySection({ team, setTeam }) {
    return (
        <SectionShell title="Currency symbol" blurb="Cosmetic. Shown in cost columns when hourly rates are configured.">
            <input
                type="text"
                maxLength={8}
                value={team.currency_symbol}
                onChange={(e) => setTeam({ ...team, currency_symbol: e.target.value })}
                onBlur={() => patchTeam(team)}
                className="w-24 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 placeholder-slate-500 focus:border-orange-500 focus:ring-orange-500"
            />
        </SectionShell>
    );
}

function DesktopAppSection({ team, users, setTeam }) {
    return (
        <SectionShell
            title="Employee desktop application settings"
            blurb="Default behaviour for the desktop tracker on employees' machines."
        >
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-4 py-3 text-xs leading-5 text-amber-200">
                <strong>How these apply:</strong> each employee also has a “Launch on startup” switch
                inside the desktop app itself, which they control on their own machine. Central enforcement
                of the options below reaches a machine only after that employee updates to the latest
                desktop app. “Force quit on prolonged idle” is not enforced by the app yet — tracking
                already auto-pauses on idle (see <em>Auto-pause</em>).
            </div>
            <div className="space-y-3 text-sm">
                <label className="flex items-center gap-3">
                    <Toggle
                        checked={!!team.desktop_auto_start}
                        onChange={(v) => {
                            const next = { ...team, desktop_auto_start: v };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    Launch on system startup (default)
                </label>
                <label className="flex items-center gap-3">
                    <Toggle
                        checked={!!team.desktop_force_quit_on_idle}
                        onChange={(v) => {
                            const next = { ...team, desktop_force_quit_on_idle: v };
                            setTeam(next);
                            patchTeam(next);
                        }}
                    />
                    Force quit on prolonged idle
                </label>
            </div>
            <IndividualSettings
                category="desktop_app"
                users={users}
                flagKey="override_desktop_app"
                defaultValues={{
                    desktop_auto_start: team.desktop_auto_start,
                    desktop_force_quit_on_idle: team.desktop_force_quit_on_idle,
                }}
                editor={(override, setValues) => (
                    <div className="space-y-2 text-xs">
                        <label className="flex items-center gap-2">
                            <Toggle
                                checked={!!override.desktop_auto_start}
                                onChange={(v) => setValues({
                                    desktop_auto_start: v,
                                    desktop_force_quit_on_idle: !!override.desktop_force_quit_on_idle,
                                })}
                            />
                            Launch on system startup
                        </label>
                        <label className="flex items-center gap-2">
                            <Toggle
                                checked={!!override.desktop_force_quit_on_idle}
                                onChange={(v) => setValues({
                                    desktop_auto_start: !!override.desktop_auto_start,
                                    desktop_force_quit_on_idle: v,
                                })}
                            />
                            Force quit on prolonged idle
                        </label>
                    </div>
                )}
            />
        </SectionShell>
    );
}

/**
 * Which warning types the dashboard's Needs Attention panel (and the Team
 * page's shift-board exception line) may show. Hiding a type removes it for
 * every admin/HR viewer. Exists because with the desktop trackers deliberately
 * off, "Clocked in but not tracking" fires for the entire company and reads as
 * a crisis when it is policy.
 */
const ATTENTION_WARNINGS = [
    { type: 'stale_clock_out', label: 'Forgot to clock out', desc: 'Still clocked in past shift end.' },
    { type: 'late', label: 'Late clock-in', desc: 'Clocked in after shift start plus grace time.' },
    { type: 'long_break', label: 'Long break', desc: 'On break for more than 90 minutes.' },
    { type: 'not_tracking', label: 'Not tracking', desc: 'Clocked in but the desktop tracker is not running. Turn off while the company works on web clock-in only.' },
    { type: 'low_activity', label: 'Low activity', desc: 'Tracker activity below 30%.' },
    { type: 'no_clock_in', label: 'Tracking without clocking in', desc: 'The desktop tracker is running but the person never clocked in.' },
];

function NeedsAttentionSection({ team, setTeam }) {
    const hidden = team.attention_hidden_types || [];
    const setShown = (type, shown) => {
        const next = {
            ...team,
            attention_hidden_types: shown ? hidden.filter((t) => t !== type) : [...new Set([...hidden, type])],
        };
        setTeam(next);
        patchTeam(next);
    };
    return (
        <SectionShell
            title="Needs Attention warnings"
            blurb={<>Choose which warnings appear in the dashboard's <strong>Needs Attention</strong> panel and on the Team shift board. Hidden warnings disappear for everyone — attendance records themselves are not affected.</>}
        >
            <div className="space-y-4 text-sm">
                {ATTENTION_WARNINGS.map((w) => (
                    <label key={w.type} className="flex items-start gap-3">
                        <Toggle checked={!hidden.includes(w.type)} onChange={(v) => setShown(w.type, v)} />
                        <span className="flex flex-col">
                            <span className="font-medium text-slate-100">{w.label}</span>
                            <span className="text-xs text-slate-400">{w.desc}</span>
                        </span>
                    </label>
                ))}
            </div>
        </SectionShell>
    );
}

const APPROVAL_TYPES = [
    { key: 'tracker', label: 'Upwork tracker', billable: true },
    { key: 'manual', label: 'Upwork manual', billable: true },
    { key: 'fixed', label: 'Fixed price', billable: true },
    { key: 'outside_of_upwork', label: 'Outside Upwork', billable: true },
    { key: 'office_work', label: 'Office work', billable: false },
    { key: 'upwork_bidding', label: 'Bidding', billable: false },
    { key: 'test_task', label: 'Test tasks', billable: false },
];

function HourApprovalsSection({ team, setTeam }) {
    const ha = team.hour_approvals || { available: false };
    const [error, setError] = useState('');
    const saved = useRef(ha); // last values the server accepted

    if (!ha.available) {
        return (
            <SectionShell title="Hour approvals" blurb="Hour approvals switch on after the next database update." />
        );
    }

    const save = (patch) => {
        const next = { ...ha, ...patch };
        setTeam({ ...team, hour_approvals: next });
        setError('');
        axios.put(route('settings.hour-approvals.update'), {
            enabled: next.enabled,
            types: next.types,
            skip_tracker: next.skip_tracker,
            remind_days: Number(next.remind_days),
            escalate_days: Number(next.escalate_days),
        }, { headers: { Accept: 'application/json' } })
            .then(() => {
                saved.current = next;
                toast.success('Saved');
            })
            .catch((err) => {
                // Put the screen back to what is really saved, and say why.
                setTeam((t) => ({ ...t, hour_approvals: saved.current }));
                setError(Object.values(err.response?.data?.errors || {})[0]?.[0] || 'Could not save. Nothing was changed.');
            });
    };
    const toggleType = (key, on) => save({ types: on ? [...new Set([...ha.types, key])] : ha.types.filter((t) => t !== key) });

    return (
        <SectionShell
            title="Hour approvals"
            blurb={<>Team leads approve their team's logged hours. Set each person's lead on the Users page. People with no lead, and anything a lead leaves waiting, go to whoever has <strong>Approve anyone's hours (HR)</strong>. Waiting hours still count in reports, marked as waiting; hours sent back stop counting until they're fixed.</>}
        >
            <div className="space-y-6 text-sm">
                <label className="flex items-center gap-3">
                    <Toggle checked={!!ha.enabled} onChange={(v) => save({ enabled: v })} />
                    <span className="font-medium text-slate-100">Ask team leads to approve hours</span>
                </label>

                <div className={ha.enabled ? '' : 'pointer-events-none opacity-50'}>
                    <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Which hours need approval</p>
                    <div className="grid gap-x-8 gap-y-2 sm:grid-cols-2">
                        {['Billable', 'Internal'].map((group) => (
                            <div key={group} className="space-y-2">
                                <p className="text-xs text-slate-400">{group}</p>
                                {APPROVAL_TYPES.filter((t) => t.billable === (group === 'Billable')).map((t) => (
                                    <label key={t.key} className="flex items-center gap-2">
                                        <input type="checkbox" checked={ha.types.includes(t.key)} onChange={(e) => toggleType(t.key, e.target.checked)} className="rounded border-slate-600 bg-slate-800 text-orange-500 focus:ring-orange-500/40" />
                                        <span className="text-slate-200">{t.label}</span>
                                    </label>
                                ))}
                            </div>
                        ))}
                    </div>

                    <label className="mt-5 flex items-start gap-3">
                        <Toggle checked={!!ha.skip_tracker} onChange={(v) => save({ skip_tracker: v })} />
                        <span className="flex flex-col">
                            <span className="font-medium text-slate-100">Skip hours recorded by the desktop tracker</span>
                            <span className="text-xs text-slate-400">Those come with screenshots, so only hours typed in by hand need approval.</span>
                        </span>
                    </label>

                    <div className="mt-5 flex flex-wrap gap-6">
                        <label className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-slate-400">Remind the lead after</span>
                            <span className="flex items-center gap-2">
                                <input type="number" min="1" max="20" value={ha.remind_days} onChange={(e) => setTeam({ ...team, hour_approvals: { ...ha, remind_days: e.target.value } })} onBlur={() => save({})} className="w-20 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 focus:border-orange-500 focus:ring-orange-500" />
                                <span className="text-slate-400">working days</span>
                            </span>
                        </label>
                        <label className="flex flex-col gap-1">
                            <span className="text-xs font-medium text-slate-400">Also show to HR after</span>
                            <span className="flex items-center gap-2">
                                <input type="number" min="1" max="30" value={ha.escalate_days} onChange={(e) => setTeam({ ...team, hour_approvals: { ...ha, escalate_days: e.target.value } })} onBlur={() => save({})} className="w-20 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 focus:border-orange-500 focus:ring-orange-500" />
                                <span className="text-slate-400">working days</span>
                            </span>
                        </label>
                    </div>
                    <p className="mt-2 text-xs text-slate-500">Nothing is ever approved automatically. Reminders go to the lead on Slack.</p>
                </div>

                {error && <p className="text-sm text-rose-300">{error}</p>}
            </div>
        </SectionShell>
    );
}

function PhoneClockSection({ team, users, setTeam }) {
    const pc = team.phone_clock || { available: false };
    const [error, setError] = useState('');
    const saved = useRef(pc); // last values the server accepted

    if (!pc.available) {
        return <SectionShell title="Clocking from phones" blurb="This switches on after the next database update." />;
    }

    const save = (patch) => {
        const next = { ...pc, ...patch };
        setTeam({ ...team, phone_clock: next });
        setError('');
        axios.put(route('settings.phone-clock.update'), {
            blocked: next.blocked,
            allowed_users: next.allowed_users,
        }, { headers: { Accept: 'application/json' } })
            .then(() => {
                saved.current = next;
                toast.success('Saved');
            })
            .catch(() => {
                // Put the screen back to what is really saved.
                setTeam((t) => ({ ...t, phone_clock: saved.current }));
                setError('Could not save. Nothing was changed.');
            });
    };

    return (
        <SectionShell
            title="Clocking from phones"
            blurb="When blocked, nobody can clock in, clock out, or start or end a break from a phone. They can still see everything else there. HR can still correct times."
        >
            <div className="space-y-6 text-sm">
                <label className="flex items-center gap-3">
                    <Toggle checked={!!pc.blocked} onChange={(v) => save({ blocked: v })} />
                    <span className="font-medium text-slate-100">Block clocking and breaks on phones</span>
                </label>

                <div className={`max-w-md ${pc.blocked ? '' : 'pointer-events-none opacity-50'}`}>
                    <SearchableMultiSelect
                        label="People who can still use their phone"
                        options={users.map((u) => ({ value: u.id, label: u.name }))}
                        selectedValues={pc.allowed_users}
                        onChange={(ids) => save({ allowed_users: ids.map(Number) })}
                        placeholder="Nobody"
                        searchPlaceholder="Search people..."
                        inline
                    />
                </div>

                <p className="text-xs text-slate-500">A phone browser set to &quot;Desktop site&quot; looks like a computer, so it isn&apos;t blocked. Tablets aren&apos;t blocked either.</p>
                {error && <p className="text-sm text-rose-300">{error}</p>}
            </div>
        </SectionShell>
    );
}

function AttendanceSlackSection({ team, setTeam }) {
    const set = (patch) => {
        const next = { ...team, ...patch };
        setTeam(next);
        patchTeam(next);
    };
    return (
        <SectionShell
            title="Attendance Slack alerts"
            blurb={<>Post a short message to a Slack channel when someone clocks in or out. Turn each on independently.<br />The SA Track Slack bot must be a member of the channel you choose.</>}
        >
            <div className="space-y-4 text-sm">
                <label className="flex items-center gap-3">
                    <Toggle checked={!!team.slack_clockin_enabled} onChange={(v) => set({ slack_clockin_enabled: v })} />
                    <span>Post to Slack when someone <strong>clocks in</strong></span>
                </label>
                <label className="flex items-center gap-3">
                    <Toggle checked={!!team.slack_clockout_enabled} onChange={(v) => set({ slack_clockout_enabled: v })} />
                    <span>Post to Slack when someone <strong>clocks out</strong></span>
                </label>
                <div className="pt-2">
                    <label className="flex flex-col gap-1">
                        <span className="text-xs font-medium text-slate-400">Attendance channel</span>
                        <input
                            type="text"
                            value={team.slack_attendance_channel || ''}
                            onChange={(e) => setTeam({ ...team, slack_attendance_channel: e.target.value })}
                            onBlur={() => patchTeam(team)}
                            placeholder="#attendance"
                            className="w-64 rounded border-slate-700 bg-slate-900 text-sm text-slate-200 placeholder-slate-500 focus:border-orange-500 focus:ring-orange-500"
                        />
                        <span className="text-xs text-slate-400">Channel name (e.g. #attendance) or ID. Leave blank to use the server default.</span>
                    </label>
                </div>
            </div>
        </SectionShell>
    );
}

function IndividualSettings({ category, users, flagKey, defaultValues, editor }) {
    const updateOverrides = useContext(OverridesDispatchContext);
    return (
        <div className="space-y-3 pt-6">
            <h3 className="text-base font-semibold text-slate-100">Individual settings</h3>
            <p className="text-xs text-slate-400">If enabled, the individual setting will be used instead of the team setting.</p>
            <div className="divide-y divide-slate-800 border-t border-slate-800">
                {users.length === 0 && (
                    <p className="py-4 text-sm text-slate-400">No team members yet.</p>
                )}
                {users.map((user) => {
                    // Everyone — including Super Admins — can have an individual
                    // override. Super Admins are tracked too, and the desktop
                    // applies their overrides (effectiveForUser), so the toggle is
                    // editable for them like anyone else.
                    const enabled = !!user.overrides?.[flagKey];
                    const setEnabled = (en) => {
                        updateOverrides(user.id, { [flagKey]: en, ...(en ? defaultValues : {}) });
                        patchUser(user, category, en, en ? defaultValues : {});
                    };
                    const setValues = (values) => {
                        updateOverrides(user.id, values);
                        patchUser(user, category, true, values);
                    };
                    return (
                        <div key={user.id} className="space-y-2 py-3">
                            <div className="flex items-center gap-3">
                                <Toggle checked={enabled} onChange={setEnabled} />
                                <span className="flex-1 text-sm text-slate-300">{user.name}</span>
                            </div>
                            {enabled && editor && (
                                <div className="ml-12 rounded-md bg-slate-800/40 px-3 py-2">
                                    {editor(user.overrides || {}, setValues)}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

export default function SettingsIndex({ auth, team: initialTeam, users: initialUsers }) {
    const [team, setTeam] = useState(initialTeam);
    const [users, setUsers] = useState(initialUsers);
    const [active, setActive] = useState(() => {
        const wanted = new URLSearchParams(window.location.search).get('section');
        return CATEGORIES.some((c) => c.key === wanted) ? wanted : 'screenshots';
    });

    const updateOverrides = useCallback((userId, patch) => {
        setUsers((prev) => prev.map((u) => (
            u.id === userId ? { ...u, overrides: { ...(u.overrides || {}), ...patch } } : u
        )));
    }, []);

    const items = useMemo(() => CATEGORIES.map((cat) => ({
        ...cat,
        summary: cat.summary(team),
    })), [team]);

    return (
        <AuthenticatedLayout user={auth.user} header={<h2 className="text-xl font-semibold text-slate-100">Settings</h2>}>
            <Head title="Settings" />

            <OverridesDispatchContext.Provider value={updateOverrides}>
            <div className="min-h-screen bg-slate-950">
            <div className="mx-auto max-w-none px-4 py-6 sm:px-6 lg:px-8">
                <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-900 shadow">
                    <div className="border-b border-slate-800 bg-slate-950 px-6 py-4">
                        <h1 className="text-lg font-semibold text-slate-100">Settings</h1>
                    </div>

                    <div className="grid grid-cols-1 gap-0 md:grid-cols-[280px_1fr]">
                        <nav className="border-b border-slate-800 md:border-b-0 md:border-r md:border-slate-800">
                            {items.map((item) => {
                                const Icon = item.icon;
                                const isActive = active === item.key;
                                return (
                                    <button
                                        key={item.key}
                                        type="button"
                                        onClick={() => setActive(item.key)}
                                        className={[
                                            'flex w-full items-center justify-between gap-3 border-l-2 px-5 py-3 text-left text-sm transition',
                                            isActive
                                                ? 'border-emerald-500 bg-slate-800 font-medium text-slate-100'
                                                : 'border-transparent text-slate-400 hover:bg-slate-800',
                                        ].join(' ')}
                                    >
                                        <span className="flex items-center gap-3">
                                            <Icon className="h-4 w-4 text-slate-400" />
                                            {item.label}
                                        </span>
                                        <span className="text-xs text-slate-400">{item.summary}</span>
                                    </button>
                                );
                            })}
                        </nav>

                        <div className="px-6 py-6">
                            {active === 'screenshots' && <ScreenshotsSection team={team} users={users} setTeam={setTeam} />}
                            {active === 'activity' && (
                                <BooleanSection
                                    title="Activity Level tracking"
                                    blurb="Track mouse and keyboard Activity Level"
                                    field="activity_tracking_enabled"
                                    category="activity"
                                    team={team}
                                    users={users}
                                    setTeam={setTeam}
                                />
                            )}
                            {active === 'app_url' && (
                                <BooleanSection
                                    title="App & URL tracking"
                                    blurb="Track what applications your team members use and what websites they visit."
                                    field="app_url_tracking_enabled"
                                    category="app_url"
                                    team={team}
                                    users={users}
                                    setTeam={setTeam}
                                />
                            )}
                            {active === 'weekly_limit' && <WeeklyLimitSection team={team} users={users} setTeam={setTeam} />}
                            {active === 'auto_pause' && <AutoPauseSection team={team} users={users} setTeam={setTeam} />}
                            {active === 'offline_time' && (
                                <BooleanSection
                                    title="Allow adding Offline Time"
                                    blurb="When enabled, employees can manually add work entries outside the tracker."
                                    field="allow_offline_time"
                                    category="offline_time"
                                    team={team}
                                    users={users}
                                    setTeam={setTeam}
                                    label="Allow"
                                    offLabel="Do not allow"
                                />
                            )}
                            {active === 'notify_screenshot' && (
                                <BooleanSection
                                    title="Notify when screenshot is taken"
                                    blurb="The desktop app will show a tray notification each time a screenshot is captured."
                                    field="notify_on_screenshot"
                                    category="notify_screenshot"
                                    team={team}
                                    users={users}
                                    setTeam={setTeam}
                                    label="Notify"
                                    offLabel="Do not notify"
                                />
                            )}
                            {active === 'needs_attention' && <NeedsAttentionSection team={team} setTeam={setTeam} />}
                            {active === 'attendance_slack' && <AttendanceSlackSection team={team} setTeam={setTeam} />}
                            {active === 'hour_approvals' && <HourApprovalsSection team={team} setTeam={setTeam} />}
                            {active === 'phone_clock' && <PhoneClockSection team={team} users={users} setTeam={setTeam} />}
                            {active === 'display' && <DisplaySection team={team} users={users} setTeam={setTeam} />}
                            {active === 'week_starts_on' && <WeekStartsSection team={team} setTeam={setTeam} />}
                            {active === 'currency' && <CurrencySection team={team} setTeam={setTeam} />}
                            {active === 'desktop_app' && <DesktopAppSection team={team} users={users} setTeam={setTeam} />}
                        </div>
                    </div>
                </div>
            </div>
            </div>
            </OverridesDispatchContext.Provider>
        </AuthenticatedLayout>
    );
}
