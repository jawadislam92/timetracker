<?php

namespace App\Http\Controllers;

use App\Models\WorkHour;
use App\Support\HourApprovals;
use App\Support\WorkTypes;
use Carbon\Carbon;
use Illuminate\Http\Request;
use Inertia\Inertia;

/**
 * The hours inbox: team leads approve their team's work entries, one line per
 * person per day; HR also sees people with no lead and anything a lead left
 * waiting too long. Approving only changes the approval columns, never the
 * hours themselves.
 */
class HourApprovalController extends Controller
{
    /** Most entries the inbox loads at once; the rest appear as these are cleared. */
    private const LIMIT = 600;

    public function index(Request $request)
    {
        $actor = $request->user();
        abort_unless(HourApprovals::canReview($actor), 403, 'Hour approvals are off, or you have no team to review.');

        $views = HourApprovals::viewsFor($actor);
        $view = in_array($request->input('view'), $views, true) ? $request->input('view') : $views[0];

        $entries = HourApprovals::reviewQuery($actor, $view)
            ->with(['user:id,name,avatar,designation,team_lead_id', 'user.teamLead:id,name', 'client:id,name'])
            ->orderBy('date')->orderBy('user_id')->orderBy('id')
            ->limit(self::LIMIT + 1)
            ->get();
        $truncated = $entries->count() > self::LIMIT;
        $entries = $entries->take(self::LIMIT);

        $remindCutoff = HourApprovals::cutoff(HourApprovals::settings()['remind_days']);
        $escalateCutoff = HourApprovals::cutoff(HourApprovals::settings()['escalate_days']);

        $groups = $entries
            ->groupBy(fn (WorkHour $w) => $w->user_id.'|'.Carbon::parse($w->date)->toDateString())
            ->map(function ($rows) use ($actor, $remindCutoff, $escalateCutoff) {
                $first = $rows->first();
                $user = $first->user;
                $date = Carbon::parse($first->date);
                $oldest = $rows->min(fn (WorkHour $w) => $w->approval_requested_at ?? $w->created_at);

                return [
                    'key' => $user->id.'|'.$date->toDateString(),
                    'user' => [
                        'id' => $user->id,
                        'name' => $user->name,
                        'designation' => $user->designation,
                        'avatar_url' => $user->avatar_url,
                        'lead' => $user->teamLead?->name,
                    ],
                    'via_hr' => (int) $user->team_lead_id !== (int) $actor->id,
                    'date' => $date->toDateString(),
                    'date_label' => $date->format('D, j M'),
                    'total' => round((float) $rows->sum('hours'), 2),
                    'billable' => round((float) $rows->whereIn('work_type', WorkTypes::BILLABLE)->sum('hours'), 2),
                    'overdue' => $oldest && Carbon::parse($oldest)->lt($remindCutoff),
                    'escalated' => $oldest && Carbon::parse($oldest)->lt($escalateCutoff),
                    'entries' => $rows->map(fn (WorkHour $w) => [
                        'id' => $w->id,
                        // What the lead saw; a decision is refused if it changed since.
                        'v' => $w->updated_at?->getTimestamp(),
                        'hours' => round((float) $w->hours, 2),
                        'work_type' => $w->work_type,
                        'type_label' => WorkTypes::LABELS[$w->work_type] ?? $w->work_type,
                        'billable' => in_array($w->work_type, WorkTypes::BILLABLE, true),
                        'client' => $w->client?->name,
                        'tracker' => $w->tracker,
                        'description' => $w->description,
                        'source' => $w->source,
                    ])->values(),
                ];
            })
            ->values();

        $recent = WorkHour::query()
            ->with(['user:id,name', 'approver:id,name'])
            ->whereIn('approval_status', [WorkHour::APPROVED, WorkHour::REJECTED])
            ->where('approved_by', $actor->id)
            ->where('approved_at', '>=', now()->subDays(7))
            ->latest('approved_at')
            ->limit(400)
            ->get()
            ->groupBy(fn ($w) => $w->user_id.'|'.Carbon::parse($w->date)->toDateString().'|'.$w->approval_status)
            ->map(fn ($rows) => [
                'key' => $rows->first()->user_id.'|'.Carbon::parse($rows->first()->date)->toDateString().'|'.$rows->first()->approval_status,
                'person' => $rows->first()->user?->name,
                'date_label' => Carbon::parse($rows->first()->date)->format('D, j M'),
                'status' => $rows->first()->approval_status,
                'hours' => round((float) $rows->sum('hours'), 2),
                'note' => $rows->first()->approval_note,
                'at' => $rows->max('approved_at')?->toIso8601String(),
            ])
            ->sortByDesc('at')
            ->take(30)
            ->values();

        return Inertia::render('HourApprovals', [
            'view' => $view,
            'views' => $views,
            'groups' => $groups,
            'truncated' => $truncated,
            'recent' => $recent,
            'canSeeShifts' => $actor->hasPermission('shift.manage_all'),
            'settings' => HourApprovals::settings(),
        ]);
    }

    public function approve(Request $request)
    {
        $ids = $this->allowedIds($request);
        $done = $ids ? WorkHour::query()->whereIn('id', $ids)->pendingApproval()->update([
            'approval_status' => WorkHour::APPROVED,
            'approved_by' => $request->user()->id,
            'approved_at' => now(),
            'approval_note' => null,
        ]) : 0;

        return back()->with($done ? 'success' : 'error', $done ? $this->countLabel($done).' approved.'.$this->changedNote() : ($this->changedSinceShown ? trim($this->changedNote()) : 'Nothing approved: those entries were already decided.'));
    }

    public function reject(Request $request)
    {
        $note = $request->validate(['note' => ['required', 'string', 'max:500']], ['note.required' => 'Say what needs fixing, so they know what to change.'])['note'];
        $ids = $this->allowedIds($request);
        $done = $ids ? WorkHour::query()->whereIn('id', $ids)->pendingApproval()->update([
            'approval_status' => WorkHour::REJECTED,
            'approved_by' => $request->user()->id,
            'approved_at' => now(),
            'approval_note' => $note,
        ]) : 0;

        return back()->with($done ? 'success' : 'error', $done ? $this->countLabel($done).' sent back with your note.'.$this->changedNote() : ($this->changedSinceShown ? trim($this->changedNote()) : 'Nothing sent back: those entries were already decided.'));
    }

    /** The requested ids this person may decide: waiting, not their own, and theirs to approve. */
    private int $changedSinceShown = 0;

    private function changedNote(): string
    {
        return $this->changedSinceShown
            ? ' '.$this->countLabel($this->changedSinceShown).' changed after you opened the page, so '.($this->changedSinceShown === 1 ? 'it was' : 'they were').' left for you to look at again.'
            : '';
    }

    private function allowedIds(Request $request): array
    {
        $actor = $request->user();
        abort_unless(HourApprovals::enabled(), 403, 'Hour approvals are switched off.');

        $data = $request->validate([
            'ids' => ['required', 'array', 'min:1', 'max:2000'],
            'ids.*' => ['integer'],
            'seen' => ['nullable', 'array'],
        ]);
        $seen = $data['seen'] ?? [];

        $entries = WorkHour::query()->with('user:id,team_lead_id,role')
            ->whereIn('id', $data['ids'])->pendingApproval()->get(['id', 'user_id', 'updated_at']);

        // Skip anything edited after the lead opened the page, so nobody
        // approves 8h having been shown 2h. They see it again on reload.
        $fresh = $entries->filter(fn (WorkHour $w) => ! array_key_exists($w->id, $seen)
            || (string) $seen[$w->id] === (string) $w->updated_at?->getTimestamp());
        $this->changedSinceShown = $entries->count() - $fresh->count();
        $entries = $fresh;

        $allowed = $entries->filter(fn (WorkHour $w) => $w->user && HourApprovals::canApprove($actor, $w->user))->pluck('id')->all();
        abort_if($entries->isNotEmpty() && ! $allowed, 403, 'You can only decide hours for your own team, and never your own.');

        return $allowed;
    }

    private function countLabel(int $n): string
    {
        return $n === 1 ? '1 entry' : "{$n} entries";
    }
}
