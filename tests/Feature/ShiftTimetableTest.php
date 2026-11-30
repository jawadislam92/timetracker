<?php

namespace Tests\Feature;

use App\Models\ShiftChangeRequest;
use App\Models\TimeEntry;
use App\Models\User;
use App\Models\UserShiftOverride;
use App\Models\UserWeekTimetable;
use App\Support\AttendanceHours;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Tests\TestCase;

/**
 * Weekly timetables + shift change requests: students whose start moves with
 * their classes. Only the start moves; hours and grace stay.
 */
class ShiftTimetableTest extends TestCase
{
    use RefreshDatabase;

    private const TZ = 'Asia/Karachi';

    protected function tearDown(): void
    {
        Carbon::setTestNow();
        User::forgetShiftHistoryAvailability();
        parent::tearDown();
    }

    private function staff(array $attrs = []): User
    {
        return User::factory()->create(array_merge([
            'role' => 'member', 'email_verified_at' => now(),
            'shift_start_time' => '09:00', 'shift_hours' => 8, 'shift_grace_minutes' => 15,
        ], $attrs));
    }

    private function manager(): User
    {
        return $this->staff(['permissions' => ['shift.manage_all']]);
    }

    private function timetable(User $user, string $from, array $starts): UserWeekTimetable
    {
        return UserWeekTimetable::create(['user_id' => $user->id, 'effective_from' => $from, 'starts' => UserWeekTimetable::normalizeStarts($starts)]);
    }

    private function entry(User $user, string $type, string $at): TimeEntry
    {
        $ts = Carbon::parse($at, self::TZ);

        return TimeEntry::create([
            'user_id' => $user->id, 'action_type' => $type, 'action_timestamp' => $ts,
            'action_date' => $user->attendanceDateFor($ts), 'action_time' => $ts->toTimeString(),
        ]);
    }

    private function start(User $user, string $date): ?string
    {
        return User::with(User::shiftEagerLoads())->find($user->id)->effectiveShiftFor($date)['start_time']?->format('H:i');
    }

    // 2026-06-15 and 2026-06-22 are Mondays.

    public function test_day_change_beats_timetable_which_beats_usual_start(): void
    {
        $user = $this->staff();
        $this->timetable($user, '2026-06-15', ['mon' => '14:00', 'wed' => '11:30']);
        UserShiftOverride::create(['user_id' => $user->id, 'date' => '2026-06-22', 'shift_start_time' => '10:00']);

        $this->assertSame('14:00', $this->start($user, '2026-06-15')); // timetable Monday
        $this->assertSame('11:30', $this->start($user, '2026-06-17')); // timetable Wednesday
        $this->assertSame('09:00', $this->start($user, '2026-06-16')); // blank Tuesday = usual
        $this->assertSame('10:00', $this->start($user, '2026-06-22')); // day change wins

        $shift = User::with(User::shiftEagerLoads())->find($user->id)->effectiveShiftFor('2026-06-15');
        $this->assertSame(8.0, $shift['hours']);
        $this->assertSame(15, $shift['grace_minutes']);
    }

    public function test_days_before_a_timetable_starts_keep_the_old_time(): void
    {
        $user = $this->staff();
        $this->timetable($user, '2026-06-15', ['mon' => '14:00']);
        $this->timetable($user, '2026-06-29', []); // ended

        $this->assertSame('09:00', $this->start($user, '2026-06-08'));
        $this->assertSame('14:00', $this->start($user, '2026-06-22'));
        $this->assertSame('09:00', $this->start($user, '2026-06-29'));
    }

    public function test_pending_request_changes_nothing_and_approval_clears_the_late_mark(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-23 10:00', self::TZ));
        $user = $this->staff();
        $manager = $this->manager();
        $clockIn = $this->entry($user, 'clock_in', '2026-06-22 13:55');
        $late = fn () => AttendanceHours::isLateClockIn(User::with(User::shiftEagerLoads())->find($user->id), Carbon::parse('2026-06-22', self::TZ), $clockIn, self::TZ);

        $this->assertTrue($late());

        $this->actingAs($user)->post('/shift-requests', [
            'type' => 'day', 'date' => '2026-06-22', 'shift_start_time' => '14:00', 'reason' => 'Lab ran late',
        ])->assertSessionHas('success');
        $req = ShiftChangeRequest::firstOrFail();
        $this->assertSame('pending', $req->status);
        $this->assertTrue($late());

        $this->actingAs($manager)->post("/shift-requests/{$req->id}/approve", ['note' => 'ok'])->assertSessionHas('success');

        $this->assertSame('approved', $req->fresh()->status);
        $this->assertFalse($late());
        $this->assertDatabaseHas('tracking_audit_logs', ['subject_user_id' => $user->id, 'actor_user_id' => $manager->id, 'action' => 'shift.override']);

        // Approving twice does nothing more.
        $this->actingAs($manager)->post("/shift-requests/{$req->id}/approve")->assertSessionHas('error');
    }

    public function test_week_request_approval_creates_the_timetable(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-20 10:00', self::TZ));
        $user = $this->staff();
        $this->actingAs($user)->post('/shift-requests', [
            'type' => 'week', 'date' => '2026-06-22', 'starts' => ['mon' => '14:00', 'fri' => '12:00', 'tue' => null], 'reason' => 'New semester',
        ])->assertSessionHas('success');

        $req = ShiftChangeRequest::firstOrFail();
        $this->actingAs($this->manager())->post("/shift-requests/{$req->id}/approve")->assertSessionHas('success');

        $this->assertSame('14:00', $this->start($user, '2026-06-22'));
        $this->assertSame('12:00', $this->start($user, '2026-06-26'));
        $this->assertSame('09:00', $this->start($user, '2026-06-15'));
    }

    public function test_nobody_can_approve_their_own_request(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-23 10:00', self::TZ));
        $manager = $this->manager();
        $this->actingAs($manager)->post('/shift-requests', [
            'type' => 'day', 'date' => '2026-06-24', 'shift_start_time' => '12:00', 'reason' => 'Class',
        ])->assertSessionHas('success');
        $req = ShiftChangeRequest::firstOrFail();

        $this->actingAs($manager)->post("/shift-requests/{$req->id}/approve")->assertForbidden();
        $this->assertSame('pending', $req->fresh()->status);
        $this->assertSame(0, UserShiftOverride::count());
    }

    public function test_employee_without_permission_cannot_approve(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-23 10:00', self::TZ));
        $a = $this->staff();
        $b = $this->staff();
        $this->actingAs($a)->post('/shift-requests', ['type' => 'day', 'date' => '2026-06-24', 'shift_start_time' => '12:00', 'reason' => 'x']);
        $req = ShiftChangeRequest::firstOrFail();

        $this->actingAs($b)->post("/shift-requests/{$req->id}/approve")->assertForbidden();
        $this->actingAs($b)->post("/shift-requests/{$req->id}/cancel")->assertForbidden();
        $this->actingAs($b)->post('/shift-timetables', ['user_id' => $a->id, 'effective_from' => '2026-06-24', 'starts' => ['mon' => '10:00']])->assertForbidden();
    }

    public function test_requests_reach_back_seven_days_only(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-23 10:00', self::TZ));
        $user = $this->staff();

        $this->actingAs($user)->post('/shift-requests', ['type' => 'day', 'date' => '2026-06-15', 'shift_start_time' => '12:00', 'reason' => 'x'])
            ->assertSessionHasErrors('date');
        $this->actingAs($user)->post('/shift-requests', ['type' => 'day', 'date' => '2026-06-16', 'shift_start_time' => '12:00', 'reason' => 'x'])
            ->assertSessionHas('success');
    }

    public function test_hr_can_set_a_timetable_directly_but_not_their_own(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-20 10:00', self::TZ));
        $user = $this->staff();
        $hr = $this->manager();

        $this->actingAs($hr)->post('/shift-timetables', ['user_id' => $user->id, 'effective_from' => '2026-06-22', 'starts' => ['mon' => '15:00']])
            ->assertSessionHas('success');
        $this->assertSame('15:00', $this->start($user, '2026-06-22'));
        $this->assertDatabaseHas('tracking_audit_logs', ['subject_user_id' => $user->id, 'action' => 'shift.timetable']);

        $this->actingAs($hr)->post('/shift-timetables', ['user_id' => $hr->id, 'effective_from' => '2026-06-22', 'starts' => ['mon' => '15:00']])
            ->assertForbidden();

        // Super Admins may set their own.
        $admin = $this->staff(['role' => 'super_admin']);
        $this->actingAs($admin)->post('/shift-timetables', ['user_id' => $admin->id, 'effective_from' => '2026-06-22', 'starts' => ['mon' => '15:00']])
            ->assertSessionHas('success');
    }

    public function test_auto_clock_out_moves_with_the_timetable_start(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-22 23:00', self::TZ));
        $user = $this->staff();
        $this->timetable($user, '2026-06-15', ['mon' => '14:00']);
        $this->entry($user->fresh(), 'clock_in', '2026-06-22 14:00');

        $this->artisan('attendance:auto-clock-out', ['--user' => $user->id, '--buffer-minutes' => 20])->assertExitCode(0);

        $out = TimeEntry::where('user_id', $user->id)->where('action_type', 'clock_out')->first();
        $this->assertNotNull($out);
        $this->assertSame('22:20', Carbon::parse($out->action_timestamp)->setTimezone(self::TZ)->format('H:i'));
    }

    public function test_auto_clock_out_waits_for_a_pending_later_start(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-22 18:00', self::TZ));
        $user = $this->staff();
        $this->entry($user, 'clock_in', '2026-06-22 14:00');
        ShiftChangeRequest::create(['user_id' => $user->id, 'type' => 'day', 'date' => '2026-06-22', 'shift_start_time' => '14:00', 'reason' => 'x', 'status' => 'pending']);

        $this->artisan('attendance:auto-clock-out', ['--user' => $user->id, '--buffer-minutes' => 20])->assertExitCode(0);

        $this->assertSame(0, TimeEntry::where('user_id', $user->id)->where('action_type', 'clock_out')->count());
    }

    public function test_backdated_approval_refiles_a_punch_without_touching_its_timestamp(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-24 10:00', self::TZ));
        $user = $this->staff();
        // 22:00 on the 22nd belongs to the 22nd under a 09:00 start...
        $punch = $this->entry($user, 'clock_in', '2026-06-22 22:00');
        $this->assertSame('2026-06-22', substr((string) $punch->getRawOriginal('action_date'), 0, 10));
        $rawTs = DB::table('time_entries')->where('id', $punch->id)->value('action_timestamp');

        // ...but once the 23rd starts at 00:30 it is an early arrival for the 23rd.
        $this->actingAs($user)->post('/shift-requests', ['type' => 'day', 'date' => '2026-06-23', 'shift_start_time' => '00:30', 'reason' => 'Night lab']);
        $req = ShiftChangeRequest::firstOrFail();
        $this->actingAs($this->manager())->post("/shift-requests/{$req->id}/approve")->assertSessionHas('success');

        $row = DB::table('time_entries')->where('id', $punch->id)->first();
        $this->assertSame('2026-06-23', substr((string) $row->action_date, 0, 10));
        $this->assertSame($rawTs, $row->action_timestamp);
        $this->assertDatabaseHas('tracking_audit_logs', ['subject_user_id' => $user->id, 'action' => 'attendance.punches_refiled']);
    }

    public function test_resolving_many_days_for_many_people_runs_no_extra_queries(): void
    {
        foreach (range(1, 3) as $i) {
            $u = $this->staff();
            $this->timetable($u, '2026-06-01', ['mon' => '14:00']);
            UserShiftOverride::create(['user_id' => $u->id, 'date' => '2026-06-10', 'shift_start_time' => '10:00']);
        }
        $users = User::with(User::shiftEagerLoads())->get();

        DB::enableQueryLog();
        foreach ($users as $u) {
            for ($d = 1; $d <= 30; $d++) {
                $u->effectiveShiftFor(sprintf('2026-06-%02d', $d));
            }
        }
        $this->assertCount(0, DB::getQueryLog());
    }

    public function test_attendance_still_works_before_the_migration_runs(): void
    {
        $user = $this->staff();
        Schema::drop('shift_change_requests');
        Schema::drop('user_week_timetables');
        User::forgetShiftHistoryAvailability();

        $this->assertFalse(User::shiftTimetablesAvailable());
        $this->assertNotContains('weekTimetables', User::shiftEagerLoads());
        $this->assertSame('09:00', $this->start($user, '2026-06-22'));

        $this->actingAs($user)->get('/my-schedule')->assertOk();
        $this->actingAs($user)->get('/dashboard')->assertOk();
    }

    public function test_my_schedule_page_shows_the_week_and_requests(): void
    {
        Carbon::setTestNow(Carbon::parse('2026-06-22 10:00', self::TZ));
        $user = $this->staff();
        $this->timetable($user, '2026-06-15', ['mon' => '14:00']);

        $this->actingAs($user)->get('/my-schedule')->assertOk()
            ->assertInertia(fn ($page) => $page->component('MySchedule')
                ->where('subject.week.0.start', '14:00')
                ->where('subject.week.0.end', '22:00')
                ->where('subject.week.0.source', 'week')
                ->where('canRequest', true)
                ->where('canEditDirect', false));

        $this->actingAs($this->manager())->get('/shift-requests')->assertOk();
        $this->actingAs($user)->get('/shift-requests')->assertForbidden();
    }
}
