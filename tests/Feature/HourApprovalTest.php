<?php

namespace Tests\Feature;

use App\Models\MonitoringSetting;
use App\Models\TrackingSession;
use App\Models\User;
use App\Models\WorkHour;
use App\Services\TrackingSessionService;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

/**
 * Team leads approve their team's hours. Covers the switch and per-type
 * settings, who may decide what, sending back and resubmitting, hand-over to
 * HR, reports leaving out sent-back hours, tracker re-syncs, and leads set on
 * users (including loops).
 */
class HourApprovalTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Carbon::setTestNow(Carbon::parse('2026-12-23 12:00:00', 'Asia/Karachi')); // a Wednesday
        MonitoringSetting::current()->update(['allow_offline_time' => true]);
    }

    private function turnOn(array $overrides = []): void
    {
        MonitoringSetting::current()->update($overrides + [
            'hour_approvals_enabled' => true,
            'hour_approval_types' => null, // null = every kind of hours
            'hour_approval_skip_tracker' => true,
            'hour_approval_remind_days' => 2,
            'hour_approval_escalate_days' => 4,
        ]);
    }

    private function log(User $user, string $type = 'office_work', int $hours = 2): WorkHour
    {
        $this->actingAs($user)->post(route('work-hours.store'), [
            'date' => '2026-12-22', 'hours' => $hours, 'minutes' => 0,
            'description' => 'Work', 'work_type' => $type,
        ])->assertSessionHasNoErrors();

        return WorkHour::where('user_id', $user->id)->latest('id')->firstOrFail();
    }

    /** @return array{0: User, 1: User} lead, member */
    private function team(): array
    {
        $lead = User::factory()->create(['name' => 'Lead']);
        $member = User::factory()->create(['name' => 'Member', 'team_lead_id' => $lead->id]);

        return [$lead, $member];
    }

    private function hr(): User
    {
        return User::factory()->create(['role' => 'admin', 'permissions' => ['work_hours.approve_all']]);
    }

    public function test_off_by_default_entries_need_nothing_and_inbox_is_closed(): void
    {
        [$lead, $member] = $this->team();
        $entry = $this->log($member);

        $this->assertNull($entry->approval_status);
        $this->actingAs($lead)->get(route('hour-approvals.index'))->assertForbidden();
        $this->actingAs($lead)->get(route('dashboard'))
            ->assertInertia(fn (Assert $p) => $p->where('hourApprovals.enabled', false)->where('hourApprovals.to_review', 0));
    }

    public function test_lead_sees_and_approves_their_team_day(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $a = $this->log($member, 'office_work', 2);
        $b = $this->log($member, 'manual', 3);
        $this->assertSame('pending', $a->approval_status);

        $this->actingAs($lead)->get(route('hour-approvals.index'))->assertOk()
            ->assertInertia(fn (Assert $p) => $p->component('HourApprovals')
                ->has('groups', 1)
                ->where('groups.0.total', 5)
                ->where('groups.0.billable', 3)
                ->where('groups.0.via_hr', false)
                ->where('hourApprovals.to_review', 2));

        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$a->id, $b->id]])->assertSessionHas('success');

        $this->assertSame('approved', $a->fresh()->approval_status);
        $this->assertSame($lead->id, $b->fresh()->approved_by);
        $this->assertSame(5.0, (float) WorkHour::sum('hours'), 'approving never changes the hours');
    }

    public function test_nobody_approves_their_own_hours_or_another_team(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $stranger = User::factory()->create();
        $entry = $this->log($member);

        $this->actingAs($stranger)->get(route('hour-approvals.index'))->assertForbidden();
        $this->actingAs($stranger)->post(route('hour-approvals.approve'), ['ids' => [$entry->id]])->assertForbidden();

        // A lead who is also HR still cannot approve their own entry.
        $lead->update(['permissions' => ['work_hours.approve_all']]);
        $own = $this->log($lead);
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$own->id]])->assertForbidden();
        $this->assertSame('pending', $own->fresh()->approval_status);

        // Mixed list: only the allowed entry is decided.
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$own->id, $entry->id]]);
        $this->assertSame('approved', $entry->fresh()->approval_status);
        $this->assertSame('pending', $own->fresh()->approval_status);
    }

    public function test_send_back_needs_a_note_stops_counting_and_editing_resubmits(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $entry = $this->log($member, 'manual', 4);
        $admin = User::factory()->create(['role' => 'super_admin']);

        $this->actingAs($lead)->post(route('hour-approvals.reject'), ['ids' => [$entry->id]])->assertSessionHasErrors('note');
        $this->actingAs($lead)->post(route('hour-approvals.reject'), ['ids' => [$entry->id], 'note' => 'Wrong client'])->assertSessionHas('success');
        $this->assertSame('rejected', $entry->fresh()->approval_status);

        // Sent-back hours drop out of the Summary while approvals are on.
        $this->actingAs($admin)->get('/summary?range=this_month')
            ->assertInertia(fn (Assert $p) => $p->where('rows', []));

        // The member sees the badge, fixes the entry, and it goes back to waiting.
        $this->actingAs($member)->get(route('work-hours.index'))
            ->assertInertia(fn (Assert $p) => $p->where('hourApprovals.sent_back', 1));
        $this->actingAs($member)->patch(route('work-hours.update', $entry), [
            'date' => '2026-12-22', 'hours' => 3, 'minutes' => 30, 'description' => 'Work', 'work_type' => 'manual',
        ])->assertSessionHasNoErrors();
        $fresh = $entry->fresh();
        $this->assertSame('pending', $fresh->approval_status);
        $this->assertNull($fresh->approval_note);

        // Waiting hours count, and are marked as waiting.
        $this->actingAs($admin)->get('/summary?range=this_month')
            ->assertInertia(fn (Assert $p) => $p->where('approvalsOn', true)
                ->where('rows.0.4', 3.5)->where('rows.0.5', 3.5));
    }

    public function test_owner_editing_an_approved_entry_sends_it_back_but_a_description_fix_does_not(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $entry = $this->log($member, 'office_work', 2);
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$entry->id]]);

        $payload = ['date' => '2026-12-22', 'hours' => 2, 'minutes' => 0, 'work_type' => 'office_work'];
        $this->actingAs($member)->patch(route('work-hours.update', $entry), $payload + ['description' => 'Clearer words']);
        $this->assertSame('approved', $entry->fresh()->approval_status);

        $this->actingAs($member)->patch(route('work-hours.update', $entry), ['hours' => 5] + $payload + ['description' => 'Clearer words']);
        $this->assertSame('pending', $entry->fresh()->approval_status);
    }

    public function test_settings_choose_which_hours_need_approval(): void
    {
        $this->turnOn(['hour_approval_types' => ['manual', 'tracker']]);
        [, $member] = $this->team();

        $this->assertNull($this->log($member, 'office_work')->approval_status);
        $this->assertSame('pending', $this->log($member, 'manual')->approval_status);

        // Switching the feature off: new entries need nothing, nothing is hidden.
        MonitoringSetting::current()->update(['hour_approvals_enabled' => false]);
        $this->assertNull($this->log($member, 'manual')->approval_status);
    }

    public function test_people_without_a_lead_and_overdue_items_go_to_hr(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $loner = User::factory()->create(['name' => 'No lead']);
        $hr = $this->hr();

        $lonerEntry = $this->log($loner);
        $teamEntry = $this->log($member);

        // HR's "needs you" view has the person with no lead, not the lead's fresh item.
        $this->actingAs($hr)->get(route('hour-approvals.index'))
            ->assertInertia(fn (Assert $p) => $p->has('groups', 1)->where('groups.0.user.name', 'No lead')->where('views', ['mine', 'all']));
        // The lead never sees the person they don't lead.
        $this->actingAs($lead)->get(route('hour-approvals.index'))
            ->assertInertia(fn (Assert $p) => $p->has('groups', 1)->where('groups.0.user.name', 'Member')->where('views', ['mine']));

        // Five working days later the lead's item is handed to HR too.
        WorkHour::whereKey($teamEntry->id)->update(['approval_requested_at' => Carbon::parse('2026-12-16 10:00', 'Asia/Karachi')]);
        $this->actingAs($hr)->get(route('hour-approvals.index'))
            ->assertInertia(fn (Assert $p) => $p->has('groups', 2));
        $this->actingAs($hr)->post(route('hour-approvals.approve'), ['ids' => [$teamEntry->id, $lonerEntry->id]]);
        $this->assertSame(0, WorkHour::pendingApproval()->count());
    }

    public function test_working_day_cutoff_skips_weekends(): void
    {
        // Wed 23 Dec minus 4 working days = Thu 17 Dec.
        $this->assertSame('2026-12-17', \App\Support\HourApprovals::cutoff(4)->toDateString());
        // Minus 2 = Mon 21 Dec.
        $this->assertSame('2026-12-21', \App\Support\HourApprovals::cutoff(2)->toDateString());
    }

    public function test_tracker_hours_follow_the_skip_setting_and_keep_decisions_on_resync(): void
    {
        [$lead, $member] = $this->team();
        $session = TrackingSession::create([
            'user_id' => $member->id, 'client_uuid' => 't-1',
            'started_at' => Carbon::parse('2026-12-23 09:00', 'Asia/Karachi'),
            'stopped_at' => Carbon::parse('2026-12-23 10:00', 'Asia/Karachi'),
            'last_heartbeat_at' => Carbon::parse('2026-12-23 10:00', 'Asia/Karachi'),
            'status' => TrackingSession::STATUS_STOPPED, 'total_seconds' => 3600, 'source' => 'desktop',
        ]);
        $sync = app(TrackingSessionService::class);

        $this->turnOn(['hour_approval_skip_tracker' => true]);
        $sync->syncWorkHour($session);
        $this->assertNull(WorkHour::where('tracking_session_id', $session->id)->value('approval_status'));

        $this->turnOn(['hour_approval_skip_tracker' => false]);
        $sync->syncWorkHour($session);
        $row = WorkHour::where('tracking_session_id', $session->id)->firstOrFail();
        $this->assertSame('pending', $row->approval_status);

        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$row->id]]);
        $sync->syncWorkHour($session->fresh());
        $this->assertSame('approved', WorkHour::where('tracking_session_id', $session->id)->value('approval_status'), 'same hours keep the decision');

        $session->update(['total_seconds' => 5400]);
        $sync->syncWorkHour($session->fresh());
        $this->assertSame('pending', WorkHour::where('tracking_session_id', $session->id)->value('approval_status'), 'changed hours need a fresh look');
    }

    public function test_team_lead_is_set_on_the_user_and_loops_are_refused(): void
    {
        $admin = User::factory()->create(['role' => 'super_admin']);
        $a = User::factory()->create();
        $b = User::factory()->create(['team_lead_id' => $a->id]);
        $c = User::factory()->create();

        // Bulk: b and c report to a; a itself is skipped (would lead itself).
        $this->actingAs($admin)->postJson(route('users.bulk-update'), [
            'user_ids' => [$a->id, $b->id, $c->id], 'set_team_lead' => true, 'team_lead_id' => $a->id,
        ])->assertOk();
        $this->assertNull($a->fresh()->team_lead_id);
        $this->assertSame($a->id, $c->fresh()->team_lead_id);

        // a cannot report to b, because b reports to a.
        $this->actingAs($admin)->patch(route('users.update', $a), [
            'name' => $a->name, 'email' => $a->email, 'role' => 'member', 'team_lead_id' => $b->id,
        ])->assertSessionHasErrors('team_lead_id');
        $this->assertNull($a->fresh()->team_lead_id);

        // The Add user form saves the lead too.
        $this->actingAs($admin)->post(route('users.store'), [
            'name' => 'New Person', 'email' => 'np@example.com', 'password' => 'longenoughpassword12', 'team_lead_id' => $a->id,
        ])->assertSessionHasNoErrors()->assertRedirect();
        $this->assertSame($a->id, User::where('email', 'np@example.com')->value('team_lead_id'));

        $this->actingAs($admin)->get(route('users.edit', $b))
            ->assertInertia(fn (Assert $p) => $p->where('user.team_lead_id', $a->id)->has('leadOptions'));
    }

    public function test_only_settings_admins_change_the_rules_and_values_are_checked(): void
    {
        $member = User::factory()->create();
        $admin = User::factory()->create(['role' => 'super_admin']);
        $payload = ['enabled' => true, 'types' => ['manual'], 'skip_tracker' => true, 'remind_days' => 2, 'escalate_days' => 4];

        $this->actingAs($member)->putJson(route('settings.hour-approvals.update'), $payload)->assertForbidden();
        $this->actingAs($admin)->putJson(route('settings.hour-approvals.update'), ['escalate_days' => 1] + $payload)->assertJsonValidationErrors('escalate_days');
        $this->actingAs($admin)->putJson(route('settings.hour-approvals.update'), ['types' => ['made_up']] + $payload)->assertJsonValidationErrors('types.0');
        $this->actingAs($admin)->putJson(route('settings.hour-approvals.update'), $payload)->assertOk();

        $s = MonitoringSetting::query()->find(1);
        $this->assertTrue($s->hour_approvals_enabled);
        $this->assertSame(['manual'], $s->hour_approval_types);
    }

    public function test_report_filter_and_reminders(): void
    {
        $this->turnOn();
        [$lead, $member] = $this->team();
        $admin = User::factory()->create(['role' => 'super_admin']);
        $waiting = $this->log($member, 'office_work', 2);
        $approved = $this->log($member, 'manual', 3);
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$approved->id]]);

        $this->actingAs($admin)->get(route('work-hours.report', ['approvals' => ['waiting']]))
            ->assertInertia(fn (Assert $p) => $p->where('totals.hours', fn ($h) => abs((float) $h - 2) < 0.001));

        // Nothing is old enough to remind about yet.
        $this->artisan('hours:approval-reminders', ['--dry-run' => true])->expectsOutput('0 reminder(s).')->assertSuccessful();

        WorkHour::whereKey($waiting->id)->update(['approval_requested_at' => Carbon::parse('2026-12-18 10:00', 'Asia/Karachi')]);
        $this->artisan('hours:approval-reminders', ['--dry-run' => true])
            ->expectsOutputToContain($lead->email)
            ->assertSuccessful();
    }
}
