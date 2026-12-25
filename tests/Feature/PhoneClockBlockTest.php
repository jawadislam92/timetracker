<?php

namespace Tests\Feature;

use App\Models\MonitoringSetting;
use App\Models\TimeEntry;
use App\Models\User;
use App\Support\PhoneClock;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Once;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

class PhoneClockBlockTest extends TestCase
{
    use RefreshDatabase;

    private const PHONES = [
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36',
    ];

    private const TABLET = 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

    private const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';

    private function block(array $allowed = []): void
    {
        MonitoringSetting::current()->update(['phone_clock_blocked' => true, 'phone_clock_allowed_users' => $allowed]);
    }

    private function punch(User $user, string $action, string $agent)
    {
        return $this->actingAs($user)->withHeader('User-Agent', $agent)->postJson('/time-entries', ['action_type' => $action]);
    }

    public function test_phones_work_until_the_block_is_switched_on(): void
    {
        $user = User::factory()->create();

        $this->punch($user, 'clock_in', self::PHONES[0])->assertOk();
        $this->actingAs($user)->get('/dashboard')->assertInertia(fn (Assert $p) => $p->where('phoneClockMessage', null));
    }

    public function test_every_clock_and_break_action_is_refused_on_phones_only(): void
    {
        $this->block();
        $user = User::factory()->create();

        foreach (['clock_in', 'break_start', 'break_end', 'clock_out'] as $action) {
            foreach (self::PHONES as $phone) {
                $this->punch($user, $action, $phone)->assertForbidden()->assertJsonPath('message', PhoneClock::MESSAGE);
            }
            $this->punch($user, $action, self::WINDOWS)->assertOk();
        }
        $this->punch($user, 'clock_in', self::TABLET)->assertOk();

        $this->assertSame(5, TimeEntry::count());
    }

    public function test_the_dashboard_tells_phone_users_and_still_opens(): void
    {
        $this->block();
        $user = User::factory()->create();

        $this->actingAs($user)->withHeader('User-Agent', self::PHONES[0])->get('/dashboard')->assertOk()
            ->assertInertia(fn (Assert $p) => $p->where('phoneClockMessage', PhoneClock::MESSAGE));
        $this->actingAs($user)->withHeader('User-Agent', self::WINDOWS)->get('/dashboard')
            ->assertInertia(fn (Assert $p) => $p->where('phoneClockMessage', null));
    }

    public function test_allowed_people_can_still_use_their_phone(): void
    {
        [$allowed, $other] = User::factory()->count(2)->create();
        $this->block([$allowed->id]);

        $this->punch($allowed, 'clock_in', self::PHONES[0])->assertOk();
        $this->punch($other, 'clock_in', self::PHONES[0])->assertForbidden();
    }

    public function test_only_people_with_settings_access_can_change_it(): void
    {
        $admin = User::factory()->create(['role' => 'super_admin']);
        $member = User::factory()->create();
        $url = route('settings.phone-clock.update');

        $this->actingAs($member)->putJson($url, ['blocked' => true, 'allowed_users' => []])->assertForbidden();
        $this->actingAs($admin)->putJson($url, ['blocked' => true, 'allowed_users' => [999999]])->assertStatus(422);
        $this->actingAs($admin)->putJson($url, ['blocked' => true, 'allowed_users' => [$member->id]])->assertOk();

        Once::flush();
        $this->assertSame(
            ['available' => true, 'blocked' => true, 'allowed_users' => [$member->id]],
            PhoneClock::settings()
        );
        $this->actingAs($admin)->get(route('settings.index'))
            ->assertInertia(fn (Assert $p) => $p->where('team.phone_clock.blocked', true));
    }

    public function test_hr_can_still_clock_someone_out_from_a_phone(): void
    {
        $this->block();
        $admin = User::factory()->create(['role' => 'super_admin']);
        $member = User::factory()->create();
        $this->punch($member, 'clock_in', self::WINDOWS)->assertOk();
        $this->travel(5)->minutes();

        $this->actingAs($admin)->withHeader('User-Agent', self::PHONES[0])
            ->postJson(route('employee-attendance.clock-out'), ['user_id' => $member->id])->assertOk();
        $this->assertSame('clock_out', TimeEntry::currentClockState($member->id));
    }

    public function test_the_site_keeps_working_before_the_migration_runs(): void
    {
        $admin = User::factory()->create(['role' => 'super_admin']);
        MonitoringSetting::current();
        $migration = require database_path('migrations/2026_12_25_000001_add_phone_clock_block_to_monitoring_settings.php');
        $migration->down();
        Once::flush();

        $this->punch($admin, 'clock_in', self::PHONES[0])->assertOk();
        $this->actingAs($admin)->get('/dashboard')->assertOk();
        $this->actingAs($admin)->get(route('settings.index'))
            ->assertInertia(fn (Assert $p) => $p->where('team.phone_clock.available', false));
        $this->actingAs($admin)->putJson(route('settings.phone-clock.update'), ['blocked' => true, 'allowed_users' => []])->assertStatus(503);

        $migration->up();
        $migration->up(); // repeating it is harmless
        Once::flush();
        $this->assertTrue(PhoneClock::available());
        $this->assertFalse(PhoneClock::settings()['blocked']);
    }
}
