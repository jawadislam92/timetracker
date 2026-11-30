<?php

namespace App\Http\Controllers;

use App\Models\ShiftChangeRequest;
use App\Models\User;
use App\Models\UserShiftOverride;
use App\Models\UserWeekTimetable;
use App\Services\ShiftChangeService;
use Carbon\Carbon;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use Inertia\Inertia;

/**
 * "My Schedule": every tracked employee sees their week (usual shift, weekly
 * timetable, one-day changes) and sends change REQUESTS from here
 * ({@see ShiftChangeRequestController}). People with shift.manage_all can also
 * open anyone's schedule and set a timetable or a day directly, with no
 * approval step. Changing your own schedule directly is limited to Super Admins
 * and Owners, so nobody can quietly erase their own late mark.
 *
 * Only the START moves; hours and grace stay, so the expected clock-out moves
 * with it. {@see User::effectiveShiftFor()} applies it everywhere.
 */
class ShiftOverrideController extends Controller
{
    /** Requests may reach back this far, because a class can run long unexpectedly. */
    public const REQUEST_DAYS_BACK = 7;

    public function __construct(private ShiftChangeService $changes) {}

    public function index(Request $request)
    {
        $actor = $request->user();
        $canManage = $actor->hasPermission('shift.manage_all');
        abort_unless($actor->isTracked() || $canManage, 403);

        $subject = $actor;
        if ($canManage && $request->filled('user') && (int) $request->input('user') !== $actor->id) {
            $subject = User::query()->staff()->findOrFail((int) $request->input('user'));
        }
        if (! $subject->isTracked()) {
            $subject = null; // an Owner viewing: no schedule of their own, just the picker
        }

        return Inertia::render('MySchedule', [
            'subject' => $subject ? $this->schedule($subject) : null,
            'requests' => $subject && $subject->id === $actor->id && User::shiftTimetablesAvailable()
                ? $actor->shiftChangeRequests()->with('decider:id,name')->latest()->limit(20)->get()->map(fn ($r) => ShiftChangeRequestController::presentRequest($r))->values()
                : [],
            'isSelf' => $subject && $subject->id === $actor->id,
            'canManage' => $canManage,
            'canEditDirect' => $subject && $canManage && ($subject->id !== $actor->id || $actor->isSuperAdmin()),
            'canRequest' => $subject && $subject->id === $actor->id && $actor->isTracked(),
            'people' => $canManage
                ? User::query()->active()->staff()->orderBy('name')->get(['id', 'name'])->map(fn ($u) => ['id' => $u->id, 'name' => $u->name])->values()
                : [],
            'available' => User::shiftTimetablesAvailable(),
            'daysBack' => self::REQUEST_DAYS_BACK,
        ]);
    }

    /** HR direct: set or clear one day for someone. */
    public function store(Request $request)
    {
        $actor = $request->user();
        $data = $request->validate([
            'user_id' => ['nullable', 'integer', 'exists:users,id'],
            'date' => ['required', 'date_format:Y-m-d'],
            'shift_start_time' => ['nullable', 'date_format:H:i'],
            'shift_hours' => ['nullable', 'numeric', 'min:0.5', 'max:16'],
            'reason' => ['nullable', 'string', 'max:255'],
        ]);
        if (empty($data['shift_start_time']) && ($data['shift_hours'] ?? null) === null) {
            throw ValidationException::withMessages(['shift_start_time' => 'Set a start time, a length, or both.']);
        }

        $target = $this->directTarget($actor, $data['user_id'] ?? null);
        $date = Carbon::parse($data['date'], $target->workTimezone())->toDateString();

        $this->changes->applyDay(
            $target, $date, $data['shift_start_time'] ?? null,
            isset($data['shift_hours']) ? (float) $data['shift_hours'] : null,
            $actor, $data['reason'] ?? null,
        );

        return back()->with('success', 'Shift set for '.$target->name.' on '.Carbon::parse($date)->format('M j, Y').'.');
    }

    /** HR direct: save (or end, with all days blank) someone's weekly timetable. */
    public function storeTimetable(Request $request)
    {
        abort_unless(User::shiftTimetablesAvailable(), 503, 'Timetables are not switched on yet.');
        $actor = $request->user();
        $data = $request->validate([
            'user_id' => ['nullable', 'integer', 'exists:users,id'],
            'effective_from' => ['required', 'date_format:Y-m-d'],
            'starts' => ['present', 'array'],
            'starts.*' => ['nullable', 'date_format:H:i'],
            'reason' => ['nullable', 'string', 'max:255'],
        ]);

        $target = $this->directTarget($actor, $data['user_id'] ?? null);
        $row = $this->changes->applyWeek($target, $data['effective_from'], $data['starts'] ?? [], $actor, $data['reason'] ?? null);

        $from = Carbon::parse($data['effective_from'])->format('M j, Y');

        return back()->with('success', $row->isEmpty()
            ? 'Timetable ended for '.$target->name.' from '.$from.'. Usual start applies again.'
            : 'Timetable saved for '.$target->name.' from '.$from.'.');
    }

    /** HR direct: remove a one-day change. */
    public function destroy(Request $request, UserShiftOverride $shiftOverride)
    {
        $actor = $request->user();
        $target = $this->directTarget($actor, $shiftOverride->user_id);
        $this->changes->applyDay($target, Carbon::parse($shiftOverride->date)->toDateString(), null, null, $actor, null);

        return back()->with('success', 'Shift change removed.');
    }

    /** Who a direct edit applies to, after the permission and no-self rules. */
    private function directTarget(User $actor, ?int $userId): User
    {
        abort_unless($actor->hasPermission('shift.manage_all'), 403);
        $target = $userId ? User::findOrFail($userId) : $actor;
        abort_if($target->id === $actor->id && ! $actor->isSuperAdmin(), 403, 'Send a request instead: someone else has to approve changes to your own schedule.');

        return $target;
    }

    /** Everything the page shows about one person's schedule. */
    private function schedule(User $user): array
    {
        $user->load(User::shiftEagerLoads());
        $tz = $user->workTimezone();
        $today = Carbon::today($tz);
        $todayStr = $today->toDateString();

        $timetables = [];
        if (User::shiftTimetablesAvailable()) {
            $current = $user->weekTimetables->first(fn ($t) => $t->effective_from->toDateString() <= $todayStr);
            foreach ($user->weekTimetables->sortBy('effective_from') as $t) {
                if ($t->effective_from->toDateString() > $todayStr || ($current && $t->id === $current->id)) {
                    $timetables[] = [
                        'id' => $t->id,
                        'effective_from' => $t->effective_from->toDateString(),
                        'effective_label' => $t->effective_from->format('D, M j, Y'),
                        'starts' => UserWeekTimetable::normalizeStarts($t->starts),
                        'is_current' => $current && $t->id === $current->id,
                        'is_empty' => $t->isEmpty(),
                        'reason' => $t->reason,
                    ];
                }
            }
        }

        $overrides = $user->shiftOverrides
            ->filter(fn ($o) => $o->date->toDateString() >= $todayStr)
            ->sortBy('date')
            ->map(fn (UserShiftOverride $o) => [
                'id' => $o->id,
                'date' => $o->date->toDateString(),
                'date_label' => $o->date->format('l, M j'),
                'shift_start_time' => $o->shift_start_time?->format('H:i'),
                'shift_hours' => $o->shift_hours !== null ? (float) $o->shift_hours : null,
                'reason' => $o->reason,
            ])->values();

        // The next 7 days as they will actually be judged.
        $week = [];
        for ($i = 0; $i < 7; $i++) {
            $d = $today->copy()->addDays($i);
            $s = $user->effectiveShiftFor($d->toDateString());
            $start = $s['start_time'];
            $week[] = [
                'date' => $d->toDateString(),
                'day' => $d->format('D'),
                'label' => $d->format('M j'),
                'start' => $start?->format('H:i'),
                'end' => $start && $s['hours'] ? Carbon::parse($d->toDateString().' '.$start->format('H:i'))->addMinutes((int) round($s['hours'] * 60))->format('H:i') : null,
                'source' => $this->sourceFor($user, $d),
            ];
        }

        return [
            'id' => $user->id,
            'name' => $user->name,
            'today' => $todayStr,
            'standing' => [
                'start_time' => $user->shift_start_time?->format('H:i'),
                'hours' => $user->shift_hours !== null ? (float) $user->shift_hours : null,
                'grace_minutes' => $user->effectiveShiftFor($todayStr)['grace_minutes'],
            ],
            'timetables' => $timetables,
            'overrides' => $overrides,
            'week' => $week,
        ];
    }

    /** Which layer set the start on a day: day change, timetable or usual. */
    private function sourceFor(User $user, Carbon $d): string
    {
        $ds = $d->toDateString();
        if ($user->shiftOverrides->first(fn ($o) => $o->date->toDateString() === $ds && $o->shift_start_time)) {
            return 'day';
        }
        if (User::shiftTimetablesAvailable()) {
            $t = $user->weekTimetables->first(fn ($t) => $t->effective_from->toDateString() <= $ds);
            if ($t && $t->startFor($d->isoWeekday()) !== null) {
                return 'week';
            }
        }

        return 'usual';
    }
}
