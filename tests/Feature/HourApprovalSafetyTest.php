<?php

namespace Tests\Feature;

use App\Models\MonitoringSetting;
use App\Models\TrackingSession;
use App\Models\User;
use App\Models\WorkHour;
use App\Services\TrackingSessionService;
use App\Support\HourApprovals;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

/**
 * Hour approvals: the cases that would hurt in production. The site keeps
 * working before the migration runs; nobody gets around the rules; deleting
 * a lead doesn't break anything; reports and exports leave out sent-back
 * hours only while the feature is on.
 */
class HourApprovalSafetyTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Carbon::setTestNow(Carbon::parse('2026-12-23 12:00:00', 'Asia/Karachi'));
        HourApprovals::forgetAvailability();
        MonitoringSetting::current()->update(['allow_offline_time' => true]);
    }

    protected function tearDown(): void
    {
        HourApprovals::forgetAvailability();
        parent::tearDown();
    }

    private function turnOn(array $overrides = []): void
    {
        MonitoringSetting::current()->update($overrides + [
            'hour_approvals_enabled' => true, 'hour_approval_types' => null, 'hour_approval_skip_tracker' => true,
            'hour_approval_remind_days' => 2, 'hour_approval_escalate_days' => 4,
        ]);
    }

    private function log(User $user, string $type = 'office_work', int $hours = 2, array $extra = []): WorkHour
    {
        $this->actingAs($user)->post(route('work-hours.store'), $extra + [
            'date' => '2026-12-22', 'hours' => $hours, 'minutes' => 0, 'description' => 'Work', 'work_type' => $type,
        ])->assertSessionHasNoErrors();

        return WorkHour::where('user_id', $user->id)->latest('id')->firstOrFail();
    }

    public function test_the_site_keeps_working_before_the_migration_runs(): void
    {
        $admin = User::factory()->create(['role' => 'super_admin', 'tracks_time' => false]);
        $member = User::factory()->create();

        // Production pulls code first; migrate runs later. Simulate that gap.
        $migration = require database_path('migrations/2026_12_24_000001_add_team_leads_and_hour_approvals.php');
        $migration->down();
        HourApprovals::forgetAvailability();
        $this->assertFalse(HourApprovals::available());
        $this->assertFalse(HourApprovals::enabled());

        $entry = $this->log($member);
        $this->actingAs($member)->patch(route('work-hours.update', $entry), [
            'date' => '2026-12-22', 'hours' => 3, 'minutes' => 0, 'description' => 'Changed', 'work_type' => 'office_work',
        ])->assertSessionHasNoErrors();
        $this->assertSame(3.0, (float) $entry->fresh()->hours);

        foreach (['dashboard', 'work-hours.index', 'work-hours.report', 'summary.index', 'settings.index', 'users.index', 'team.index'] as $name) {
            $this->actingAs($admin)->get(route($name))->assertOk();
        }
        $this->actingAs($member)->get(route('dashboard'))
            ->assertInertia(fn (Assert $p) => $p->where('hourApprovals.enabled', false));
        $this->actingAs($admin)->get(route('users.edit', $member))
            ->assertOk()->assertInertia(fn (Assert $p) => $p->where('leadOptions', []));
        $this->actingAs($admin)->get(route('work-hours.export'))->assertOk();

        // Saving users still works, and a stray team_lead_id is ignored.
        $this->actingAs($admin)->patch(route('users.update', $member), [
            'name' => 'Renamed', 'email' => $member->email, 'role' => 'member', 'team_lead_id' => $admin->id,
        ])->assertSessionHasNoErrors();
        $this->assertSame('Renamed', $member->fresh()->name);
        $this->actingAs($admin)->post(route('users.store'), [
            'name' => 'Another', 'email' => 'another@example.com', 'password' => 'longenoughpassword12',
        ])->assertSessionHasNoErrors();
        $this->actingAs($admin)->postJson(route('users.bulk-update'), [
            'user_ids' => [$member->id], 'set_team_lead' => true, 'team_lead_id' => $admin->id,
        ])->assertOk();

        // New screens refuse politely instead of crashing.
        $this->actingAs($admin)->get(route('hour-approvals.index'))->assertForbidden();
        $this->actingAs($admin)->putJson(route('settings.hour-approvals.update'), [
            'enabled' => true, 'types' => [], 'skip_tracker' => true, 'remind_days' => 2, 'escalate_days' => 4,
        ])->assertStatus(503);
        $this->artisan('hours:approval-reminders', ['--dry-run' => true])->assertSuccessful();

        // Tracker hours still sync.
        $session = TrackingSession::create([
            'user_id' => $member->id, 'client_uuid' => 'pre-mig', 'started_at' => now()->subHours(2), 'stopped_at' => now()->subHour(),
            'last_heartbeat_at' => now()->subHour(), 'status' => TrackingSession::STATUS_STOPPED, 'total_seconds' => 3600, 'source' => 'desktop',
        ]);
        app(TrackingSessionService::class)->syncWorkHour($session);
        $this->assertSame(1, WorkHour::where('tracking_session_id', $session->id)->count());

        // Then migrate runs: the feature appears without anything else.
        $migration->up();
        HourApprovals::forgetAvailability();
        $this->assertTrue(HourApprovals::available());
        $this->assertFalse(HourApprovals::enabled(), 'off until someone switches it on');
    }

    public function test_members_cannot_set_their_own_approval(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);

        $entry = $this->log($member, 'office_work', 2, ['approval_status' => 'approved', 'approved_by' => $lead->id]);
        $this->assertSame('pending', $entry->approval_status);
        $this->assertNull($entry->approved_by);

        $this->actingAs($member)->patch(route('work-hours.update', $entry), [
            'date' => '2026-12-22', 'hours' => 2, 'minutes' => 0, 'description' => 'Work', 'work_type' => 'office_work',
            'approval_status' => 'approved',
        ]);
        $this->assertSame('pending', $entry->fresh()->approval_status);

        // A member can't approve their own team-mate either.
        $mate = User::factory()->create(['team_lead_id' => $lead->id]);
        $this->actingAs($mate)->post(route('hour-approvals.approve'), ['ids' => [$entry->id]])->assertForbidden();
        $this->assertSame('pending', $entry->fresh()->approval_status);
    }

    public function test_bulk_lead_change_needs_user_management_rights(): void
    {
        $member = User::factory()->create();
        $other = User::factory()->create();
        $this->actingAs($member)->postJson(route('users.bulk-update'), [
            'user_ids' => [$other->id], 'set_team_lead' => true, 'team_lead_id' => $member->id,
        ])->assertForbidden();
        $this->assertNull($other->fresh()->team_lead_id);
    }

    public function test_owners_never_need_approval(): void
    {
        $this->turnOn();
        $owner = User::factory()->create(['role' => 'owner', 'tracks_time' => false]);
        $this->assertFalse(HourApprovals::requiresApproval($owner, 'manual', 'manual'));
    }

    public function test_inactive_lead_hands_the_team_to_hr_and_deleting_a_lead_is_safe(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);
        $hr = User::factory()->create(['role' => 'admin', 'permissions' => ['work_hours.approve_all']]);
        $admin = User::factory()->create(['role' => 'super_admin']);
        $entry = $this->log($member);

        $this->actingAs($hr)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->has('groups', 0));

        $lead->update(['is_active' => false]);
        $this->actingAs($hr)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->has('groups', 1));

        // An approval by someone who is later deleted keeps the decision.
        $this->actingAs($hr)->post(route('hour-approvals.approve'), ['ids' => [$entry->id]]);
        $this->actingAs($admin)->delete(route('users.destroy', $lead))->assertSessionHasNoErrors();
        $this->actingAs($admin)->delete(route('users.destroy', $hr))->assertSessionHasNoErrors();
        $this->assertNull($member->fresh()->team_lead_id);
        $fresh = $entry->fresh();
        $this->assertSame('approved', $fresh->approval_status);
        $this->assertNull($fresh->approved_by);
    }

    public function test_reports_and_exports_leave_out_sent_back_hours_only_while_on(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);
        $admin = User::factory()->create(['role' => 'super_admin', 'tracks_time' => false]);
        $kept = $this->log($member, 'office_work', 2);
        $rejected = $this->log($member, 'office_work', 5);
        $this->actingAs($lead)->post(route('hour-approvals.reject'), ['ids' => [$rejected->id], 'note' => 'No']);

        $total = fn () => $this->actingAs($admin)->get(route('work-hours.report'))->viewData('page')['props']['totals']['hours'];
        $this->assertEqualsWithDelta(2.0, (float) $total(), 0.001);

        $exported = collect($this->actingAs($admin)->getJson(route('work-hours.export'))->assertOk()->json('data'))->pluck('id');
        $this->assertTrue($exported->contains($kept->id));
        $this->assertFalse($exported->contains($rejected->id));

        // The member's own diary still lists it, so they can fix it.
        $this->actingAs($member)->get(route('work-hours.index'))
            ->assertInertia(fn (Assert $p) => $p->where('workHours.data', fn ($rows) => collect($rows)->pluck('id')->contains($rejected->id)));

        // Switching the feature off counts everything again.
        MonitoringSetting::current()->update(['hour_approvals_enabled' => false]);
        $this->assertEqualsWithDelta(7.0, (float) $total(), 0.001);
    }

    public function test_approve_rejects_bad_input(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        User::factory()->create(['team_lead_id' => $lead->id]);

        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => []])->assertSessionHasErrors('ids');
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => range(1, 2001)])->assertSessionHasErrors('ids');
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => ['x']])->assertSessionHasErrors('ids.0');
        $this->actingAs($lead)->post(route('hour-approvals.reject'), ['ids' => [1], 'note' => str_repeat('a', 501)])->assertSessionHasErrors('note');
    }

    public function test_installed_check_is_cached_once_true(): void
    {
        $this->assertTrue(HourApprovals::available());
        $this->assertTrue(cache()->get('hour_approvals.available'));
        HourApprovals::forgetAvailability();
        $this->assertNull(cache()->get('hour_approvals.available'));
    }

    public function test_an_entry_edited_after_the_lead_opened_the_page_is_not_approved_blind(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);
        $entry = $this->log($member, 'office_work', 2);

        $shown = $this->actingAs($lead)->get(route('hour-approvals.index'))->viewData('page')['props']['groups'][0]['entries'][0]['v'];

        $this->travel(5)->seconds();
        $this->actingAs($member)->patch(route('work-hours.update', $entry), [
            'date' => '2026-12-22', 'hours' => 8, 'minutes' => 0, 'description' => 'Work', 'work_type' => 'office_work',
        ]);

        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$entry->id], 'seen' => [$entry->id => $shown]])
            ->assertSessionHas('error', fn ($m) => str_contains($m, 'changed after you opened the page'));
        $this->assertSame('pending', $entry->fresh()->approval_status);

        // With what is on screen now, it goes through.
        $now = $this->actingAs($lead)->get(route('hour-approvals.index'))->viewData('page')['props']['groups'][0]['entries'][0]['v'];
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$entry->id], 'seen' => [$entry->id => $now]])->assertSessionHas('success');
        $this->assertSame('approved', $entry->fresh()->approval_status);
    }

    public function test_resubmitting_restarts_the_waiting_clock(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);
        $hr = User::factory()->create(['role' => 'admin', 'permissions' => ['work_hours.approve_all']]);
        $entry = $this->log($member);
        WorkHour::whereKey($entry->id)->update(['created_at' => Carbon::parse('2026-12-01 10:00', 'Asia/Karachi')]);

        // Old row, but it only started waiting today: not overdue, not HR's yet.
        $this->actingAs($hr)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->has('groups', 0));
        $this->actingAs($lead)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->where('groups.0.overdue', false));

        WorkHour::whereKey($entry->id)->update(['approval_requested_at' => Carbon::parse('2026-12-14 10:00', 'Asia/Karachi')]);
        $this->actingAs($hr)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->has('groups', 1));

        // Sent back, fixed, resubmitted: the clock starts again.
        $this->actingAs($lead)->post(route('hour-approvals.reject'), ['ids' => [$entry->id], 'note' => 'Fix']);
        $this->actingAs($member)->patch(route('work-hours.update', $entry), [
            'date' => '2026-12-22', 'hours' => 1, 'minutes' => 0, 'description' => 'Work', 'work_type' => 'office_work',
        ]);
        $this->assertTrue(now()->isSameDay($entry->fresh()->approval_requested_at));
        $this->actingAs($hr)->get(route('hour-approvals.index'))->assertInertia(fn (Assert $p) => $p->has('groups', 0));
    }

    public function test_only_super_admins_pick_their_own_approver(): void
    {
        $manager = User::factory()->create(['role' => 'admin', 'permissions' => ['users.view', 'users.manage']]);
        $member = User::factory()->create();
        $other = User::factory()->create();

        // Can't make themselves someone's lead…
        $this->actingAs($manager)->patch(route('users.update', $member), [
            'name' => $member->name, 'email' => $member->email, 'role' => 'member', 'team_lead_id' => $manager->id,
        ]);
        $this->assertNull($member->fresh()->team_lead_id);
        $this->actingAs($manager)->postJson(route('users.bulk-update'), [
            'user_ids' => [$member->id], 'set_team_lead' => true, 'team_lead_id' => $manager->id,
        ])->assertOk();
        $this->assertNull($member->fresh()->team_lead_id);

        // …but can set other people's leads.
        $this->actingAs($manager)->patch(route('users.update', $member), [
            'name' => $member->name, 'email' => $member->email, 'role' => 'member', 'team_lead_id' => $other->id,
        ])->assertSessionHasNoErrors();
        $this->assertSame($other->id, $member->fresh()->team_lead_id);

        // A Super Admin can do either.
        $admin = User::factory()->create(['role' => 'super_admin']);
        $this->actingAs($admin)->patch(route('users.update', $member), [
            'name' => $member->name, 'email' => $member->email, 'role' => 'member', 'team_lead_id' => $admin->id,
        ])->assertSessionHasNoErrors();
        $this->assertSame($admin->id, $member->fresh()->team_lead_id);
    }

    public function test_export_follows_the_approval_filter(): void
    {
        $this->turnOn();
        $lead = User::factory()->create();
        $member = User::factory()->create(['team_lead_id' => $lead->id]);
        $admin = User::factory()->create(['role' => 'super_admin', 'tracks_time' => false]);
        $waiting = $this->log($member, 'office_work', 2);
        $approved = $this->log($member, 'office_work', 3);
        $this->actingAs($lead)->post(route('hour-approvals.approve'), ['ids' => [$approved->id]]);

        $ids = fn (string $f) => collect($this->actingAs($admin)->getJson(route('work-hours.export', ['approvals' => [$f]]))->json('data'))->pluck('id')->all();
        $this->assertSame([$waiting->id], $ids('waiting'));
        $this->assertSame([$approved->id], $ids('approved'));
    }
}
