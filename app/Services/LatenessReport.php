<?php

namespace App\Services;

use App\Models\CompanyHoliday;
use App\Models\ManualAttendanceMark;
use App\Models\TimeEntry;
use App\Models\User;
use App\Support\AttendanceStatus;
use Carbon\Carbon;

/**
 * Lateness over any date range, for the Summary page and its CSV export.
 * Every day is resolved by AttendanceStatus::resolve(), the same function the
 * monthly attendance grid and the payroll export use, so "late" here always
 * means what the grid shows as Late coming (after the shift's grace period).
 * Minutes late are counted from the shift START (AttendanceStatus::lateMinutes).
 * Read-only; Owners are never included.
 */
class LatenessReport
{
    private const TZ = 'Asia/Karachi';

    /** Days that count as attended (late days are attended too). */
    private const ATTENDED = ['P', 'LC', 'WFH', 'HD'];

    /** Days the person was expected at work: attended, absent or on leave.
     *  Sundays, holidays, days before joining and days not yet due are not. */
    private const WORKING = ['P', 'LC', 'WFH', 'HD', 'A', 'L'];

    /**
     * @param  int[]|null  $userIds  null = every active staff member (+ archived with history in range)
     * @return array<int, array{id:int, name:string, attended:int, late:int, absent:int, leave:int, late_days:array}>
     */
    public function build(Carbon $start, Carbon $end, ?array $userIds = null): array
    {
        $now = Carbon::now(self::TZ);
        $today = $now->copy()->startOfDay();
        $start = Carbon::parse($start->toDateString(), self::TZ)->startOfDay();
        $end = Carbon::parse($end->toDateString(), self::TZ)->startOfDay();
        if ($end->gt($today)) {
            $end = $today->copy();
        }
        if ($start->gt($end)) {
            return [];
        }

        $from = $start->toDateString();
        $to = $end->toDateString();

        $entries = TimeEntry::query()
            ->whereNotIn('user_id', User::ownerIdsQuery())
            ->when($userIds !== null, fn ($q) => $q->whereIn('user_id', $userIds))
            ->where('action_type', 'clock_in')
            ->whereDate('action_date', '>=', $from)
            ->whereDate('action_date', '<=', $to)
            ->orderBy('action_timestamp')
            ->get(['id', 'user_id', 'action_type', 'action_timestamp', 'action_date'])
            ->groupBy(fn (TimeEntry $e) => $e->user_id.'|'.$e->action_date->toDateString())
            ->map->first();

        $marks = ManualAttendanceMark::query()
            ->whereNotIn('user_id', User::ownerIdsQuery())
            ->when($userIds !== null, fn ($q) => $q->whereIn('user_id', $userIds))
            ->whereDate('attendance_date', '>=', $from)
            ->whereDate('attendance_date', '<=', $to)
            ->get()
            ->keyBy(fn (ManualAttendanceMark $m) => $m->user_id.'|'.$m->attendance_date->toDateString());

        $withHistory = $entries->keys()->merge($marks->keys())->map(fn ($k) => (int) explode('|', $k)[0])->unique()->values()->all();

        $users = User::query()
            ->with(array_merge(['shift:id,name'], User::shiftEagerLoads()))
            ->where(fn ($q) => $q->active()->orWhereIn('id', $withHistory ?: [0]))
            ->when($userIds !== null, fn ($q) => $q->whereIn('id', $userIds))
            ->staff()
            ->orderBy('name')
            ->get();

        $holidays = CompanyHoliday::between($start, $end);
        $dates = [];
        for ($d = $start->copy(); $d->lte($end); $d->addDay()) {
            $dates[] = $d->copy();
        }

        return $users->map(function (User $user) use ($dates, $entries, $marks, $holidays, $now, $today) {
            $row = ['id' => $user->id, 'name' => $user->name, 'working' => 0, 'attended' => 0, 'on_time' => 0, 'late' => 0,
                'absent' => 0, 'leave' => 0, 'half_day' => 0, 'wfh' => 0, 'off' => 0,
                'grace' => (int) $user->effectiveShiftFor(end($dates)->toDateString())['grace_minutes'], 'late_days' => []];

            foreach ($dates as $date) {
                $key = $user->id.'|'.$date->toDateString();
                $firstClockIn = $entries->get($key);
                $status = AttendanceStatus::resolve($user, $date, $marks->get($key), $now, $today, $firstClockIn, self::TZ, ($holidays[$date->toDateString()] ?? null)?->status_code);
                $code = $status['code'];

                if (in_array($code, self::WORKING, true)) {
                    $row['working']++;
                }
                if (in_array($code, self::ATTENDED, true)) {
                    $row['attended']++;
                    if ($code !== 'LC') {
                        $row['on_time']++;
                    }
                }
                match ($code) {
                    'A' => $row['absent']++,
                    'L' => $row['leave']++,
                    'HD' => $row['half_day']++,
                    'WFH' => $row['wfh']++,
                    'H', 'PH' => $row['off']++,
                    default => null,
                };
                if ($code !== 'LC') {
                    continue;
                }

                $row['late']++;
                $shift = $user->effectiveShiftFor($date->toDateString());
                $row['late_days'][] = [
                    $date->toDateString(),
                    AttendanceStatus::lateMinutes($user, $date, $firstClockIn, self::TZ),
                    $firstClockIn ? Carbon::parse($firstClockIn->action_timestamp)->setTimezone(self::TZ)->format('H:i') : null,
                    $shift['start_time']?->format('H:i'),
                    $status['source'] === 'manual',
                    (int) $shift['grace_minutes'],
                ];
            }

            return $row;
        })->values()->all();
    }
}
