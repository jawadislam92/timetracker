<?php

namespace App\Services;

use App\Models\ShiftChangeRequest;
use App\Models\TimeEntry;
use App\Models\TrackingAuditLog;
use App\Models\User;
use App\Models\UserShiftOverride;
use App\Models\UserWeekTimetable;
use Carbon\Carbon;

/**
 * The one place a shift START change is written: used by approvals and by HR
 * entering times directly. Only the start moves; hours and grace stay, so the
 * expected clock-out moves with it. Every write is audited, and a change dated
 * today or earlier re-files that person's punches onto the right attendance day
 * (query-builder update only, never a TimeEntry re-save, which shifts
 * action_timestamp by the timezone offset).
 */
class ShiftChangeService
{
    /** Set a one-day change, or clear it when both $start and $hours are null. */
    public function applyDay(User $target, string $date, ?string $start, ?float $hours, User $actor, ?string $reason, ?int $requestId = null): void
    {
        $existing = $target->shiftOverrides()->whereDate('date', $date)->first();
        $before = $existing ? [
            'shift_start_time' => $existing->shift_start_time?->format('H:i'),
            'shift_hours' => $existing->shift_hours !== null ? (float) $existing->shift_hours : null,
        ] : null;
        $clearing = $start === null && $hours === null;

        if ($clearing) {
            $existing?->delete();
        } elseif ($existing) {
            $existing->update(['shift_start_time' => $start, 'shift_hours' => $hours, 'reason' => $reason, 'created_by' => $actor->id]);
        } else {
            UserShiftOverride::create([
                'user_id' => $target->id, 'date' => $date, 'shift_start_time' => $start,
                'shift_hours' => $hours, 'reason' => $reason, 'created_by' => $actor->id,
            ]);
        }

        TrackingAuditLog::record([
            'subject_user_id' => $target->id,
            'actor_user_id' => $actor->id,
            'action' => $clearing ? 'shift.override_removed' : 'shift.override',
            'event_date' => $date,
            'old_value' => $before,
            'new_value' => $clearing ? null : ['shift_start_time' => $start, 'shift_hours' => $hours, 'request_id' => $requestId],
            'reason' => $reason,
        ]);

        $this->refileFrom($target, $date, $actor);
    }

    /** Save a weekly timetable from a date. All-blank starts end the previous one. */
    public function applyWeek(User $target, string $effectiveFrom, array $starts, User $actor, ?string $reason, ?int $requestId = null): UserWeekTimetable
    {
        $starts = UserWeekTimetable::normalizeStarts($starts);
        $current = $target->weekTimetables()->whereDate('effective_from', '<=', $effectiveFrom)->first();
        $existing = $target->weekTimetables()->whereDate('effective_from', $effectiveFrom)->first();

        if ($existing) {
            $existing->update(['starts' => $starts, 'reason' => $reason, 'created_by' => $actor->id]);
            $row = $existing;
        } else {
            $row = UserWeekTimetable::create([
                'user_id' => $target->id, 'effective_from' => $effectiveFrom, 'starts' => $starts,
                'reason' => $reason, 'created_by' => $actor->id,
            ]);
        }

        TrackingAuditLog::record([
            'subject_user_id' => $target->id,
            'actor_user_id' => $actor->id,
            'action' => $row->isEmpty() ? 'shift.timetable_ended' : 'shift.timetable',
            'event_date' => $effectiveFrom,
            'old_value' => $current ? ['effective_from' => $current->effective_from->toDateString(), 'starts' => $current->starts] : null,
            'new_value' => ['effective_from' => $effectiveFrom, 'starts' => $starts, 'request_id' => $requestId],
            'reason' => $reason,
        ]);

        $this->refileFrom($target, $effectiveFrom, $actor);

        return $row;
    }

    /** Apply an approved request (the caller has locked it and checked it is pending). */
    public function applyRequest(ShiftChangeRequest $req, User $actor): void
    {
        $target = $req->user;
        $reason = 'Approved request #'.$req->id.($req->reason ? ': '.$req->reason : '');
        $date = $req->date->toDateString();

        if ($req->type === 'week') {
            $this->applyWeek($target, $date, $req->starts ?? [], $actor, $reason, $req->id);

            return;
        }

        // Keep a length HR set by hand on that day, if any.
        $existing = $target->shiftOverrides()->whereDate('date', $date)->first();
        $hours = $existing && $existing->shift_hours !== null ? (float) $existing->shift_hours : null;
        $start = $req->shift_start_time ? substr((string) $req->shift_start_time, 0, 5) : null;
        $this->applyDay($target, $date, $start, $hours, $actor, $reason, $req->id);
    }

    /**
     * Re-file punches from $fromDate onward whose stored action_date no longer
     * matches attendanceDateFor(action_timestamp) under the new schedule. Day
     * shifts almost never move; a start near midnight can. Looks one day back
     * because the previous evening's punches can belong to the changed day.
     */
    public function refileFrom(User $target, string $fromDate, User $actor): int
    {
        $tz = $target->workTimezone();
        $target->unsetRelation('shiftOverrides')->unsetRelation('weekTimetables');
        if (Carbon::parse($fromDate, $tz)->gt(Carbon::now($tz)->endOfDay())) {
            return 0; // a future change: no punches exist yet
        }

        // Fresh relations so the resolver sees the change just written.
        $user = User::with(User::shiftEagerLoads())->find($target->id);
        $since = Carbon::parse($fromDate)->subDay()->toDateString();

        $moved = [];
        TimeEntry::query()
            ->where('user_id', $user->id)
            ->whereIn('action_type', ['clock_in', 'clock_out', 'break_start', 'break_end'])
            ->whereNotNull('action_timestamp')
            ->whereDate('action_timestamp', '>=', $since)
            ->orderBy('id')
            ->get(['id', 'user_id', 'action_type', 'action_timestamp', 'action_date'])
            ->each(function (TimeEntry $e) use ($user, &$moved) {
                $stored = $e->getRawOriginal('action_date');
                $stored = $stored ? substr((string) $stored, 0, 10) : null;
                $correct = $user->attendanceDateFor($e->action_timestamp);
                if ($stored !== $correct) {
                    $moved[] = ['id' => $e->id, 'old' => $stored, 'new' => $correct];
                }
            });

        foreach ($moved as $m) {
            TimeEntry::where('id', $m['id'])->update(['action_date' => $m['new']]);
        }

        if ($moved) {
            TrackingAuditLog::record([
                'subject_user_id' => $user->id,
                'actor_user_id' => $actor->id,
                'action' => 'attendance.punches_refiled',
                'event_date' => $fromDate,
                'old_value' => array_map(fn ($m) => ['id' => $m['id'], 'action_date' => $m['old']], $moved),
                'new_value' => array_map(fn ($m) => ['id' => $m['id'], 'action_date' => $m['new']], $moved),
                'reason' => 'Shift start changed from '.$fromDate,
            ]);
        }

        return count($moved);
    }
}
