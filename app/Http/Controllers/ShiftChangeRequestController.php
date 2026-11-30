<?php

namespace App\Http\Controllers;

use App\Models\ShiftChangeRequest;
use App\Models\TimeEntry;
use App\Models\User;
use App\Models\UserWeekTimetable;
use App\Services\ShiftChangeService;
use Carbon\Carbon;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;
use Inertia\Inertia;

/**
 * Shift change requests: an employee asks for a one-day start change or a new
 * weekly timetable; someone with shift.manage_all approves or rejects it.
 * Nothing changes until approval, and nobody can approve their own request.
 */
class ShiftChangeRequestController extends Controller
{
    public function __construct(private ShiftChangeService $changes) {}

    /** Employee: send a request for their own schedule. */
    public function store(Request $request)
    {
        abort_unless(User::shiftTimetablesAvailable(), 503, 'Shift requests are not switched on yet.');
        $user = $request->user();
        abort_unless($user->isTracked(), 403);

        $data = $request->validate([
            'type' => ['required', 'in:day,week'],
            'date' => ['required', 'date_format:Y-m-d'],
            'shift_start_time' => ['required_if:type,day', 'nullable', 'date_format:H:i'],
            'starts' => ['required_if:type,week', 'nullable', 'array'],
            'starts.*' => ['nullable', 'date_format:H:i'],
            'reason' => ['required', 'string', 'max:500'],
        ]);

        $tz = $user->workTimezone();
        $earliest = Carbon::today($tz)->subDays(ShiftOverrideController::REQUEST_DAYS_BACK);
        if (Carbon::parse($data['date'], $tz)->lt($earliest)) {
            throw ValidationException::withMessages([
                'date' => 'Requests can go back '.ShiftOverrideController::REQUEST_DAYS_BACK.' days at most. Ask HR to change older days.',
            ]);
        }

        $starts = $data['type'] === 'week' ? UserWeekTimetable::normalizeStarts($data['starts'] ?? []) : null;

        DB::transaction(function () use ($user, $data, $starts) {
            // A newer request for the same day / start date replaces the old one.
            $user->shiftChangeRequests()->pending()
                ->where('type', $data['type'])
                ->whereDate('date', $data['date'])
                ->update(['status' => ShiftChangeRequest::CANCELLED, 'decision_note' => 'Replaced by a newer request', 'decided_at' => now()]);

            $user->shiftChangeRequests()->create([
                'type' => $data['type'],
                'date' => $data['date'],
                'shift_start_time' => $data['type'] === 'day' ? $data['shift_start_time'] : null,
                'starts' => $starts,
                'reason' => $data['reason'],
                'status' => ShiftChangeRequest::PENDING,
            ]);
        });

        return back()->with('success', 'Request sent. Your schedule changes once it is approved.');
    }

    /** Employee: withdraw their own pending request. */
    public function cancel(Request $request, ShiftChangeRequest $shiftRequest)
    {
        abort_unless($shiftRequest->user_id === $request->user()->id, 403);
        $updated = ShiftChangeRequest::whereKey($shiftRequest->id)->pending()
            ->update(['status' => ShiftChangeRequest::CANCELLED, 'decided_at' => now()]);

        return back()->with($updated ? 'success' : 'error', $updated ? 'Request cancelled.' : 'That request has already been decided.');
    }

    /** Approver page: pending first, then the last 30 days of decisions. */
    public function index(Request $request)
    {
        $actor = $request->user();
        $available = User::shiftTimetablesAvailable();

        $pending = $decided = collect();
        if ($available) {
            $with = ['user' => fn ($q) => $q->with(User::shiftEagerLoads()), 'decider:id,name'];
            $pending = ShiftChangeRequest::with($with)->pending()->orderBy('date')->orderBy('id')->limit(200)->get();
            $decided = ShiftChangeRequest::with($with)
                ->whereIn('status', [ShiftChangeRequest::APPROVED, ShiftChangeRequest::REJECTED])
                ->where('decided_at', '>=', now()->subDays(30))
                ->latest('decided_at')->limit(50)->get();
        }

        $clockIns = $this->firstClockIns($pending->where('type', 'day'));

        return Inertia::render('ShiftRequests', [
            'available' => $available,
            'pending' => $pending->map(fn ($r) => $this->presentForApprover($r, $actor, $clockIns))->values(),
            'decided' => $decided->map(fn ($r) => self::presentRequest($r) + ['person' => $r->user?->name])->values(),
        ]);
    }

    public function approve(Request $request, ShiftChangeRequest $shiftRequest)
    {
        $actor = $request->user();
        abort_if($shiftRequest->user_id === $actor->id, 403, 'Someone else has to approve your own request.');
        $note = $request->validate(['note' => ['nullable', 'string', 'max:500']])['note'] ?? null;

        $done = DB::transaction(function () use ($shiftRequest, $actor, $note) {
            $req = ShiftChangeRequest::whereKey($shiftRequest->id)->lockForUpdate()->first();
            if (! $req || $req->status !== ShiftChangeRequest::PENDING) {
                return false;
            }
            $this->changes->applyRequest($req, $actor);
            $req->update(['status' => ShiftChangeRequest::APPROVED, 'decided_by' => $actor->id, 'decided_at' => now(), 'decision_note' => $note]);

            return true;
        });

        return back()->with($done ? 'success' : 'error', $done ? 'Approved. The schedule is updated.' : 'That request was already decided or withdrawn.');
    }

    public function reject(Request $request, ShiftChangeRequest $shiftRequest)
    {
        $actor = $request->user();
        abort_if($shiftRequest->user_id === $actor->id, 403, 'Someone else has to decide your own request.');
        $note = $request->validate(['note' => ['nullable', 'string', 'max:500']])['note'] ?? null;

        $updated = ShiftChangeRequest::whereKey($shiftRequest->id)->pending()->update([
            'status' => ShiftChangeRequest::REJECTED, 'decided_by' => $actor->id, 'decided_at' => now(), 'decision_note' => $note,
        ]);

        return back()->with($updated ? 'success' : 'error', $updated ? 'Request rejected.' : 'That request was already decided or withdrawn.');
    }

    public static function presentRequest(ShiftChangeRequest $r): array
    {
        return [
            'id' => $r->id,
            'type' => $r->type,
            'date' => $r->date->toDateString(),
            'date_label' => $r->date->format('D, M j, Y'),
            'shift_start_time' => $r->shift_start_time ? substr((string) $r->shift_start_time, 0, 5) : null,
            'starts' => $r->starts ? UserWeekTimetable::normalizeStarts($r->starts) : null,
            'reason' => $r->reason,
            'status' => $r->status,
            'decision_note' => $r->decision_note,
            'decided_by' => $r->decider?->name,
            'decided_at' => $r->decided_at?->toIso8601String(),
            'created_at' => $r->created_at?->toIso8601String(),
        ];
    }

    private function presentForApprover(ShiftChangeRequest $r, User $actor, array $clockIns): array
    {
        $user = $r->user;
        $tz = $user->workTimezone();
        $date = $r->date->toDateString();
        $shift = $user->effectiveShiftFor($date);
        $currentStart = $shift['start_time']?->format('H:i');

        $row = self::presentRequest($r) + [
            'person' => $user->name,
            'user_id' => $user->id,
            'is_own' => $user->id === $actor->id,
            'hours' => $shift['hours'],
            'grace_minutes' => $shift['grace_minutes'],
            'current_start' => $currentStart,
            'previous_month' => $r->date->format('Y-m') < Carbon::now($tz)->format('Y-m'),
            'clock_in' => null,
            'sent_after_start' => false,
        ];

        if ($r->type === 'week') {
            // The weekday starts in force on the start date, for comparison.
            $current = [];
            foreach (UserWeekTimetable::DAYS as $iso => $key) {
                $d = $r->date->copy()->startOfWeek(Carbon::MONDAY)->addDays($iso - 1);
                $d = $d->lt($r->date) ? $d->addWeek() : $d;
                $current[$key] = $user->effectiveShiftFor($d->toDateString())['start_time']?->format('H:i');
            }
            $row['current_starts'] = $current;
        } else {
            $row['clock_in'] = $clockIns[$user->id.'|'.$date] ?? null;
            if ($currentStart) {
                $startAt = Carbon::parse($date.' '.$currentStart, $tz);
                $row['sent_after_start'] = $r->created_at && $r->created_at->copy()->setTimezone($tz)->gt($startAt);
            }
        }

        return $row;
    }

    /** First clock-in time (HH:MM, worker's zone) per user|date, one query. */
    private function firstClockIns($requests): array
    {
        if ($requests->isEmpty()) {
            return [];
        }
        $out = [];
        TimeEntry::query()
            ->whereIn('user_id', $requests->pluck('user_id')->unique())
            ->where('action_type', 'clock_in')
            ->whereIn(DB::raw('DATE(action_date)'), $requests->map(fn ($r) => $r->date->toDateString())->unique()->values())
            ->orderBy('action_timestamp')
            ->get(['id', 'user_id', 'action_timestamp', 'action_date'])
            ->each(function (TimeEntry $e) use (&$out, $requests) {
                $key = $e->user_id.'|'.$e->action_date->toDateString();
                if (! isset($out[$key])) {
                    $tz = $requests->firstWhere('user_id', $e->user_id)?->user?->workTimezone() ?? 'Asia/Karachi';
                    $out[$key] = Carbon::parse($e->action_timestamp)->setTimezone($tz)->format('H:i');
                }
            });

        return $out;
    }
}
