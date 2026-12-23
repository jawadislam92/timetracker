<?php

namespace App\Support;

use App\Models\CompanyHoliday;
use App\Models\MonitoringSetting;
use App\Models\User;
use App\Models\WorkHour;
use Carbon\Carbon;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Schema;

/**
 * The rules for team-lead hour approvals, in one place.
 *
 * - Who approves: the person's team lead. People with no (active) lead, and
 *   anything a lead has left waiting past the hand-over day, also go to
 *   whoever holds work_hours.approve_all (HR). Nobody approves their own hours.
 * - What needs approval: decided by Settings (master switch, kinds of hours,
 *   whether desktop-tracked hours skip it), never by code, so the company can
 *   change its mind without a release.
 * - Before the migration runs everything here reports "off", so new code on an
 *   old database behaves exactly like before.
 */
class HourApprovals
{
    private const AVAILABLE_KEY = 'hour_approvals.available';

    public const VIEW_MINE = 'mine';
    public const VIEW_ALL = 'all';

    private static ?bool $available = null;

    public static function available(): bool
    {
        if (self::$available === null) {
            // Once the columns exist they stay, so a "yes" is cached and later
            // requests skip the three schema lookups. A "no" is never cached:
            // the feature turns on as soon as migrate runs.
            try {
                self::$available = Cache::get(self::AVAILABLE_KEY) === true;
            } catch (\Throwable) {
                self::$available = false;
            }
            if (! self::$available) {
                try {
                    self::$available = Schema::hasColumn('work_hours', 'approval_status')
                        && Schema::hasColumn('users', 'team_lead_id')
                        && Schema::hasColumn('monitoring_settings', 'hour_approvals_enabled');
                    if (self::$available) {
                        Cache::put(self::AVAILABLE_KEY, true, now()->addDay());
                    }
                } catch (\Throwable) {
                    self::$available = false;
                }
            }
        }

        return self::$available;
    }

    /** Drop the memo — for tests that change the schema mid-run. */
    public static function forgetAvailability(): void
    {
        self::$available = null;
        try {
            Cache::forget(self::AVAILABLE_KEY);
        } catch (\Throwable) {
        }
    }

    /** @return array{enabled: bool, types: string[], skip_tracker: bool, remind_days: int, escalate_days: int} */
    public static function settings(): array
    {
        $s = MonitoringSetting::current();
        $types = $s->hour_approval_types;
        if (is_string($types)) {
            $types = json_decode($types, true);
        }

        return [
            'enabled' => self::available() && (bool) $s->hour_approvals_enabled,
            'types' => is_array($types) ? array_values(array_intersect($types, WorkTypes::ALL)) : WorkTypes::ALL,
            'skip_tracker' => $s->hour_approval_skip_tracker === null ? true : (bool) $s->hour_approval_skip_tracker,
            'remind_days' => max(1, (int) ($s->hour_approval_remind_days ?: 2)),
            'escalate_days' => max(1, (int) ($s->hour_approval_escalate_days ?: 4)),
        ];
    }

    public static function enabled(): bool
    {
        return self::available() && self::settings()['enabled'];
    }

    /** Does an entry with these details need a lead's approval? */
    public static function requiresApproval(User $owner, ?string $workType, ?string $source): bool
    {
        if (! self::enabled() || ! $owner->isTracked()) {
            return false;
        }
        $settings = self::settings();
        if ($source === 'tracker' && $settings['skip_tracker']) {
            return false;
        }

        return in_array($workType ?: 'office_work', $settings['types'], true);
    }

    /** Status a new or changed entry starts with: pending, or null (not needed). */
    public static function initialStatus(User $owner, ?string $workType, ?string $source): ?string
    {
        return self::requiresApproval($owner, $workType, $source) ? WorkHour::PENDING : null;
    }

    /** Approval columns to write on a new or edited entry. */
    public static function freshColumns(User $owner, ?string $workType, ?string $source): array
    {
        if (! self::available()) {
            return [];
        }

        $status = self::initialStatus($owner, $workType, $source);

        return [
            'approval_status' => $status,
            'approved_by' => null,
            'approved_at' => null,
            'approval_note' => null,
            'approval_requested_at' => $status ? now() : null,
        ];
    }

    public static function canApprove(User $actor, User $owner): bool
    {
        if ($actor->id === $owner->id) {
            return false;
        }

        return (int) $owner->team_lead_id === (int) $actor->id
            || $actor->hasPermission('work_hours.approve_all');
    }

    public static function isLead(User $user): bool
    {
        if (! self::available()) {
            return false;
        }

        return once(fn () => User::query()->where('team_lead_id', $user->id)->exists());
    }

    /** Can this person open the hours inbox at all? */
    public static function canReview(User $user): bool
    {
        return self::enabled() && (self::isLead($user) || $user->hasPermission('work_hours.approve_all'));
    }

    /**
     * Views the inbox offers: "mine" for everyone who reviews (their team, and
     * for HR also the people with no lead and anything past the hand-over
     * day); "all" for HR only.
     */
    public static function viewsFor(User $user): array
    {
        if (! self::canReview($user)) {
            return [];
        }

        return $user->hasPermission('work_hours.approve_all') ? [self::VIEW_MINE, self::VIEW_ALL] : [self::VIEW_MINE];
    }

    /** Waiting entries for one inbox view. Never the viewer's own entries. */
    public static function reviewQuery(User $actor, string $view = self::VIEW_MINE): Builder
    {
        $query = WorkHour::query()->pendingApproval()->where('user_id', '!=', $actor->id);
        $isHr = $actor->hasPermission('work_hours.approve_all');

        if ($view === self::VIEW_ALL && $isHr) {
            return $query;
        }

        return $query->where(function ($q) use ($actor, $isHr) {
            $q->whereIn('user_id', User::query()->select('id')->where('team_lead_id', $actor->id));
            if ($isHr) {
                $q->orWhereIn('user_id', User::query()->select('id')->where(fn ($u) => $u
                    ->whereNull('team_lead_id')
                    ->orWhereIn('team_lead_id', User::query()->select('id')->where('is_active', false))))
                    ->orWhere('approval_requested_at', '<', self::cutoff(self::settings()['escalate_days']));
            }
        });
    }

    /** Start of the day $days working days ago (Mon–Fri, company holidays skipped). */
    public static function cutoff(int $days): Carbon
    {
        $day = BusinessTime::today();
        $holidays = CompanyHoliday::between($day->copy()->subDays($days * 3 + 14), $day);
        $left = $days;
        while ($left > 0) {
            $day->subDay();
            if ($day->isWeekend() || isset($holidays[$day->toDateString()])) {
                continue;
            }
            $left--;
        }

        return $day->startOfDay();
    }

    /** Has this waiting entry passed the reminder day? */
    public static function isOverdue(WorkHour $entry): bool
    {
        return $entry->approval_requested_at && Carbon::parse($entry->approval_requested_at)->lt(self::cutoff(self::settings()['remind_days']));
    }

    /** Counts for the menu badges: what this person should review, and what was sent back to them. */
    public static function badgeCounts(User $user): array
    {
        $out = ['enabled' => false, 'to_review' => 0, 'overdue' => 0, 'sent_back' => 0, 'can_review' => false];
        if (! self::enabled()) {
            return $out;
        }
        $out['enabled'] = true;
        $out['sent_back'] = WorkHour::query()->where('user_id', $user->id)->where('approval_status', WorkHour::REJECTED)->count();

        $views = self::viewsFor($user);
        if (! $views) {
            return $out;
        }
        $out['can_review'] = true;
        $out['to_review'] = self::reviewQuery($user)->count();
        $out['overdue'] = self::reviewQuery($user)
            ->where('approval_requested_at', '<', self::cutoff(self::settings()['remind_days']))->count();

        return $out;
    }
}
