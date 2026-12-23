<?php

namespace App\Console\Commands;

use App\Models\User;
use App\Models\WorkHour;
use App\Services\SlackBotService;
use App\Support\HourApprovals;
use Illuminate\Console\Command;

/**
 * Once a working day: remind each team lead on Slack about hours that have
 * waited past the reminder day, and tell HR about hours that need them
 * (people with no lead, or past the hand-over day). Nothing is ever
 * approved automatically.
 */
class HourApprovalReminders extends Command
{
    protected $signature = 'hours:approval-reminders {--dry-run : List who would be messaged without sending}';

    protected $description = 'Slack-remind team leads (and HR) about hours waiting for approval';

    public function handle(SlackBotService $slack): int
    {
        if (! HourApprovals::enabled()) {
            $this->info('Hour approvals are off. Nothing to do.');

            return self::SUCCESS;
        }
        if (! $this->option('dry-run') && ! $slack->configured()) {
            $this->warn('Slack is not configured. No reminders sent.');

            return self::SUCCESS;
        }

        $settings = HourApprovals::settings();
        $remindCutoff = HourApprovals::cutoff($settings['remind_days']);
        $url = route('hour-approvals.index');
        $messages = [];

        // Leads: their own team's entries waiting past the reminder day.
        // Grouped in PHP so this runs the same on MySQL and SQLite.
        $waiting = WorkHour::query()->pendingApproval()->where('created_at', '<', $remindCutoff)
            ->with('user:id,team_lead_id')
            ->get(['id', 'user_id', 'date'])
            ->filter(fn ($w) => $w->user?->team_lead_id)
            ->groupBy(fn ($w) => $w->user->team_lead_id);
        $leads = User::query()->active()->whereIn('id', $waiting->keys())->get()->keyBy('id');
        foreach ($waiting as $leadId => $rows) {
            $lead = $leads->get($leadId);
            if (! $lead) {
                continue; // inactive lead: HR picks these up below
            }
            $days = $rows->unique(fn ($w) => $w->user_id.'|'.$w->date)->count();
            $people = $rows->pluck('user_id')->unique()->count();
            $messages[$lead->email] = "You have {$this->days($days)} of hours from {$this->people($people)} waiting for your approval for more than {$settings['remind_days']} working days. Review them: {$url}";
        }

        // HR: the "needs you" view of every approve_all holder.
        $hr = User::query()->active()->staff()->get()
            ->filter(fn (User $u) => ! $u->isSuperAdmin() && in_array('work_hours.approve_all', $u->permissions ?? [], true));
        if ($hr->isEmpty()) {
            // Nobody named as HR: fall back to the Super Admins.
            $hr = User::query()->active()->staff()->where('role', 'super_admin')->get();
        }
        foreach ($hr as $person) {
            $entries = HourApprovals::reviewQuery($person)
                ->whereNotIn('user_id', User::query()->select('id')->where('team_lead_id', $person->id))
                ->get(['user_id', 'date']);
            if ($entries->isEmpty()) {
                continue;
            }
            $days = $entries->unique(fn ($w) => $w->user_id.'|'.$w->date)->count();
            $people = $entries->pluck('user_id')->unique()->count();
            $line = "{$this->days($days)} of hours from {$this->people($people)} need HR: no team lead, or left waiting for {$settings['escalate_days']}+ working days. Review them: {$url}";
            $messages[$person->email] = isset($messages[$person->email]) ? $messages[$person->email]."\n".$line : $line;
        }

        foreach ($messages as $email => $text) {
            if ($this->option('dry-run')) {
                $this->line("{$email}: {$text}");

                continue;
            }
            $sent = $slack->dmByEmail($email, $text);
            $this->line(($sent ? 'Sent' : 'Not on Slack').": {$email}");
        }
        $this->info(count($messages).' reminder(s).');

        return self::SUCCESS;
    }

    private function days(int $n): string
    {
        return $n === 1 ? '1 day' : "{$n} days";
    }

    private function people(int $n): string
    {
        return $n === 1 ? '1 person' : "{$n} people";
    }
}
