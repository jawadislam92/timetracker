<?php

namespace Tests\Feature;

use App\Models\ManualAttendanceMark;
use App\Models\TimeEntry;
use App\Models\User;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class LatenessReportTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Carbon::setTestNow(Carbon::parse('2026-11-20 20:00:00', 'Asia/Karachi'));
    }

    protected function tearDown(): void
    {
        Carbon::setTestNow();
        parent::tearDown();
    }

    private function clockIn(User $user, string $date, string $time): void
    {
        TimeEntry::create([
            'user_id' => $user->id,
            'action_type' => 'clock_in',
            'action_timestamp' => Carbon::parse("{$date} {$time}", 'Asia/Karachi'),
            'action_date' => $date,
            'action_time' => $time,
        ]);
    }

    private function staff(string $name): User
    {
        return User::factory()->create(['name' => $name, 'shift_start_time' => '10:00:00', 'shift_grace_minutes' => 15, 'shift_hours' => 9, 'joining_date' => '2026-01-01']);
    }

    public function test_counts_lates_and_minutes_with_the_grid_rule(): void
    {
        $owner = User::factory()->create(['role' => 'owner', 'name' => 'Olivia Owner']);
        $ali = $this->staff('Ali');
        $sara = $this->staff('Sara');

        // Mon 16 – Wed 18 Nov 2026. Ali: 10:10 is inside grace (on time), 10:26 late 26, 11:30 late 90.
        $this->clockIn($ali, '2026-11-16', '10:10:00');
        $this->clockIn($ali, '2026-11-17', '10:26:00');
        $this->clockIn($ali, '2026-11-18', '11:30:00');
        // Sara: on time Monday, manual leave Tuesday, absent Wednesday.
        $this->clockIn($sara, '2026-11-16', '09:55:00');
        ManualAttendanceMark::create(['user_id' => $sara->id, 'marked_by_user_id' => $owner->id, 'attendance_date' => '2026-11-17', 'status_code' => 'L']);
        $this->clockIn($owner, '2026-11-16', '12:00:00');

        $people = collect(
            $this->actingAs($owner)->getJson(route('summary.lateness', ['start' => '2026-11-16', 'end' => '2026-11-18']))->assertOk()->json('people')
        )->keyBy('name');

        $this->assertArrayNotHasKey('Olivia Owner', $people->all());

        $this->assertSame(3, $people['Ali']['working']);
        $this->assertSame(3, $people['Ali']['attended']);
        $this->assertSame(1, $people['Ali']['on_time']);
        $this->assertSame(2, $people['Ali']['late']);
        $this->assertSame([26, 90], array_column($people['Ali']['late_days'], 1));
        $this->assertSame(['10:26', '11:30'], array_column($people['Ali']['late_days'], 2));

        $this->assertSame(1, $people['Sara']['attended']);
        $this->assertSame(0, $people['Sara']['late']);
        $this->assertSame(1, $people['Sara']['leave']);
        $this->assertSame(1, $people['Sara']['absent']);
        $this->assertSame(3, $people['Sara']['working']);
        $this->assertSame(1, $people['Sara']['on_time']);
    }

    public function test_csv_export_has_summary_and_every_late_day(): void
    {
        $admin = User::factory()->create(['role' => 'super_admin']);
        $ali = $this->staff('Ali');
        // The example from Jawad: late by 16, 18, 18, 20, 25 minutes -> average 19.4.
        $this->clockIn($ali, '2026-11-16', '10:16:00');
        $this->clockIn($ali, '2026-11-17', '10:18:00');
        $this->clockIn($ali, '2026-11-18', '10:18:00');
        $this->clockIn($ali, '2026-11-19', '10:20:00');
        $this->clockIn($ali, '2026-11-20', '10:25:00');

        $csv = $this->actingAs($admin)
            ->get(route('summary.lateness.export', ['start' => '2026-11-16', 'end' => '2026-11-20', 'users' => $ali->id]))
            ->assertOk()
            ->streamedContent();

        // Working 5, attended 5 (100%), on time 0, late 5 (100%), absent 0, leave 0, half 0, WFH 0,
        // Sundays/holidays 0, grace 15, average 19.4, least 16, most 25, total 97.
        $this->assertStringContainsString('Ali,Unassigned,,5,5,100%,0,5,100%,0,0,0,0,0,15,19.4,16,25,97', $csv);
        $this->assertStringContainsString('Ali,Unassigned,2026-11-20,Fri,10:00,15,10:25,25,', $csv);
        $this->assertStringNotContainsString('median', $csv);
    }

    public function test_needs_attendance_permission(): void
    {
        $member = User::factory()->create(['role' => 'member']);

        $this->actingAs($member)->getJson(route('summary.lateness', ['start' => '2026-11-16', 'end' => '2026-11-18']))->assertForbidden();
        $this->actingAs($member)->get(route('summary.lateness.export', ['start' => '2026-11-16', 'end' => '2026-11-18']))->assertForbidden();
    }
}
